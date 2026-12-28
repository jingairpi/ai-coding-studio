import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  computeExerciseHash,
  hashExistingDbProblem,
  loadExerciseFromFolder,
  loadRubricTemplates,
} from "../../../scripts/exercise-loader.ts";
import {
  applyDiffHunk,
  assertCandidateCanWritePath,
  assertValidSessionTransition,
  BrandConfigSchema,
  buildRevealedWorkspaceBaseline,
  canTransitionSessionStatus,
  canonicalizeExerciseForHash,
  computeAiWeightedScore,
  computeFinalScoreWithOverrides,
  computeLineDiffHunks,
  computeWeightedScore,
  computeWorkspaceDiff,
  filterApplicableByPhases,
  formatDisplayTestName,
  getApplicableRubric,
  getProtectedUnrevealedPhaseFiles,
  isSessionExpired,
  normalizeAndValidateExercise,
  resolveRubricFromTemplate,
  revertDiffHunk,
  RubricSchema,
  RubricTemplateSchema,
  sanitizeTestNameFilter,
  sanitizeWorkspacePath,
  StrictRubricSchema,
  SubmitDecisionSchema,
  validateLogoUrl,
} from "../src/index.ts";

describe("packages/shared — state machine", () => {
  it("allows valid transitions and rejects invalid transitions", () => {
    expect(canTransitionSessionStatus("SCHEDULED", "LOBBY")).toBe(true);
    expect(canTransitionSessionStatus("LOBBY", "ACTIVE")).toBe(true);
    expect(canTransitionSessionStatus("ACTIVE", "SUBMITTED")).toBe(true);
    expect(canTransitionSessionStatus("ACTIVE", "TIMED_OUT")).toBe(true);
    expect(canTransitionSessionStatus("EVALUATING", "ACTIVE")).toBe(true);
    expect(canTransitionSessionStatus("EVALUATION_FAILED", "DECIDED")).toBe(true);
    expect(canTransitionSessionStatus("REVIEWED", "DECIDED")).toBe(true);

    expect(canTransitionSessionStatus("SCHEDULED", "DECIDED")).toBe(false);
    expect(canTransitionSessionStatus("DECIDED", "ACTIVE")).toBe(false);
    expect(() => assertValidSessionTransition("LOBBY", "SUBMITTED")).toThrow();
  });

  it("detects expiration accurately only in ACTIVE state", () => {
    const past = new Date(Date.now() - 5000);
    const future = new Date(Date.now() + 60000);
    expect(isSessionExpired("ACTIVE", past)).toBe(true);
    expect(isSessionExpired("ACTIVE", future)).toBe(false);
    expect(isSessionExpired("SUBMITTED", past)).toBe(false);
  });
});

