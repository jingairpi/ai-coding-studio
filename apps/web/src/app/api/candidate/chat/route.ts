import { z } from "zod";
import {
  AiPolicySnapshotSchema,
  parseJsonWithSchema,
  ProblemSnapshotSchema,
} from "@ais/shared";
import {
  buildCodingPrompt,
  estimateTokensRough,
  mentionsTestOutput,
  redactDiagnosticSecrets,
  runCodingAssistant,
  streamCodingAssistant,
} from "@ais/ai";
import { appendTimelineEvent, broadcastTimelineEvent } from "@/lib/event-bus";
import { prisma } from "@/lib/prisma";
import {
  checkAndEnforceTimeout,
  claimChatTurnLease,
  releaseChatTurnLease,
  renewChatTurnLease,
  requireCandidateSession,
  toRuntimeModelConfig,
} from "@/lib/session-service";
import {
  finishActiveTurn,
  getActiveTurn,
  pushTurnDelta,
  releaseInFlightSlot,
  startActiveTurn,
  tryAcquireInFlightSlot,
} from "@/lib/turn-store";

export const dynamic = "force-dynamic";

const ChatRequestSchema = z.object({
  message: z.string().min(1).max(6000),
  clientRequestId: z.string().min(1).max(80).optional(),
  activeFilePath: z.string().max(200).optional().nullable(),
  selectedCode: z.string().max(20_000).optional().nullable(),
  includeLastTestOutput: z.boolean().default(true),
  planMode: z.boolean().default(false),
});

function extractClientRequestId(contextMetaJson: string | null | undefined): string | undefined {
  if (!contextMetaJson) return undefined;
  try {
    const parsed = JSON.parse(contextMetaJson) as { clientRequestId?: unknown };
    return typeof parsed.clientRequestId === "string" && parsed.clientRequestId
      ? parsed.clientRequestId
      : undefined;
  } catch {
    return undefined;
  }
}

type AiMessageRow = {
  id: string;
  seq: number;
  role: string;
  content: string;
  planMode: boolean;
  contextMetaJson: string | null;
  appliedCount: number;
  hunksKept: number;
  hunksUndone: number;
  createdAt: Date;
};

function toMessageDto(row: AiMessageRow, includeClientRequestId: boolean) {
  const clientReqId = includeClientRequestId
    ? extractClientRequestId(row.contextMetaJson)
    : undefined;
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

async function findUserMessageByClientRequestId(
  tx: { aiMessage: typeof prisma.aiMessage },
  sessionId: string,
  clientRequestId: string
): Promise<AiMessageRow | null> {
  const allUsers = await tx.aiMessage.findMany({
    where: { sessionId, role: "USER" },
    orderBy: { seq: "desc" },
  });
  return (
    allUsers.find((row) => extractClientRequestId(row.contextMetaJson) === clientRequestId) ??
    null
  );
}

/**
 * Finds the exact ASSISTANT reply paired to `userSeq` without ever crossing an intervening
 * USER message. If another USER message exists after `userSeq` with no ASSISTANT in between,
 * the target user turn definitively failed without producing a response.
 */
async function findPairedAssistantForUser(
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

function makeOneShotSseResponse(event: string, payload: unknown): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
      );
      controller.close();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}

const TURN_INCOMPLETE_NOTICE =
  "The previous AI assistant turn did not complete. Your turn budget was preserved; you may retry.";

/**
 * Reconnect / replay endpoint for in-flight streaming AI replies.
 */
