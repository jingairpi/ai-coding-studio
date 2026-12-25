import { describe, expect, it } from "vitest";
import { RubricSchema } from "@ais/shared";
import {
  buildCodingPrompt,
  decryptSecret,
  encryptSecret,
  evaluateInterviewWithRubric,
  redactDiagnosticSecrets,
  runCodingAssistant,
  verifyEvidenceRefs,
  type RuntimeModelConfig,
} from "../src/index.ts";

const mockModel: RuntimeModelConfig = {
  id: "mock-1",
  name: "Mock Studio",
  provider: "MOCK",
  modelId: "mock-coder-v1",
  temperature: 0.2,
  maxOutputTokens: 2048,
  inputCostPer1k: 0.001,
  outputCostPer1k: 0.002,
};

describe("packages/ai — crypto, zero-leakage prompt, and grounded evaluation", () => {
  it("encrypts and decrypts secrets using AES-256-GCM", () => {
    const plain = "sk-live-super-secret-api-key-987654";
    const cipher = encryptSecret(plain);
    expect(cipher).not.toContain(plain);
    expect(decryptSecret(cipher)).toBe(plain);
  });

  it("constructs coding prompt with active file context and zero hidden-test leakage", () => {
    const built = buildCodingPrompt({
      problemTitle: "Sliding Window Rate Limiter",
      problemDescriptionMd: "Implement allow() and remaining().",
      language: "python",
      systemPrompt: "Be helpful.",
      activeFile: { path: "rate_limiter.py", content: "class RateLimiter: pass" },
      lastVisibleTestOutput: "[FAIL] test_boundary",
      history: [],
      userMessage: "Why does boundary fail?",
    });

    const fullText = built.system + "\n" + built.messages.map((m) => m.content).join("\n");
    expect(fullText).toContain("rate_limiter.py");
    expect(fullText).toContain("[FAIL] test_boundary");
    expect(fullText).not.toContain("hiddenTests");
  });

  it("runs Mock coding assistant with realistic code block and token accounting", async () => {
    const res = await runCodingAssistant(mockModel, {
      problemTitle: "GPU Node Health & Remediation Controller",
      problemDescriptionMd: "Fix INC-401 XID 31 policy classification",
      language: "python",
      systemPrompt: "Be helpful.",
      activeFile: { path: "policy.py", content: "FATAL_XID_CODES = {31, 48, 79, 95}\n" },
      history: [],
      userMessage: "Why did XID 31 cordon healthy H100 nodes?",
    });

    expect(res.content).toContain("```python");
    expect(res.content).toContain("USER_FAULT_XID_CODES = {31}");
    expect(res.inputTokens).toBeGreaterThan(0);
    expect(res.outputTokens).toBeGreaterThan(0);
    expect(res.estimatedCostUsd).toBeGreaterThan(0);
  });

  it("evaluates interview artifacts against rubric with grounded evidence citations", async () => {
    const rubric = RubricSchema.parse([
      {
        key: "correctness",
        name: "Correctness",
        description: "Passes tests",
        weight: 50,
        anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
      },
      {
        key: "ai_collaboration",
        name: "AI Collaboration",
        description: "Prompting & review",
        weight: 30,
        anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
      },
      {
        key: "code_quality",
        name: "Code Quality",
        description: "Clean code",
        weight: 20,
        anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
      },
    ]);

    const evalRes = await evaluateInterviewWithRubric(mockModel, {
      problemTitle: "Sliding Window Rate Limiter",
      problemDescriptionMd: "Implement rate limiter",
      rubric,
      metrics: {
        visiblePassed: 4,
        visibleTotal: 4,
        visiblePassRate: 1,
        hiddenPassed: 5,
        hiddenTotal: 5,
        hiddenPassRate: 1,
        sandboxUnavailable: false,
        totalRuns: 3,
        timeSpentSec: 900,
        filesModified: 1,
        linesAdded: 35,
        linesRemoved: 10,
        aiTurnsUsed: 2,
        aiTokensUsed: 1200,
        estimatedCodingCostUsd: 0.003,
        aiApplyCount: 1,
        hunksKept: 2,
        hunksUndone: 0,
        planModeTurns: 1,
        postApplyEditCount: 2,
        largePasteCount: 0,
        tabBlurCount: 0,
      },
      unifiedDiff: "--- a/rate_limiter.py\n+++ b/rate_limiter.py\n+1: fixed",
      finalFilePaths: ["rate_limiter.py"],
      chatTranscript: [
        { id: "msg_1", role: "USER", content: "Check boundary bug", appliedCount: 0 },
      ],
      runs: [
        { id: "run_v1", kind: "VISIBLE", status: "PASSED", passedCount: 4, totalCount: 4 },
        { id: "run_h1", kind: "HIDDEN_EVAL", status: "PASSED", passedCount: 5, totalCount: 5 },
      ],
    });

    expect(evalRes.aiWeightedScore).toBe(100);
    expect(evalRes.output.dimensions).toHaveLength(3);
    expect(evalRes.output.dimensions[0].evidenceRefs).toContain("run:run_h1");
    expect(evalRes.output.dimensions[1].evidenceRefs).toContain("chat:msg_1");
  });

  it("strips hallucinated evidence references, checks snapshot line bounds, and redacts secrets", () => {
    const check = verifyEvidenceRefs(
      [
        "run:run_real",
        "run:run_fake",
        "chat:chat_real",
        "chat:chat_fake",
        "file:policy.py:L2",
        "file:policy.py:L999",
        "file:secret_hidden.py:L1",
        "metric:aiTurnsUsed",
      ],
      {
        runs: [{ id: "run_real", kind: "VISIBLE", status: "PASSED", passedCount: 1, totalCount: 1 }],
        chatTranscript: [{ id: "chat_real", role: "USER", content: "hi", appliedCount: 0 }],
        finalFilePaths: ["policy.py"],
        snapshotFiles: [{ path: "policy.py", content: "line1\nline2\nline3" }],
      }
    );
    expect(check.insufficientEvidence).toBe(false);
    expect(check.verified).toEqual([
      "run:run_real",
      "chat:chat_real",
      "file:policy.py:L2",
      "metric:aiTurnsUsed",
    ]);

    // When only hallucinated or bare metric refs exist (no concrete run/chat/file citation),
    // report insufficientEvidence=true instead of fabricating a grounded score.
    const emptyCheck = verifyEvidenceRefs(
      ["run:nonexistent", "file:policy.py:L500", "metric:visiblePassRate"],
      {
        runs: [],
        chatTranscript: [],
        finalFilePaths: ["policy.py"],
        snapshotFiles: [{ path: "policy.py", content: "line1\nline2" }],
      }
    );
    expect(emptyCheck.verified).toEqual([]);
    expect(emptyCheck.insufficientEvidence).toBe(true);

    const redacted = redactDiagnosticSecrets(
      "401 Unauthorized for Authorization: Bearer eyJhbGciOiJIUzI1NiJ9 with key sk-proj-secret123456789 at https://api.example.com?api_key=abc999"
    );
    expect(redacted).not.toContain("sk-proj-secret123456789");
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(redacted).not.toContain("abc999");
    expect(redacted).toContain("[REDACTED_KEY]");
    expect(redacted).toContain("[REDACTED]");
  });
});
