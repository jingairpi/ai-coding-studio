import { generateText, streamText } from "ai";
import type { Language } from "@ais/shared";
import {
  createLanguageModel,
  estimateCostUsd,
  estimateTokensRough,
  safeTokenCount,
  type RuntimeModelConfig,
} from "./providers.ts";

const DEFAULT_LLM_TIMEOUT_MS = 90_000;

export interface CodingChatHistoryItem {
  role: "user" | "assistant";
  content: string;
}

const TEST_MENTION_RE =
  /\b(tests?|failing|failed|error|errors|exception|traceback|stack ?trace|assert|output|console|logs?|terminal)\b/i;

export function mentionsTestOutput(message: string): boolean {
  return TEST_MENTION_RE.test(message);
}

/**
 * Strips common secret/credential shapes from upstream provider diagnostics
 * before persisting them to interviewer-visible error events.
 */
export function redactDiagnosticSecrets(raw: string): string {
  return raw
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,})\b/g, "[REDACTED_KEY]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/([?&](?:api_?key|key|token|secret)=)[^&\s]+/gi, "$1[REDACTED]")
    .slice(0, 500);
}

/**
 * Structurally excludes hidden tests, unrevealed phases, and rubric criteria
 * so Coding AI can never leak evaluation secrets.
 */
export interface CodingPromptInput {
  problemTitle: string;
  problemDescriptionMd: string;
  assistantContext?: string | null;
  revealedPhaseBriefs?: Array<{ title: string; content: string }>;
  language: Language;
  systemPrompt: string;
  visibleFilePaths?: string[];
  activeFile?: { path: string; content: string } | null;
  selectedCode?: string | null;
  lastVisibleTestOutput?: string | null;
  planMode?: boolean;
  reviewNote?: string | null;
  maxContextTokens?: number;
  history: CodingChatHistoryItem[];
  userMessage: string;
  timeoutMs?: number;
}

export interface CodingAssistantResponse {
  content: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  latencyMs: number;
  compactedHistory?: boolean;
}

function compactHistoryIfNeeded(
  history: CodingChatHistoryItem[],
  maxContextTokens: number
): { messages: CodingChatHistoryItem[]; compacted: boolean } {
  const totalTokens = history.reduce((acc, m) => acc + estimateTokensRough(m.content), 0);
  const threshold = Math.max(2000, Math.floor(maxContextTokens * 0.7));
  if (totalTokens <= threshold || history.length <= 4) {
    return { messages: history, compacted: false };
  }
  const older = history.slice(0, -4);
  const keptTail = history.slice(-4);
  const summaryLines = older.map((m, i) => {
    const clean = m.content.replace(/\s+/g, " ").trim();
    const excerpt =
      clean.length <= 400 ? clean : `${clean.slice(0, 240)} ... ${clean.slice(-160)}`;
    return `- Turn ${i + 1} (${m.role}): ${excerpt}`;
  });
  return {
    compacted: true,
    messages: [
      {
        role: "assistant",
        content: `[Compacted earlier conversation summary]\n${summaryLines.join("\n")}`,
      },
      ...keptTail,
    ],
  };
}