export async function GET(req: Request) {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  const url = new URL(req.url);
  if (url.searchParams.get("replay") !== "1") {
    return Response.json({ active: Boolean(getActiveTurn(auth.session.id)) });
  }

  const rawAfterSeq = url.searchParams.get("afterSeq");
  const parsedAfterSeq =
    rawAfterSeq !== null && /^\d+$/.test(rawAfterSeq) ? Number.parseInt(rawAfterSeq, 10) : null;
  const requestedClientReqId = url.searchParams.get("clientRequestId")?.trim() || null;
  const snapshotTxOpts = { isolationLevel: "Serializable" as const };

  // Read authoritative session/lease FIRST, then latest messages inside a Serializable snapshot
  // (supported identically on SQLite and PostgreSQL). Monotonic ordering ALSO guarantees even under
  // READ COMMITTED: if activeLeaseValid is false, commit finished BEFORE reading latestAssistant & counters.
  const {
    latestSession,
    latestUser,
    latestAssistant,
    pairedUserForAssistant,
    requestedUser,
    requestedAssistant,
    requestedSuperseded,
  } = await prisma.$transaction(async (tx) => {
    const s = await tx.interviewSession.findUnique({
      where: { id: auth.session.id },
      select: {
        activeChatTurnToken: true,
        activeChatTurnExpiresAt: true,
        aiPolicySnapshotJson: true,
        aiTurnsUsed: true,
        aiTokensUsed: true,
      },
    });
    const u = await tx.aiMessage.findFirst({
      where: { sessionId: auth.session.id, role: "USER" },
      orderBy: { seq: "desc" },
    });
    const a = await tx.aiMessage.findFirst({
      where: { sessionId: auth.session.id, role: "ASSISTANT" },
      orderBy: { seq: "desc" },
    });
    const pairedU = a
      ? await tx.aiMessage.findFirst({
          where: {
            sessionId: auth.session.id,
            role: "USER",
            seq: { lt: a.seq },
          },
          orderBy: { seq: "desc" },
        })
      : null;
    let reqU: AiMessageRow | null = null;
    let reqA: AiMessageRow | null = null;
    let reqSup = false;
    if (requestedClientReqId) {
      reqU = await findUserMessageByClientRequestId(tx, auth.session.id, requestedClientReqId);
      if (reqU) {
        const paired = await findPairedAssistantForUser(tx, auth.session.id, reqU.seq);
        reqA = paired.assistant;
        reqSup = paired.supersededByNextUser;
      }
    }
    return {
      latestSession: s,
      latestUser: u,
      latestAssistant: a,
      pairedUserForAssistant: pairedU,
      requestedUser: reqU,
      requestedAssistant: reqA,
      requestedSuperseded: reqSup,
    };
  }, snapshotTxOpts);

  const activeLeaseValid = Boolean(
    latestSession?.activeChatTurnToken &&
      latestSession.activeChatTurnExpiresAt &&
      latestSession.activeChatTurnExpiresAt.getTime() > Date.now()
  );

  const candidateLocalTurn = getActiveTurn(auth.session.id);
  const localMatchesReqId =
    !requestedClientReqId ||
    candidateLocalTurn?.userMessage?.clientRequestId === requestedClientReqId;

  // Definitive targeted DB states resolve immediately regardless of whether another newer turn holds a lease.
  if (requestedClientReqId && requestedUser && latestSession) {
    if (requestedAssistant) {
      const aiPolicy = parseJsonWithSchema(
        latestSession.aiPolicySnapshotJson,
        AiPolicySnapshotSchema
      );
      return makeOneShotSseResponse("done", {
        userMessage: toMessageDto(requestedUser, true),
        assistantMessage: toMessageDto(requestedAssistant, false),
        budget: {
          turnsUsed: latestSession.aiTurnsUsed,
          turnsRemaining: Math.max(0, aiPolicy.maxTurns - latestSession.aiTurnsUsed),
          tokensUsed: latestSession.aiTokensUsed,
          tokensRemaining: Math.max(0, aiPolicy.maxTokens - latestSession.aiTokensUsed),
        },
      });
    }
    if (requestedSuperseded) {
      const cachedError =
        localMatchesReqId && candidateLocalTurn?.done && candidateLocalTurn.error
          ? candidateLocalTurn.error
          : TURN_INCOMPLETE_NOTICE;
      return makeOneShotSseResponse("error", {
        clientRequestId: requestedClientReqId,
        message: cachedError,
      });
    }
  }

  // Only serve the local in-memory turn if it matches the authoritative DB lease (when active)
  // AND requestedClientReqId (when supplied), OR if completed and either explicitly targeted by
  // requestedClientReqId or strictly fresher than parsedAfterSeq on generic page-load replay.
  const localCompletedIsFresh = Boolean(
    candidateLocalTurn?.done &&
      localMatchesReqId &&
      (requestedClientReqId
        ? true
        : (!latestUser || candidateLocalTurn.userMessageId === latestUser.id) &&
          (parsedAfterSeq === null ||
            (candidateLocalTurn.assistantMessage
              ? candidateLocalTurn.assistantMessage.seq > parsedAfterSeq
              : Boolean(
                  candidateLocalTurn.error &&
                    candidateLocalTurn.userMessage &&
                    candidateLocalTurn.userMessage.seq > parsedAfterSeq
                ))))
  );
  const turn =
    candidateLocalTurn &&
    localMatchesReqId &&
    (activeLeaseValid
      ? candidateLocalTurn.turnToken === latestSession!.activeChatTurnToken
      : localCompletedIsFresh)
      ? candidateLocalTurn
      : undefined;

  if (!turn) {
    // Reconcile a committed ASSISTANT reply on generic reload when no lease is active.
    if (
      !requestedClientReqId &&
      !activeLeaseValid &&
      latestSession &&
      parsedAfterSeq !== null &&
      latestAssistant &&
      latestAssistant.seq > parsedAfterSeq
    ) {
      const aiPolicy = parseJsonWithSchema(
        latestSession.aiPolicySnapshotJson,
        AiPolicySnapshotSchema
      );
      return makeOneShotSseResponse("done", {
        ...(pairedUserForAssistant
          ? { userMessage: toMessageDto(pairedUserForAssistant, true) }
          : {}),
        assistantMessage: toMessageDto(latestAssistant, false),
        budget: {
          turnsUsed: latestSession.aiTurnsUsed,
          turnsRemaining: Math.max(0, aiPolicy.maxTurns - latestSession.aiTurnsUsed),
          tokensUsed: latestSession.aiTokensUsed,
          tokensRemaining: Math.max(0, aiPolicy.maxTokens - latestSession.aiTokensUsed),
        },
      });
    }

    // If the targeted prompt WAS admitted to DB, has no paired assistant, and no lease is active,
    // its turn definitively ended without an assistant reply.
    if (requestedClientReqId && requestedUser && !activeLeaseValid) {
      return makeOneShotSseResponse("error", {
        clientRequestId: requestedClientReqId,
        message: TURN_INCOMPLETE_NOTICE,
      });
    }

    if (!activeLeaseValid) {
      return new Response(null, { status: 204 });
    }

    // If caller targeted a clientRequestId not yet in DB while a lease IS active:
    // - If this pod already started a local turn under that exact lease for a DIFFERENT request,
    //   then the targeted request is definitively not the lease holder -> return 204.
    // - Otherwise, the active lease may belong to this request between lease-acquire and USER
    //   admission (on this pod or another replica), so wait on the lease instead of returning 204!
    if (
      requestedClientReqId &&
      !requestedUser &&
      candidateLocalTurn &&
      candidateLocalTurn.turnToken === latestSession!.activeChatTurnToken &&
      candidateLocalTurn.userMessage?.clientRequestId &&
      candidateLocalTurn.userMessage.clientRequestId !== requestedClientReqId
    ) {
      return new Response(null, { status: 204 });
    }

    const baselineSeq = requestedUser
      ? requestedUser.seq
      : parsedAfterSeq !== null
        ? parsedAfterSeq
        : Math.max(latestUser?.seq ?? 0, latestAssistant?.seq ?? 0);
    const aiPolicy = parseJsonWithSchema(
      latestSession!.aiPolicySnapshotJson,
      AiPolicySnapshotSchema
    );
    const encoder = new TextEncoder();
    let closed = false;

    const remoteStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, data: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(
              encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
            );
          } catch {
            closed = true;
          }
        };
        const sendKeepalive = () => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            closed = true;
          }
        };

        try {
          const deadline = Date.now() + 135_000;
          let trackedUser: AiMessageRow | null = requestedUser;
          let emittedUser = false;
          let tickCount = 0;

          while (!closed && !req.signal.aborted && Date.now() < deadline) {
            if (requestedClientReqId) {
              const snap = await prisma.$transaction(async (tx) => {
                let u = trackedUser;
                if (!u) {
                  u = await findUserMessageByClientRequestId(
                    tx,
                    auth.session.id,
                    requestedClientReqId
                  );
                }
                const paired = u
                  ? await findPairedAssistantForUser(tx, auth.session.id, u.seq)
                  : { assistant: null, supersededByNextUser: false };
                const s = await tx.interviewSession.findUnique({
                  where: { id: auth.session.id },
                  select: {
                    activeChatTurnToken: true,
                    activeChatTurnExpiresAt: true,
                    aiTurnsUsed: true,
                    aiTokensUsed: true,
                  },
                });
                return {
                  foundUser: u,
                  pairedAssistant: paired.assistant,
                  superseded: paired.supersededByNextUser,
                  curSess: s,
                };
              }, snapshotTxOpts);

              if (snap.foundUser) {
                trackedUser = snap.foundUser;
                if (!emittedUser) {
                  emittedUser = true;
                  send("user", { userMessage: toMessageDto(trackedUser, true) });
                }
              }

              if (trackedUser && snap.pairedAssistant && snap.curSess) {
                send("done", {
                  userMessage: toMessageDto(trackedUser, true),
                  assistantMessage: toMessageDto(snap.pairedAssistant, false),
                  budget: {
                    turnsUsed: snap.curSess.aiTurnsUsed,
                    turnsRemaining: Math.max(0, aiPolicy.maxTurns - snap.curSess.aiTurnsUsed),
                    tokensUsed: snap.curSess.aiTokensUsed,
                    tokensRemaining: Math.max(0, aiPolicy.maxTokens - snap.curSess.aiTokensUsed),
                  },
                });
                break;
              }

              if (trackedUser && snap.superseded) {
                send("error", {
                  clientRequestId: requestedClientReqId,
                  message: TURN_INCOMPLETE_NOTICE,
                });
                break;
              }

              // If we are still waiting on pre-admission and this pod now has a live turn for a
              // DIFFERENT clientRequestId under the exact active lease, conclude not_found immediately.
              const liveLocal = getActiveTurn(auth.session.id);
              if (
                !trackedUser &&
                snap.curSess?.activeChatTurnToken &&
                liveLocal &&
                liveLocal.turnToken === snap.curSess.activeChatTurnToken &&
                liveLocal.userMessage?.clientRequestId &&
                liveLocal.userMessage.clientRequestId !== requestedClientReqId
              ) {
                send("not_found", { clientRequestId: requestedClientReqId });
                break;
              }

              const stillLeased = Boolean(
                snap.curSess?.activeChatTurnToken &&
                  snap.curSess.activeChatTurnExpiresAt &&
                  snap.curSess.activeChatTurnExpiresAt.getTime() > Date.now()
              );
              if (!stillLeased) {
                // Final Serializable check after lease release — includes activeChatTurnToken/ExpiresAt
                // so a lease handoff (Lease A releases -> delayed target B acquires Lease B and inserts
                // USER B between snapshots) continues polling instead of falsely emitting an error.
                const finalSnap = await prisma.$transaction(async (tx) => {
                  let u = trackedUser;
                  if (!u) {
                    u = await findUserMessageByClientRequestId(
                      tx,
                      auth.session.id,
                      requestedClientReqId
                    );
                  }
                  const paired = u
                    ? await findPairedAssistantForUser(tx, auth.session.id, u.seq)
                    : { assistant: null, supersededByNextUser: false };
                  const s = await tx.interviewSession.findUnique({
                    where: { id: auth.session.id },
                    select: {
                      activeChatTurnToken: true,
                      activeChatTurnExpiresAt: true,
                      aiTurnsUsed: true,
                      aiTokensUsed: true,
                    },
                  });
                  return {
                    u,
                    a: paired.assistant,
                    superseded: paired.supersededByNextUser,
                    s,
                  };
                }, snapshotTxOpts);

                const finalStillLeased = Boolean(
                  finalSnap.s?.activeChatTurnToken &&
                    finalSnap.s.activeChatTurnExpiresAt &&
                    finalSnap.s.activeChatTurnExpiresAt.getTime() > Date.now()
                );

                if (finalSnap.u && finalSnap.a && finalSnap.s) {
                  send("done", {
                    userMessage: toMessageDto(finalSnap.u, true),
                    assistantMessage: toMessageDto(finalSnap.a, false),
                    budget: {
                      turnsUsed: finalSnap.s.aiTurnsUsed,
                      turnsRemaining: Math.max(0, aiPolicy.maxTurns - finalSnap.s.aiTurnsUsed),
                      tokensUsed: finalSnap.s.aiTokensUsed,
                      tokensRemaining: Math.max(0, aiPolicy.maxTokens - finalSnap.s.aiTokensUsed),
                    },
                  });
                  break;
                } else if (finalSnap.u && finalSnap.superseded) {
                  if (!emittedUser) {
                    emittedUser = true;
                    send("user", { userMessage: toMessageDto(finalSnap.u, true) });
                  }
                  send("error", {
                    clientRequestId: requestedClientReqId,
                    message: TURN_INCOMPLETE_NOTICE,
                  });
                  break;
                } else if (finalSnap.u) {
                  trackedUser = finalSnap.u;
                  if (!emittedUser) {
                    emittedUser = true;
                    send("user", { userMessage: toMessageDto(finalSnap.u, true) });
                  }
                  if (finalStillLeased) {
                    // Target prompt was newly admitted under a live lease handoff; keep waiting!
                    await new Promise((r) => setTimeout(r, 350));
                    continue;
                  }
                  const errLocal = getActiveTurn(auth.session.id);
                  const errMsg =
                    errLocal?.done &&
                    errLocal.userMessage?.clientRequestId === requestedClientReqId &&
                    errLocal.error
                      ? errLocal.error
                      : TURN_INCOMPLETE_NOTICE;
                  send("error", {
                    clientRequestId: requestedClientReqId,
                    message: errMsg,
                  });
                  break;
                } else if (finalStillLeased) {
                  const liveLocalFinal = getActiveTurn(auth.session.id);
                  if (
                    finalSnap.s?.activeChatTurnToken &&
                    liveLocalFinal &&
                    liveLocalFinal.turnToken === finalSnap.s.activeChatTurnToken &&
                    liveLocalFinal.userMessage?.clientRequestId &&
                    liveLocalFinal.userMessage.clientRequestId !== requestedClientReqId
                  ) {
                    send("not_found", { clientRequestId: requestedClientReqId });
                    break;
                  }
                  await new Promise((r) => setTimeout(r, 350));
                  continue;
                } else {
                  send("not_found", { clientRequestId: requestedClientReqId });
                  break;
                }
              }
            } else {
              // Generic reload replay (no clientRequestId): wait for newer ASSISTANT or lease release.
              const { newerAssistant, pairedUser, curSess } = await prisma.$transaction(async (tx) => {
                const a = await tx.aiMessage.findFirst({
                  where: {
                    sessionId: auth.session.id,
                    role: "ASSISTANT",
                    seq: { gt: baselineSeq },
                  },
                  orderBy: { seq: "asc" },
                });
                const u = a
                  ? await tx.aiMessage.findFirst({
                      where: {
                        sessionId: auth.session.id,
                        role: "USER",
                        seq: { lt: a.seq },
                      },
                      orderBy: { seq: "desc" },
                    })
                  : null;
                const s = await tx.interviewSession.findUnique({
                  where: { id: auth.session.id },
                  select: {
                    activeChatTurnToken: true,
                    activeChatTurnExpiresAt: true,
                    aiTurnsUsed: true,
                    aiTokensUsed: true,
                  },
                });
                return { newerAssistant: a, pairedUser: u, curSess: s };
              }, snapshotTxOpts);

              if (newerAssistant && curSess) {
                send("done", {
                  ...(pairedUser ? { userMessage: toMessageDto(pairedUser, true) } : {}),
                  assistantMessage: toMessageDto(newerAssistant, false),
                  budget: {
                    turnsUsed: curSess.aiTurnsUsed,
                    turnsRemaining: Math.max(0, aiPolicy.maxTurns - curSess.aiTurnsUsed),
                    tokensUsed: curSess.aiTokensUsed,
                    tokensRemaining: Math.max(0, aiPolicy.maxTokens - curSess.aiTokensUsed),
                  },
                });
                break;
              }

              const stillLeased = Boolean(
                curSess?.activeChatTurnToken &&
                  curSess.activeChatTurnExpiresAt &&
                  curSess.activeChatTurnExpiresAt.getTime() > Date.now()
              );
              if (!stillLeased) {
                const finalSnap = await prisma.$transaction(async (tx) => {
                  const a = await tx.aiMessage.findFirst({
                    where: {
                      sessionId: auth.session.id,
                      role: "ASSISTANT",
                      seq: { gt: baselineSeq },
                    },
                    orderBy: { seq: "asc" },
                  });
                  const u = a
                    ? await tx.aiMessage.findFirst({
                        where: {
                          sessionId: auth.session.id,
                          role: "USER",
                          seq: { lt: a.seq },
                        },
                        orderBy: { seq: "desc" },
                      })
                    : null;
                  const s = await tx.interviewSession.findUnique({
                    where: { id: auth.session.id },
                    select: {
                      activeChatTurnToken: true,
                      activeChatTurnExpiresAt: true,
                      aiTurnsUsed: true,
                      aiTokensUsed: true,
                    },
                  });
                  return { s, a, u };
                }, snapshotTxOpts);

                const finalStillLeased = Boolean(
                  finalSnap.s?.activeChatTurnToken &&
                    finalSnap.s.activeChatTurnExpiresAt &&
                    finalSnap.s.activeChatTurnExpiresAt.getTime() > Date.now()
                );

                if (finalSnap.a && finalSnap.s) {
                  send("done", {
                    ...(finalSnap.u ? { userMessage: toMessageDto(finalSnap.u, true) } : {}),
                    assistantMessage: toMessageDto(finalSnap.a, false),
                    budget: {
                      turnsUsed: finalSnap.s.aiTurnsUsed,
                      turnsRemaining: Math.max(0, aiPolicy.maxTurns - finalSnap.s.aiTurnsUsed),
                      tokensUsed: finalSnap.s.aiTokensUsed,
                      tokensRemaining: Math.max(0, aiPolicy.maxTokens - finalSnap.s.aiTokensUsed),
                    },
                  });
                  break;
                } else if (finalStillLeased) {
                  // A new lease handoff became active between snapshots; continue polling!
                  await new Promise((r) => setTimeout(r, 350));
                  continue;
                } else {
                  const errUser = await prisma.aiMessage.findFirst({
                    where: { sessionId: auth.session.id, role: "USER" },
                    orderBy: { seq: "desc" },
                    select: { contextMetaJson: true },
                  });
                  const errReqId = extractClientRequestId(errUser?.contextMetaJson);
                  send("error", {
                    ...(errReqId ? { clientRequestId: errReqId } : {}),
                    message: TURN_INCOMPLETE_NOTICE,
                  });
                  break;
                }
              }
            }

            tickCount += 1;
            if (tickCount % 14 === 0) {
              sendKeepalive();
            }
            await new Promise((r) => setTimeout(r, 350));
          }
        } finally {
          closed = true;
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
      },
      cancel() {
        closed = true;
      },
    });

    return new Response(remoteStream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  }

  const encoder = new TextEncoder();
  let closed = false;
  let onDelta: ((chunk: string) => void) | null = null;
  let onDone: ((payload: Record<string, unknown>) => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          closed = true;
        }
      };

      const localReqId = turn.userMessage?.clientRequestId;
      if (turn.userMessage) {
        send("user", { userMessage: turn.userMessage });
      }
      if (turn.accumulated) {
        send("delta", { text: turn.accumulated });
      }
      if (turn.done) {
        if (turn.error) {
          send("error", {
            ...(localReqId ? { clientRequestId: localReqId } : {}),
            message: turn.error,
          });
        } else {
          send("done", {
            ...(turn.userMessage ? { userMessage: turn.userMessage } : {}),
            assistantMessage: turn.assistantMessage,
            budget: turn.budget,
            compactedHistory: turn.compactedHistory,
          });
        }
        controller.close();
        return;
      }

      onDelta = (text) => send("delta", { text });
      onDone = (payload) => {
        if (payload.error) {
          send("error", {
            ...(localReqId ? { clientRequestId: localReqId } : {}),
            message: payload.error,
          });
        } else {
          send("done", {
            ...(turn.userMessage ? { userMessage: turn.userMessage } : {}),
            ...payload,
          });
        }
        closed = true;
        try {
          controller.close();
        } catch {
          // ignore
        }
      };
      turn.emitter.on("delta", onDelta);
      turn.emitter.on("done", onDone);
    },
    cancel() {
      closed = true;
      if (onDelta) turn.emitter.off("delta", onDelta);
      if (onDone) turn.emitter.off("done", onDone);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}

