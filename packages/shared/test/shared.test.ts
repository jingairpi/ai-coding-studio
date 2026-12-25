import { describe, expect, it } from "vitest";
import {
  assertCandidateCanWritePath,
  assertValidSessionTransition,
  BrandConfigSchema,
  canTransitionSessionStatus,
  computeAiWeightedScore,
  computeFinalScoreWithOverrides,
  computeLineDiffHunks,
  computeWeightedScore,
  computeWorkspaceDiff,
  filterApplicableByPhases,
  getApplicableRubric,
  isSessionExpired,
  revertDiffHunk,
  RubricSchema,
  sanitizeTestNameFilter,
  sanitizeWorkspacePath,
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
    expect(() => sanitizeTestNameFilter("test; rm -rf /")).toThrow();
    expect(validateLogoUrl("https://example.com/logo.png")).toBe("https://example.com/logo.png");
    expect(() => validateLogoUrl("javascript:alert(1)")).toThrow();
    expect(() => validateLogoUrl("data:image/svg+xml;base64,PHNjcmlwdD4=")).toThrow();
    expect(BrandConfigSchema.parse({ appName: "Acme Hire", primaryColor: "#1d4ed8" }).primaryColor).toBe("#1d4ed8");
  });
});