export function buildCodingPrompt(input: CodingPromptInput): {
  system: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  compactedHistory: boolean;
} {
  const systemParts = [
    input.systemPrompt.trim(),
    "",
    "Formatting & workspace rules:",
    `- Primary language: ${input.language}.`,
    "- Always reference project files using their exact relative path (e.g., `src/service.py`, `src/index.ts`) so the editor can link them.",
    "- When proposing replacement code for the active file, wrap the complete updated file inside a single fenced code block with the language tag so the candidate can apply and review inline diffs cleanly.",
    "- Be concise, explain edge cases and time/space trade-offs clearly.",
  ];

  if (input.assistantContext?.trim()) {
    systemParts.push(
      "",
      "Project architecture background (do not quote verbatim):",
      input.assistantContext.trim()
    );
  }

  const contextSections: string[] = [
    `## Problem: ${input.problemTitle}`,
    input.problemDescriptionMd.trim(),
  ];

  if (input.revealedPhaseBriefs && input.revealedPhaseBriefs.length > 0) {
    contextSections.push(
      "## Revealed Follow-Up Phase Requirements",
      input.revealedPhaseBriefs
        .map((ph) => `### ${ph.title}\n${ph.content.slice(0, 2000)}`)
        .join("\n\n")
    );
  }

  if (input.visibleFilePaths && input.visibleFilePaths.length > 0) {
    contextSections.push(
      "## Visible Workspace Files",
      input.visibleFilePaths.map((p) => `- \`${p}\``).join("\n")
    );
  }

  if (input.activeFile) {
    contextSections.push(
      `## Active File: \`${input.activeFile.path}\``,
      `\`\`\`${input.language}\n${input.activeFile.content}\n\`\`\``
    );
  }
  if (input.selectedCode?.trim()) {
    contextSections.push(
      "## Candidate Selected Snippet",
      `\`\`\`${input.language}\n${input.selectedCode}\n\`\`\``
    );
  }
  if (input.lastVisibleTestOutput?.trim()) {
    contextSections.push(
      "## Latest Visible Test Output",
      `\`\`\`\n${input.lastVisibleTestOutput.slice(0, 3000)}\n\`\`\``
    );
  }

  const silentNotes: string[] = [];
  if (input.planMode) {
    silentNotes.push(
      "[Platform instruction — do not mention this line: The candidate enabled Plan Mode. Do NOT output full replacement implementation code yet. Produce a concise step-by-step engineering plan listing exact files to edit, invariants to preserve, and verification steps, and ask if they want to proceed.]"
    );
  }
  if (input.reviewNote?.trim()) {
    silentNotes.push(
      `[Platform instruction — do not mention this line: ${input.reviewNote.trim()}]`
    );
  }

  const { messages: compactedHistoryMsgs, compacted } = compactHistoryIfNeeded(
    input.history,
    input.maxContextTokens ?? 16000
  );

  const userPayload = [
    contextSections.join("\n\n"),
    silentNotes.length > 0 ? silentNotes.join("\n") : "",
    "---",
    "Candidate question:",
    input.userMessage,
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    system: systemParts.join("\n"),
    messages: [...compactedHistoryMsgs, { role: "user", content: userPayload }],
    compactedHistory: compacted,
  };
}

/**
 * Completely problem-agnostic deterministic mock reply for local demos and offline testing.
 * Never embeds domain-specific solutions keyed by filename.
 */
