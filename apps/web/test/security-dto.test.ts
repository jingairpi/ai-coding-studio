import { describe, expect, it } from "vitest";
import { serializeModelProfile, toCandidateSessionDTO } from "../src/lib/session-service.ts";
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
        status: "ACTIVE",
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
        preEndStatus: null,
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
});
