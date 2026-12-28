import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownContent } from "../src/components/MarkdownContent.tsx";
import { formatPacketAsHtml, formatPacketAsMarkdown } from "../src/lib/export.ts";
import {
  extractLegacyRunFilterBySeq,
  projectFrozenCodingModel,
  serializeModelProfile,
  toCandidateSessionDTO,
} from "../src/lib/session-service.ts";
import { releaseInFlightSlot, tryAcquireInFlightSlot } from "../src/lib/turn-store.ts";
import { encryptSecret } from "@ais/ai";

describe("apps/web — zero-leakage security DTO projections", () => {
  it("strips encryptedApiKey from serialized model profiles", () => {
    const now = new Date();
    const encrypted = encryptSecret("sk-proj-top-secret-key-9999");
    const serialized = serializeModelProfile({
      id: "m1",
      name: "Prod OpenAI",
      provider: "OPENAI",
      modelId: "gpt-4o",
      roleScope: "BOTH",
      baseUrl: null,
      apiKeyEnvVar: null,
      encryptedApiKey: encrypted,
      maskedKeyHint: "sk-p...9999",
      temperature: 0.2,
      maxOutputTokens: 2048,
      inputCostPer1k: 0.0025,
      outputCostPer1k: 0.01,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });

    const json = JSON.stringify(serialized);
    expect(json).not.toContain("encryptedApiKey");
    expect(json).not.toContain(encrypted);
    expect(json).not.toContain("top-secret");
    expect(serialized.hasApiKey).toBe(true);
    expect(serialized.maskedKeyHint).toBe("sk-p...9999");
  });

  it("strips hiddenTests, rubric, systemPrompt, and hidden runs from CandidateSessionDTO", () => {
    const now = new Date();
    const dto = toCandidateSessionDTO(
      {
        id: "s1",
        inviteTokenHash: "hash",
        inviteTokenEncrypted: "enc",
        candidateName: "Grace Hopper",
        candidateEmail: "grace@example.com",
        candidateBindingHash: "bind",
        consentAcceptedAt: now,
        status: "ACTIVE",
        evaluationEpoch: 0,
        evaluationLeaseUntil: null,
        activeChatTurnToken: null,
        activeChatTurnExpiresAt: null,
        problemId: "p1",
        interviewerId: "u1",
        codingModelId: "m1",
        evaluatorModelId: "m1",
        problemVersion: 1,
        problemSnapshotJson: JSON.stringify({
          title: "Rate Limiter",
          slug: "rate-limiter",
          descriptionMd: "Fix it",
          assistantContext: "INTERNAL_ASSISTANT_CONTEXT",
          language: "python",
          difficulty: "MEDIUM",
          version: 1,
          starterFiles: [{ path: "app.py", content: "pass", readOnly: false }],
          visibleTests: [{ path: "tests/test_vis.py", content: "assert 1==1", readOnly: true }],
          hiddenTests: [
            { path: "tests/test_hidden.py", content: "SECRET_HIDDEN_ASSERTION_42", readOnly: true },
          ],
          hiddenPhases: [
            {
              id: "phase-2-secret",
              title: "SECRET_UNREVEALED_PHASE_TITLE",
              files: [{ path: "phases/p2.md", content: "SECRET_PHASE_2_BODY", readOnly: true }],
            },
          ],
        }),
        rubricSnapshotJson: JSON.stringify([
          {
            key: "secret_rubric_dim",
            name: "SECRET_RUBRIC_NAME",
            description: "Secret",
            weight: 100,
            anchors: { "1": "a", "2": "b", "3": "c", "4": "d" },
          },
        ]),
        aiPolicySnapshotJson: JSON.stringify({
          systemPrompt: "INTERNAL_CONFIDENTIAL_SYSTEM_PROMPT",
          maxTurns: 10,
          maxTokens: 20000,
          allowFileContext: true,
        }),
        revealedPhaseIdsJson: "[]",
        followUpPromptsJson: "[]",
        candidateActiveFile: "app.py",
        candidateLastSeenAt: now,
        endedByInterviewer: false,
        pendingAiReviewNote: null,
        durationSec: 2700,
        extraTimeSec: 0,
        startedAt: now,
        expiresAt: new Date(now.getTime() + 2700_000),
        submittedAt: null,
        completedAt: null,
        aiTurnsUsed: 1,
        aiTokensUsed: 500,
        estimatedCodingCostUsd: 0.001,
        totalEvaluatorInputTokens: 0,
        totalEvaluatorOutputTokens: 0,
        totalEvaluatorCostUsd: 0,
        lastSeq: 5,
        createdAt: now,
        updatedAt: now,
        codingModel: { name: "Mock", modelId: "mock-1" },
      },
      [
        {
          id: "f1",
          sessionId: "s1",
          path: "app.py",
          content: "pass",
          readOnly: false,
          updatedAt: now,
        },
      ],
      [],
      [
        {
          id: "r1",
          sessionId: "s1",
          seq: 2,
          evaluationEpoch: 0,
          kind: "HIDDEN_EVAL",
          language: "python",
          sandboxMode: "LOCAL_FALLBACK",
          status: "FAILED",
          passedCount: 0,
          totalCount: 1,
          exitCode: 1,
          durationMs: 20,
          stdout: "SECRET_HIDDEN_STDOUT",
          stderr: "",
          testNameFilter: null,
          testCasesJson: "[]",
          createdAt: now,
        },
      ]
    );

    const serialized = JSON.stringify(dto);
    expect(serialized).not.toContain("SECRET_HIDDEN_ASSERTION_42");
    expect(serialized).not.toContain("SECRET_RUBRIC_NAME");
    expect(serialized).not.toContain("INTERNAL_CONFIDENTIAL_SYSTEM_PROMPT");
    expect(serialized).not.toContain("SECRET_HIDDEN_STDOUT");
    expect(serialized).not.toContain("SECRET_UNREVEALED_PHASE_TITLE");
    expect(serialized).not.toContain("SECRET_PHASE_2_BODY");
    expect(serialized).not.toContain("INTERNAL_ASSISTANT_CONTEXT");
    expect(dto.visibleRuns).toHaveLength(0);
  });

  it("enforces synchronous single-in-flight AI turn mutex per session", () => {
    const lock1 = tryAcquireInFlightSlot("sess-mutex-test");
    expect(lock1).toBeTruthy();
    const lock2 = tryAcquireInFlightSlot("sess-mutex-test");
    expect(lock2).toBeNull();
    releaseInFlightSlot("sess-mutex-test", lock1!);
    const lock3 = tryAcquireInFlightSlot("sess-mutex-test");
    expect(lock3).toBeTruthy();
    releaseInFlightSlot("sess-mutex-test", lock3!);
  });

  it("escapes untrusted HTML payloads and includes CSP in offline viewer export", () => {
    const html = formatPacketAsHtml(
      {
        exportedAt: new Date().toISOString(),
        session: {
          id: "s1",
          status: "DECIDED",
          evaluationEpoch: 0,
          candidateName: '<script>alert("xss")</script>',
          candidateEmail: "a@b.com",
          interviewer: { id: "u1", name: "Staff", email: "s@b.com" },
          codingModel: { id: "m1", name: "Mock", provider: "MOCK", modelId: "mock" },
          evaluatorModel: { id: "m1", name: "Mock", provider: "MOCK", modelId: "mock" },
          startedAt: null,
          submittedAt: null,
          aiTurnsUsed: 1,
          aiTokensUsed: 100,
          estimatedCodingCostUsd: 0,
        },
        problem: {
        title: "Demo",
        language: "python" as const,
        difficulty: "MEDIUM" as const,
        version: 1,
      },
        revealedPhaseIds: [],
        rubric: [
          {
            key: "base",
            name: "Base",
            description: "Base",
            weight: 70,
            anchors: { "1": "a", "2": "b", "3": "c", "4": "d" },
          },
          {
            key: "p2",
            name: "Phase 2",
            description: "Hidden",
            weight: 30,
            phaseId: "phase-2",
            anchors: { "1": "a", "2": "b", "3": "c", "4": "d" },
          },
        ],
        evaluation: {
          status: "COMPLETED",
          aiWeightedScore: null,
          finalWeightedScore: 66.7,
          humanAiDelta: null,
          decision: "HIRE",
          decisionRationale: "Solid manual review",
          decidedBy: "Staff",
          decidedAt: new Date().toISOString(),
          aiSummary: "Partial AI evidence",
          aiStrengths: [],
          aiRisks: [],
          openQuestionsForDebrief: [],
          interviewerSummary: "Manual override applied",
          metrics: null,
          aiDimensions: [
            {
              dimensionKey: "base",
              score: 4,
              rationale: "No concrete citation",
              evidenceRefs: [],
              insufficientEvidence: true,
            },
          ],
          interviewerOverrides: [{ dimensionKey: "base", score: 3, note: "Verified manually" }],
        },
        interviewerNotes: [],
        runs: [],
        aiTranscript: [
          {
            id: "c1",
            role: "USER",
            planMode: false,
            content: '<img src=x onerror="alert(1)">',
            appliedCount: 0,
            hunksKept: 0,
            hunksUndone: 0,
            tokens: 10,
            createdAt: new Date().toISOString(),
          },
        ],
        finalFiles: [{ path: "app.py", content: 'print("</script><script>alert(2)</script>")' }],
        snapshotCount: 1,
        timelineCount: 1,
      },
      {
        appName: "Acme Hire",
        tagline: "Tech",
        logoUrl: "https://example.com/logo.png",
        primaryColor: "#4f46e5",
        accentColor: "#059669",
        surfaceColor: "#f8fafc",
        ideSurfaceColor: "#0f172a",
      }
    );

    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("Revealed Phases: Base problem only");
    expect(html).toContain("Insufficient evidence");
    expect(html).toContain("N/A (Phase Unrevealed)");
    expect(html).toContain("Final: <b>3/4</b>");
    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).not.toContain('<img src=x onerror="alert(1)">');
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
  });

  it("renders MarkdownContent safely without hanging on empty headings (# ) or injecting raw HTML", () => {
    const md = [
      "# ",
      "## ",
      "### Valid Heading",
      "Paragraph with **bold**, `code`, and <script>alert(1)</script>.",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
    ].join("\n");
    const rendered = renderToStaticMarkup(
      React.createElement(MarkdownContent, { content: md, variant: "dark" })
    );
    expect(rendered).toContain("Valid Heading");
    expect(rendered).toContain(">bold</strong>");
    expect(rendered).not.toContain("<script>alert(1)</script>");
    expect(rendered).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("allows persisted legacy sessions with whitespace-only rubric fields to be parsed, scored, and exported", async () => {
    const { RubricSchema, computeFinalScoreWithOverrides } = await import("@ais/shared");
    const legacyRubricJson = JSON.stringify([
      {
        key: "correctness",
        name: "Correctness",
        description: " ",
        weight: 100,
        anchors: { "1": "Low", "2": " ", "3": "Good", "4": "Great" },
      },
    ]);
    const parsed = RubricSchema.parse(JSON.parse(legacyRubricJson));
    expect(parsed).toHaveLength(1);
    const manualFinal = computeFinalScoreWithOverrides(parsed, [], [
      { dimensionKey: "correctness", score: 3 },
    ]);
    expect(manualFinal.finalWeightedScore).toBe(66.7);

    const html = formatPacketAsHtml(
      {
        exportedAt: new Date().toISOString(),
        session: {
          id: "sess-legacy-rubric",
          status: "DECIDED",
          evaluationEpoch: 0,
          candidateName: "Legacy Candidate",
          candidateEmail: "legacy@example.com",
          interviewer: { id: "u1", name: "Staff", email: "s@b.com" },
          codingModel: { id: "m1", name: "Mock", provider: "MOCK", modelId: "mock" },
          evaluatorModel: { id: "m1", name: "Mock", provider: "MOCK", modelId: "mock" },
          startedAt: new Date().toISOString(),
          submittedAt: new Date().toISOString(),
          aiTurnsUsed: 0,
          aiTokensUsed: 0,
          estimatedCodingCostUsd: 0,
        },
        problem: { title: "Legacy Task", language: "python", difficulty: "MEDIUM", version: 1 },
        revealedPhaseIds: [],
        rubric: parsed,
        evaluation: {
          status: "COMPLETED",
          aiWeightedScore: null,
          finalWeightedScore: manualFinal.finalWeightedScore,
          humanAiDelta: null,
          decision: "HIRE",
          decisionRationale: "Manually calibrated",
          decidedBy: "Staff",
          decidedAt: new Date().toISOString(),
          aiSummary: "Manual fallback",
          aiStrengths: [],
          aiRisks: [],
          openQuestionsForDebrief: [],
          interviewerSummary: "Solid work",
          metrics: null,
          aiDimensions: [],
          interviewerOverrides: [{ dimensionKey: "correctness", score: 3 }],
        },
        interviewerNotes: [],
        runs: [],
        aiTranscript: [],
        finalFiles: [{ path: "app.py", content: "x = 1\n" }],
        snapshotCount: 1,
        timelineCount: 1,
      },
      {
        appName: "Acme Hire",
        tagline: "Tech",
        logoUrl: null,
        primaryColor: "#4f46e5",
        accentColor: "#059669",
        surfaceColor: "#f8fafc",
        ideSurfaceColor: "#0f172a",
      }
    );
    expect(html).toContain("Legacy Candidate");
    expect(html).toContain("Final: <b>3/4</b>");
  });

  it("restores legacy RUN_COMPLETED testNameFilter via evt.seq, prefers frozen codingModel name, aligns hasApiKey with provider defaults, and exports risks/scope/epoch", () => {
    const now = new Date();
    // 1. Legacy RUN_COMPLETED filter restoration via evt.seq (matches ExecutionRun.seq)
    const legacyMap = extractLegacyRunFilterBySeq([
      {
        seq: 7,
        type: "RUN_COMPLETED",
        payloadJson: JSON.stringify({ kind: "VISIBLE", testNameFilter: "test_only_one" }),
      },
      {
        seq: 8,
        type: "FILE_SAVED",
        payloadJson: JSON.stringify({ path: "app.py" }),
      },
    ]);
    expect(legacyMap.get(7)).toBe("test_only_one");
    expect(legacyMap.has(8)).toBe(false);

    // 2. toCandidateSessionDTO uses frozen codingModel display name & restores legacy run filter
    const dto = toCandidateSessionDTO(
      {
        id: "s-frozen",
        inviteTokenHash: "h",
        inviteTokenEncrypted: "e",
        candidateName: "Ada",
        candidateEmail: "ada@example.com",
        candidateBindingHash: "b",
        consentAcceptedAt: now,
        status: "ACTIVE",
        evaluationEpoch: 2,
        evaluationLeaseUntil: null,
        activeChatTurnToken: null,
        activeChatTurnExpiresAt: null,
        problemId: "p1",
        interviewerId: "u1",
        codingModelId: "m1",
        evaluatorModelId: "m1",
        problemVersion: 1,
        problemSnapshotJson: JSON.stringify({
          title: "Task",
          slug: "task",
          descriptionMd: "Desc",
          language: "python",
          difficulty: "MEDIUM",
          version: 1,
          starterFiles: [{ path: "app.py", content: "pass", readOnly: false }],
          visibleTests: [],
          hiddenTests: [],
          hiddenPhases: [],
        }),
        rubricSnapshotJson: "[]",
        aiPolicySnapshotJson: JSON.stringify({
          systemPrompt: "Helpful",
          maxTurns: 10,
          maxTokens: 10000,
          allowFileContext: true,
          codingModel: {
            id: "m1",
            name: "Frozen Original Model",
            provider: "MOCK",
            modelId: "mock-v1",
            temperature: 0.2,
            maxOutputTokens: 2048,
            inputCostPer1k: 0,
            outputCostPer1k: 0,
          },
        }),
        revealedPhaseIdsJson: "[]",
        followUpPromptsJson: "[]",
        candidateActiveFile: "app.py",
        candidateLastSeenAt: now,
        endedByInterviewer: false,
        pendingAiReviewNote: null,
        durationSec: 2700,
        extraTimeSec: 0,
        startedAt: now,
        expiresAt: new Date(now.getTime() + 2700_000),
        submittedAt: null,
        completedAt: null,
        aiTurnsUsed: 0,
        aiTokensUsed: 0,
        estimatedCodingCostUsd: 0,
        totalEvaluatorInputTokens: 0,
        totalEvaluatorOutputTokens: 0,
        totalEvaluatorCostUsd: 0,
        lastSeq: 10,
        createdAt: now,
        updatedAt: now,
        codingModel: { name: "Renamed Later Model", modelId: "mock-v1" },
      },
      [],
      [],
      [
        {
          id: "r-leg",
          sessionId: "s-frozen",
          seq: 7,
          evaluationEpoch: 0,
          kind: "VISIBLE",
          language: "python",
          sandboxMode: "LOCAL_FALLBACK",
          status: "PASSED",
          passedCount: 1,
          totalCount: 1,
          exitCode: 0,
          durationMs: 12,
          stdout: "",
          stderr: "",
          testNameFilter: null,
          testCasesJson: "[]",
          createdAt: now,
        },
      ],
      legacyMap
    );
    expect(dto.aiBudget.modelDisplayName).toBe("Frozen Original Model");
    expect(dto.visibleRuns[0].testNameFilter).toBe("test_only_one");

    // 2b. Dashboard frozen codingModel projection prefers frozen snapshot over renamed live relation
    const projectedDashboardModel = projectFrozenCodingModel(
      JSON.stringify({
        systemPrompt: "Helpful",
        maxTurns: 10,
        maxTokens: 10000,
        allowFileContext: true,
        codingModel: {
          id: "m1",
          name: "Frozen Original Model",
          provider: "OPENAI",
          modelId: "gpt-6-luna",
          temperature: 0.2,
          maxOutputTokens: 2048,
          inputCostPer1k: 0.0001,
          outputCostPer1k: 0.0005,
        },
      }),
      { id: "m1", name: "Renamed Live Model", provider: "OPENAI", modelId: "gpt-other" }
    );
    expect(projectedDashboardModel.name).toBe("Frozen Original Model");
    expect(projectedDashboardModel.modelId).toBe("gpt-6-luna");

    // 3. serializeModelProfile aligns hasApiKey with resolveApiKey (default OPENAI_API_KEY & loopback)
    const prevKey = process.env.OPENAI_API_KEY;
    try {
      process.env.OPENAI_API_KEY = "sk-test-env-key";
      const openaiDefault = serializeModelProfile({
        id: "m-oa",
        name: "OpenAI Default Env",
        provider: "OPENAI",
        modelId: "gpt-6-luna",
        roleScope: "BOTH",
        baseUrl: null,
        apiKeyEnvVar: null,
        encryptedApiKey: null,
        maskedKeyHint: null,
        temperature: 0.2,
        maxOutputTokens: 4096,
        inputCostPer1k: 0.0001,
        outputCostPer1k: 0.0005,
        enabled: true,
        createdAt: now,
        updatedAt: now,
      });
      expect(openaiDefault.hasApiKey).toBe(true);

      const loopback = serializeModelProfile({
        id: "m-lb",
        name: "Local Loopback",
        provider: "OPENAI_COMPATIBLE",
        modelId: "qwen",
        roleScope: "BOTH",
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKeyEnvVar: null,
        encryptedApiKey: null,
        maskedKeyHint: null,
        temperature: 0.2,
        maxOutputTokens: 4096,
        inputCostPer1k: 0,
        outputCostPer1k: 0,
        enabled: true,
        createdAt: now,
        updatedAt: now,
      });
      expect(loopback.hasApiKey).toBe(true);

      // Corrupt/wrong-key encryptedApiKey MUST serialize safely with hasApiKey: false (never throw 500)
      const corruptKey = serializeModelProfile({
        id: "m-bad",
        name: "Rotated Key Model",
        provider: "OPENAI",
        modelId: "gpt-6-luna",
        roleScope: "BOTH",
        baseUrl: null,
        apiKeyEnvVar: null,
        encryptedApiKey: "not:valid:aesgcm",
        maskedKeyHint: "sk-x...1234",
        temperature: 0.2,
        maxOutputTokens: 4096,
        inputCostPer1k: 0.0001,
        outputCostPer1k: 0.0005,
        enabled: true,
        createdAt: now,
        updatedAt: now,
      });
      expect(corruptKey.hasApiKey).toBe(false);
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
    }

    // 4. Markdown & HTML export include aiRisks, filtered run scope, and evaluation epoch
    const packet = {
      exportedAt: now.toISOString(),
      session: {
        id: "s-exp",
        status: "REVIEWED",
        evaluationEpoch: 2,
        candidateName: "Ada",
        candidateEmail: "ada@example.com",
        interviewer: { id: "u1", name: "Staff", email: "s@b.com" },
        codingModel: { id: "m1", name: "Mock", provider: "MOCK", modelId: "mock" },
        evaluatorModel: { id: "m1", name: "Mock", provider: "MOCK", modelId: "mock" },
        startedAt: now.toISOString(),
        submittedAt: now.toISOString(),
        aiTurnsUsed: 1,
        aiTokensUsed: 50,
        estimatedCodingCostUsd: 0,
      },
      problem: {
        title: "Demo",
        language: "python" as const,
        difficulty: "MEDIUM" as const,
        version: 1,
      },
      revealedPhaseIds: [],
      rubric: [],
      evaluation: {
        status: "COMPLETED",
        aiWeightedScore: 50,
        finalWeightedScore: null,
        humanAiDelta: null,
        decision: null,
        decisionRationale: null,
        decidedBy: null,
        decidedAt: null,
        aiSummary: "Summary",
        aiStrengths: ["Good"],
        aiRisks: ["Integrity tripwire: candidate file \"app.py\" contains os._exit"],
        openQuestionsForDebrief: [],
        interviewerSummary: null,
        metrics: null,
        aiDimensions: [],
        interviewerOverrides: [],
      },
      interviewerNotes: [],
      runs: [
        {
          id: "r1",
          seq: 7,
          evaluationEpoch: 0,
          kind: "VISIBLE",
          status: "PASSED",
          sandboxMode: "LOCAL_FALLBACK",
          passedCount: 1,
          totalCount: 1,
          durationMs: 10,
          testNameFilter: "test_only_one",
          createdAt: now.toISOString(),
        },
        {
          id: "r2",
          seq: 9,
          evaluationEpoch: 2,
          kind: "HIDDEN_EVAL",
          status: "PASSED",
          sandboxMode: "LOCAL_FALLBACK",
          passedCount: 4,
          totalCount: 4,
          durationMs: 25,
          testNameFilter: null,
          createdAt: now.toISOString(),
        },
      ],
      aiTranscript: [],
      finalFiles: [{ path: "app.py", content: "pass\n" }],
      snapshotCount: 1,
      timelineCount: 1,
    };
    const md = formatPacketAsMarkdown(packet);
    const html = formatPacketAsHtml(packet, {
      appName: "AI Interview Studio",
      tagline: "Tech",
      logoUrl: null,
      primaryColor: "#4f46e5",
      accentColor: "#059669",
      surfaceColor: "#f8fafc",
      ideSurfaceColor: "#0f172a",
    });
    expect(md).toContain("Integrity tripwire");
    expect(md).toContain("test_only_one");
    expect(md).toContain("epoch #2");
    expect(html).toContain("Integrity tripwire");
    expect(html).toContain("test_only_one");
    expect(html).toContain("epoch #2");
  });
});
