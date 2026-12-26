import type { prisma } from "@/lib/prisma";

export const TURN_INCOMPLETE_NOTICE =
  "The previous AI assistant turn did not complete. Your turn budget was preserved; you may retry.";

export const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
} as const;

export type AiMessageRow = {
  id: string;
  seq: number;
  role: string;
  clientRequestId?: string | null;
  content: string;
  planMode: boolean;
  contextMetaJson: string | null;
  appliedCount: number;
  hunksKept: number;
  hunksUndone: number;
  createdAt: Date;
};

export function extractClientRequestId(
  row: { clientRequestId?: string | null; contextMetaJson?: string | null } | null | undefined
): string | undefined {
  if (!row) return undefined;
  if (typeof row.clientRequestId === "string" && row.clientRequestId) {
    return row.clientRequestId;
  }
  if (!row.contextMetaJson) return undefined;
  try {
    const parsed = JSON.parse(row.contextMetaJson) as { clientRequestId?: unknown };
    return typeof parsed.clientRequestId === "string" && parsed.clientRequestId
      ? parsed.clientRequestId
      : undefined;
  } catch {
    return undefined;
  }
}

export function toMessageDto(row: AiMessageRow, includeClientRequestId: boolean) {
  const clientReqId = includeClientRequestId ? extractClientRequestId(row) : undefined;
  return {
    id: row.id,
    seq: row.seq,
    role: row.role,
    content: row.content,
    planMode: row.planMode,
    ...(clientReqId ? { clientRequestId: clientReqId } : {}),
    appliedCount: row.appliedCount,
    hunksKept: row.hunksKept,
    hunksUndone: row.hunksUndone,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Indexed lookup via `@@index([sessionId, clientRequestId])`, with backward-compatible
 * fallback to legacy rows where `clientRequestId` is NULL and the ID lives only in
 * `contextMetaJson` (preserves idempotency and replay across rolling upgrades).
 */
export async function findUserMessageByClientRequestId(
  tx: { aiMessage: typeof prisma.aiMessage },
  sessionId: string,
  clientRequestId: string
): Promise<AiMessageRow | null> {
  const indexed = await tx.aiMessage.findFirst({
    where: { sessionId, clientRequestId, role: "USER" },
    orderBy: { seq: "desc" },
  });
  if (indexed) return indexed;

  const legacyUsers = await tx.aiMessage.findMany({
    where: { sessionId, role: "USER", clientRequestId: null },
    orderBy: { seq: "desc" },
  });
  return legacyUsers.find((r) => extractClientRequestId(r) === clientRequestId) ?? null;
}

/**
 * Finds the exact ASSISTANT reply paired to `userSeq` without ever crossing an intervening
 * USER message. If another USER message exists after `userSeq` with no ASSISTANT in between,
 * the target user turn definitively failed without producing a response.
 */
export async function findPairedAssistantForUser(
  tx: { aiMessage: typeof prisma.aiMessage },
  sessionId: string,
  userSeq: number
): Promise<{ assistant: AiMessageRow | null; supersededByNextUser: boolean }> {
  const nextUser = await tx.aiMessage.findFirst({
    where: { sessionId, role: "USER", seq: { gt: userSeq } },
    orderBy: { seq: "asc" },
    select: { seq: true },
  });
  const assistant = await tx.aiMessage.findFirst({
    where: {
      sessionId,
      role: "ASSISTANT",
      seq: { gt: userSeq, ...(nextUser ? { lt: nextUser.seq } : {}) },
    },
    orderBy: { seq: "asc" },
  });
  return {
    assistant,
    supersededByNextUser: Boolean(nextUser && !assistant),
  };
}

export function makeOneShotSseResponse(event: string, payload: unknown): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`));
      controller.close();
    },
  });
  return new Response(stream, { headers: SSE_HEADERS });
}

export function formatBudget(
  aiPolicy: { maxTurns: number; maxTokens: number },
  session: { aiTurnsUsed: number; aiTokensUsed: number }
) {
  return {
    turnsUsed: session.aiTurnsUsed,
    turnsRemaining: Math.max(0, aiPolicy.maxTurns - session.aiTurnsUsed),
    tokensUsed: session.aiTokensUsed,
    tokensRemaining: Math.max(0, aiPolicy.maxTokens - session.aiTokensUsed),
  };
}