export async function POST(req: Request) {
  const auth = await requireCandidateSession();
  if ("error" in auth) return auth.error;

  // Synchronous local mutex BEFORE any async DB calls prevents same-pod concurrent turn races
  const turnLockToken = tryAcquireInFlightSlot(auth.session.id);
  if (!turnLockToken) {
    return Response.json(
      { error: "An AI response is already streaming for this session. Please wait for it to finish." },
      { status: 409 }
    );
  }

  let delegatedLockToStream = false;
  let dbLeaseAcquired = false;
  let leaseRenewer: ReturnType<typeof setInterval> | null = null;
  try {
    // Cross-pod atomic DB lease prevents concurrent turns across multiple Kubernetes replicas
    dbLeaseAcquired = await claimChatTurnLease(auth.session.id, turnLockToken);
    if (!dbLeaseAcquired) {
      return Response.json(
        { error: "An AI response is already streaming for this session. Please wait for it to finish." },
        { status: 409 }
      );
    }
    // Renew lease every 30s while LLM call is active so slow responses never allow concurrent turns
    leaseRenewer = setInterval(() => {
      void renewChatTurnLease(auth.session.id, turnLockToken);
    }, 30_000);

  const latest = await checkAndEnforceTimeout(auth.session.id);
  if (!latest || latest.status !== "ACTIVE") {
    return Response.json({ error: "Interview session is not active." }, { status: 409 });
  }

  let body: z.infer<typeof ChatRequestSchema>;
  try {
    body = ChatRequestSchema.parse(await req.json());
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Invalid chat payload" },
      { status: 400 }
    );
  }

  const aiPolicy = parseJsonWithSchema(latest.aiPolicySnapshotJson, AiPolicySnapshotSchema);
  const problemSnapshot = parseJsonWithSchema(latest.problemSnapshotJson, ProblemSnapshotSchema);
  const wantsStreamEarly =
    req.headers.get("accept")?.includes("text/event-stream") ||
    new URL(req.url).searchParams.get("stream") === "1";

  // Server-side idempotency on clientRequestId (checked BEFORE budget gates while holding the
  // exclusive cross-replica turn lease): retrying a previously admitted request never creates
  // a duplicate USER row or consumes a second AI turn/token charge.
  if (body.clientRequestId) {
    const existingReqUser = await findUserMessageByClientRequestId(
      prisma,
      latest.id,
      body.clientRequestId
    );
    if (existingReqUser) {
      const paired = await findPairedAssistantForUser(prisma, latest.id, existingReqUser.seq);
      if (paired.assistant) {
        const idempotentPayload = {
          userMessage: toMessageDto(existingReqUser, true),
          assistantMessage: toMessageDto(paired.assistant, false),
          budget: {
            turnsUsed: latest.aiTurnsUsed,
            turnsRemaining: Math.max(0, aiPolicy.maxTurns - latest.aiTurnsUsed),
            tokensUsed: latest.aiTokensUsed,
            tokensRemaining: Math.max(0, aiPolicy.maxTokens - latest.aiTokensUsed),
          },
        };
        if (wantsStreamEarly) {
          return makeOneShotSseResponse("done", idempotentPayload);
        }
        return Response.json(idempotentPayload);
      }
      if (wantsStreamEarly) {
        return makeOneShotSseResponse("error", {
          clientRequestId: body.clientRequestId,
          message: TURN_INCOMPLETE_NOTICE,
        });
      }
      return Response.json({ error: TURN_INCOMPLETE_NOTICE }, { status: 409 });
    }
  }

  const remainingTokens = Math.max(0, aiPolicy.maxTokens - latest.aiTokensUsed);
  if (remainingTokens < 64) {
    return Response.json(
      {
        error: `AI assistant token budget reached (${aiPolicy.maxTokens} tokens max). You can continue editing and running tests directly.`,
      },
      { status: 429 }
    );
  }

  // Because claimChatTurnLease() holds an exclusive cross-replica DB lease for this session,
  // checking aiTurnsUsed here is race-free AND incrementing aiTurnsUsed ONLY upon committing
  // the ASSISTANT response ensures a Pod crash mid-stream never permanently leaks a turn.
  if (latest.aiTurnsUsed >= aiPolicy.maxTurns || latest.aiTokensUsed >= aiPolicy.maxTokens) {
    return Response.json(
      {
        error: `AI assistant budget reached (${aiPolicy.maxTurns} turns / ${aiPolicy.maxTokens} tokens max). You can continue editing and running tests directly.`,
      },
      { status: 429 }
    );
  }

  const shouldAttachTestOutput = body.includeLastTestOutput || mentionsTestOutput(body.message);

  const [files, historyRecords, lastVisibleRun] = await Promise.all([
    prisma.workspaceFile.findMany({ where: { sessionId: latest.id }, orderBy: { path: "asc" } }),
    prisma.aiMessage.findMany({
      where: { sessionId: latest.id },
      orderBy: { seq: "asc" },
    }),
    shouldAttachTestOutput
      ? prisma.executionRun.findFirst({
          where: { sessionId: latest.id, kind: "VISIBLE" },
          orderBy: { seq: "desc" },
        })
      : Promise.resolve(null),
  ]);

  const revealedIds = new Set<string>(
    (() => {
      try {
        return JSON.parse(latest.revealedPhaseIdsJson || "[]") as string[];
      } catch {
        return [];
      }
    })()
  );
  const revealedPhaseBriefs = (problemSnapshot.hiddenPhases ?? [])
    .filter((ph) => revealedIds.has(ph.id))
    .map((ph) => ({
      title: ph.title,
      content: ph.files
        .filter((f) => f.readOnly && f.path.toLowerCase().endsWith(".md"))
        .map((f) => f.content)
        .join("\n\n"),
    }))
    .filter((ph) => ph.content.trim().length > 0);

  const workspacePathSet = new Set(files.map((f) => f.path));
  const candidateVisibleFiles = [
    ...files.map((f) => ({ path: f.path, content: f.content })),
    ...problemSnapshot.visibleTests
      .filter((t) => !workspacePathSet.has(t.path))
      .map((t) => ({ path: t.path, content: t.content })),
  ];

  const activeFile =
    aiPolicy.allowFileContext && body.activeFilePath
      ? candidateVisibleFiles.find((f) => f.path === body.activeFilePath) ?? null
      : null;

  const lastTestText = lastVisibleRun
    ? [
        `Status: ${lastVisibleRun.status} (${lastVisibleRun.passedCount}/${lastVisibleRun.totalCount})`,
        lastVisibleRun.stdout,
        lastVisibleRun.stderr,
      ]
        .filter(Boolean)
        .join("\n")
    : null;

  const reviewNote = latest.pendingAiReviewNote;

  const promptInput = {
    problemTitle: problemSnapshot.title,
    problemDescriptionMd: problemSnapshot.descriptionMd,
    assistantContext: problemSnapshot.assistantContext || "",
    revealedPhaseBriefs,
    language: problemSnapshot.language,
    systemPrompt: aiPolicy.systemPrompt,
    visibleFilePaths: candidateVisibleFiles.map((f) => f.path),
    activeFile: activeFile ? { path: activeFile.path, content: activeFile.content } : null,
    selectedCode: body.selectedCode,
    lastVisibleTestOutput: lastTestText,
    planMode: body.planMode,
    reviewNote,
    // Independent context compaction window, decoupled from cumulative session token budget
    maxContextTokens: 16_000,
    history: historyRecords.map((h) => ({
      role: h.role === "USER" ? ("user" as const) : ("assistant" as const),
      content: h.content,
    })),
    userMessage: body.message.trim(),
  };

  // Pre-validate budget BEFORE consuming pendingAiReviewNote or recording a USER message
  const frozenModelConfig = toRuntimeModelConfig(auth.session.codingModel, aiPolicy.codingModel);
  const builtPromptForBudget = buildCodingPrompt(promptInput);
  // Apply a 1.5x conservative upper-bound margin on rough character-based input estimation
  // so tokenizer variance across providers does not cause single-turn budget overrun.
  const estimatedInputTokens = Math.ceil(
    estimateTokensRough(
      builtPromptForBudget.system +
        builtPromptForBudget.messages.map((m) => m.content).join("\n")
    ) * 1.5
  );
  const remainingAfterInput = remainingTokens - estimatedInputTokens;
  if (remainingAfterInput < 64) {
    return Response.json(
      {
        error: `Remaining AI token budget (${remainingTokens} tokens) is insufficient for this request (~${estimatedInputTokens} input tokens).`,
      },
      { status: 429 }
    );
  }

  const runtimeModelConfig = {
    ...frozenModelConfig,
    maxOutputTokens: Math.max(
      64,
      Math.min(frozenModelConfig.maxOutputTokens, remainingAfterInput)
    ),
  };

  // Atomically serialize prompt admission against submission freeze, deadline expiry,
  // active lease ownership, and budget limits in a single DB transaction before starting inference.
  const promptPayload = {
    activeFilePath: activeFile?.path ?? null,
    planMode: body.planMode,
    preview: body.message.slice(0, 160),
  };
  const admitted = await prisma.$transaction(async (tx) => {
    const now = new Date();
    const locked = await tx.interviewSession.updateMany({
      where: {
        id: latest.id,
        status: "ACTIVE",
        activeChatTurnToken: turnLockToken,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        aiTurnsUsed: { lt: aiPolicy.maxTurns },
        aiTokensUsed: { lt: aiPolicy.maxTokens },
      },
      data: {
        lastSeq: { increment: 1 },
        ...(reviewNote ? { pendingAiReviewNote: null } : {}),
      },
    });
    if (locked.count === 0) {
      const cur = await tx.interviewSession.findUnique({
        where: { id: latest.id },
        select: { status: true, expiresAt: true, aiTurnsUsed: true, aiTokensUsed: true },
      });
      if (!cur || cur.status !== "ACTIVE" || (cur.expiresAt && cur.expiresAt <= now)) {
        return { kind: "NOT_ACTIVE" as const };
      }
      if (cur.aiTurnsUsed >= aiPolicy.maxTurns || cur.aiTokensUsed >= aiPolicy.maxTokens) {
        return { kind: "BUDGET" as const };
      }
      return { kind: "LEASE_LOST" as const };
    }

    const row = await tx.interviewSession.findUnique({
      where: { id: latest.id },
      select: { lastSeq: true },
    });
    const seq = row!.lastSeq;
    const evtRecord = await tx.timelineEvent.create({
      data: {
        sessionId: latest.id,
        seq,
        type: "AI_PROMPT",
        actorRole: "CANDIDATE",
        visibility: "INTERVIEWER_ONLY",
        payloadJson: JSON.stringify(promptPayload),
      },
    });
    const msgRecord = await tx.aiMessage.create({
      data: {
        sessionId: latest.id,
        seq,
        role: "USER",
        content: body.message.trim(),
        planMode: body.planMode,
        contextMetaJson: JSON.stringify({
          activeFile: activeFile?.path ?? null,
          hasSelection: Boolean(body.selectedCode?.trim()),
          includedLastError: Boolean(lastTestText),
          planMode: body.planMode,
          ...(body.clientRequestId ? { clientRequestId: body.clientRequestId } : {}),
        }),
        modelId: frozenModelConfig.modelId,
      },
    });
    return { kind: "ADMITTED" as const, evtRecord, msgRecord };
  });

  if (admitted.kind === "NOT_ACTIVE") {
    return Response.json(
      { error: "Interview session is no longer active." },
      { status: 409 }
    );
  }
  if (admitted.kind === "BUDGET") {
    return Response.json(
      {
        error: `AI assistant budget reached (${aiPolicy.maxTurns} turns / ${aiPolicy.maxTokens} tokens max). You can continue editing and running tests directly.`,
      },
      { status: 429 }
    );
  }
  if (admitted.kind === "LEASE_LOST") {
    return Response.json(
      { error: "AI turn lease was superseded. Please retry your request." },
      { status: 409 }
    );
  }

  broadcastTimelineEvent({
    id: admitted.evtRecord.id,
    sessionId: admitted.evtRecord.sessionId,
    seq: admitted.evtRecord.seq,
    type: "AI_PROMPT",
    actorRole: "CANDIDATE",
    visibility: "INTERVIEWER_ONLY",
    payload: promptPayload,
    createdAt: admitted.evtRecord.createdAt.toISOString(),
  });
  const userMessageRecord = admitted.msgRecord;

  const wantsStream =
    req.headers.get("accept")?.includes("text/event-stream") ||
    new URL(req.url).searchParams.get("stream") === "1";

  const persistCompletion = async (aiReply: Awaited<ReturnType<typeof runCodingAssistant>>) => {
    const totalTokensDelta = aiReply.inputTokens + aiReply.outputTokens;
    const responsePayload = {
      modelId: frozenModelConfig.modelId,
      planMode: body.planMode,
      inputTokens: aiReply.inputTokens,
      outputTokens: aiReply.outputTokens,
      latencyMs: aiReply.latencyMs,
      compactedHistory: Boolean(aiReply.compactedHistory),
    };

    // Single atomic, lease-guarded transaction: commits turn/token/cost increments, clears
    // activeChatTurnToken, appends AI_RESPONSE event, and inserts ASSISTANT message together.
    // A crash or DB error rolls back everything; a stale lease owner is rejected cleanly.
    const committed = await prisma.$transaction(async (tx) => {
      const claimed = await tx.interviewSession.updateMany({
        where: {
          id: latest.id,
          activeChatTurnToken: turnLockToken,
          aiTurnsUsed: { lt: aiPolicy.maxTurns },
        },
        data: {
          aiTurnsUsed: { increment: 1 },
          aiTokensUsed: { increment: totalTokensDelta },
          estimatedCodingCostUsd: { increment: aiReply.estimatedCostUsd },
          lastSeq: { increment: 1 },
          activeChatTurnToken: null,
          activeChatTurnExpiresAt: null,
        },
      });
      if (claimed.count === 0) {
        return null;
      }

      const refreshed = await tx.interviewSession.findUnique({
        where: { id: latest.id },
        select: { lastSeq: true, aiTurnsUsed: true, aiTokensUsed: true },
      });
      if (!refreshed) return null;

      const assistantEvt = await tx.timelineEvent.create({
        data: {
          sessionId: latest.id,
          seq: refreshed.lastSeq,
          type: "AI_RESPONSE",
          actorRole: "SYSTEM",
          visibility: "INTERVIEWER_ONLY",
          payloadJson: JSON.stringify(responsePayload),
        },
      });

      const assistantRecord = await tx.aiMessage.create({
        data: {
          sessionId: latest.id,
          seq: refreshed.lastSeq,
          role: "ASSISTANT",
          content: aiReply.content,
          planMode: body.planMode,
          modelId: frozenModelConfig.modelId,
          inputTokens: aiReply.inputTokens,
          outputTokens: aiReply.outputTokens,
          latencyMs: aiReply.latencyMs,
          estimatedCostUsd: aiReply.estimatedCostUsd,
        },
      });

      return { assistantEvt, assistantRecord, refreshed };
    });

    if (!committed) {
      throw new Error("AI turn lease expired or was superseded before commit.");
    }

    // Broadcast ONLY after transaction commit succeeds
    broadcastTimelineEvent({
      id: committed.assistantEvt.id,
      sessionId: committed.assistantEvt.sessionId,
      seq: committed.assistantEvt.seq,
      type: "AI_RESPONSE",
      actorRole: "SYSTEM",
      visibility: "INTERVIEWER_ONLY",
      payload: responsePayload,
      createdAt: committed.assistantEvt.createdAt.toISOString(),
    });

    const { assistantRecord, refreshed } = committed;
    return {
      userMessage: {
        id: userMessageRecord.id,
        seq: userMessageRecord.seq,
        role: userMessageRecord.role,
        content: userMessageRecord.content,
        planMode: userMessageRecord.planMode,
        ...(body.clientRequestId ? { clientRequestId: body.clientRequestId } : {}),
        appliedCount: 0,
        hunksKept: 0,
        hunksUndone: 0,
        createdAt: userMessageRecord.createdAt.toISOString(),
      },
      assistantMessage: {
        id: assistantRecord.id,
        seq: assistantRecord.seq,
        role: assistantRecord.role,
        content: assistantRecord.content,
        planMode: assistantRecord.planMode,
        appliedCount: 0,
        hunksKept: 0,
        hunksUndone: 0,
        createdAt: assistantRecord.createdAt.toISOString(),
      },
      budget: {
        turnsUsed: refreshed.aiTurnsUsed,
        turnsRemaining: Math.max(0, aiPolicy.maxTurns - refreshed.aiTurnsUsed),
        tokensUsed: refreshed.aiTokensUsed,
        tokensRemaining: Math.max(0, aiPolicy.maxTokens - refreshed.aiTokensUsed),
      },
      compactedHistory: Boolean(aiReply.compactedHistory),
    };
  };

  const handleProviderError = async (err: unknown): Promise<string> => {
    const rawDetail = err instanceof Error ? err.message : String(err);
    // Role-separated diagnostics: exact error goes to Interviewer Console ONLY
    await appendTimelineEvent({
      sessionId: latest.id,
      type: "AI_ERROR",
      actorRole: "SYSTEM",
      visibility: "INTERVIEWER_ONLY",
      payload: {
        modelName: frozenModelConfig.name,
        provider: frozenModelConfig.provider,
        diagnostic: redactDiagnosticSecrets(rawDetail),
      },
    }).catch(() => undefined);
    // Candidate receives a calm, non-leaking availability notice
    return "The AI assistant is temporarily unavailable. You can continue coding and running tests, or notify your interviewer.";
  };

  if (wantsStream) {
    const userMessageDto = {
      id: userMessageRecord.id,
      seq: userMessageRecord.seq,
      role: userMessageRecord.role,
      content: userMessageRecord.content,
      planMode: userMessageRecord.planMode,
      ...(body.clientRequestId ? { clientRequestId: body.clientRequestId } : {}),
      appliedCount: 0,
      hunksKept: 0,
      hunksUndone: 0,
      createdAt: userMessageRecord.createdAt.toISOString(),
    };
    startActiveTurn(latest.id, userMessageRecord.id, turnLockToken, userMessageDto);
    delegatedLockToStream = true;
    const encoder = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, data: unknown) => {
          try {
            controller.enqueue(
              encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
            );
          } catch {
            // client disconnected; turn continues to completion for replay
          }
        };

        send("user", { userMessage: userMessageDto });

        let turnFinished = false;
        try {
          const aiReply = await streamCodingAssistant(
            runtimeModelConfig,
            promptInput,
            (delta) => {
              pushTurnDelta(latest.id, delta);
              send("delta", { text: delta });
            }
          );
          const donePayload = await persistCompletion(aiReply);
          turnFinished = true;
          finishActiveTurn(latest.id, {
            assistantMessage: donePayload.assistantMessage,
            budget: donePayload.budget,
            compactedHistory: donePayload.compactedHistory,
          });
          send("done", donePayload);
        } catch (err) {
          const safeMsg = await handleProviderError(err).catch(
            () =>
              "The AI assistant is temporarily unavailable. You can continue coding and running tests, or notify your interviewer."
          );
          turnFinished = true;
          finishActiveTurn(latest.id, { error: safeMsg });
          send("error", {
            ...(body.clientRequestId ? { clientRequestId: body.clientRequestId } : {}),
            message: safeMsg,
          });
        } finally {
          if (!turnFinished) {
            finishActiveTurn(latest.id, {
              error: "The AI assistant turn terminated unexpectedly.",
            });
          }
          if (leaseRenewer) clearInterval(leaseRenewer);
          releaseInFlightSlot(latest.id, turnLockToken);
          await releaseChatTurnLease(latest.id, turnLockToken);
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  }

  try {
    const aiReply = await runCodingAssistant(runtimeModelConfig, promptInput);
    const payload = await persistCompletion(aiReply);
    return Response.json(payload);
  } catch (err) {
    const safeMsg = await handleProviderError(err);
    return Response.json({ error: safeMsg }, { status: 502 });
  }
  } finally {
    if (!delegatedLockToStream) {
      if (leaseRenewer) clearInterval(leaseRenewer);
      releaseInFlightSlot(auth.session.id, turnLockToken);
      if (dbLeaseAcquired) {
        await releaseChatTurnLease(auth.session.id, turnLockToken);
      }
    }
  }
}