describe("packages/shared — rubric weighted scoring", () => {
  const rubric = RubricSchema.parse([
    {
      key: "correctness",
      name: "Correctness",
      description: "Passes edge cases",
      weight: 50,
      anchors: { "1": "Broken", "2": "Partial", "3": "Solid", "4": "Complete" },
    },
    {
      key: "ai_collab",
      name: "AI Collaboration",
      description: "Effective prompting & verification",
      weight: 30,
      anchors: { "1": "Blind copy", "2": "Basic", "3": "Iterative", "4": "Masterful" },
    },
    {
      key: "code_quality",
      name: "Code Quality",
      description: "Clean and maintainable",
      weight: 20,
      anchors: { "1": "Messy", "2": "Fair", "3": "Clean", "4": "Exemplary" },
    },
  ]);

  it("rejects rubrics whose weights do not sum to 100", () => {
    expect(() =>
      RubricSchema.parse([
        {
          key: "only",
          name: "Only",
          description: "Desc",
          weight: 80,
          anchors: { "1": "a", "2": "b", "3": "c", "4": "d" },
        },
      ])
    ).toThrow();

    // Reject rubrics with zero base dimensions (all tied to hidden phases)
    expect(() =>
      RubricSchema.parse([
        {
          key: "p2_only",
          name: "Phase 2 Only",
          description: "Desc",
          weight: 100,
          phaseId: "phase-2",
          anchors: { "1": "a", "2": "b", "3": "c", "4": "d" },
        },
      ])
    ).toThrow(/base dimension/);
  });

  it("computes 0..100 weighted scores and human-AI deltas deterministically", () => {
    expect(
      computeWeightedScore(
        rubric,
        new Map([
          ["correctness", 4],
          ["ai_collab", 4],
          ["code_quality", 4],
        ])
      )
    ).toBe(100);

    expect(
      computeWeightedScore(
        rubric,
        new Map([
          ["correctness", 1],
          ["ai_collab", 1],
          ["code_quality", 1],
        ])
      )
    ).toBe(0);

    const res = computeFinalScoreWithOverrides(
      rubric,
      [
        { dimensionKey: "correctness", score: 3, rationale: "ok", evidenceRefs: ["run:1"] },
        { dimensionKey: "ai_collab", score: 2, rationale: "ok", evidenceRefs: ["chat:1"] },
        { dimensionKey: "code_quality", score: 3, rationale: "ok", evidenceRefs: ["file:a.py:L1"] },
      ],
      [{ dimensionKey: "ai_collab", score: 4, note: "Great verification" }]
    );

    // AI: 50*(2/3) + 30*(1/3) + 20*(2/3) = 33.333 + 10 + 13.333 = 56.7
    expect(res.aiWeightedScore).toBe(56.7);
    // Final: 50*(2/3) + 30*(3/3) + 20*(2/3) = 33.333 + 30 + 13.333 = 76.7
    expect(res.finalWeightedScore).toBe(76.7);
    expect(res.humanAiDelta).toBe(20);
  });

  it("excludes unrevealed phase tests/dimensions and renormalizes weights fairly", () => {
    const phasedRubric = RubricSchema.parse([
      {
        key: "base_correctness",
        name: "Base Correctness",
        description: "Base tasks",
        weight: 70,
        anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
      },
      {
        key: "phase2_ext",
        name: "Phase 2 Extension",
        description: "Follow-up phase",
        weight: 30,
        phaseId: "phase-2",
        anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
      },
    ]);

    const phasedTests = [
      { path: "tests/test_base.py", content: "", readOnly: true },
      { path: "tests/test_phase2.py", content: "", readOnly: true, phaseId: "phase-2" },
    ];

    expect(filterApplicableByPhases(phasedTests, [])).toHaveLength(1);
    expect(filterApplicableByPhases(phasedTests, ["phase-2"])).toHaveLength(2);

    const applicableUnrevealed = getApplicableRubric(phasedRubric, []);
    expect(applicableUnrevealed.map((d) => d.key)).toEqual(["base_correctness"]);
    // Scoring 4/4 on the 70% base dimension renormalizes to 100.0 when phase-2 is unrevealed
    expect(
      computeWeightedScore(applicableUnrevealed, new Map([["base_correctness", 4]]))
    ).toBe(100);

    // Manual completion fallback when AI evaluation failed (empty aiScores)
    const manualRes = computeFinalScoreWithOverrides(
      applicableUnrevealed,
      [],
      [{ dimensionKey: "base_correctness", score: 3, note: "Manual fallback" }]
    );
    expect(manualRes.aiWeightedScore).toBeNull();
    expect(manualRes.humanAiDelta).toBeNull();
    expect(manualRes.finalWeightedScore).toBe(66.7);

    // Dimensions flagged insufficientEvidence must return null AI score (never auto-scored)
    expect(
      computeAiWeightedScore(applicableUnrevealed, [
        {
          dimensionKey: "base_correctness",
          score: 4,
          rationale: "ungrounded",
          evidenceRefs: [],
          insufficientEvidence: true,
        },
      ])
    ).toBeNull();
  });
});

describe("packages/shared — security path sanitization", () => {
  it("blocks path traversal, absolute paths, and reserved runner names", () => {
    expect(sanitizeWorkspacePath("src/app.py")).toBe("src/app.py");
    expect(() => sanitizeWorkspacePath("../etc/passwd")).toThrow();
    expect(() => sanitizeWorkspacePath("/etc/passwd")).toThrow();
    expect(() => sanitizeWorkspacePath("a/../../b")).toThrow();
    expect(() => sanitizeWorkspacePath("_ais_runner.py")).toThrow();
    expect(() => sanitizeWorkspacePath("tests/_ais_runner.mjs")).toThrow();
    expect(() => sanitizeWorkspacePath("tests/a.test.ts::b.test.ts")).toThrow(/::/);
  });

  it("blocks writing to read-only files and hidden test paths", () => {
    const starter = [
      { path: "README.md", content: "hi", readOnly: true },
      { path: "solution.py", content: "", readOnly: false },
    ];
    const hidden = [{ path: "tests/test_hidden.py", content: "assert True", readOnly: true }];

    expect(assertCandidateCanWritePath("solution.py", starter, hidden)).toBe("solution.py");
    expect(() => assertCandidateCanWritePath("README.md", starter, hidden)).toThrow();
    expect(() => assertCandidateCanWritePath("tests/test_hidden.py", starter, hidden)).toThrow();
  });
});

