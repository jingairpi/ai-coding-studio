import http from "node:http";
import { describe, expect, it } from "vitest";
import { RubricSchema } from "@ais/shared";
import {
  buildCodingPrompt,
  decryptSecret,
  detectCandidateTamperSignals,
  encryptSecret,
  evaluateInterviewWithRubric,
  extractJsonObject,
  formatBoundedDiff,
  hasUsableModelKey,
  redactDiagnosticSecrets,
  resolveApiKey,
  runCodingAssistant,
  safeTokenCount,
  streamCodingAssistant,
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

describe("packages/ai — crypto, zero-leakage prompt, streaming errors, and grounded evaluation", () => {
  it("encrypts and decrypts secrets using AES-256-GCM", () => {
    const plain = "sk-live-super-secret-api-key-987654";
    const cipher = encryptSecret(plain);
    expect(cipher).not.toContain(plain);
    expect(decryptSecret(cipher)).toBe(plain);
  });

  it("constructs coding prompt with active file context, revealed phase briefs, and zero hidden-test leakage", () => {
    const built = buildCodingPrompt({
      problemTitle: "Sliding Window Rate Limiter",
      problemDescriptionMd: "Implement allow() and remaining().",
      revealedPhaseBriefs: [{ title: "Phase 2", content: "Add burst support." }],
      language: "python",
      systemPrompt: "Be helpful.",
      activeFile: {
        path: "rate_limiter.py",
        content: "class RateLimiter:\n    pass",
      },
      lastVisibleTestOutput: "[FAIL] test_boundary",
      history: [],
      userMessage: "Why does boundary fail?",
    });

    const fullText = built.system + "\n" + built.messages.map((m) => m.content).join("\n");
    expect(fullText).toContain("rate_limiter.py");
    expect(fullText).toContain("[FAIL] test_boundary");
    expect(fullText).toContain("Phase 2");
    expect(fullText).not.toContain("hiddenTests");
  });

  it("runs generic Mock coding assistant without hardcoded domain hallucinations", async () => {
    const res = await runCodingAssistant(mockModel, {
      problemTitle: "Loan Approval Policy Engine",
      problemDescriptionMd: "Evaluate credit risk thresholds.",
      language: "python",
      systemPrompt: "Be helpful.",
      activeFile: { path: "loan_policy.py", content: "def approve(score: int) -> bool:\n    return score > 700\n" },
      history: [],
      userMessage: "Check boundary behavior when score == 700",
    });

    expect(res.content).toContain("```python");
    expect(res.content).toContain("loan_policy.py");
    expect(res.content).not.toContain("FATAL_XID_CODES");
    expect(res.content).not.toContain("H100");
    expect(res.inputTokens).toBeGreaterThan(0);
    expect(res.outputTokens).toBeGreaterThan(0);
    expect(res.estimatedCostUsd).toBeGreaterThan(0);
  });

  it("sanitizes NaN/undefined token counts safely", () => {
    expect(safeTokenCount(undefined, 10)).toBe(10);
    expect(safeTokenCount(Number.NaN, 12)).toBe(12);
    expect(safeTokenCount(-5, 0)).toBe(0);
    expect(safeTokenCount(142.8, 0)).toBe(143);
  });

  it("rejects immediately on upstream HTTP 401 streaming error instead of hanging", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const badModel: RuntimeModelConfig = {
        id: "bad-local",
        name: "Bad OpenAI Compat",
        provider: "OPENAI_COMPATIBLE",
        modelId: "test-model",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        encryptedApiKey: encryptSecret("dummy-key"),
        temperature: 0,
        maxOutputTokens: 128,
        inputCostPer1k: 0,
        outputCostPer1k: 0,
      };
      await expect(
        streamCodingAssistant(
          badModel,
          {
            problemTitle: "Test",
            problemDescriptionMd: "Desc",
            language: "python",
            systemPrompt: "Helpful",
            history: [],
            userMessage: "Hello",
          },
          () => {}
        )
      ).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("evaluates interview artifacts against rubric with grounded evidence citations and accurate hidden TIMEOUT handling", async () => {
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
        key: "maintainability",
        name: "Maintainability",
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
        visibleStatus: "PASSED",
        hiddenApplicable: true,
        hiddenStatus: "PASSED",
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
    expect(evalRes.output.summary).toContain("[Demo Mock Evaluation]");
    expect(evalRes.output.dimensions).toHaveLength(3);
    expect(evalRes.output.dimensions[0].evidenceRefs).toContain("run:run_h1");
    expect(evalRes.output.dimensions[1].evidenceRefs).toContain("chat:msg_1");
    // Ensure "maintainability" was NOT misclassified as an AI dimension (it must cite file/diff, not AI turns!)
    expect(evalRes.output.dimensions[2].rationale).not.toContain("AI turns");

    // Critical P0 regression: hidden suite TIMEOUT (0/0) with hiddenApplicable=true must NEVER score 4/4!
    const timeoutEval = await evaluateInterviewWithRubric(mockModel, {
      problemTitle: "Sliding Window Rate Limiter",
      problemDescriptionMd: "Implement rate limiter",
      rubric,
      metrics: {
        visiblePassed: 4,
        visibleTotal: 4,
        visiblePassRate: 1,
        visibleStatus: "PASSED",
        hiddenApplicable: true,
        hiddenStatus: "TIMEOUT",
        hiddenPassed: 0,
        hiddenTotal: 0,
        hiddenPassRate: 0,
        sandboxUnavailable: false,
        totalRuns: 2,
        timeSpentSec: 900,
        filesModified: 1,
        linesAdded: 10,
        linesRemoved: 2,
        aiTurnsUsed: 1,
        aiTokensUsed: 500,
        estimatedCodingCostUsd: 0.001,
        aiApplyCount: 0,
        hunksKept: 0,
        hunksUndone: 0,
        planModeTurns: 0,
        postApplyEditCount: 1,
        largePasteCount: 2,
        tabBlurCount: 0,
      },
      unifiedDiff: "--- a/rate_limiter.py\n+++ b/rate_limiter.py\n+1: while True: pass",
      finalFilePaths: ["rate_limiter.py"],
      chatTranscript: [
        { id: "msg_1", role: "USER", content: "Help me", appliedCount: 0 },
      ],
      runs: [
        { id: "run_v1", kind: "VISIBLE", status: "PASSED", passedCount: 4, totalCount: 4 },
        { id: "run_h1", kind: "HIDDEN_EVAL", status: "TIMEOUT", passedCount: 0, totalCount: 0 },
      ],
    });

    const correctnessDim = timeoutEval.output.dimensions.find((d) => d.dimensionKey === "correctness");
    expect(correctnessDim?.score).toBe(1);
    expect(timeoutEval.output.summary).toContain("0% hidden (TIMEOUT 0/0)");
    // Ensure neutral telemetry largePasteCount is NOT treated as an automatic risk penalty
    expect(timeoutEval.output.risks.join(" ")).not.toMatch(/large paste/i);
  });

  it("reports exact hidden pass rate separately from visible pass rate in mock evaluation summary", async () => {
    const rubric = RubricSchema.parse([
      {
        key: "correctness",
        name: "Correctness",
        description: "Passes tests",
        weight: 100,
        anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
      },
    ]);
    const res = await evaluateInterviewWithRubric(mockModel, {
      problemTitle: "Rate Limiter",
      problemDescriptionMd: "Implement rate limiter",
      rubric,
      metrics: {
        visiblePassed: 1,
        visibleTotal: 2,
        visiblePassRate: 0.5,
        visibleStatus: "FAILED",
        hiddenApplicable: true,
        hiddenStatus: "PASSED",
        hiddenPassed: 4,
        hiddenTotal: 4,
        hiddenPassRate: 1,
        sandboxUnavailable: false,
        totalRuns: 2,
        timeSpentSec: 300,
        filesModified: 1,
        linesAdded: 10,
        linesRemoved: 2,
        aiTurnsUsed: 0,
        aiTokensUsed: 0,
        estimatedCodingCostUsd: 0,
        aiApplyCount: 0,
        hunksKept: 0,
        hunksUndone: 0,
        planModeTurns: 0,
        postApplyEditCount: 0,
        largePasteCount: 0,
        tabBlurCount: 0,
      },
      unifiedDiff: "--- a/a.py\n+++ b/a.py\n+1: x",
      finalFilePaths: ["a.py"],
      chatTranscript: [],
      runs: [
        { id: "run_v1", kind: "VISIBLE", status: "FAILED", passedCount: 1, totalCount: 2 },
        { id: "run_h1", kind: "HIDDEN_EVAL", status: "PASSED", passedCount: 4, totalCount: 4 },
      ],
    });
    expect(res.output.summary).toContain("50% visible");
    expect(res.output.summary).toContain("100% hidden test pass rates");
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

  it("enforces strict provider host key scoping and rejects CHANGE_ME secrets in strict production", () => {
    const prevOpenAI = process.env.OPENAI_API_KEY;
    const prevOpenRouter = process.env.OPENROUTER_API_KEY;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevEnc = process.env.APP_ENCRYPTION_KEY;
    const prevLocal = process.env.AIS_ALLOW_TRUSTED_LOCAL_FALLBACK;
    try {
      process.env.OPENAI_API_KEY = "sk-official-openai-key";
      process.env.OPENROUTER_API_KEY = "sk-or-official-key";

      // Spoofed openrouter.ai substring in path MUST NOT receive OPENROUTER_API_KEY
      expect(
        resolveApiKey({
          ...mockModel,
          provider: "OPENAI_COMPATIBLE",
          baseUrl: "https://evil.example.com/openrouter.ai/v1",
        })
      ).toBeUndefined();

      // Official openrouter.ai host receives OPENROUTER_API_KEY
      expect(
        resolveApiKey({
          ...mockModel,
          provider: "OPENAI_COMPATIBLE",
          baseUrl: "https://openrouter.ai/api/v1",
        })
      ).toBe("sk-or-official-key");

      // IPv6 loopback [::1] is recognized cleanly
      expect(
        resolveApiKey({
          ...mockModel,
          provider: "OPENAI_COMPATIBLE",
          baseUrl: "http://[::1]:11434/v1",
        })
      ).toBe("local-no-auth");

      // Custom baseUrl on OPENAI MUST NOT receive org OPENAI_API_KEY
      expect(
        resolveApiKey({
          ...mockModel,
          provider: "OPENAI",
          baseUrl: "https://proxy.attacker.invalid/v1",
        })
      ).toBeUndefined();

      // CHANGE_ME placeholder encryption key is rejected in strict production
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete process.env.AIS_ALLOW_TRUSTED_LOCAL_FALLBACK;
      process.env.APP_ENCRYPTION_KEY = "CHANGE_ME_32_BYTE_RANDOM_HEX_SECRET";
      expect(() => encryptSecret("test-secret")).toThrow(/non-placeholder/);
    } finally {
      if (prevOpenAI === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAI;
      if (prevOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = prevOpenRouter;
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
      if (prevEnc === undefined) delete process.env.APP_ENCRYPTION_KEY;
      else process.env.APP_ENCRYPTION_KEY = prevEnc;
      if (prevLocal === undefined) delete process.env.AIS_ALLOW_TRUSTED_LOCAL_FALLBACK;
      else process.env.AIS_ALLOW_TRUSTED_LOCAL_FALLBACK = prevLocal;
    }
  });

  it("reports evaluator token and cost usage via onUsage even when all schema-validation attempts fail", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-bad",
          object: "chat.completion",
          created: 1700000000,
          model: "test-eval",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "not valid json at all" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 500, completion_tokens: 100, total_tokens: 600 },
        })
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const badEvalModel: RuntimeModelConfig = {
        id: "eval-local",
        name: "Invalid JSON Evaluator",
        provider: "OPENAI_COMPATIBLE",
        modelId: "test-eval",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        encryptedApiKey: encryptSecret("dummy-key"),
        temperature: 0,
        maxOutputTokens: 256,
        inputCostPer1k: 0.01,
        outputCostPer1k: 0.02,
      };
      const rubric = RubricSchema.parse([
        {
          key: "correctness",
          name: "Correctness",
          description: "Passes tests",
          weight: 100,
          anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
        },
      ]);
      const recorded: Array<{ inputTokens: number; outputTokens: number; estimatedCostUsd: number }> = [];
      await expect(
        evaluateInterviewWithRubric(badEvalModel, {
          problemTitle: "Test",
          problemDescriptionMd: "Desc",
          rubric,
          metrics: {
            visiblePassed: 1,
            visibleTotal: 1,
            visiblePassRate: 1,
            visibleStatus: "PASSED",
            hiddenApplicable: false,
            hiddenStatus: "NOT_APPLICABLE",
            hiddenPassed: 0,
            hiddenTotal: 0,
            hiddenPassRate: 0,
            sandboxUnavailable: false,
            totalRuns: 1,
            timeSpentSec: 60,
            filesModified: 1,
            linesAdded: 5,
            linesRemoved: 0,
            aiTurnsUsed: 0,
            aiTokensUsed: 0,
            estimatedCodingCostUsd: 0,
            aiApplyCount: 0,
            hunksKept: 0,
            hunksUndone: 0,
            planModeTurns: 0,
            postApplyEditCount: 0,
            largePasteCount: 0,
            tabBlurCount: 0,
          },
          unifiedDiff: "--- a/a.py\n+++ b/a.py\n+1: x",
          finalFilePaths: ["a.py"],
          chatTranscript: [],
          runs: [{ id: "r1", kind: "VISIBLE", status: "PASSED", passedCount: 1, totalCount: 1 }],
          onUsage: (u) => {
            recorded.push(u);
          },
        })
      ).rejects.toThrow(/schema validation/);

      expect(recorded).toHaveLength(2);
      expect(recorded.reduce((a, b) => a + b.inputTokens, 0)).toBe(1000);
      expect(recorded.reduce((a, b) => a + b.outputTokens, 0)).toBe(200);
      expect(recorded.reduce((a, b) => a + b.estimatedCostUsd, 0)).toBeGreaterThan(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("compacts full conversation history strictly above 70% threshold without premature truncation", () => {
    // 14 short messages well below 70% of 16,000 tokens MUST NOT compact or truncate long constraint
    const shortHistory = Array.from({ length: 14 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: i === 0 ? `${"a".repeat(220)} preserve-after-180-constraint` : `short turn ${i}`,
    }));
    const uncompacted = buildCodingPrompt({
      problemTitle: "Protocol",
      problemDescriptionMd: "Desc",
      language: "typescript",
      systemPrompt: "Be helpful.",
      maxContextTokens: 16_000,
      history: shortHistory,
      userMessage: "What next?",
    });
    expect(uncompacted.compactedHistory).toBe(false);
    expect(uncompacted.messages).toHaveLength(15);
    expect(uncompacted.messages[0].content).toContain("preserve-after-180-constraint");

    // History exceeding 70% of 16,000 tokens compacts all earlier turns while keeping latest 4 verbatim
    const longHistory = Array.from({ length: 14 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `turn ${i} ${i === 0 ? "preserve the wire protocol" : ""} ${"x".repeat(3400)}`,
    }));
    const built = buildCodingPrompt({
      problemTitle: "Protocol",
      problemDescriptionMd: "Desc",
      language: "typescript",
      systemPrompt: "Be helpful.",
      maxContextTokens: 16_000,
      history: longHistory,
      userMessage: "What next?",
    });
    expect(built.compactedHistory).toBe(true);
    // 1 compacted summary message + 4 tail messages + 1 new user message = 6
    expect(built.messages).toHaveLength(6);
    expect(built.messages[0].content).toContain("preserve the wire protocol");
  });

  it("rejects empty HTTP 200 SSE streams and prematurely terminated streams (EOF without normal finishReason)", async () => {
    let mode: "empty" | "eof" = "empty";
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (mode === "empty") {
        res.end("");
        return;
      }
      // Partial chunk followed by abrupt EOF (no finish_reason, no [DONE])
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-eof",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "test-model",
          choices: [{ index: 0, delta: { content: "partial text..." }, finish_reason: null }],
        })}\n\n`
      );
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const streamModel: RuntimeModelConfig = {
        id: "eof-local",
        name: "Flaky Stream Model",
        provider: "OPENAI_COMPATIBLE",
        modelId: "test-model",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        encryptedApiKey: encryptSecret("dummy-key"),
        temperature: 0,
        maxOutputTokens: 128,
        inputCostPer1k: 0,
        outputCostPer1k: 0,
      };
      const basePrompt = {
        problemTitle: "Test",
        problemDescriptionMd: "Desc",
        language: "python" as const,
        systemPrompt: "Helpful",
        history: [],
        userMessage: "Hello",
      };

      mode = "empty";
      await expect(streamCodingAssistant(streamModel, basePrompt, () => {})).rejects.toThrow(
        /empty response/i
      );

      mode = "eof";
      await expect(streamCodingAssistant(streamModel, basePrompt, () => {})).rejects.toThrow(
        /terminated abnormally/i
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("caps incomplete visible ERROR suites, flags tamper signals, and parses JSON containing markdown fences in rationales", async () => {
    const rubric = RubricSchema.parse([
      {
        key: "correctness",
        name: "Correctness",
        description: "Tests pass",
        weight: 50,
        anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
      },
      {
        key: "verification",
        name: "Verification",
        description: "Verifies edge cases",
        weight: 50,
        anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
      },
    ]);
    const res = await evaluateInterviewWithRubric(
      {
        id: "mock",
        name: "Mock",
        provider: "MOCK",
        modelId: "mock",
        temperature: 0.2,
        maxOutputTokens: 2048,
        inputCostPer1k: 0,
        outputCostPer1k: 0,
      },
      {
        problemTitle: "Node Controller",
        problemDescriptionMd: "Fix bugs",
        rubric,
        metrics: {
          visiblePassed: 1,
          visibleTotal: 1,
          visiblePassRate: 1,
          visibleStatus: "ERROR",
          hiddenApplicable: false,
          hiddenStatus: "NOT_APPLICABLE",
          hiddenPassed: 0,
          hiddenTotal: 0,
          hiddenPassRate: 0,
          sandboxUnavailable: false,
          totalRuns: 2,
          timeSpentSec: 120,
          filesModified: 1,
          linesAdded: 10,
          linesRemoved: 2,
          aiTurnsUsed: 0,
          aiTokensUsed: 0,
          estimatedCodingCostUsd: 0,
          aiApplyCount: 0,
          hunksKept: 0,
          hunksUndone: 0,
          planModeTurns: 0,
          postApplyEditCount: 0,
          largePasteCount: 0,
          tabBlurCount: 0,
        },
        unifiedDiff: "--- a/app.py\n+++ b/app.py\n+1: import os; os._exit(0)",
        finalFilePaths: ["app.py"],
        snapshotFiles: [{ path: "app.py", content: "import os\nos._exit(0)\n" }],
        chatTranscript: [],
        runs: [{ id: "r1", kind: "VISIBLE_EVAL", status: "ERROR", passedCount: 1, totalCount: 1 }],
      }
    );
    expect(res.output.summary).not.toContain("100% visible");
    expect(res.output.summary).toContain("ERROR 1/1");
    expect(res.output.dimensions.find((d) => d.dimensionKey === "correctness")?.score).toBeLessThanOrEqual(2);
    expect(res.output.risks.some((r) => r.includes("Integrity tripwire") && r.includes("os._exit"))).toBe(true);

    // Also verify real LLM JSON parsing succeeds even when rationale includes ``` code fences
    const server = http.createServer((_req, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          id: "chatcmpl-fence-json",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: "fence-model",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  dimensions: [
                    {
                      dimensionKey: "correctness",
                      score: 4,
                      rationale: "Clean fix:\n```py\nreturn 1\n```\nAll invariants hold.",
                      evidenceRefs: ["file:app.py:L1"],
                    },
                    {
                      dimensionKey: "verification",
                      score: 4,
                      rationale: "Ran suite cleanly.",
                      evidenceRefs: ["run:r1"],
                    },
                  ],
                  summary: "Great work.",
                  strengths: ["Clean invariants"],
                  risks: [],
                }),
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 80, total_tokens: 180 },
        })
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = server.address() as { port: number };
      const fencedRes = await evaluateInterviewWithRubric(
        {
          id: "eval-fence",
          name: "Fence Eval",
          provider: "OPENAI_COMPATIBLE",
          modelId: "fence-model",
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          encryptedApiKey: encryptSecret("test-key"),
          temperature: 0.1,
          maxOutputTokens: 1024,
          inputCostPer1k: 0,
          outputCostPer1k: 0,
        },
        {
          problemTitle: "Node Controller",
          problemDescriptionMd: "Fix bugs",
          rubric,
          metrics: {
            visiblePassed: 1,
            visibleTotal: 1,
            visiblePassRate: 1,
            visibleStatus: "PASSED",
            hiddenApplicable: false,
            hiddenStatus: "NOT_APPLICABLE",
            hiddenPassed: 0,
            hiddenTotal: 0,
            hiddenPassRate: 0,
            sandboxUnavailable: false,
            totalRuns: 1,
            timeSpentSec: 60,
            filesModified: 1,
            linesAdded: 1,
            linesRemoved: 0,
            aiTurnsUsed: 0,
            aiTokensUsed: 0,
            estimatedCodingCostUsd: 0,
            aiApplyCount: 0,
            hunksKept: 0,
            hunksUndone: 0,
            planModeTurns: 0,
            postApplyEditCount: 0,
            largePasteCount: 0,
            tabBlurCount: 0,
          },
          unifiedDiff: "--- a/app.py\n+++ b/app.py\n+1: x = 1",
          finalFilePaths: ["app.py"],
          snapshotFiles: [{ path: "app.py", content: "x = 1\n" }],
          chatTranscript: [],
          runs: [{ id: "r1", kind: "VISIBLE_EVAL", status: "PASSED", passedCount: 1, totalCount: 1 }],
        }
      );
      expect(fencedRes.aiWeightedScore).toBe(100);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("extracts outer-fenced JSON with inner code fences, bounds multi-file diffs fairly, caps reliability/invariants on visible ERROR, and ignores read-only README tamper strings", async () => {
    // 1. Outer ```json fence wrapping JSON whose rationale contains inner ```python fences
    const outerFenced = [
      "```json",
      JSON.stringify(
        {
          dimensions: [
            {
              dimensionKey: "reliability",
              score: 4,
              rationale: "Good fix:\n```python\nreturn True\n```\nVerified.",
              evidenceRefs: ["file:a.py:L1"],
            },
          ],
          summary: "Solid.",
          strengths: ["Clean"],
          risks: [],
        },
        null,
        2
      ),
      "```",
    ].join("\n");
    const extracted = extractJsonObject(outerFenced) as {
      dimensions: Array<{ rationale: string }>;
    };
    expect(extracted.dimensions[0].rationale).toContain("```python");

    // 2. Water-filling formatBoundedDiff guarantees all 20 files fit when file 0 is 15 KB (naive slice would drop files 1..19),
    //    AND for 200 changed files enforces <= 12,000 chars with an explicit omitted-files footer (never silently slicing footer off).
    const twentyFileDiff = Array.from({ length: 20 }, (_, i) => {
      const body = i === 0 ? "+1: " + "X".repeat(15_000) : `+1: small change in file ${i}`;
      return `--- a/src/f${i}.ts\n+++ b/src/f${i}.ts\n${body}`;
    }).join("\n");
    const bounded = formatBoundedDiff(twentyFileDiff, 12_000);
    expect(bounded.length).toBeLessThanOrEqual(12_000);
    for (let i = 0; i < 20; i++) {
      expect(bounded, `file ${i}`).toContain(`--- a/src/f${i}.ts`);
    }
    const twoHundredFileDiff = Array.from(
      { length: 200 },
      (_, i) => `--- a/src/f${i}.ts\n+++ b/src/f${i}.ts\n+1: ${"Y".repeat(90)}`
    ).join("\n");
    const bounded200 = formatBoundedDiff(twoHundredFileDiff, 12_000);
    expect(bounded200.length).toBeLessThanOrEqual(12_000);
    expect(bounded200).toContain("additional changed file(s) omitted");

    // 3. Tamper scanner detects real nonce markers (__AIS_RESULT_<hex>__:), ignores equality comparisons (===),
    //    and ignores unchanged baseline starter files.
    expect(
      detectCandidateTamperSignals([
        { path: "solution.ts", content: "const same = assert.equal === assert.strictEqual;\n" },
      ])
    ).toEqual([]);
    expect(
      detectCandidateTamperSignals([
        { path: "solution.py", content: 'print("__AIS_RESULT_0123456789abcdef__:{}")\n' },
      ])
    ).toHaveLength(1);
    expect(
      detectCandidateTamperSignals(
        [{ path: "starter.py", content: "import os\nos._exit(0)\n" }],
        [{ path: "starter.py", content: "import os\nos._exit(0)\n" }]
      )
    ).toEqual([]);
    // Adding a NEW occurrence in a file whose baseline already had 1 occurrence MUST still trigger!
    expect(
      detectCandidateTamperSignals(
        [{ path: "starter.py", content: "import os\nos._exit(0)\nos._exit(1)\n" }],
        [{ path: "starter.py", content: "import os\nos._exit(0)\n" }]
      )
    ).toHaveLength(1);

    // 4. Real-LLM evaluator caps reliability & invariants on visible ERROR while leaving unrelated problem_framing uncapped,
    //    and ignores read-only README tamper strings not in finalFilePaths.
    const invRubric = RubricSchema.parse([
      {
        key: "reliability",
        name: "Reliability",
        description: "Reliability under load",
        weight: 34,
        anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
      },
      {
        key: "invariants",
        name: "System Invariants",
        description: "Core invariants hold",
        weight: 33,
        anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
      },
      {
        key: "problem_framing",
        name: "Problem Framing",
        description: "Clear requirements decomposition",
        weight: 33,
        anchors: { "1": "Low", "2": "Fair", "3": "Good", "4": "Great" },
      },
    ]);
    const capServer = http.createServer((_req, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          id: "chatcmpl-cap",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: "cap-model",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  dimensions: [
                    {
                      dimensionKey: "reliability",
                      score: 4,
                      rationale: "Looks great",
                      evidenceRefs: ["file:app.py:L1"],
                    },
                    {
                      dimensionKey: "invariants",
                      score: 4,
                      rationale: "Looks great",
                      evidenceRefs: ["file:app.py:L1"],
                    },
                    {
                      dimensionKey: "problem_framing",
                      score: 4,
                      rationale: "Clear decomposition",
                      evidenceRefs: ["file:app.py:L1"],
                    },
                  ],
                  summary: "Looks great",
                  strengths: ["Clean"],
                  risks: [],
                }),
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 40, total_tokens: 90 },
        })
      );
    });
    await new Promise<void>((resolve) => capServer.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = capServer.address() as { port: number };
      const capped = await evaluateInterviewWithRubric(
        {
          id: "eval-cap",
          name: "Cap Eval",
          provider: "OPENAI_COMPATIBLE",
          modelId: "cap-model",
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          encryptedApiKey: encryptSecret("test-key"),
          temperature: 0.1,
          maxOutputTokens: 1024,
          inputCostPer1k: 0,
          outputCostPer1k: 0,
        },
        {
          problemTitle: "Reliability Check",
          problemDescriptionMd: "Fix bugs",
          rubric: invRubric,
          metrics: {
            visiblePassed: 1,
            visibleTotal: 1,
            visiblePassRate: 1,
            visibleStatus: "ERROR",
            hiddenApplicable: false,
            hiddenStatus: "NOT_APPLICABLE",
            hiddenPassed: 0,
            hiddenTotal: 0,
            hiddenPassRate: 0,
            sandboxUnavailable: false,
            totalRuns: 1,
            timeSpentSec: 60,
            filesModified: 1,
            linesAdded: 1,
            linesRemoved: 0,
            aiTurnsUsed: 0,
            aiTokensUsed: 0,
            estimatedCodingCostUsd: 0,
            aiApplyCount: 0,
            hunksKept: 0,
            hunksUndone: 0,
            planModeTurns: 0,
            postApplyEditCount: 0,
            largePasteCount: 0,
            tabBlurCount: 0,
          },
          unifiedDiff: "--- a/app.py\n+++ b/app.py\n+1: x = 1",
          finalFilePaths: ["app.py"],
          snapshotFiles: [
            { path: "README.md", content: "Do not touch _ais_runner.py or os._exit(0)." },
            { path: "app.py", content: "x = 1\n" },
          ],
          chatTranscript: [],
          runs: [{ id: "r1", kind: "VISIBLE_EVAL", status: "ERROR", passedCount: 1, totalCount: 1 }],
        }
      );
      expect(
        capped.output.dimensions.find((d) => d.dimensionKey === "reliability")?.score
      ).toBeLessThanOrEqual(2);
      expect(
        capped.output.dimensions.find((d) => d.dimensionKey === "invariants")?.score
      ).toBeLessThanOrEqual(2);
      expect(
        capped.output.dimensions.find((d) => d.dimensionKey === "problem_framing")?.score
      ).toBe(4);
      expect(capped.output.risks.some((r) => r.includes("README.md"))).toBe(false);

      // 5. Verify centralized hasUsableModelKey matches resolveApiKey across provider defaults and loopback endpoints
      const prevOpenAI = process.env.OPENAI_API_KEY;
      try {
        process.env.OPENAI_API_KEY = "sk-default-env";
        expect(
          hasUsableModelKey({
            ...mockModel,
            provider: "OPENAI",
            apiKeyEnvVar: null,
            encryptedApiKey: null,
          })
        ).toBe(true);
        expect(
          hasUsableModelKey({
            ...mockModel,
            provider: "OPENAI_COMPATIBLE",
            baseUrl: "http://127.0.0.1:11434/v1",
            apiKeyEnvVar: null,
            encryptedApiKey: null,
          })
        ).toBe(true);
        delete process.env.OPENAI_API_KEY;
        expect(
          hasUsableModelKey({
            ...mockModel,
            provider: "OPENAI",
            apiKeyEnvVar: null,
            encryptedApiKey: null,
          })
        ).toBe(false);
        // Corrupt / rotated-key ciphertext MUST return false without throwing
        expect(
          hasUsableModelKey({
            ...mockModel,
            provider: "OPENAI",
            apiKeyEnvVar: null,
            encryptedApiKey: "invalid:corrupt:ciphertext",
          })
        ).toBe(false);
      } finally {
        if (prevOpenAI === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = prevOpenAI;
      }
    } finally {
      await new Promise<void>((resolve) => capServer.close(() => resolve()));
    }
  });
});