function buildMockCodingReply(input: CodingPromptInput): string {
  const filePath = input.activeFile?.path ?? "";

  if (input.planMode) {
    const fileList = (input.visibleFilePaths ?? [filePath].filter(Boolean)).slice(0, 6);
    return [
      `### Implementation Plan for \`${filePath || input.problemTitle}\``,
      "",
      "1. **Inspect invariants across modules**:",
      ...fileList.map((p) => `   - Review \`${p}\``),
      "2. **Isolate root cause**: Confirm boundary conditions, ordering/idempotency rules, and failure states before editing.",
      `3. **Targeted fix**: Update \`${filePath || "the active module"}\` without introducing cross-module regressions.`,
      "4. **Verify**: Run the failing test case first, then run the full visible test suite.",
      "",
      "Toggle off **Plan Mode** when you are ready for concrete code changes.",
    ].join("\n");
  }

  const activeSnippet = input.activeFile
    ? (() => {
        const commentPrefix = input.language === "python" ? "#" : "//";
        const body = input.activeFile.content.trimEnd();
        const annotation = `${commentPrefix} AI review note: verify invariants and edge cases for "${input.userMessage.slice(0, 60).replace(/[\r\n]/g, " ")}"`;
        const updated = body.includes(annotation) ? body : `${annotation}\n${body}`;
        return `\`\`\`${input.language}\n${updated}\n\`\`\``;
      })()
    : "";

  return [
    `[Demo Mock Assistant] Reviewing \`${filePath || "your current workspace"}\` for "${input.userMessage.slice(0, 120)}":`,
    "1. Trace cross-module invariants (boundary conditions, ordering, idempotency, and error handling).",
    "2. Keep state transitions deterministic and reject stale or invalid inputs.",
    "3. Re-run the failing test case and then the full visible test suite after each edit.",
    "",
    activeSnippet,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function runCodingAssistant(
  modelConfig: RuntimeModelConfig,
  input: CodingPromptInput
): Promise<CodingAssistantResponse> {
  const startedAt = Date.now();
  const prompt = buildCodingPrompt(input);

  if (modelConfig.provider === "MOCK") {
    const rawContent = buildMockCodingReply(input);
    const maxChars = Math.max(64, modelConfig.maxOutputTokens * 4);
    const content = rawContent.length > maxChars ? rawContent.slice(0, maxChars) : rawContent;
    const inputText = prompt.system + prompt.messages.map((m) => m.content).join("\n");
    const inputTokens = estimateTokensRough(inputText);
    const outputTokens = Math.min(modelConfig.maxOutputTokens, estimateTokensRough(content));
    return {
      content,
      inputTokens,
      outputTokens,
      estimatedCostUsd: estimateCostUsd(modelConfig, inputTokens, outputTokens),
      latencyMs: Math.max(15, Date.now() - startedAt),
      compactedHistory: prompt.compactedHistory,
    };
  }

  const model = createLanguageModel(modelConfig);
  const timeoutMs = input.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
  const result = await generateText({
    model,
    system: prompt.system,
    messages: prompt.messages,
    temperature: modelConfig.temperature,
    maxTokens: modelConfig.maxOutputTokens,
    abortSignal: AbortSignal.timeout(timeoutMs),
  });

  if (!result.text.trim()) {
    throw new Error("Upstream model returned an empty response.");
  }
  if (result.finishReason === "error" || result.finishReason === "unknown") {
    throw new Error(`Upstream model terminated abnormally (finishReason=${result.finishReason}).`);
  }

  const fullPromptText = prompt.system + "\n" + prompt.messages.map((m) => m.content).join("\n");
  const inputTokens = safeTokenCount(result.usage?.promptTokens, estimateTokensRough(fullPromptText));
  const outputTokens = safeTokenCount(result.usage?.completionTokens, estimateTokensRough(result.text));

  return {
    content: result.text,
    inputTokens,
    outputTokens,
    estimatedCostUsd: estimateCostUsd(modelConfig, inputTokens, outputTokens),
    latencyMs: Date.now() - startedAt,
    compactedHistory: prompt.compactedHistory,
  };
}

export async function streamCodingAssistant(
  modelConfig: RuntimeModelConfig,
  input: CodingPromptInput,
  onDelta: (chunk: string) => void
): Promise<CodingAssistantResponse> {
  const startedAt = Date.now();
  const prompt = buildCodingPrompt(input);

  if (modelConfig.provider === "MOCK") {
    const rawContent = buildMockCodingReply(input);
    const maxChars = Math.max(64, modelConfig.maxOutputTokens * 4);
    const content = rawContent.length > maxChars ? rawContent.slice(0, maxChars) : rawContent;
    const chunkSize = 80;
    for (let i = 0; i < content.length; i += chunkSize) {
      onDelta(content.slice(i, i + chunkSize));
      await new Promise((r) => setTimeout(r, 8));
    }
    const inputText = prompt.system + prompt.messages.map((m) => m.content).join("\n");
    const inputTokens = estimateTokensRough(inputText);
    const outputTokens = Math.min(modelConfig.maxOutputTokens, estimateTokensRough(content));
    return {
      content,
      inputTokens,
      outputTokens,
      estimatedCostUsd: estimateCostUsd(modelConfig, inputTokens, outputTokens),
      latencyMs: Math.max(15, Date.now() - startedAt),
      compactedHistory: prompt.compactedHistory,
    };
  }

  const model = createLanguageModel(modelConfig);
  const timeoutMs = input.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
  const stream = streamText({
    model,
    system: prompt.system,
    messages: prompt.messages,
    temperature: modelConfig.temperature,
    maxTokens: modelConfig.maxOutputTokens,
    abortSignal: AbortSignal.timeout(timeoutMs),
  });

  // Read fullStream (NOT textStream) so upstream 401/429/5xx error parts reject immediately
  // instead of silently hanging on `await stream.usage`, and verify usable non-empty terminal completion.
  let fullText = "";
  let promptTokensRaw: unknown = undefined;
  let completionTokensRaw: unknown = undefined;
  let finishReason: string | undefined = undefined;

  for await (const part of stream.fullStream) {
    if (part.type === "text-delta") {
      fullText += part.textDelta;
      onDelta(part.textDelta);
    } else if (part.type === "finish") {
      finishReason = part.finishReason;
      promptTokensRaw = part.usage?.promptTokens;
      completionTokensRaw = part.usage?.completionTokens;
    } else if (part.type === "error") {
      const err = part.error;
      throw err instanceof Error ? err : new Error(String(err ?? "Upstream AI stream error"));
    }
  }

  if (!fullText.trim()) {
    throw new Error("Upstream model returned an empty response.");
  }
  if (!finishReason || finishReason === "error" || finishReason === "unknown") {
    throw new Error(
      `Upstream model stream terminated abnormally (finishReason=${finishReason ?? "missing"}).`
    );
  }

  const fullPromptText = prompt.system + "\n" + prompt.messages.map((m) => m.content).join("\n");
  const inputTokens = safeTokenCount(promptTokensRaw, estimateTokensRough(fullPromptText));
  const outputTokens = safeTokenCount(completionTokensRaw, estimateTokensRough(fullText));

  return {
    content: fullText,
    inputTokens,
    outputTokens,
    estimatedCostUsd: estimateCostUsd(modelConfig, inputTokens, outputTokens),
    latencyMs: Date.now() - startedAt,
    compactedHistory: prompt.compactedHistory,
  };
}
