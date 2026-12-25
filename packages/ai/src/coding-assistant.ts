import { generateText, streamText } from "ai";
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
  const recent = history.slice(-12);
  const totalTokens = recent.reduce((acc, m) => acc + estimateTokensRough(m.content), 0);
  const threshold = Math.max(2000, Math.floor(maxContextTokens * 0.7));
  if (totalTokens <= threshold || recent.length <= 4) {
    return { messages: recent, compacted: false };
  }
  const older = recent.slice(0, -4);
  const keptTail = recent.slice(-4);
  const summaryLines = older.map(
    (m, i) => `- Turn ${i + 1} (${m.role}): ${m.content.replace(/\s+/g, " ").slice(0, 180)}`
  );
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
    "- Always reference project files using their exact relative path (e.g., `policy.py`, `src/pricing.ts`) so the editor can link them.",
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

  if (input.visibleFilePaths && input.visibleFilePaths.length > 0) {
    contextSections.push(
      `## Visible Workspace Files`,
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
    input.maxContextTokens ?? 30000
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
      "3. **Targeted fix**: Update `" + (filePath || "the active module") + "` without introducing cross-module regressions.",
      "4. **Verify**: Run the failing test case first, then run the full visible test suite.",
      "",
      "Toggle off **Plan Mode** when you are ready for concrete code changes.",
    ].join("\n");
  }

  // Neocloud Problem 1 (Python): GPU Node Health & Remediation Controller (multi-file)
  if (input.language === "python" && filePath.endsWith("policy.py")) {
    return [
      "Per INC-401, `XID 31` is a user-space CUDA MMU page fault and must be classified as `USER_FAULT`, not `FATAL_HARDWARE`.",
      "",
      "```python",
      '"""XID & telemetry severity classification policy."""',
      "",
      "from events import TelemetryEvent",
      "",
      "FATAL_XID_CODES = {48, 79, 95}",
      "USER_FAULT_XID_CODES = {31}",
      "",
      "",
      "def classify_event(event: TelemetryEvent) -> str:",
      '    """Returns one of: FATAL_HARDWARE | USER_FAULT | HEARTBEAT | TRANSIENT."""',
      '    if event.kind == "HEARTBEAT_OK":',
      '        return "HEARTBEAT"',
      '    if event.kind == "XID" and event.xid_code is not None:',
      "        if event.xid_code in FATAL_XID_CODES:",
      '            return "FATAL_HARDWARE"',
      "        if event.xid_code in USER_FAULT_XID_CODES:",
      '            return "USER_FAULT"',
      '    return "TRANSIENT"',
      "```",
    ].join("\n");
  }

  if (input.language === "python" && filePath.endsWith("state_store.py")) {
    return [
      "Per INC-402, `apply_heartbeat` must ignore stale timestamps (`ts < node.last_updated_ts`) and never auto-revive nodes in `UNAVAILABLE_STATES` (`DRAINING`, `CORDONED`, `REPAIRING`).",
      "",
      "```python",
      "from dataclasses import dataclass",
      "from typing import Dict, List",
      "",
      'UNAVAILABLE_STATES = {"DRAINING", "CORDONED", "REPAIRING"}',
      "",
      "",
      "@dataclass",
      "class NodeRecord:",
      "    node_id: str",
      "    rack_id: str",
      '    state: str = "READY"',
      "    last_updated_ts: float = 0.0",
      '    last_reason: str = ""',
      "",
      "",
      "class ClusterStateStore:",
      "    def __init__(self, nodes: List[NodeRecord]) -> None:",
      "        self._nodes: Dict[str, NodeRecord] = {n.node_id: n for n in nodes}",
      "",
      "    def get(self, node_id: str) -> NodeRecord:",
      "        return self._nodes[node_id]",
      "",
      "    def all_nodes(self) -> List[NodeRecord]:",
      "        return list(self._nodes.values())",
      "",
      "    def apply_heartbeat(self, node_id: str, ts: float) -> bool:",
      "        node = self._nodes[node_id]",
      "        if ts < node.last_updated_ts:",
      "            return False",
      "        if node.state in UNAVAILABLE_STATES:",
      "            return False",
      '        node.state = "READY"',
      "        node.last_updated_ts = ts",
      "        return True",
      "",
      "    def transition_state(self, node_id: str, new_state: str, ts: float, reason: str) -> bool:",
      "        node = self._nodes[node_id]",
      "        if ts < node.last_updated_ts:",
      "            return False",
      "        node.state = new_state",
      "        node.last_updated_ts = ts",
      "        node.last_reason = reason",
      "        return True",
      "",
      "    def uncordon_node(self, node_id: str, ts: float) -> bool:",
      "        node = self._nodes[node_id]",
      '        node.state = "READY"',
      "        node.last_updated_ts = max(node.last_updated_ts, ts)",
      '        node.last_reason = "manual_uncordon"',
      "        return True",
      "```",
    ].join("\n");
  }

  if (input.language === "python" && filePath.endsWith("blast_radius.py")) {
    return [
      "Per INC-403, count all `UNAVAILABLE_STATES` (including `DRAINING`) and project `+1` if `target_node_id` is currently `READY`.",
      "",
      "```python",
      "from typing import List",
      "from state_store import NodeRecord, UNAVAILABLE_STATES",
      "",
      "",
      "def can_isolate_node(",
      "    nodes: List[NodeRecord],",
      "    target_node_id: str,",
      "    max_unavailable_ratio: float = 0.15,",
      ") -> bool:",
      '    """Returns True iff isolating target_node_id keeps unavailable ratio <= max_unavailable_ratio."""',
      "    if not nodes:",
      "        return False",
      "    unavailable = sum(1 for n in nodes if n.state in UNAVAILABLE_STATES)",
      "    target = next((n for n in nodes if n.node_id == target_node_id), None)",
      "    if target is None:",
      "        return False",
      "    projected = unavailable if target.state in UNAVAILABLE_STATES else unavailable + 1",
      "    return (projected / len(nodes)) <= max_unavailable_ratio + 1e-9",
      "```",
    ].join("\n");
  }

  if (input.language === "python" && filePath.endsWith("controller.py")) {
    return [
      "Per INC-404, track opened ticket keys `(node_id, incident_key)` in a set so replayed XID events are strictly idempotent.",
      "",
      "```python",
      "from dataclasses import dataclass",
      "from typing import List, Set, Tuple",
      "from blast_radius import can_isolate_node",
      "from events import TelemetryEvent",
      "from policy import classify_event",
      "from state_store import ClusterStateStore, UNAVAILABLE_STATES",
      "",
      "",
      "@dataclass(frozen=True)",
      "class RepairTicket:",
      "    node_id: str",
      "    incident_key: str",
      "    reason: str",
      "",
      "",
      "class NodeHealthController:",
      "    def __init__(self, store: ClusterStateStore, max_unavailable_ratio: float = 0.15) -> None:",
      "        self.store = store",
      "        self.max_unavailable_ratio = max_unavailable_ratio",
      "        self.tickets: List[RepairTicket] = []",
      "        self._ticket_keys: Set[Tuple[str, str]] = set()",
      "        self.warnings: List[str] = []",
      "        self.escalations: List[str] = []",
      "",
      "    def process_event(self, event: TelemetryEvent) -> str:",
      "        node = self.store.get(event.node_id)",
      "        severity = classify_event(event)",
      "",
      '        if severity == "HEARTBEAT":',
      "            updated = self.store.apply_heartbeat(event.node_id, event.timestamp)",
      '            return "HEARTBEAT_APPLIED" if updated else "IGNORED_STALE"',
      "",
      '        if severity == "USER_FAULT":',
      '            self.warnings.append(f"user_fault:{event.node_id}:xid_{event.xid_code}")',
      '            return "LOGGED_USER_FAULT"',
      "",
      '        if severity == "FATAL_HARDWARE":',
      "            if event.timestamp < node.last_updated_ts:",
      '                return "IGNORED_STALE"',
      "            already_isolated = node.state in UNAVAILABLE_STATES",
      "            if not already_isolated and not can_isolate_node(",
      "                self.store.all_nodes(), event.node_id, self.max_unavailable_ratio",
      "            ):",
      '                self.escalations.append(f"blast_radius_blocked:{event.node_id}")',
      '                return "BLOCKED_BLAST_RADIUS"',
      "",
      '            reason = f"xid_{event.xid_code}"',
      "            if not already_isolated:",
      '                self.store.transition_state(event.node_id, "CORDONED", event.timestamp, reason)',
      "            inc_key = event.incident_key or reason",
      "            dedup_key = (event.node_id, inc_key)",
      "            if dedup_key not in self._ticket_keys:",
      "                self._ticket_keys.add(dedup_key)",
      "                self.tickets.append(RepairTicket(node_id=event.node_id, incident_key=inc_key, reason=reason))",
      '            return "CORDONED_AND_TICKETED"',
      "",
      '        return "IGNORED_TRANSIENT"',
      "",
      "    def process_batch(self, events: List[TelemetryEvent]) -> List[str]:",
      "        return [self.process_event(e) for e in events]",
      "```",
    ].join("\n");
  }

  // Neocloud Problem 2 (TypeScript): GPU Metering & SLA Billing Engine (multi-file)
  if (input.language === "typescript" && filePath.endsWith("pricing.ts")) {
    return [
      "Per FIN-201, use `BigInt` multiplication before dividing by `3600n` to eliminate floating-point drift on multi-GPU clusters.",
      "",
      "```typescript",
      "export function calculateSliceMicroUsd(",
      "  durationSec: number,",
      "  gpuCount: number,",
      "  hourlyRateMicroUsd: number",
      "): number {",
      "  if (durationSec <= 0 || gpuCount <= 0 || hourlyRateMicroUsd <= 0) return 0;",
      "  const exact =",
      "    (BigInt(Math.trunc(durationSec)) *",
      "      BigInt(Math.trunc(gpuCount)) *",
      "      BigInt(Math.trunc(hourlyRateMicroUsd))) /",
      "    3600n;",
      "  return Number(exact);",
      "}",
      "```",
    ].join("\n");
  }

  if (input.language === "typescript" && filePath.endsWith("sla_credit.ts")) {
    return [
      "Per FIN-203, only `NODE_FAILURE` (provider hardware fault) qualifies for automatic SLA credit.",
      "",
      "```typescript",
      'import type { LifecycleEventKind } from "./types.ts";',
      "",
      "export function isSlaCreditEligible(terminalKind: LifecycleEventKind): boolean {",
      '  return terminalKind === "NODE_FAILURE";',
      "}",
      "```",
    ].join("\n");
  }

  if (input.language === "typescript" && filePath.endsWith("metering.ts")) {
    return [
      "Per FIN-202, deduplicate by `eventId`, sort by `timestampSec`, and stop metering immediately upon the first terminal lifecycle event.",
      "",
      "```typescript",
      'import { calculateSliceMicroUsd } from "./pricing.ts";',
      'import { isSlaCreditEligible } from "./sla_credit.ts";',
      'import type { BillingSlice, LifecycleEventKind, UsageEvent } from "./types.ts";',
      "",
      'const TERMINAL_KINDS = new Set<LifecycleEventKind>(["USER_STOPPED", "SPOT_PREEMPTED", "NODE_FAILURE"]);',
      "",
      "export function meterInstanceEvents(events: UsageEvent[]): BillingSlice[] {",
      "  const seen = new Set<string>();",
      "  const unique: UsageEvent[] = [];",
      "  for (const e of events) {",
      "    if (seen.has(e.eventId)) continue;",
      "    seen.add(e.eventId);",
      "    unique.push(e);",
      "  }",
      "  unique.sort((a, b) => a.timestampSec - b.timestampSec);",
      "  if (unique.length < 2) return [];",
      "",
      "  const slices: BillingSlice[] = [];",
      "  for (let i = 1; i < unique.length; i++) {",
      "    const prev = unique[i - 1];",
      "    const curr = unique[i];",
      "    const durationSec = Math.max(0, curr.timestampSec - prev.timestampSec);",
      "    const gross = calculateSliceMicroUsd(durationSec, prev.gpuCount, prev.hourlyRateMicroUsd);",
      "    const credit = isSlaCreditEligible(curr.kind) ? gross : 0;",
      "    slices.push({",
      "      instanceId: prev.instanceId,",
      "      startSec: prev.timestampSec,",
      "      endSec: curr.timestampSec,",
      "      durationSec,",
      "      gpuCount: prev.gpuCount,",
      "      hourlyRateMicroUsd: prev.hourlyRateMicroUsd,",
      "      grossMicroUsd: gross,",
      "      slaCreditMicroUsd: credit,",
      "      netMicroUsd: gross - credit,",
      "    });",
      "    if (TERMINAL_KINDS.has(curr.kind)) {",
      "      break;",
      "    }",
      "  }",
      "  return slices;",
      "}",
      "```",
    ].join("\n");
  }

  if (input.language === "typescript" && filePath.endsWith("billing_service.ts")) {
    return [
      "Per FIN-204, evaluate `creditStatus` against `creditLimitMicroUsd` (`>=100%` HARD_STOP, `>=80%` SOFT_WARN, else OK).",
      "",
      "```typescript",
      'import { meterInstanceEvents } from "./metering.ts";',
      'import type { BillingSlice, UsageEvent } from "./types.ts";',
      "",
      'export type CreditStatus = "OK" | "SOFT_WARN" | "HARD_STOP";',
      "",
      "export interface TenantBillingSummary {",
      "  tenantId: string;",
      "  grossMicroUsd: number;",
      "  slaCreditMicroUsd: number;",
      "  netMicroUsd: number;",
      "  creditStatus: CreditStatus;",
      "  slices: BillingSlice[];",
      "}",
      "",
      "export function evaluateTenantBilling(",
      "  tenantId: string,",
      "  allEvents: UsageEvent[],",
      "  creditLimitMicroUsd: number",
      "): TenantBillingSummary {",
      "  const byInstance = new Map<string, UsageEvent[]>();",
      "  for (const evt of allEvents) {",
      "    if (evt.tenantId !== tenantId) continue;",
      "    const list = byInstance.get(evt.instanceId) ?? [];",
      "    list.push(evt);",
      "    byInstance.set(evt.instanceId, list);",
      "  }",
      "",
      "  const slices: BillingSlice[] = [];",
      "  for (const instEvents of byInstance.values()) {",
      "    slices.push(...meterInstanceEvents(instEvents));",
      "  }",
      "",
      "  const grossMicroUsd = slices.reduce((s, x) => s + x.grossMicroUsd, 0);",
      "  const slaCreditMicroUsd = slices.reduce((s, x) => s + x.slaCreditMicroUsd, 0);",
      "  const netMicroUsd = slices.reduce((s, x) => s + x.netMicroUsd, 0);",
      "",
      "  let creditStatus: CreditStatus = \"OK\";",
      "  if (creditLimitMicroUsd > 0) {",
      "    if (netMicroUsd >= creditLimitMicroUsd) {",
      '      creditStatus = "HARD_STOP";',
      "    } else if (netMicroUsd * 100 >= creditLimitMicroUsd * 80) {",
      '      creditStatus = "SOFT_WARN";',
      "    }",
      "  }",
      "",
      "  return { tenantId, grossMicroUsd, slaCreditMicroUsd, netMicroUsd, creditStatus, slices };",
      "}",
      "```",
    ].join("\n");
  }

  // Generic helpful mock response for any custom problem
  return [
    `Based on \`${filePath || "your current file"}\` and your question ("${input.userMessage.slice(0, 120)}"), focus on:`,
    "1. Tracing cross-module invariants (idempotency, ordering, atomic rollback, exact arithmetic).",
    "2. Ensuring state transitions reject stale or out-of-order inputs.",
    "3. Running the visible test suite after each file change.",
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
  const result = await generateText({
    model,
    system: prompt.system,
    messages: prompt.messages,
    temperature: modelConfig.temperature,
    maxTokens: modelConfig.maxOutputTokens,
  });

  const fullPromptText = prompt.system + "\n" + prompt.messages.map((m) => m.content).join("\n");
  const inputTokens = result.usage?.promptTokens ?? estimateTokensRough(fullPromptText);
  const outputTokens = result.usage?.completionTokens ?? estimateTokensRough(result.text);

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
  const stream = streamText({
    model,
    system: prompt.system,
    messages: prompt.messages,
    temperature: modelConfig.temperature,
    maxTokens: modelConfig.maxOutputTokens,
  });

  let fullText = "";
  for await (const delta of stream.textStream) {
    fullText += delta;
    onDelta(delta);
  }

  const usage = await stream.usage;
  const fullPromptText = prompt.system + "\n" + prompt.messages.map((m) => m.content).join("\n");
  const inputTokens = usage?.promptTokens ?? estimateTokensRough(fullPromptText);
  const outputTokens = usage?.completionTokens ?? estimateTokensRough(fullText);

  return {
    content: fullText,
    inputTokens,
    outputTokens,
    estimatedCostUsd: estimateCostUsd(modelConfig, inputTokens, outputTokens),
    latencyMs: Date.now() - startedAt,
    compactedHistory: prompt.compactedHistory,
  };
}
