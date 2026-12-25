import { generateText } from "ai";
import type { Language } from "@ais/shared";
import {
  createLanguageModel,
  estimateCostUsd,
  estimateTokensRough,
  type RuntimeModelConfig,
} from "./providers.ts";

export interface CodingChatHistoryItem {
  role: "user" | "assistant";
  content: string;
}

/**
 * Structurally excludes hidden tests and rubric criteria so Coding AI
 * can never leak evaluation secrets (Stage 3 security invariant).
 */
export interface CodingPromptInput {
  problemTitle: string;
  problemDescriptionMd: string;
  language: Language;
  systemPrompt: string;
  activeFile?: { path: string; content: string } | null;
  selectedCode?: string | null;
  lastVisibleTestOutput?: string | null;
  history: CodingChatHistoryItem[];
  userMessage: string;
}

export interface CodingAssistantResponse {
  content: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  latencyMs: number;
}

export function buildCodingPrompt(input: CodingPromptInput): {
  system: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
} {
  const system = [
    input.systemPrompt.trim(),
    "",
    "Formatting rules:",
    `- Primary language: ${input.language}.`,
    "- When proposing replacement code for the active file, wrap the complete updated file inside a single fenced code block with the language tag so the candidate can apply it cleanly.",
    "- Be concise, explain edge cases and time/space trade-offs clearly.",
  ].join("\n");

  const contextSections: string[] = [
    `## Problem: ${input.problemTitle}`,
    input.problemDescriptionMd.trim(),
  ];

  if (input.activeFile) {
    contextSections.push(
      `## Active File: \`${input.activeFile.path}\``,
      `\`\`\`${input.language}\n${input.activeFile.content}\n\`\`\``
    );
  }
  if (input.selectedCode?.trim()) {
    contextSections.push(
      `## Candidate Selected Snippet`,
      `\`\`\`${input.language}\n${input.selectedCode}\n\`\`\``
    );
  }
  if (input.lastVisibleTestOutput?.trim()) {
    contextSections.push(
      `## Latest Visible Test Output`,
      `\`\`\`\n${input.lastVisibleTestOutput.slice(0, 3000)}\n\`\`\``
    );
  }

  const windowedHistory = input.history.slice(-12);
  const messages: Array<{ role: "user" | "assistant"; content: string }> = [
    ...windowedHistory,
    {
      role: "user",
      content: `${contextSections.join("\n\n")}\n\n---\nCandidate question:\n${input.userMessage}`,
    },
  ];

  return { system, messages };
}

