import { AiPolicySnapshotSchema, parseJsonWithSchema } from "@ais/shared";
import { prisma } from "@/lib/prisma";
import { requireCandidateSession } from "@/lib/session-service";
import { getActiveTurn } from "@/lib/turn-store";
import {
  extractClientRequestId,
  findPairedAssistantForUser,
  findUserMessageByClientRequestId,
  formatBudget,
  makeOneShotSseResponse,
  SSE_HEADERS,
  toMessageDto,
  TURN_INCOMPLETE_NOTICE,
  type AiMessageRow,
} from "./chat-helpers";

const SNAPSHOT_TX_OPTS = { isolationLevel: "Serializable" as const };

function isLeaseActive(
  session: { activeChatTurnToken: string | null; activeChatTurnExpiresAt: Date | null } | null
): boolean {
  return Boolean(
    session?.activeChatTurnToken &&
      session.activeChatTurnExpiresAt &&
      session.activeChatTurnExpiresAt.getTime() > Date.now()
  );
}

async function queryTargetedSnapshot(
  sessionId: string,
  requestedClientReqId: string,
  knownUser: AiMessageRow | null
) {
  return prisma.$transaction(async (tx) => {
    const u =
      knownUser ?? (await findUserMessageByClientRequestId(tx, sessionId, requestedClientReqId));
    const paired = u
      ? await findPairedAssistantForUser(tx, sessionId, u.seq)
      : { assistant: null, supersededByNextUser: false };
    const s = await tx.interviewSession.findUnique({
      where: { id: sessionId },
      select: {
        activeChatTurnToken: true,
        activeChatTurnExpiresAt: true,
        aiTurnsUsed: true,
        aiTokensUsed: true,
      },
    });
    return { u, a: paired.assistant, superseded: paired.supersededByNextUser, s };
  }, SNAPSHOT_TX_OPTS);
}

async function queryGenericSnapshot(sessionId: string, baselineSeq: number) {
  return prisma.$transaction(async (tx) => {
    const a = await tx.aiMessage.findFirst({
      where: { sessionId, role: "ASSISTANT", seq: { gt: baselineSeq } },
      orderBy: { seq: "asc" },
    });
    const u = a
      ? await tx.aiMessage.findFirst({
          where: { sessionId, role: "USER", seq: { lt: a.seq } },
          orderBy: { seq: "desc" },
        })
      : null;
    const s = await tx.interviewSession.findUnique({
      where: { id: sessionId },
      select: {
        activeChatTurnToken: true,
        activeChatTurnExpiresAt: true,
        aiTurnsUsed: true,
        aiTokensUsed: true,
      },
    });
    return { s, a, u };
  }, SNAPSHOT_TX_OPTS);
}

/**
 * Reconnect / replay handler for in-flight streaming AI replies (`GET /api/candidate/chat?replay=1`).
 */
