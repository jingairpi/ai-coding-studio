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
import { appendTimelineEvent } from "@/lib/event-bus";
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
  activeFilePath: z.string().max(200).optional().nullable(),
  selectedCode: z.string().max(20_000).optional().nullable(),
  includeLastTestOutput: z.boolean().default(true),
  planMode: z.boolean().default(false),
});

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

  const turn = getActiveTurn(auth.session.id);
  if (!turn) {
    // Cross-replica recovery: if another replica holds an active DB chat lease for this session,
    // wait for the committed ASSISTANT message (or lease release) and emit it over SSE.
    const latestSession = await prisma.interviewSession.findUnique({
      where: { id: auth.session.id },
      select: {
        activeChatTurnToken: true,
        activeChatTurnExpiresAt: true,
        aiPolicySnapshotJson: true,
      },
    });
    const hasRemoteActiveLease = Boolean(
      latestSession?.activeChatTurnToken &&
        latestSession.activeChatTurnExpiresAt &&
        latestSession.activeChatTurnExpiresAt.getTime() > Date.now()
    );
    if (!hasRemoteActiveLease) {
      return new Response(null, { status: 204 });
    }

    const baselineAssistant = await prisma.aiMessage.findFirst({
      where: { sessionId: auth.session.id, role: "ASSISTANT" },
      orderBy: { seq: "desc" },
      select: { seq: true },
    });
    const baselineSeq = baselineAssistant?.seq ?? 0;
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

        try {
          const deadline = Date.now() + 125_000;
          while (!closed && !req.signal.aborted && Date.now() < deadline) {
            const [newerAssistant, curSess] = await Promise.all([
              prisma.aiMessage.findFirst({
                where: {
                  sessionId: auth.session.id,
                  role: "ASSISTANT",
                  seq: { gt: baselineSeq },
                },
                orderBy: { seq: "asc" },
              }),
              prisma.interviewSession.findUnique({
                where: { id: auth.session.id },
                select: {
                  activeChatTurnToken: true,
                  activeChatTurnExpiresAt: true,
                  aiTurnsUsed: true,
                  aiTokensUsed: true,
                },
              }),
            ]);

            if (newerAssistant && curSess) {
              send("done", {
                assistantMessage: {
                  id: newerAssistant.id,
                  seq: newerAssistant.seq,
                  role: newerAssistant.role,
                  content: newerAssistant.content,
                  planMode: newerAssistant.planMode,
                  appliedCount: newerAssistant.appliedCount,
                  hunksKept: newerAssistant.hunksKept,
                  hunksUndone: newerAssistant.hunksUndone,
                  createdAt: newerAssistant.createdAt.toISOString(),
                },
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
              send("error", {
                message:
                  "The previous AI assistant turn did not complete. Your turn budget was preserved; you may retry.",
              });
              break;
            }

            await new Promise((r) => setTimeout(r, 500));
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

      if (turn.accumulated) {
        send("delta", { text: turn.accumulated });
      }
      if (turn.done) {
        if (turn.error) {
          send("error", { message: turn.error });
        } else {
          send("done", {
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
          send("error", { message: payload.error });
        } else {
          send("done", payload);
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

  // Now that the request passed budget checks, consume queued reviewNote & persist USER message
  if (reviewNote) {
    await prisma.interviewSession.update({
      where: { id: latest.id },
      data: { pendingAiReviewNote: null },
    });
  }

  const userEvt = await appendTimelineEvent({
    sessionId: latest.id,
    type: "AI_PROMPT",
    actorRole: "CANDIDATE",
    visibility: "INTERVIEWER_ONLY",
    payload: {
      activeFilePath: activeFile?.path ?? null,
      planMode: body.planMode,
      preview: body.message.slice(0, 160),
    },
  });

  const userMessageRecord = await prisma.aiMessage.create({
    data: {
      sessionId: latest.id,
      seq: userEvt.seq,
      role: "USER",
      content: body.message.trim(),
      planMode: body.planMode,
      contextMetaJson: JSON.stringify({
        activeFile: activeFile?.path ?? null,
        hasSelection: Boolean(body.selectedCode?.trim()),
        includedLastError: Boolean(lastTestText),
        planMode: body.planMode,
      }),
      modelId: frozenModelConfig.modelId,
    },
  });

  const wantsStream =
    req.headers.get("accept")?.includes("text/event-stream") ||
    new URL(req.url).searchParams.get("stream") === "1";

  const persistCompletion = async (aiReply: Awaited<ReturnType<typeof runCodingAssistant>>) => {
    const totalTokensDelta = aiReply.inputTokens + aiReply.outputTokens;
    await prisma.interviewSession.update({
      where: { id: latest.id },
      data: {
        aiTurnsUsed: { increment: 1 },
        aiTokensUsed: { increment: totalTokensDelta },
        estimatedCodingCostUsd: { increment: aiReply.estimatedCostUsd },
      },
    });

    const assistantEvt = await appendTimelineEvent({
      sessionId: latest.id,
      type: "AI_RESPONSE",
      actorRole: "SYSTEM",
      visibility: "INTERVIEWER_ONLY",
      payload: {
        modelId: frozenModelConfig.modelId,
        planMode: body.planMode,
        inputTokens: aiReply.inputTokens,
        outputTokens: aiReply.outputTokens,
        latencyMs: aiReply.latencyMs,
        compactedHistory: Boolean(aiReply.compactedHistory),
      },
    });

    const assistantRecord = await prisma.aiMessage.create({
      data: {
        sessionId: latest.id,
        seq: assistantEvt.seq,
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

    const refreshed = await prisma.interviewSession.findUnique({ where: { id: latest.id } });
    return {
      userMessage: {
        id: userMessageRecord.id,
        seq: userMessageRecord.seq,
        role: userMessageRecord.role,
        content: userMessageRecord.content,
        planMode: userMessageRecord.planMode,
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
        turnsUsed: refreshed?.aiTurnsUsed ?? latest.aiTurnsUsed + 1,
        turnsRemaining: Math.max(
          0,
          aiPolicy.maxTurns - (refreshed?.aiTurnsUsed ?? latest.aiTurnsUsed + 1)
        ),
        tokensUsed: refreshed?.aiTokensUsed ?? latest.aiTokensUsed + totalTokensDelta,
        tokensRemaining: Math.max(
          0,
          aiPolicy.maxTokens - (refreshed?.aiTokensUsed ?? latest.aiTokensUsed + totalTokensDelta)
        ),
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
    startActiveTurn(latest.id, userMessageRecord.id);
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

        send("user", {
          userMessage: {
            id: userMessageRecord.id,
            seq: userMessageRecord.seq,
            role: userMessageRecord.role,
            content: userMessageRecord.content,
            planMode: userMessageRecord.planMode,
            appliedCount: 0,
            hunksKept: 0,
            hunksUndone: 0,
            createdAt: userMessageRecord.createdAt.toISOString(),
          },
        });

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
          send("error", { message: safeMsg });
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