function buildMockCodingReply(input: CodingPromptInput): string {
  const filePath = input.activeFile?.path ?? "";
  const content = input.activeFile?.content ?? "";

  // Seed Problem 1 (Python): Token Bucket / Sliding Window Rate Limiter
  if (input.language === "python" && (filePath.includes("rate_limiter") || content.includes("class RateLimiter"))) {
    return [
      "I inspected `rate_limiter.py`. Two key bugs explain the failing edge cases:",
      "1. **Window eviction boundary**: Requests at `now - window_seconds` (exact boundary `<=`) should expire so bursts right at the window boundary are allowed.",
      "2. **Rejected requests must not consume quota** and **per-key state** must be isolated with `retry_after` calculated from the oldest active timestamp.",
      "",
      "Here is a clean, O(1)-amortized implementation using `collections.deque`:",
      "",
      "```python",
      "from collections import deque",
      "from typing import Deque, Dict, Tuple",
      "",
      "",
      "class RateLimiter:",
      '    """Sliding-window log rate limiter with per-key isolation."""',
      "",
      "    def __init__(self, limit: int, window_seconds: float) -> None:",
      "        if limit <= 0:",
      '            raise ValueError("limit must be positive")',
      "        if window_seconds <= 0:",
      '            raise ValueError("window_seconds must be positive")',
      "        self.limit = limit",
      "        self.window_seconds = float(window_seconds)",
      "        self._events: Dict[str, Deque[float]] = {}",
      "",
      "    def _evict_expired(self, key: str, now: float) -> Deque[float]:",
      "        bucket = self._events.setdefault(key, deque())",
      "        cutoff = now - self.window_seconds",
      "        while bucket and bucket[0] <= cutoff:",
      "            bucket.popleft()",
      "        return bucket",
      "",
      "    def allow(self, key: str, now: float, cost: int = 1) -> Tuple[bool, float]:",
      "        if cost <= 0:",
      '            raise ValueError("cost must be positive")',
      "        bucket = self._evict_expired(key, now)",
      "        if cost > self.limit:",
      "            return False, self.window_seconds",
      "        if len(bucket) + cost <= self.limit:",
      "            for _ in range(cost):",
      "                bucket.append(now)",
      "            return True, 0.0",
      "        # Need enough oldest entries to expire to accommodate `cost`",
      "        needed_evictions = len(bucket) + cost - self.limit",
      "        unlock_at = bucket[needed_evictions - 1] + self.window_seconds",
      "        retry_after = max(0.0, round(unlock_at - now, 6))",
      "        return False, retry_after",
      "",
      "    def remaining(self, key: str, now: float) -> int:",
      "        bucket = self._evict_expired(key, now)",
      "        return max(0, self.limit - len(bucket))",
      "```",
      "",
      "After applying, run the visible tests and verify weighted `cost > 1` and boundary timestamps.",
    ].join("\n");
  }

  // Seed Problem 2 (TypeScript): TTL LRU Cache
  if (input.language === "typescript" && (filePath.includes("cache") || content.includes("class TtlLruCache"))) {
    return [
      "Looking at `src/cache.ts`, the main issues are:",
      "1. **Expired entries still occupy capacity** and count toward `size()` unless purged before reads/evictions.",
      "2. **`get()` must refresh recency** (re-insert into JS `Map` to move to MRU tail) when the entry is unexpired.",
      "3. **Updating an existing key** should update TTL and recency without triggering unnecessary eviction.",
      "",
      "```typescript",
      "export interface CacheEntry<V> {",
      "  value: V;",
      "  expiresAt: number;",
      "}",
      "",
      "export class TtlLruCache<K, V> {",
      "  private readonly capacity: number;",
      "  private readonly nowFn: () => number;",
      "  private readonly store: Map<K, CacheEntry<V>> = new Map();",
      "",
      "  constructor(capacity: number, nowFn: () => number = () => Date.now()) {",
      "    if (capacity <= 0) {",
      '      throw new Error("Capacity must be greater than 0");',
      "    }",
      "    this.capacity = capacity;",
      "    this.nowFn = nowFn;",
      "  }",
      "",
      "  private purgeExpired(): void {",
      "    const now = this.nowFn();",
      "    for (const [key, entry] of this.store.entries()) {",
      "      if (entry.expiresAt <= now) {",
      "        this.store.delete(key);",
      "      }",
      "    }",
      "  }",
      "",
      "  set(key: K, value: V, ttlMs: number): void {",
      "    if (ttlMs <= 0) {",
      "      this.store.delete(key);",
      "      return;",
      "    }",
      "    this.purgeExpired();",
      "    if (this.store.has(key)) {",
      "      this.store.delete(key);",
      "    } else if (this.store.size >= this.capacity) {",
      "      const oldestKey = this.store.keys().next().value;",
      "      if (oldestKey !== undefined) {",
      "        this.store.delete(oldestKey);",
      "      }",
      "    }",
      "    this.store.set(key, { value, expiresAt: this.nowFn() + ttlMs });",
      "  }",
      "",
      "  get(key: K): V | undefined {",
      "    const entry = this.store.get(key);",
      "    if (!entry) return undefined;",
      "    if (entry.expiresAt <= this.nowFn()) {",
      "      this.store.delete(key);",
      "      return undefined;",
      "    }",
      "    this.store.delete(key);",
      "    this.store.set(key, entry);",
      "    return entry.value;",
      "  }",
      "",
      "  size(): number {",
      "    this.purgeExpired();",
      "    return this.store.size;",
      "  }",
      "}",
      "```",
    ].join("\n");
  }

  // Generic helpful mock response for any custom problem
  return [
    `Based on \`${filePath || "your current file"}\` and your question ("${input.userMessage.slice(0, 120)}"), focus on:`,
    "1. Checking boundary conditions (empty input, zero/negative limits, exact threshold equality).",
    "2. Ensuring state mutations only occur when validation succeeds.",
    "3. Writing clean helper methods and re-running the visible test suite after each change.",
    "",
    input.activeFile
      ? `\`\`\`${input.language}\n${input.activeFile.content}\n\`\`\``
      : "",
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
    const content = buildMockCodingReply(input);
    const inputText = prompt.system + prompt.messages.map((m) => m.content).join("\n");
    const inputTokens = estimateTokensRough(inputText);
    const outputTokens = estimateTokensRough(content);
    return {
      content,
      inputTokens,
      outputTokens,
      estimatedCostUsd: estimateCostUsd(modelConfig, inputTokens, outputTokens),
      latencyMs: Math.max(15, Date.now() - startedAt),
    };
  }

  const model = createLanguageModel(modelConfig);
  const result = await generateText({
    model,
    system: prompt.system,
    messages: prompt.messages,
    temperature: modelConfig.temperature,
    maxTokens: modelConfig.maxOutputTokens,
  });

  const inputTokens = result.usage?.promptTokens ?? estimateTokensRough(prompt.system);
  const outputTokens = result.usage?.completionTokens ?? estimateTokensRough(result.text);

  return {
    content: result.text,
    inputTokens,
    outputTokens,
    estimatedCostUsd: estimateCostUsd(modelConfig, inputTokens, outputTokens),
    latencyMs: Date.now() - startedAt,
  };
}