export async function handleChatReplayGet(req: Request): Promise<Response> {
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
          where: { sessionId: auth.session.id, role: "USER", seq: { lt: a.seq } },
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
  }, SNAPSHOT_TX_OPTS);

  const activeLeaseValid = isLeaseActive(latestSession);
  const candidateLocalTurn = getActiveTurn(auth.session.id);
  const localMatchesReqId =
    !requestedClientReqId ||
    candidateLocalTurn?.userMessage?.clientRequestId === requestedClientReqId;

  if (requestedClientReqId && requestedUser && latestSession) {
    if (requestedAssistant) {
      const aiPolicy = parseJsonWithSchema(
        latestSession.aiPolicySnapshotJson,
        AiPolicySnapshotSchema
      );
      return makeOneShotSseResponse("done", {
        userMessage: toMessageDto(requestedUser, true),
        assistantMessage: toMessageDto(requestedAssistant, false),
        budget: formatBudget(aiPolicy, latestSession),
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
        budget: formatBudget(aiPolicy, latestSession),
      });
    }

    if (requestedClientReqId && requestedUser && !activeLeaseValid) {
      return makeOneShotSseResponse("error", {
        clientRequestId: requestedClientReqId,
        message: TURN_INCOMPLETE_NOTICE,
      });
    }

    if (!activeLeaseValid) {
      return new Response(null, { status: 204 });
    }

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
              const snap = await queryTargetedSnapshot(
                auth.session.id,
                requestedClientReqId,
                trackedUser
              );
              if (snap.u) {
                trackedUser = snap.u;
                if (!emittedUser) {
                  emittedUser = true;
                  send("user", { userMessage: toMessageDto(trackedUser, true) });
                }
              }
              if (trackedUser && snap.a && snap.s) {
                send("done", {
                  userMessage: toMessageDto(trackedUser, true),
                  assistantMessage: toMessageDto(snap.a, false),
                  budget: formatBudget(aiPolicy, snap.s),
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

              const liveLocal = getActiveTurn(auth.session.id);
              if (
                !trackedUser &&
                snap.s?.activeChatTurnToken &&
                liveLocal &&
                liveLocal.turnToken === snap.s.activeChatTurnToken &&
                liveLocal.userMessage?.clientRequestId &&
                liveLocal.userMessage.clientRequestId !== requestedClientReqId
              ) {
                send("not_found", { clientRequestId: requestedClientReqId });
                break;
              }

              if (!isLeaseActive(snap.s)) {
                const finalSnap = await queryTargetedSnapshot(
                  auth.session.id,
                  requestedClientReqId,
                  trackedUser
                );
                const finalStillLeased = isLeaseActive(finalSnap.s);

                if (finalSnap.u && finalSnap.a && finalSnap.s) {
                  send("done", {
                    userMessage: toMessageDto(finalSnap.u, true),
                    assistantMessage: toMessageDto(finalSnap.a, false),
                    budget: formatBudget(aiPolicy, finalSnap.s),
                  });
                  break;
                }
                if (finalSnap.u && finalSnap.superseded) {
                  if (!emittedUser) {
                    emittedUser = true;
                    send("user", { userMessage: toMessageDto(finalSnap.u, true) });
                  }
                  send("error", {
                    clientRequestId: requestedClientReqId,
                    message: TURN_INCOMPLETE_NOTICE,
                  });
                  break;
                }
                if (finalSnap.u) {
                  trackedUser = finalSnap.u;
                  if (!emittedUser) {
                    emittedUser = true;
                    send("user", { userMessage: toMessageDto(finalSnap.u, true) });
                  }
                  if (finalStillLeased) {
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
                  send("error", { clientRequestId: requestedClientReqId, message: errMsg });
                  break;
                }
                if (finalStillLeased) {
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
                }
                send("not_found", { clientRequestId: requestedClientReqId });
                break;
              }
            } else {
              const snap = await queryGenericSnapshot(auth.session.id, baselineSeq);
              if (snap.a && snap.s) {
                send("done", {
                  ...(snap.u ? { userMessage: toMessageDto(snap.u, true) } : {}),
                  assistantMessage: toMessageDto(snap.a, false),
                  budget: formatBudget(aiPolicy, snap.s),
                });
                break;
              }

              if (!isLeaseActive(snap.s)) {
                const finalSnap = await queryGenericSnapshot(auth.session.id, baselineSeq);
                if (finalSnap.a && finalSnap.s) {
                  send("done", {
                    ...(finalSnap.u ? { userMessage: toMessageDto(finalSnap.u, true) } : {}),
                    assistantMessage: toMessageDto(finalSnap.a, false),
                    budget: formatBudget(aiPolicy, finalSnap.s),
                  });
                  break;
                }
                if (isLeaseActive(finalSnap.s)) {
                  await new Promise((r) => setTimeout(r, 350));
                  continue;
                }
                const errUser = await prisma.aiMessage.findFirst({
                  where: { sessionId: auth.session.id, role: "USER" },
                  orderBy: { seq: "desc" },
                  select: { clientRequestId: true, contextMetaJson: true },
                });
                const errReqId = extractClientRequestId(errUser);
                send("error", {
                  ...(errReqId ? { clientRequestId: errReqId } : {}),
                  message: TURN_INCOMPLETE_NOTICE,
                });
                break;
              }
            }

            tickCount += 1;
            if (tickCount % 14 === 0) sendKeepalive();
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

    return new Response(remoteStream, { headers: SSE_HEADERS });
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
      if (turn.userMessage) send("user", { userMessage: turn.userMessage });
      if (turn.accumulated) send("delta", { text: turn.accumulated });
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

  return new Response(stream, { headers: SSE_HEADERS });
}