describe("packages/shared — workspace diff", () => {
  it("calculates files changed and line deltas", () => {
    const { summary, unifiedDiff } = computeWorkspaceDiff(
      [{ path: "app.py", content: "a = 1\nb = 2", readOnly: false }],
      [{ path: "app.py", content: "a = 1\nb = 3\nc = 4", readOnly: false }]
    );
    expect(summary).toEqual({ filesChanged: 1, linesAdded: 2, linesRemoved: 1 });
    expect(unifiedDiff).toContain("--- a/app.py");
    expect(unifiedDiff).toContain("+3: c = 4");
  });

  it("computes line diff hunks and cleanly reverts a single hunk", () => {
    const before = "line1\nold2\nline3\nold4\nline5";
    const after = "line1\nnew2a\nnew2b\nline3\nnew4\nline5";
    const hunks = computeLineDiffHunks(before, after);
    expect(hunks).toHaveLength(2);
    expect(hunks[0].removedLines).toEqual(["old2"]);
    expect(hunks[0].addedLines).toEqual(["new2a", "new2b"]);

    const revertedFirst = revertDiffHunk(before, after, 0);
    expect(revertedFirst).toBe("line1\nold2\nline3\nnew4\nline5");
  });

  it("validates test filters and branding config safely", () => {
    expect(sanitizeTestNameFilter("test_inc401_xid31")).toBe("test_inc401_xid31");
    expect(sanitizeTestNameFilter("handles edge case (a, b) [v2]")).toBe(
      "handles edge case (a, b) [v2]"
    );
    expect(sanitizeTestNameFilter("tests/a.test.ts::doesn't crash? 50% <anonymous>")).toBe(
      "tests/a.test.ts::doesn't crash? 50% <anonymous>"
    );
    expect(sanitizeTestNameFilter("tests/a.test.ts:: works")).toBe("tests/a.test.ts:: works");
    expect(sanitizeTestNameFilter("tests/billing.test.ts::price is $5")).toBe(
      "tests/billing.test.ts::price is $5"
    );
    expect(() => sanitizeTestNameFilter("test $(whoami)")).toThrow();
    expect(formatDisplayTestName("_ais_test_0_tests_test_vis_py.TestSuite.test_case")).toEqual({
      label: "test_case",
      context: "TestSuite",
    });
    expect(formatDisplayTestName("tests/billing.test.ts::price is $5")).toEqual({
      label: "price is $5",
      context: "tests/billing.test.ts",
    });
    const longValidFilter = `tests/${"a".repeat(64)}/test_many_names.py::${"b".repeat(250)}`;
    expect(longValidFilter.length).toBeGreaterThan(320);
    expect(sanitizeTestNameFilter(longValidFilter)).toBe(longValidFilter);
    expect(() => sanitizeTestNameFilter("x".repeat(1025))).toThrow();
    expect(() => sanitizeTestNameFilter(" ".repeat(1025))).toThrow();
    expect(() => sanitizeTestNameFilter("test; rm -rf /")).toThrow();
    expect(() => sanitizeTestNameFilter("test && whoami")).toThrow();
    expect(validateLogoUrl("https://example.com/logo.png")).toBe("https://example.com/logo.png");
    expect(() => validateLogoUrl("javascript:alert(1)")).toThrow();
    expect(() => validateLogoUrl("data:image/svg+xml;base64,PHNjcmlwdD4=")).toThrow();
    expect(BrandConfigSchema.parse({ appName: "Acme Hire", primaryColor: "#1d4ed8" }).primaryColor).toBe("#1d4ed8");
  });

  it("computes true LCS diff when prepending one line to a 200-line file (+1/-0, not +201/-200)", () => {
    const baseLines = Array.from({ length: 200 }, (_, i) => `line_${i + 1} = ${i + 1}`);
    const before = baseLines.join("\n");
    const after = ["import logging", ...baseLines].join("\n");
    const { summary } = computeWorkspaceDiff(
      [{ path: "app.py", content: before, readOnly: false }],
      [{ path: "app.py", content: after, readOnly: false }]
    );
    expect(summary).toEqual({ filesChanged: 1, linesAdded: 1, linesRemoved: 0 });
  });

  it("rejects fractional override scores and duplicate override dimensionKeys", () => {
    expect(() =>
      SubmitDecisionSchema.parse({
        overrides: [{ dimensionKey: "correctness", score: 3.5 }],
        interviewerSummary: "Summary",
        decision: "HIRE",
        decisionRationale: "Solid performance across tests.",
      })
    ).toThrow();

    expect(() =>
      SubmitDecisionSchema.parse({
        overrides: [
          { dimensionKey: "correctness", score: 3 },
          { dimensionKey: "correctness", score: 4 },
        ],
        interviewerSummary: "Summary",
        decision: "HIRE",
        decisionRationale: "Solid performance across tests.",
      })
    ).toThrow(/Duplicate dimensionKey/);
  });

  it("enforces ExercisePackageSchema invariants and deterministic canonicalization", () => {
    const basePkg = {
      slug: "sample-task",
      title: "Sample Backend Task",
      descriptionMd: "# Sample Task\nImplement solve().",
      language: "python" as const,
      difficulty: "MEDIUM" as const,
      starterFiles: [{ path: "app.py", content: "def solve(): return 1\n", readOnly: false }],
      visibleTests: [{ path: "tests/test_vis.py", content: "pass", readOnly: true }],
      hiddenTests: [{ path: "tests/test_hid.py", content: "pass", readOnly: true }],
      hiddenPhases: [],
      rubric: [
        {
          key: "correctness",
          name: "Correctness",
          description: "Tests pass",
          weight: 100,
          anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
        },
      ],
    };

    const normalized = normalizeAndValidateExercise(basePkg);
    expect(normalized.slug).toBe("sample-task");
    expect(canonicalizeExerciseForHash(normalized)).toBe(
      canonicalizeExerciseForHash(normalizeAndValidateExercise(basePkg))
    );

    // Reject unknown phaseId on hidden test
    expect(() =>
      normalizeAndValidateExercise({
        ...basePkg,
        hiddenTests: [{ path: "tests/test_hid.py", content: "pass", readOnly: true, phaseId: "ghost-phase" }],
      })
    ).toThrow(/unknown phaseId/);

    // Reject duplicate starter paths
    expect(() =>
      normalizeAndValidateExercise({
        ...basePkg,
        starterFiles: [
          { path: "app.py", content: "1", readOnly: false },
          { path: "app.py", content: "2", readOnly: false },
        ],
      })
    ).toThrow(/Duplicate file path/);

    // Reject Go exercise without go.mod
    expect(() =>
      normalizeAndValidateExercise({
        ...basePkg,
        language: "go",
        starterFiles: [{ path: "main.go", content: "package main", readOnly: false }],
      })
    ).toThrow(/go\.mod/);

    // Reject phase file colliding with official test path
    expect(() =>
      normalizeAndValidateExercise({
        ...basePkg,
        hiddenPhases: [
          {
            id: "p2",
            title: "Phase 2",
            files: [{ path: "tests/test_vis.py", content: "override", readOnly: true }],
          },
        ],
      })
    ).toThrow(/collides with an official test file/);

    // Reject ancestor/descendant path collision across starter and unrevealed phase files
    expect(() =>
      normalizeAndValidateExercise({
        ...basePkg,
        hiddenPhases: [
          {
            id: "p2",
            title: "Phase 2",
            files: [{ path: "app.py/sub.py", content: "conflict", readOnly: true }],
          },
        ],
      })
    ).toThrow(/hierarchy collision/);

    // Reject unknown rubricRef weightOverrides key
    expect(() =>
      resolveRubricFromTemplate(
        {
          id: "tpl",
          name: "Tpl",
          description: "Desc",
          dimensions: basePkg.rubric,
        },
        { weightOverrides: { nonexistent_key: 50 } }
      )
    ).toThrow(/Unknown rubricRef weightOverrides/);
  });

  it("handles 1,500-line prepend diff accurately (+1/-0) and keeps resolved hunks across undo", () => {
    const bigLines = Array.from({ length: 1500 }, (_, i) => `val_${i} = ${i}`);
    const before = bigLines.join("\n");
    const after = ["# header", ...bigLines].join("\n");
    const { summary } = computeWorkspaceDiff(
      [{ path: "big.py", content: before, readOnly: false }],
      [{ path: "big.py", content: after, readOnly: false }]
    );
    expect(summary).toEqual({ filesChanged: 1, linesAdded: 1, linesRemoved: 0 });

    // Keeping hunk 1 advances baseline so undoing hunk 0 preserves hunk 1 cleanly
    const orig = "a\nb\nc\nd\ne";
    const edited = "a\nB1\nB2\nc\nD1\ne";
    const keptBaseline = applyDiffHunk(orig, edited, 1);
    const remaining = computeLineDiffHunks(keptBaseline, edited);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].addedLines).toEqual(["B1", "B2"]);
    // Restoring keptBaseline undoes hunk 0 while preserving kept hunk 1 ("D1")
    expect(keptBaseline).toBe("a\nb\nc\nD1\ne");
  });

  it("blocks ancestor/descendant directory shadowing and reserved sandbox top-level directories", () => {
    const starter = [
      { path: "src/app.py", content: "x = 1", readOnly: false },
      { path: "tests/test_vis.py", content: "pass", readOnly: true },
    ];
    expect(() => sanitizeWorkspacePath(".tmp/x.py")).toThrow(/Reserved sandbox path/);
    expect(() => sanitizeWorkspacePath(".gocache/x")).toThrow(/Reserved sandbox path/);
    expect(() => assertCandidateCanWritePath("tests", starter, [])).toThrow(/protected path/);
    expect(() => assertCandidateCanWritePath("src", starter, [])).toThrow(/protected path/);
    expect(() => assertCandidateCanWritePath("src/app.py/sub.py", starter, [])).toThrow(/protected path/);
  });

  it("allows editing already-revealed phase files overlapping later phases and rejects readOnly contradictions", () => {
    const starter = [{ path: "app.py", content: "def run(): pass\n", readOnly: false }];
    const phases = [
      {
        id: "phase-2",
        title: "Phase 2",
        files: [{ path: "helper.py", content: "def h(): return 1\n", readOnly: false }],
      },
      {
        id: "phase-3",
        title: "Phase 3",
        files: [{ path: "helper.py", content: "def h(): return 1\n", readOnly: false }],
      },
    ];

    // Before Phase 2 is revealed, helper.py is protected
    const beforeReveal = getProtectedUnrevealedPhaseFiles(starter, phases, new Set());
    expect(() => assertCandidateCanWritePath("helper.py", starter, [], beforeReveal)).toThrow(
      /protected path/
    );

    // Once Phase 2 is revealed, helper.py is editable even though Phase 3 also declares helper.py
    const afterPhase2 = getProtectedUnrevealedPhaseFiles(starter, phases, new Set(["phase-2"]));
    expect(afterPhase2.map((f) => f.path)).not.toContain("helper.py");
    expect(assertCandidateCanWritePath("helper.py", starter, [], afterPhase2)).toBe("helper.py");

    // Package validator rejects conflicting readOnly modes across phases or against starter
    const basePkg = {
      slug: "multi-phase-mode-check",
      title: "Multi-Phase Check",
      descriptionMd: "# Multi-Phase Task\nImplement run() and helper().",
      assistantContext: "",
      language: "python" as const,
      difficulty: "MEDIUM" as const,
      defaultDurationMin: 45,
      defaultSystemPrompt: "You are a helpful coding assistant.",
      defaultMaxAiTurns: 10,
      defaultMaxAiTokens: 20000,
      tags: [] as string[],
      starterFiles: starter,
      visibleTests: [{ path: "tests/test_vis.py", content: "pass", readOnly: true }],
      hiddenTests: [{ path: "tests/test_hid.py", content: "pass", readOnly: true }],
      rubric: [
        {
          key: "correctness",
          name: "Correctness",
          description: "Tests pass",
          weight: 100,
          anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
        },
      ],
    };

    // Compatible editable overlap across Phase 2 and Phase 3 is accepted by BOTH shared and sync loader
    const validOverlap = { ...basePkg, hiddenPhases: phases };
    expect(() => normalizeAndValidateExercise(validOverlap)).not.toThrow();

    // Conflicting readOnly vs editable across Phase 2 and Phase 3 is rejected by BOTH validators
    const editableToReadOnlyPhases = {
      ...basePkg,
      hiddenPhases: [
        phases[0],
        {
          id: "phase-3",
          title: "Phase 3",
          files: [{ path: "helper.py", content: "# locked", readOnly: true }],
        },
      ],
    };
    expect(() => normalizeAndValidateExercise(editableToReadOnlyPhases)).toThrow(
      /conflicts with hiddenPhases\[phase-2\] readOnly setting/
    );

    const readOnlyToEditablePhases = {
      ...basePkg,
      hiddenPhases: [
        {
          id: "phase-2",
          title: "Phase 2",
          files: [{ path: "helper.py", content: "# locked", readOnly: true }],
        },
        {
          id: "phase-3",
          title: "Phase 3",
          files: [{ path: "helper.py", content: "def h(): return 2\n", readOnly: false }],
        },
      ],
    };
    expect(() => normalizeAndValidateExercise(readOnlyToEditablePhases)).toThrow(
      /conflicts with hiddenPhases\[phase-2\] readOnly setting/
    );

    // Turning an editable starter file read-only in a hidden phase is rejected
    const editableStarterToReadOnly = {
      ...basePkg,
      hiddenPhases: [
        {
          id: "phase-2",
          title: "Phase 2",
          files: [{ path: "app.py", content: "# locked", readOnly: true }],
        },
      ],
    };
    expect(() => normalizeAndValidateExercise(editableStarterToReadOnly)).toThrow(
      /cannot turn editable starter file read-only/
    );

    // Empty phaseId on rubric dimension or hidden test is rejected
    const emptyRubricPhaseId = {
      ...basePkg,
      hiddenPhases: [],
      rubric: [{ ...basePkg.rubric[0], phaseId: "" }],
    };
    expect(() => normalizeAndValidateExercise(emptyRubricPhaseId)).toThrow();

    const emptyHiddenTestPhaseId = {
      ...basePkg,
      hiddenPhases: [],
      hiddenTests: [{ path: "tests/test_hid.py", content: "pass", readOnly: true, phaseId: "" }],
    };
    expect(() => normalizeAndValidateExercise(emptyHiddenTestPhaseId)).toThrow();

    // Canonical hash distinguishes explicit empty phaseId from omitted phaseId
    expect(canonicalizeExerciseForHash(emptyRubricPhaseId)).not.toBe(
      canonicalizeExerciseForHash({ ...basePkg, hiddenPhases: [] })
    );

    // Numeric rubric keys and non-boolean readOnly flags are rejected
    const numericKeyPkg = {
      ...basePkg,
      hiddenPhases: [],
      rubric: [{ ...basePkg.rubric[0], key: 42 as unknown as string }],
    };
    expect(() => normalizeAndValidateExercise(numericKeyPkg)).toThrow();

    const stringReadOnlyPkg = {
      ...basePkg,
      hiddenPhases: [],
      visibleTests: [{ path: "tests/test_vis.py", content: "pass", readOnly: "true" as unknown as boolean }],
    };
    expect(() => normalizeAndValidateExercise(stringReadOnlyPkg)).toThrow();
    expect(canonicalizeExerciseForHash(stringReadOnlyPkg)).not.toBe(
      canonicalizeExerciseForHash({ ...basePkg, hiddenPhases: [] })
    );

    // Oversized packages (> 256 KiB total archive budget) are rejected so
    // Kubernetes 1 MiB ConfigMap limits can never be exceeded after candidate edits + phase reveals
    const oversizedHiddenTestPkg = {
      ...basePkg,
      hiddenPhases: [],
      starterFiles: [{ path: "app.py", content: "a".repeat(200_000), readOnly: false }],
      hiddenTests: [{ path: "tests/test_hid.py", content: "b".repeat(100_000), readOnly: true }],
    };
    expect(() => normalizeAndValidateExercise(oversizedHiddenTestPkg)).toThrow(/256 KiB/);

    // Array rubric anchors are rejected and never hash equal to plain object anchors
    const arrayAnchorsPkg = {
      ...basePkg,
      hiddenPhases: [],
      rubric: [
        {
          ...basePkg.rubric[0],
          anchors: [null, "Low", "Fair", "Good", "Great"] as unknown as {
            "1": string;
            "2": string;
            "3": string;
            "4": string;
          },
        },
      ],
    };
    expect(() => normalizeAndValidateExercise(arrayAnchorsPkg)).toThrow();
    expect(canonicalizeExerciseForHash(arrayAnchorsPkg)).not.toBe(
      canonicalizeExerciseForHash({ ...basePkg, hiddenPhases: [] })
    );

    // 122 multibyte long-path visible tests (PAX multi-block + embedded runner test paths)
    // exceed the 256 KiB exact tar archive budget and are rejected
    const longMultibyteTests = Array.from({ length: 122 }, (_, i) => ({
      path: `tests/${"é".repeat(40)}/${"α".repeat(40)}/test_${String(i).padStart(3, "0")}.py`,
      content: "pass\n",
      readOnly: true,
    }));
    const manyMultibyteTestsPkg = {
      ...basePkg,
      hiddenPhases: [],
      visibleTests: longMultibyteTests,
    };
    expect(() => normalizeAndValidateExercise(manyMultibyteTestsPkg)).toThrow(/256 KiB/);

    // 240 short Unicode starter files incur PAX overhead per file -> rejected
    const shortUnicodeStarterPkg = {
      ...basePkg,
      hiddenPhases: [],
      starterFiles: Array.from({ length: 240 }, (_, i) => ({
        path: `f_é_${String(i).padStart(3, "0")}.py`,
        content: "",
        readOnly: false,
      })),
    };
    expect(() => normalizeAndValidateExercise(shortUnicodeStarterPkg)).toThrow(/256 KiB/);

    // 480 empty editable ASCII starter files reserve +512 B worst-case block growth each -> rejected
    const manyEmptyEditablePkg = {
      ...basePkg,
      hiddenPhases: [],
      starterFiles: Array.from({ length: 480 }, (_, i) => ({
        path: `e_${String(i).padStart(3, "0")}.py`,
        content: "",
        readOnly: false,
      })),
    };
    expect(() => normalizeAndValidateExercise(manyEmptyEditablePkg)).toThrow(/256 KiB/);
  });

  it("rejects falsy invalid hiddenTestPhases mappings (empty string, null, false) in folder loader", async () => {
    const repoRoot = path.resolve(process.cwd(), "../..");
    const exercisesDir = path.join(repoRoot, "exercises");
    const templates = await loadRubricTemplates(exercisesDir);
    const srcFixture = path.join(exercisesDir, "gpu-billing-engine");
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "ais-loader-parity-"));
    try {
      for (const badVal of ["", null, false]) {
        const copyDir = path.join(tmpBase, `case-${String(badVal)}`);
        await fs.cp(srcFixture, copyDir, { recursive: true });
        const manifestPath = path.join(copyDir, "exercise.json");
        const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
        const firstKey = Object.keys(manifest.hiddenTestPhases)[0];
        manifest.hiddenTestPhases[firstKey] = badVal;
        await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
        await expect(loadExerciseFromFolder(copyDir, templates)).rejects.toThrow(/Invalid phaseId/i);
      }
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });

  it("rejects whitespace-only rubric text on authoring schemas while preserving stored-snapshot compatibility", () => {
    const validDim = {
      key: "correctness",
      name: "Correctness",
      description: "Passes tests",
      weight: 100,
      anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
    };
    const legacyBlankAnchorDim = {
      ...validDim,
      anchors: { ...validDim.anchors, "2": "  " },
    };

    // Authoring schemas strictly reject blank rubric fields
    expect(() => StrictRubricSchema.parse([validDim])).not.toThrow();
    expect(() => StrictRubricSchema.parse([{ ...validDim, name: "   " }])).toThrow();
    expect(() => StrictRubricSchema.parse([{ ...validDim, description: "\t\n " }])).toThrow();
    expect(() => StrictRubricSchema.parse([legacyBlankAnchorDim])).toThrow();
    expect(() =>
      RubricTemplateSchema.parse({
        id: "blank-anchor-tpl",
        name: "Template",
        description: "Valid template description",
        dimensions: [{ ...validDim, anchors: { ...validDim.anchors, "4": "   " } }],
      })
    ).toThrow();

    // Stored-snapshot RubricSchema stays backward-compatible so existing sessions
    // can still be evaluated, manually decided, and exported after upgrade
    expect(() => RubricSchema.parse([legacyBlankAnchorDim])).not.toThrow();
    expect(() =>
      RubricSchema.parse([{ ...validDim, name: " ", description: " " }])
    ).not.toThrow();
  });

  it("rejects non-string manifest slug/language and detects non-canonical persisted DB drift", async () => {
    const repoRoot = path.resolve(process.cwd(), "../..");
    const exercisesDir = path.join(repoRoot, "exercises");
    const templates = await loadRubricTemplates(exercisesDir);
    const srcFixture = path.join(exercisesDir, "gpu-billing-engine");
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "ais-loader-strict-"));
    try {
      for (const mutation of [
        { label: "num-slug", patch: { slug: 42 } },
        { label: "bool-slug", patch: { slug: true } },
        { label: "arr-slug", patch: { slug: ["gpu-billing-engine"] } },
        { label: "arr-lang", patch: { language: ["typescript"] } },
      ]) {
        const copyDir = path.join(tmpBase, mutation.label);
        await fs.cp(srcFixture, copyDir, { recursive: true });
        const manifestPath = path.join(copyDir, "exercise.json");
        const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
        Object.assign(manifest, mutation.patch);
        await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
        await expect(loadExerciseFromFolder(copyDir, templates)).rejects.toThrow();
      }
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }

    // Verify hashExistingDbProblem hashes actual stored payload (not auto-normalized copy)
    const canonical = await loadExerciseFromFolder(srcFixture, templates);
    const canonicalHash = computeExerciseHash(canonical);
    const baseRow = {
      slug: canonical.slug,
      title: canonical.title,
      descriptionMd: canonical.descriptionMd,
      assistantContext: canonical.assistantContext,
      language: canonical.language,
      difficulty: canonical.difficulty,
      defaultDurationMin: canonical.defaultDurationMin,
      starterFilesJson: JSON.stringify(canonical.starterFiles),
      visibleTestsJson: JSON.stringify(canonical.visibleTests),
      hiddenTestsJson: JSON.stringify(canonical.hiddenTests),
      hiddenPhasesJson: JSON.stringify(canonical.hiddenPhases),
      rubricJson: JSON.stringify(canonical.rubric),
      defaultSystemPrompt: canonical.defaultSystemPrompt,
      defaultMaxAiTurns: canonical.defaultMaxAiTurns,
      defaultMaxAiTokens: canonical.defaultMaxAiTokens,
    };
    expect(hashExistingDbProblem(baseRow)).toBe(canonicalHash);

    // 1. Starter path with trailing whitespace must NOT hash equal to canonical
    const driftedStarter = canonical.starterFiles.map((f, i) =>
      i === 0 ? { ...f, path: `${f.path} ` } : f
    );
    expect(
      hashExistingDbProblem({ ...baseRow, starterFilesJson: JSON.stringify(driftedStarter) })
    ).not.toBe(canonicalHash);

    // 2. Visible test with readOnly: false must NOT hash equal to canonical
    const driftedVisibleReadOnly = canonical.visibleTests.map((f, i) =>
      i === 0 ? { ...f, readOnly: false } : f
    );
    expect(
      hashExistingDbProblem({
        ...baseRow,
        visibleTestsJson: JSON.stringify(driftedVisibleReadOnly),
      })
    ).not.toBe(canonicalHash);

    // 3. Visible test with unexpected phaseId must NOT hash equal to canonical
    const driftedVisiblePhase = canonical.visibleTests.map((f, i) =>
      i === 0 ? { ...f, phaseId: "phase-2" } : f
    );
    expect(
      hashExistingDbProblem({
        ...baseRow,
        visibleTestsJson: JSON.stringify(driftedVisiblePhase),
      })
    ).not.toBe(canonicalHash);
  });

  it("reconstructs reveal-order workspace baseline without inflating untouched editable phase diffs and rejects conflicting phase overlaps", () => {
    const starter = [
      { path: "app.py", content: "v = 0\n", readOnly: false },
      { path: "README.md", content: "base\n", readOnly: true },
    ];
    const phases = [
      {
        id: "phase-a",
        title: "Phase A",
        files: [
          { path: "app.py", content: "v = 1\n", readOnly: false },
          { path: "phase_a_only.py", content: "HELPER = 1\n", readOnly: false },
          { path: "spec.md", content: "spec-a\n", readOnly: true },
        ],
      },
      {
        id: "phase-b",
        title: "Phase B",
        files: [{ path: "spec.md", content: "spec-b\n", readOnly: true }],
      },
    ];
    // Reverse reveal order B -> A preserves editable starter app.py and includes untouched editable phase_a_only.py
    const baselineBA = buildRevealedWorkspaceBaseline(starter, phases, ["phase-b", "phase-a"]);
    expect(baselineBA.find((f) => f.path === "app.py")?.content).toBe("v = 0\n");
    expect(baselineBA.find((f) => f.path === "spec.md")?.content).toBe("spec-a\n");
    expect(baselineBA.find((f) => f.path === "phase_a_only.py")?.content).toBe("HELPER = 1\n");
    const untouchedDiff = computeWorkspaceDiff(baselineBA, baselineBA);
    expect(untouchedDiff.summary.filesChanged).toBe(0);
    expect(untouchedDiff.summary.linesAdded).toBe(0);

    // normalizeAndValidateExercise rejects conflicting readOnly AND conflicting editable phase content across distinct phases
    for (const [label, conflictPhases] of [
      ["conflicting readOnly", phases],
      [
        "conflicting editable",
        [
          {
            id: "phase-a",
            title: "Phase A",
            files: [{ path: "helper.py", content: "LIMIT = 1\n", readOnly: false }],
          },
          {
            id: "phase-b",
            title: "Phase B",
            files: [{ path: "helper.py", content: "LIMIT = 2\n", readOnly: false }],
          },
        ],
      ],
    ] as const) {
      expect(
        () =>
          normalizeAndValidateExercise({
            slug: "conflict-phase",
            title: "Conflict Phase",
            language: "python",
            difficulty: "MEDIUM",
            defaultDurationMin: 30,
            descriptionMd: "# Test\nCheck conflicting phases.",
            starterFiles: starter,
            visibleTests: [{ path: "tests/test_v.py", content: "pass\n", readOnly: true }],
            hiddenTests: [],
            hiddenPhases: [...conflictPhases],
            rubric: [
              {
                key: "correctness",
                name: "Correctness",
                description: "Works",
                weight: 100,
                anchors: { "1": "a", "2": "b", "3": "c", "4": "d" },
              },
            ],
          }),
        label
      ).toThrow(/conflicting content/);
    }
  });
});
