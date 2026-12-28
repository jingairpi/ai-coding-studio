import {
  buildRevealedWorkspaceBaseline,
  computeRemainingSec,
  computeWorkspaceDiff,
  filterApplicableByPhases,
  FollowUpPromptSchema,
  getApplicableRubric,
  isSessionExpired,
  parseJsonWithSchema,
  ProblemSnapshotSchema,
  RubricSchema,
  AiPolicySnapshotSchema,
  type CodeFile,
  type DeterministicMetrics,
  type FrozenModelConfig,
  type SessionStatus,
} from "@ais/shared";
import { executeInSandbox } from "@ais/sandbox";
import {
  detectCandidateTamperSignals,
  evaluateInterviewWithRubric,
  hasUsableModelKey,
  redactDiagnosticSecrets,
  sha256Hex,
  type RuntimeModelConfig,
} from "@ais/ai";
import { getCandidateCookie } from "./auth.ts";
import {
  appendTimelineEvent,
  appendTimelineEventInTx,
  broadcastTimelineEvent,
} from "./event-bus.ts";
import { ensureDbReady, prisma } from "./prisma.ts";
import type {
  AiMessage,
  ExecutionRun,
  InterviewSession,
  ModelProfile,
  WorkspaceFile,
} from "@prisma/client";
import { z } from "zod";

export function serializeModelProfile(model: ModelProfile) {
  return {
    id: model.id,
    name: model.name,
    provider: model.provider,
    modelId: model.modelId,
    roleScope: model.roleScope,
    baseUrl: model.baseUrl,
    apiKeyEnvVar: model.apiKeyEnvVar,
    hasApiKey: hasUsableModelKey(toRuntimeModelConfig(model)),
    maskedKeyHint: model.maskedKeyHint,
    temperature: model.temperature,
    maxOutputTokens: model.maxOutputTokens,
    inputCostPer1k: model.inputCostPer1k,
    outputCostPer1k: model.outputCostPer1k,
    enabled: model.enabled,
    createdAt: model.createdAt.toISOString(),
    updatedAt: model.updatedAt.toISOString(),
  };
}

export function toRuntimeModelConfig(
  model: ModelProfile,
  frozen?: FrozenModelConfig | null
): RuntimeModelConfig {
  const endpointMatches =
    !frozen ||
    (frozen.provider === model.provider && (frozen.baseUrl ?? null) === (model.baseUrl ?? null));
  return {
    id: frozen?.id ?? model.id,
    name: frozen?.name ?? model.name,
    provider: (frozen?.provider ?? model.provider) as RuntimeModelConfig["provider"],
    modelId: frozen?.modelId ?? model.modelId,
    baseUrl: frozen ? (frozen.baseUrl ?? null) : model.baseUrl,
    // Never forward live credentials from a mutated profile to a different frozen provider/baseUrl
    apiKeyEnvVar: endpointMatches ? model.apiKeyEnvVar : null,
    encryptedApiKey: endpointMatches ? model.encryptedApiKey : null,
    temperature: frozen?.temperature ?? model.temperature,
    maxOutputTokens: frozen?.maxOutputTokens ?? model.maxOutputTokens,
    inputCostPer1k: frozen?.inputCostPer1k ?? model.inputCostPer1k,
    outputCostPer1k: frozen?.outputCostPer1k ?? model.outputCostPer1k,
  };
}

/**
 * Strict allowlist DTO projection for candidates.
 * Guarantees hiddenTests, rubric, systemPrompt, notes, and evaluations NEVER leak.
 */
export function toCandidateSessionDTO(
  session: InterviewSession & { codingModel?: { name: string; modelId: string } },
  files: WorkspaceFile[],
  aiMessages: AiMessage[],
  visibleRuns: ExecutionRun[],
  legacyRunFilterBySeq?: Map<number, string>
) {
  const problemSnapshot = parseJsonWithSchema(session.problemSnapshotJson, ProblemSnapshotSchema);
  const aiPolicy = parseJsonWithSchema(session.aiPolicySnapshotJson, AiPolicySnapshotSchema);
  const followUps = parseJsonWithSchema(session.followUpPromptsJson, z.array(FollowUpPromptSchema));
  const revealedPhaseIds = JSON.parse(session.revealedPhaseIdsJson || "[]") as string[];
  const phaseById = new Map((problemSnapshot.hiddenPhases ?? []).map((ph) => [ph.id, ph]));
  const revealedPhases = revealedPhaseIds
    .map((pid) => phaseById.get(pid))
    .filter((ph): ph is NonNullable<typeof ph> => Boolean(ph))
    .map((ph) => ({ id: ph.id, title: ph.title, filePaths: ph.files.map((f) => f.path) }));

  // Mask internal post-submission evaluation/decision states from candidates
  const candidateVisibleStatus: SessionStatus = [
    "EVALUATING",
    "EVALUATION_FAILED",
    "REVIEWED",
    "DECIDED",
  ].includes(session.status)
    ? "SUBMITTED"
    : (session.status as SessionStatus);

  return {
    sessionId: session.id,
    candidateName: session.candidateName,
    status: candidateVisibleStatus,
    endedByInterviewer: session.endedByInterviewer,
    durationSec: session.durationSec,
    extraTimeSec: session.extraTimeSec,
    startedAt: session.startedAt?.toISOString() ?? null,
    expiresAt: session.expiresAt?.toISOString() ?? null,
    remainingSec:
      session.status === "ACTIVE"
        ? computeRemainingSec(session.expiresAt)
        : session.status === "SCHEDULED" || session.status === "LOBBY"
          ? session.durationSec + session.extraTimeSec
          : 0,
    submittedAt: session.submittedAt?.toISOString() ?? null,
    problem: {
      title: problemSnapshot.title,
      slug: problemSnapshot.slug,
      descriptionMd: problemSnapshot.descriptionMd,
      language: problemSnapshot.language,
      difficulty: problemSnapshot.difficulty,
      version: problemSnapshot.version,
      visibleTestPaths: problemSnapshot.visibleTests.map((t) => t.path),
    },
    revealedPhases,
    aiBudget: {
      modelDisplayName: aiPolicy.codingModel?.name ?? session.codingModel?.name ?? "AI Assistant",
      allowFileContext: aiPolicy.allowFileContext,
      maxTurns: aiPolicy.maxTurns,
      turnsUsed: session.aiTurnsUsed,
      turnsRemaining: Math.max(0, aiPolicy.maxTurns - session.aiTurnsUsed),
      maxTokens: aiPolicy.maxTokens,
      tokensUsed: session.aiTokensUsed,
      tokensRemaining: Math.max(0, aiPolicy.maxTokens - session.aiTokensUsed),
    },
    followUpPrompts: followUps,
    files: (() => {
      const byPath = new Map<
        string,
        { path: string; content: string; readOnly: boolean; updatedAt: string }
      >();
      for (const vt of problemSnapshot.visibleTests) {
        byPath.set(vt.path, {
          path: vt.path,
          content: vt.content,
          readOnly: true,
          updatedAt: session.createdAt.toISOString(),
        });
      }
      for (const f of files) {
        byPath.set(f.path, {
          path: f.path,
          content: f.content,
          readOnly: f.readOnly,
          updatedAt: f.updatedAt.toISOString(),
        });
      }
      return Array.from(byPath.values()).sort((a, b) => a.path.localeCompare(b.path));
    })(),
    aiMessages: aiMessages
      .sort((a, b) => a.seq - b.seq)
      .map((m) => {
        let clientRequestId: string | null = m.clientRequestId ?? null;
        if (!clientRequestId && m.role === "USER" && m.contextMetaJson) {
          try {
            const parsedMeta = JSON.parse(m.contextMetaJson) as { clientRequestId?: unknown };
            if (typeof parsedMeta.clientRequestId === "string" && parsedMeta.clientRequestId) {
              clientRequestId = parsedMeta.clientRequestId;
            }
          } catch {
            // ignore
          }
        }
        return {
          id: m.id,
          seq: m.seq,
          role: m.role,
          content: m.content,
          planMode: m.planMode,
          ...(clientRequestId ? { clientRequestId } : {}),
          appliedCount: m.appliedCount,
          hunksKept: m.hunksKept,
          hunksUndone: m.hunksUndone,
          createdAt: m.createdAt.toISOString(),
        };
      }),
    visibleRuns: visibleRuns
      .filter((r) => r.kind === "VISIBLE")
      .sort((a, b) => b.seq - a.seq)
      .map((r) => ({
        id: r.id,
        seq: r.seq,
        status: r.status,
        sandboxMode: r.sandboxMode,
        passedCount: r.passedCount,
        totalCount: r.totalCount,
        exitCode: r.exitCode,
        durationMs: r.durationMs,
        stdout: r.stdout,
        stderr: r.stderr,
        testNameFilter: r.testNameFilter ?? legacyRunFilterBySeq?.get(r.seq) ?? null,
        testCases: JSON.parse(r.testCasesJson || "[]"),
        createdAt: r.createdAt.toISOString(),
      })),
  };
}

export function extractLegacyRunFilterBySeq(
  events: ReadonlyArray<{ seq: number; type?: string; payloadJson: string }>
): Map<number, string> {
  const map = new Map<number, string>();
  for (const evt of events) {
    if (evt.type !== undefined && evt.type !== "RUN_COMPLETED") continue;
    try {
      const p = JSON.parse(evt.payloadJson || "{}") as { testNameFilter?: unknown };
      if (typeof p.testNameFilter === "string" && p.testNameFilter.trim()) {
        map.set(evt.seq, p.testNameFilter);
      }
    } catch {
      // ignore malformed historical payload
    }
  }
  return map;
}

export async function loadLegacyRunFilterBySeq(
  db: Pick<typeof prisma, "timelineEvent">,
  sessionId: string,
  visibleRuns: Pick<ExecutionRun, "testNameFilter">[]
): Promise<Map<number, string> | undefined> {
  if (!visibleRuns.some((r) => r.testNameFilter === null)) return undefined;
  const runEvents = await db.timelineEvent.findMany({
    where: { sessionId, type: "RUN_COMPLETED" },
    select: { seq: true, payloadJson: true },
  });
  const map = extractLegacyRunFilterBySeq(runEvents);
  return map.size > 0 ? map : undefined;
}

export async function requireCandidateSession(): Promise<
  { session: InterviewSession & { codingModel: ModelProfile } } | { error: Response }
> {
  await ensureDbReady();
  const cookie = await getCandidateCookie();
  if (!cookie) {
    return {
      error: Response.json({ error: "Candidate session cookie required" }, { status: 401 }),
    };
  }
  const session = await prisma.interviewSession.findUnique({
    where: { id: cookie.sessionId },
    include: { codingModel: true },
  });
  if (!session) {
    return { error: Response.json({ error: "Session not found" }, { status: 404 }) };
  }
  const expectedHash = sha256Hex(cookie.nonce);
  if (!session.candidateBindingHash || session.candidateBindingHash !== expectedHash) {
    return {
      error: Response.json(
        { error: "Candidate session binding mismatch. Ask the interviewer to reset the link." },
        { status: 403 }
      ),
    };
  }
  return { session };
}

export function projectFrozenCodingModel<
  T extends { id: string; name: string; provider: string; modelId: string },
>(aiPolicySnapshotJson: string | null | undefined, liveCodingModel: T): T {
  try {
    const parsedPolicy = AiPolicySnapshotSchema.safeParse(
      JSON.parse(aiPolicySnapshotJson || "{}")
    );
    if (parsedPolicy.success && parsedPolicy.data.codingModel) {
      return {
        ...liveCodingModel,
        id: parsedPolicy.data.codingModel.id,
        name: parsedPolicy.data.codingModel.name,
        provider: parsedPolicy.data.codingModel.provider,
        modelId: parsedPolicy.data.codingModel.modelId,
      };
    }
  } catch {
    // fallback to live relation
  }
  return liveCodingModel;
}

export async function createWorkspaceSnapshotInTx(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  sessionId: string,
  trigger: "INIT" | "PERIODIC" | "RUN" | "AI_APPLY" | "SUBMIT",
  starterFiles: ReadonlyArray<CodeFile>,
  currentFiles: ReadonlyArray<CodeFile>
): Promise<Awaited<ReturnType<typeof appendTimelineEventInTx>>> {
  const { summary } = computeWorkspaceDiff(
    starterFiles as CodeFile[],
    currentFiles as CodeFile[]
  );
  const evt = await appendTimelineEventInTx(tx, {
    sessionId,
    type: "SNAPSHOT_CREATED",
    actorRole: "SYSTEM",
    visibility: "INTERVIEWER_ONLY",
    payload: { trigger, diffSummary: summary },
  });
  await tx.workspaceSnapshot.create({
    data: {
      sessionId,
      seq: evt.seq,
      trigger,
      filesJson: JSON.stringify(currentFiles),
      diffSummaryJson: JSON.stringify(summary),
    },
  });
  return evt;
}

export async function createWorkspaceSnapshot(
  sessionId: string,
  trigger: "INIT" | "PERIODIC" | "RUN" | "AI_APPLY" | "SUBMIT",
  explicitFiles?: CodeFile[],
  explicitRevealedPhaseIds?: string[]
): Promise<void> {
  const session = await prisma.interviewSession.findUnique({
    where: { id: sessionId },
    include: explicitFiles ? undefined : { files: true },
  });
  if (!session) return;

  const problemSnapshot = parseJsonWithSchema(session.problemSnapshotJson, ProblemSnapshotSchema);
  const currentFiles: CodeFile[] =
    explicitFiles ??
    (session as typeof session & { files: Array<{ path: string; content: string; readOnly: boolean }> }).files.map(
      (f) => ({
        path: f.path,
        content: f.content,
        readOnly: f.readOnly,
      })
    );
  const revealedIds =
    explicitRevealedPhaseIds ?? (JSON.parse(session.revealedPhaseIdsJson || "[]") as string[]);
  const snapshotBaseline = buildRevealedWorkspaceBaseline(
    problemSnapshot.starterFiles,
    problemSnapshot.hiddenPhases ?? [],
    revealedIds
  );
  const evt = await prisma.$transaction((tx) =>
    createWorkspaceSnapshotInTx(tx, sessionId, trigger, snapshotBaseline, currentFiles)
  );
  broadcastTimelineEvent(evt);
}

/**
 * Atomically transitions ACTIVE -> SUBMITTED/TIMED_OUT AND captures the frozen SUBMIT
 * WorkspaceSnapshot in a single DB transaction so no in-flight file save can cross the freeze boundary.
 */
export async function freezeSubmissionAndCreateSnapshot(
  sessionId: string,
  targetStatus: "SUBMITTED" | "TIMED_OUT",
  extraData: {
    endedByInterviewer?: boolean;
    endedByName?: string;
    actorRole?: "CANDIDATE" | "INTERVIEWER" | "ADMIN" | "SYSTEM";
  } = {}
): Promise<{ transitioned: boolean; finalStatus: "SUBMITTED" | "TIMED_OUT" | null }> {
  await ensureDbReady();
  const result = await prisma.$transaction(async (tx) => {
    const now = new Date();
    const res = await tx.interviewSession.updateMany({
      where: {
        id: sessionId,
        status: "ACTIVE",
        ...(targetStatus === "TIMED_OUT" ? { expiresAt: { lte: now } } : {}),
      },
      data: {
        status: targetStatus,
        submittedAt: now,
        ...(extraData.endedByInterviewer !== undefined
          ? { endedByInterviewer: extraData.endedByInterviewer }
          : {}),
      },
    });
    if (res.count === 0) {
      return {
        transitioned: false,
        finalStatus: null as "SUBMITTED" | "TIMED_OUT" | null,
        statusEvt: null,
      };
    }

    const session = await tx.interviewSession.findUnique({
      where: { id: sessionId },
      include: { files: true },
    });
    if (!session) {
      return {
        transitioned: false,
        finalStatus: null as "SUBMITTED" | "TIMED_OUT" | null,
        statusEvt: null,
      };
    }

    // Resolve overdue ACTIVE sessions consistently to TIMED_OUT with authoritative deadline
    let finalStatus: "SUBMITTED" | "TIMED_OUT" = targetStatus;
    if (session.expiresAt && session.expiresAt <= now) {
      finalStatus = "TIMED_OUT";
      await tx.interviewSession.update({
        where: { id: sessionId },
        data: {
          status: "TIMED_OUT",
          submittedAt: session.expiresAt,
          endedByInterviewer: false,
        },
      });
    }

    const problemSnapshot = parseJsonWithSchema(session.problemSnapshotJson, ProblemSnapshotSchema);
    const currentFiles: CodeFile[] = session.files.map((f) => ({
      path: f.path,
      content: f.content,
      readOnly: f.readOnly,
    }));
    const revealedIds = JSON.parse(session.revealedPhaseIdsJson || "[]") as string[];
    const submitBaseline = buildRevealedWorkspaceBaseline(
      problemSnapshot.starterFiles,
      problemSnapshot.hiddenPhases ?? [],
      revealedIds
    );
    const { summary } = computeWorkspaceDiff(submitBaseline, currentFiles);

    // Reserve two sequential slots atomically: SNAPSHOT_CREATED (seq-1) + candidate-visible status event (seq)
    const updated = await tx.interviewSession.update({
      where: { id: sessionId },
      data: { lastSeq: { increment: 2 } },
      select: { lastSeq: true },
    });
    const snapshotSeq = updated.lastSeq - 1;
    const statusSeq = updated.lastSeq;

    await tx.timelineEvent.create({
      data: {
        sessionId,
        seq: snapshotSeq,
        type: "SNAPSHOT_CREATED",
        actorRole: "SYSTEM",
        visibility: "INTERVIEWER_ONLY",
        payloadJson: JSON.stringify({ trigger: "SUBMIT", diffSummary: summary }),
      },
    });

    await tx.workspaceSnapshot.create({
      data: {
        sessionId,
        seq: snapshotSeq,
        trigger: "SUBMIT",
        filesJson: JSON.stringify(currentFiles),
        diffSummaryJson: JSON.stringify(summary),
      },
    });

    const isInterviewerEnd = Boolean(extraData.endedByInterviewer) && finalStatus === "SUBMITTED";
    const statusType = isInterviewerEnd ? "INTERVIEW_ENDED" : "STATUS_CHANGED";
    const statusActorRole: "CANDIDATE" | "INTERVIEWER" | "ADMIN" | "SYSTEM" =
      finalStatus === "TIMED_OUT"
        ? "SYSTEM"
        : extraData.actorRole ?? (isInterviewerEnd ? "INTERVIEWER" : "CANDIDATE");
    const statusPayload =
      finalStatus === "TIMED_OUT"
        ? { from: "ACTIVE", to: "TIMED_OUT", reason: "Timer expired" }
        : isInterviewerEnd
          ? { endedBy: extraData.endedByName ?? "Interviewer" }
          : { from: "ACTIVE", to: "SUBMITTED" };

    const evtRow = await tx.timelineEvent.create({
      data: {
        sessionId,
        seq: statusSeq,
        type: statusType,
        actorRole: statusActorRole,
        visibility: "ALL",
        payloadJson: JSON.stringify(statusPayload),
      },
    });

    return {
      transitioned: true,
      finalStatus,
      statusEvt: {
        id: evtRow.id,
        sessionId: evtRow.sessionId,
        seq: evtRow.seq,
        type: statusType as "INTERVIEW_ENDED" | "STATUS_CHANGED",
        actorRole: statusActorRole,
        visibility: "ALL" as const,
        payload: statusPayload,
        createdAt: evtRow.createdAt.toISOString(),
      },
    };
  });

  if (result.transitioned && result.statusEvt) {
    broadcastTimelineEvent(result.statusEvt);
  }

  return { transitioned: result.transitioned, finalStatus: result.finalStatus };
}

export async function checkAndEnforceTimeout(sessionId: string): Promise<InterviewSession | null> {
  const session = await prisma.interviewSession.findUnique({ where: { id: sessionId } });
  if (!session) return null;
  if (!isSessionExpired(session.status as SessionStatus, session.expiresAt)) {
    return session;
  }

  const froze = await freezeSubmissionAndCreateSnapshot(sessionId, "TIMED_OUT");
  if (froze.transitioned) {
    triggerEvaluationAsync(sessionId);
  }

  return prisma.interviewSession.findUnique({ where: { id: sessionId } });
}

const globalForRecovery = globalThis as unknown as {
  __aisRecoveryInFlight?: Promise<void>;
  __aisLastRecoveryAt?: number;
  __aisRecoveryTimer?: ReturnType<typeof setInterval>;
};

const EVAL_LEASE_MS = 5 * 60_000;
const EVAL_LEASE_RENEW_MS = 60_000;
const CHAT_TURN_LEASE_MS = 120_000;
const RECOVERY_THROTTLE_MS = 30_000;

/**
 * Cross-pod atomic DB lease for single in-flight AI chat turn per session.
 * Automatically expires after `ttlMs` if the owning pod crashes mid-stream.
 */
export async function claimChatTurnLease(
  sessionId: string,
  token: string,
  ttlMs = CHAT_TURN_LEASE_MS
): Promise<boolean> {
  await ensureDbReady();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);
  const res = await prisma.interviewSession.updateMany({
    where: {
      id: sessionId,
      OR: [
        { activeChatTurnToken: null },
        { activeChatTurnExpiresAt: null },
        { activeChatTurnExpiresAt: { lte: now } },
      ],
    },
    data: {
      activeChatTurnToken: token,
      activeChatTurnExpiresAt: expiresAt,
    },
  });
  return res.count > 0;
}

export async function renewChatTurnLease(
  sessionId: string,
  token: string,
  ttlMs = CHAT_TURN_LEASE_MS
): Promise<void> {
  await prisma.interviewSession
    .updateMany({
      where: { id: sessionId, activeChatTurnToken: token },
      data: { activeChatTurnExpiresAt: new Date(Date.now() + ttlMs) },
    })
    .catch(() => undefined);
}

export async function releaseChatTurnLease(sessionId: string, token: string): Promise<void> {
  await prisma.interviewSession
    .updateMany({
      where: { id: sessionId, activeChatTurnToken: token },
      data: { activeChatTurnToken: null, activeChatTurnExpiresAt: null },
    })
    .catch(() => undefined);
}

/**
 * Multi-pod periodic recovery: runs immediately on first request and re-scans at most
 * once every 30s so evaluations orphaned by a crashed Pod are reliably recovered once
 * their DB lease expires (without interrupting live evaluations on healthy peer Pods).
 */
export function recoverInterruptedSessionsOnce(force = false): Promise<void> {
  if (!globalForRecovery.__aisRecoveryTimer && process.env.NODE_ENV !== "test") {
    const timer = setInterval(() => {
      void recoverInterruptedSessionsOnce().catch(() => undefined);
    }, RECOVERY_THROTTLE_MS);
    timer.unref?.();
    globalForRecovery.__aisRecoveryTimer = timer;
  }

  const nowMs = Date.now();
  if (globalForRecovery.__aisRecoveryInFlight) {
    return globalForRecovery.__aisRecoveryInFlight;
  }
  if (
    !force &&
    globalForRecovery.__aisLastRecoveryAt &&
    nowMs - globalForRecovery.__aisLastRecoveryAt < RECOVERY_THROTTLE_MS
  ) {
    return Promise.resolve();
  }

  const runPromise = (async () => {
    try {
      await ensureDbReady();
      const now = new Date();

      // 1. Scan orphaned EVALUATING rows whose cross-pod lease has expired FIRST
      const orphaned = await prisma.interviewSession.findMany({
        where: {
          status: "EVALUATING",
          OR: [{ evaluationLeaseUntil: null }, { evaluationLeaseUntil: { lte: now } }],
        },
        select: { id: true, evaluatorModelId: true, evaluationEpoch: true },
      });
      for (const s of orphaned) {
        // Never mark a live evaluation started in this process as orphaned
        if (activeEvaluations.has(s.id)) continue;
        const recovered = await prisma.$transaction(async (tx) => {
          const updated = await tx.interviewSession.updateMany({
            where: {
              id: s.id,
              status: "EVALUATING",
              evaluationEpoch: s.evaluationEpoch,
              OR: [{ evaluationLeaseUntil: null }, { evaluationLeaseUntil: { lte: now } }],
            },
            data: { status: "EVALUATION_FAILED", evaluationLeaseUntil: null },
          });
          if (updated.count === 0) return false;
          await tx.evaluationReport.upsert({
            where: { sessionId: s.id },
            update: {
              evaluationEpoch: s.evaluationEpoch,
              status: "FAILED",
              errorMessage: "Evaluation was interrupted by a server restart or worker timeout. Retry or complete manually.",
              deterministicMetricsJson: "{}",
              aiDimensionScoresJson: "[]",
              aiWeightedScore: null,
              aiSummary: "",
              aiStrengthsJson: "[]",
              aiRisksJson: "[]",
              openQuestionsJson: "[]",
              evaluatorInputTokens: 0,
              evaluatorOutputTokens: 0,
              evaluatorCostUsd: 0,
              interviewerOverridesJson: null,
              finalWeightedScore: null,
              humanAiDelta: null,
            },
            create: {
              sessionId: s.id,
              evaluationEpoch: s.evaluationEpoch,
              evaluatorModelId: s.evaluatorModelId,
              status: "FAILED",
              errorMessage: "Evaluation was interrupted by a server restart or worker timeout. Retry or complete manually.",
              deterministicMetricsJson: "{}",
              aiDimensionScoresJson: "[]",
              aiWeightedScore: null,
              aiSummary: "",
            },
          });
          return true;
        });
        if (recovered) {
          await appendTimelineEvent({
            sessionId: s.id,
            type: "EVALUATION_FAILED",
            actorRole: "SYSTEM",
            visibility: "INTERVIEWER_ONLY",
            payload: {
              error: "Evaluation was interrupted by a server restart or worker timeout. Retry or complete manually.",
            },
          });
        }
      }

      // 2. Expire overdue ACTIVE sessions and trigger pending SUBMITTED/TIMED_OUT evaluations
      const overdue = await prisma.interviewSession.findMany({
        where: { status: "ACTIVE", expiresAt: { lte: new Date() } },
        select: { id: true },
      });
      for (const s of overdue) {
        await checkAndEnforceTimeout(s.id);
      }

      const pending = await prisma.interviewSession.findMany({
        where: { status: { in: ["SUBMITTED", "TIMED_OUT"] } },
        select: { id: true },
      });
      for (const s of pending) {
        triggerEvaluationAsync(s.id);
      }
      globalForRecovery.__aisLastRecoveryAt = Date.now();
    } finally {
      globalForRecovery.__aisRecoveryInFlight = undefined;
    }
  })();

  globalForRecovery.__aisRecoveryInFlight = runPromise;
  return runPromise;
}

const activeEvaluations = new Set<string>();

export function triggerEvaluationAsync(
  sessionId: string,
  options: { allowReviewedRerun?: boolean } = {}
): void {
  if (activeEvaluations.has(sessionId)) return;
  activeEvaluations.add(sessionId);
  let pipelineSucceeded = false;
  void recoverInterruptedSessionsOnce()
    .catch(() => undefined)
    .then(async () => {
      await runEvaluationPipeline(sessionId, options);
      pipelineSucceeded = true;
    })
    .catch((err) => {
      console.error(`[Evaluator] Failed for session ${sessionId}:`, err);
    })
    .finally(() => {
      activeEvaluations.delete(sessionId);
      if (!pipelineSucceeded) return;
      // If session was resumed & resubmitted while the stale evaluation was still running,
      // immediately kick off evaluation for the new submission so it never stalls in SUBMITTED.
      void prisma.interviewSession
        .findUnique({ where: { id: sessionId }, select: { status: true } })
        .then((row) => {
          if (row && (row.status === "SUBMITTED" || row.status === "TIMED_OUT")) {
            triggerEvaluationAsync(sessionId);
          }
        })
        .catch(() => undefined);
    });
}

export async function runEvaluationPipeline(
  sessionId: string,
  options: { allowReviewedRerun?: boolean } = {}
): Promise<void> {
  await ensureDbReady();

  const eligibleStatuses = options.allowReviewedRerun
    ? ["SUBMITTED", "TIMED_OUT", "EVALUATION_FAILED", "REVIEWED"]
    : ["SUBMITTED", "TIMED_OUT"];

  // Atomically claim transition into EVALUATING, bump evaluationEpoch, and acquire
  // a cross-pod DB lease so peer replicas never treat this live evaluation as orphaned.
  const evaluationEpoch = await prisma.$transaction(async (tx) => {
    const claimed = await tx.interviewSession.updateMany({
      where: {
        id: sessionId,
        status: { in: eligibleStatuses },
      },
      data: {
        status: "EVALUATING",
        evaluationEpoch: { increment: 1 },
        evaluationLeaseUntil: new Date(Date.now() + EVAL_LEASE_MS),
      },
    });
    if (claimed.count === 0) return null;
    const row = await tx.interviewSession.findUnique({
      where: { id: sessionId },
      select: {
        evaluationEpoch: true,
        totalEvaluatorInputTokens: true,
        totalEvaluatorOutputTokens: true,
        totalEvaluatorCostUsd: true,
        evaluation: {
          select: {
            decidedAt: true,
            evaluatorInputTokens: true,
            evaluatorOutputTokens: true,
            evaluatorCostUsd: true,
          },
        },
      },
    });
    if (!row) return null;
    // Preserve legacy pre-backfill evaluator usage on InterviewSession before resetting the report
    if (
      row.evaluation &&
      !row.evaluation.decidedAt &&
      row.totalEvaluatorInputTokens === 0 &&
      row.totalEvaluatorOutputTokens === 0 &&
      row.totalEvaluatorCostUsd === 0 &&
      (row.evaluation.evaluatorInputTokens > 0 ||
        row.evaluation.evaluatorOutputTokens > 0 ||
        row.evaluation.evaluatorCostUsd > 0)
    ) {
      await tx.interviewSession.update({
        where: { id: sessionId },
        data: {
          totalEvaluatorInputTokens: row.evaluation.evaluatorInputTokens,
          totalEvaluatorOutputTokens: row.evaluation.evaluatorOutputTokens,
          totalEvaluatorCostUsd: row.evaluation.evaluatorCostUsd,
        },
      });
    }
    // Invalidate any stale pre-decision report immediately so exports/analytics/dashboards
    // never publish a prior epoch's score while a rerun is EVALUATING.
    await tx.evaluationReport.updateMany({
      where: { sessionId, decidedAt: null },
      data: {
        evaluationEpoch: row.evaluationEpoch,
        status: "RUNNING",
        errorMessage: null,
        deterministicMetricsJson: "{}",
        aiDimensionScoresJson: "[]",
        aiWeightedScore: null,
        aiSummary: "",
        aiStrengthsJson: "[]",
        aiRisksJson: "[]",
        openQuestionsJson: "[]",
        evaluatorInputTokens: 0,
        evaluatorOutputTokens: 0,
        evaluatorCostUsd: 0,
      },
    });
    return row.evaluationEpoch;
  });

  if (evaluationEpoch === null) return;

  // Periodically renew the DB lease while this evaluation is actively running so slow
  // LLM calls never get falsely marked failed by a peer Pod's periodic recovery scan.
  const leaseRenewer = setInterval(() => {
    void prisma.interviewSession
      .updateMany({
        where: { id: sessionId, status: "EVALUATING", evaluationEpoch },
        data: { evaluationLeaseUntil: new Date(Date.now() + EVAL_LEASE_MS) },
      })
      .catch(() => undefined);
  }, EVAL_LEASE_RENEW_MS);

  let computedMetrics: DeterministicMetrics | null = null;
  let unrecordedEvalIn = 0;
  let unrecordedEvalOut = 0;
  let unrecordedEvalCost = 0;

  try {
    await appendTimelineEvent({
      sessionId,
      type: "STATUS_CHANGED",
      actorRole: "SYSTEM",
      visibility: "ALL",
      payload: { to: "EVALUATING" },
    });
    const session = await prisma.interviewSession.findUnique({
      where: { id: sessionId },
      include: {
        files: true,
        snapshots: { orderBy: { seq: "desc" } },
        aiMessages: { orderBy: { seq: "asc" } },
        runs: { orderBy: { seq: "asc" } },
        timeline: { orderBy: { seq: "asc" } },
        evaluatorModel: true,
      },
    });
    if (!session) throw new Error("Session vanished during evaluation");

    const problemSnapshot = parseJsonWithSchema(session.problemSnapshotJson, ProblemSnapshotSchema);
    const rubric = parseJsonWithSchema(session.rubricSnapshotJson, RubricSchema);
    const revealedPhaseIds = JSON.parse(session.revealedPhaseIdsJson || "[]") as string[];

    // Strictly evaluate against the frozen SUBMIT snapshot (fallback to current files only if absent)
    const submitSnapshot = session.snapshots.find((s) => s.trigger === "SUBMIT");
    const submitSeqCutoff = submitSnapshot?.seq ?? Number.MAX_SAFE_INTEGER;
    const frozenFiles: CodeFile[] = submitSnapshot
      ? (JSON.parse(submitSnapshot.filesJson) as CodeFile[])
      : session.files.map((f) => ({
          path: f.path,
          content: f.content,
          readOnly: f.readOnly,
        }));

    // Phase-scoped fairness: exclude unrevealed phase hidden tests & rubric dimensions
    const applicableHiddenTests = filterApplicableByPhases(
      problemSnapshot.hiddenTests,
      revealedPhaseIds
    );
    const applicableRubric = getApplicableRubric(rubric, revealedPhaseIds);
    const revealedPhases = (problemSnapshot.hiddenPhases ?? []).filter((ph) =>
      revealedPhaseIds.includes(ph.id)
    );
    const revealedPhaseBriefs = revealedPhases.map((ph) => ({
      title: ph.title,
      content: ph.files.map((f) => `### ${f.path}\n${f.content}`).join("\n\n"),
    }));
    const followUpPrompts = parseJsonWithSchema(
      session.followUpPromptsJson || "[]",
      z.array(FollowUpPromptSchema)
    ).map((f) => ({ text: f.text, authorName: f.authorName }));

    // Run both visible & applicable hidden evaluation tests against frozen submission snapshot.
    // Never fall back to unrevealed phase hidden tests when applicableHiddenTests is empty.
    const visibleEval = await executeInSandbox({
      language: problemSnapshot.language,
      workspaceFiles: frozenFiles,
      testFiles: problemSnapshot.visibleTests,
    });
    const hiddenEval =
      applicableHiddenTests.length > 0
        ? await executeInSandbox({
            language: problemSnapshot.language,
            workspaceFiles: frozenFiles,
            testFiles: applicableHiddenTests,
          })
        : null;

    const assertStillCurrentEpoch = async (): Promise<boolean> => {
      const check = await prisma.interviewSession.findUnique({
        where: { id: sessionId },
        select: { status: true, evaluationEpoch: true },
      });
      return Boolean(check && check.status === "EVALUATING" && check.evaluationEpoch === evaluationEpoch);
    };

    if (!(await assertStillCurrentEpoch())) return;

    // Persist any completed evaluation runs before failing on an UNAVAILABLE suite
    let visibleEvalRunRecord: ExecutionRun | null = null;
    if (visibleEval.status !== "UNAVAILABLE") {
      const visRunEvt = await appendTimelineEvent({
        sessionId,
        type: "RUN_COMPLETED",
        actorRole: "SYSTEM",
        visibility: "INTERVIEWER_ONLY",
        payload: {
          kind: "VISIBLE_EVAL",
          evaluationEpoch,
          status: visibleEval.status,
          passedCount: visibleEval.passedCount,
          totalCount: visibleEval.totalCount,
        },
      });
      visibleEvalRunRecord = await prisma.executionRun.create({
        data: {
          sessionId,
          seq: visRunEvt.seq,
          evaluationEpoch,
          kind: "VISIBLE_EVAL",
          language: problemSnapshot.language,
          sandboxMode: visibleEval.sandboxMode,
          status: visibleEval.status,
          passedCount: visibleEval.passedCount,
          totalCount: visibleEval.totalCount,
          exitCode: visibleEval.exitCode,
          durationMs: visibleEval.durationMs,
          stdout: visibleEval.stdout,
          stderr: visibleEval.stderr,
          testCasesJson: JSON.stringify(visibleEval.testCases),
        },
      });
    }

    let hiddenRunRecord: ExecutionRun | null = null;
    if (hiddenEval && hiddenEval.status !== "UNAVAILABLE") {
      const runEvt = await appendTimelineEvent({
        sessionId,
        type: "RUN_COMPLETED",
        actorRole: "SYSTEM",
        visibility: "INTERVIEWER_ONLY",
        payload: {
          kind: "HIDDEN_EVAL",
          evaluationEpoch,
          status: hiddenEval.status,
          passedCount: hiddenEval.passedCount,
          totalCount: hiddenEval.totalCount,
        },
      });

      hiddenRunRecord = await prisma.executionRun.create({
        data: {
          sessionId,
          seq: runEvt.seq,
          evaluationEpoch,
          kind: "HIDDEN_EVAL",
          language: problemSnapshot.language,
          sandboxMode: hiddenEval.sandboxMode,
          status: hiddenEval.status,
          passedCount: hiddenEval.passedCount,
          totalCount: hiddenEval.totalCount,
          exitCode: hiddenEval.exitCode,
          durationMs: hiddenEval.durationMs,
          stdout: hiddenEval.stdout,
          stderr: hiddenEval.stderr,
          testCasesJson: JSON.stringify(hiddenEval.testCases),
        },
      });
    }

    // Reconstruct the exact runtime baseline (actual reveal order, non-overwriting preservation)
    // once and reuse it for BOTH tamper detection (before UNAVAILABLE throw) and candidate diff metrics.
    const runtimeBaseline = buildRevealedWorkspaceBaseline(
      problemSnapshot.starterFiles,
      problemSnapshot.hiddenPhases ?? [],
      revealedPhaseIds
    );
    const tamperBaselineFiles = runtimeBaseline.map((f) => ({
      path: f.path,
      content: f.content,
    }));
    const tamperWarnings = detectCandidateTamperSignals(
      frozenFiles.filter((f) => !f.readOnly).map((f) => ({ path: f.path, content: f.content })),
      tamperBaselineFiles
    );
    const existingTamperDetails = new Set<string>();
    for (const evt of session.timeline) {
      if (evt.type !== "INTEGRITY_SIGNAL") continue;
      try {
        const p = JSON.parse(evt.payloadJson) as { signal?: string; detail?: string };
        if (p.signal === "RUNNER_TAMPER" && p.detail) {
          existingTamperDetails.add(p.detail);
        }
      } catch {
        // ignore
      }
    }
    for (const warning of tamperWarnings) {
      if (existingTamperDetails.has(warning)) continue;
      existingTamperDetails.add(warning);
      await appendTimelineEvent({
        sessionId,
        type: "INTEGRITY_SIGNAL",
        actorRole: "SYSTEM",
        visibility: "INTERVIEWER_ONLY",
        payload: {
          signal: "RUNNER_TAMPER",
          evaluationEpoch,
          detail: warning,
        },
      });
    }

    if (visibleEval.status === "UNAVAILABLE" || hiddenEval?.status === "UNAVAILABLE") {
      const outageDetail =
        visibleEval.status === "UNAVAILABLE"
          ? visibleEval.stderr || "VISIBLE_EVAL UNAVAILABLE"
          : hiddenEval?.stderr || "HIDDEN_EVAL UNAVAILABLE";
      throw new Error(
        `Isolated sandbox runtime unavailable during evaluation (${outageDetail}). Platform outage is never counted as a candidate failure.`
      );
    }

    // Reuse the complete reveal-order runtime baseline for diff computation so interviewer-injected
    // phase files (both read-only briefings and editable starter templates) never inflate candidate metrics.
    const { summary: diffSummary, unifiedDiff } = computeWorkspaceDiff(runtimeBaseline, frozenFiles);

    // Derive process telemetry counts strictly up to the frozen submission boundary
    const frozenTimeline = session.timeline.filter((e) => e.seq <= submitSeqCutoff);
    const frozenMessages = session.aiMessages.filter((m) => m.seq <= submitSeqCutoff);
    const frozenPracticeRuns = session.runs.filter(
      (r) => r.kind === "VISIBLE" && r.seq <= submitSeqCutoff
    );

    let aiApplyCount = 0;
    const appliedCountByMessageId = new Map<string, number>();
    let firstApplySeq = Infinity;
    let postApplyEditCount = 0;
    let largePasteCount = 0;
    let tabBlurCount = 0;
    let hunksKept = 0;
    let hunksUndone = 0;

    for (const evt of frozenTimeline) {
      if (evt.type === "AI_CODE_APPLIED") {
        aiApplyCount += 1;
        if (evt.seq < firstApplySeq) firstApplySeq = evt.seq;
        try {
          const p = JSON.parse(evt.payloadJson) as { messageId?: string };
          if (p.messageId) {
            appliedCountByMessageId.set(
              p.messageId,
              (appliedCountByMessageId.get(p.messageId) ?? 0) + 1
            );
          }
        } catch {
          // ignore
        }
      } else if (evt.type === "AI_HUNK_REVIEWED") {
        try {
          const p = JSON.parse(evt.payloadJson) as { action?: string; count?: number };
          const cnt = typeof p.count === "number" && p.count > 0 ? p.count : 1;
          if (p.action === "KEEP") hunksKept += cnt;
          else if (p.action === "UNDO") hunksUndone += cnt;
        } catch {
          // ignore
        }
      } else if (evt.type === "FILE_SAVED" && evt.seq > firstApplySeq) {
        try {
          const p = JSON.parse(evt.payloadJson) as { source?: string };
          if (p.source !== "AI_APPLY" && p.source !== "AI_UNDO") {
            postApplyEditCount += 1;
          }
        } catch {
          postApplyEditCount += 1;
        }
      } else if (evt.type === "INTEGRITY_SIGNAL") {
        try {
          const p = JSON.parse(evt.payloadJson) as { signal?: string };
          if (p.signal === "LARGE_PASTE") largePasteCount += 1;
          if (p.signal === "TAB_BLUR") tabBlurCount += 1;
        } catch {
          // ignore
        }
      }
    }

    const timeSpentSec =
      session.startedAt && session.submittedAt
        ? Math.max(0, Math.round((session.submittedAt.getTime() - session.startedAt.getTime()) / 1000))
        : 0;

    // Count completed turns (ASSISTANT responses) so refunded failed prompts never inflate AI turn counts
    const planModeTurns = frozenMessages.filter((m) => m.role === "ASSISTANT" && m.planMode).length;
    const frozenAiTurnsUsed = frozenMessages.filter((m) => m.role === "ASSISTANT").length;
    const frozenAiTokensUsed = frozenMessages.reduce(
      (acc, m) => acc + (m.inputTokens || 0) + (m.outputTokens || 0),
      0
    );
    const frozenCodingCostUsd =
      Math.round(
        frozenMessages.reduce((acc, m) => acc + (m.estimatedCostUsd || 0), 0) * 1_000_000
      ) / 1_000_000;

    const metrics: DeterministicMetrics = {
      visiblePassed: visibleEval.passedCount,
      visibleTotal: visibleEval.totalCount,
      visiblePassRate:
        visibleEval.totalCount > 0 ? visibleEval.passedCount / visibleEval.totalCount : 0,
      visibleStatus: visibleEval.status,
      hiddenApplicable: applicableHiddenTests.length > 0,
      hiddenStatus: hiddenEval?.status ?? "NOT_APPLICABLE",
      hiddenPassed: hiddenEval?.passedCount ?? 0,
      hiddenTotal: hiddenEval?.totalCount ?? 0,
      hiddenPassRate:
        hiddenEval && hiddenEval.totalCount > 0
          ? hiddenEval.passedCount / hiddenEval.totalCount
          : 0,
      sandboxUnavailable: false,
      totalRuns: frozenPracticeRuns.length,
      timeSpentSec,
      filesModified: diffSummary.filesChanged,
      linesAdded: diffSummary.linesAdded,
      linesRemoved: diffSummary.linesRemoved,
      aiTurnsUsed: frozenAiTurnsUsed,
      aiTokensUsed: frozenAiTokensUsed,
      estimatedCodingCostUsd: frozenCodingCostUsd,
      aiApplyCount,
      hunksKept,
      hunksUndone,
      planModeTurns,
      postApplyEditCount,
      largePasteCount,
      tabBlurCount,
    };
    computedMetrics = metrics;

    const allRuns = [
      ...frozenPracticeRuns,
      ...(visibleEvalRunRecord ? [visibleEvalRunRecord] : []),
      ...(hiddenRunRecord ? [hiddenRunRecord] : []),
    ].map((r) => ({
      id: r.id,
      kind: r.kind as "VISIBLE" | "VISIBLE_EVAL" | "HIDDEN_EVAL",
      status: r.status,
      passedCount: r.passedCount,
      totalCount: r.totalCount,
    }));

    const aiPolicy = parseJsonWithSchema(session.aiPolicySnapshotJson, AiPolicySnapshotSchema);
    const evalRes = await evaluateInterviewWithRubric(
      toRuntimeModelConfig(session.evaluatorModel, aiPolicy.evaluatorModel),
      {
        problemTitle: problemSnapshot.title,
        problemDescriptionMd: problemSnapshot.descriptionMd,
        revealedPhaseBriefs,
        followUpPrompts,
        rubric: applicableRubric,
        metrics,
        unifiedDiff,
        finalFilePaths: frozenFiles.filter((f) => !f.readOnly).map((f) => f.path),
        snapshotFiles: frozenFiles.map((f) => ({ path: f.path, content: f.content })),
        baselineFiles: tamperBaselineFiles,
        chatTranscript: frozenMessages.map((m) => ({
          id: m.id,
          role: m.role as "USER" | "ASSISTANT",
          content: m.content,
          appliedCount: appliedCountByMessageId.get(m.id) ?? 0,
        })),
        runs: allRuns,
        onUsage: async ({ inputTokens, outputTokens, estimatedCostUsd }) => {
          // Record every billable evaluator LLM call immediately (even if schema validation fails);
          // if a transient DB error occurs, buffer the delta so the final commit transaction flushes it.
          try {
            await prisma.interviewSession.update({
              where: { id: sessionId },
              data: {
                totalEvaluatorInputTokens: { increment: inputTokens },
                totalEvaluatorOutputTokens: { increment: outputTokens },
                totalEvaluatorCostUsd: { increment: estimatedCostUsd },
              },
            });
          } catch {
            unrecordedEvalIn += inputTokens;
            unrecordedEvalOut += outputTokens;
            unrecordedEvalCost += estimatedCostUsd;
          }
        },
      }
    );

    // Atomic epoch-guarded transaction: update status, flush any buffered evaluator spend, AND persist report together.
    const committed = await prisma.$transaction(async (tx) => {
      const finalized = await tx.interviewSession.updateMany({
        where: { id: sessionId, status: "EVALUATING", evaluationEpoch },
        data: {
          status: "REVIEWED",
          completedAt: new Date(),
          evaluationLeaseUntil: null,
          ...(unrecordedEvalIn > 0
            ? { totalEvaluatorInputTokens: { increment: unrecordedEvalIn } }
            : {}),
          ...(unrecordedEvalOut > 0
            ? { totalEvaluatorOutputTokens: { increment: unrecordedEvalOut } }
            : {}),
          ...(unrecordedEvalCost > 0
            ? { totalEvaluatorCostUsd: { increment: unrecordedEvalCost } }
            : {}),
        },
      });
      if (finalized.count === 0) return false;

      await tx.evaluationReport.upsert({
        where: { sessionId },
        update: {
          evaluationEpoch,
          evaluatorModelId: session.evaluatorModelId,
          status: "COMPLETED",
          errorMessage: null,
          deterministicMetricsJson: JSON.stringify(metrics),
          aiDimensionScoresJson: JSON.stringify(evalRes.output.dimensions),
          aiWeightedScore: evalRes.aiWeightedScore,
          aiSummary: evalRes.output.summary,
          aiStrengthsJson: JSON.stringify(evalRes.output.strengths),
          aiRisksJson: JSON.stringify(evalRes.output.risks),
          openQuestionsJson: JSON.stringify(evalRes.output.openQuestionsForDebrief ?? []),
          evaluatorInputTokens: evalRes.inputTokens,
          evaluatorOutputTokens: evalRes.outputTokens,
          evaluatorCostUsd: evalRes.estimatedCostUsd,
        },
        create: {
          sessionId,
          evaluationEpoch,
          evaluatorModelId: session.evaluatorModelId,
          status: "COMPLETED",
          deterministicMetricsJson: JSON.stringify(metrics),
          aiDimensionScoresJson: JSON.stringify(evalRes.output.dimensions),
          aiWeightedScore: evalRes.aiWeightedScore,
          aiSummary: evalRes.output.summary,
          aiStrengthsJson: JSON.stringify(evalRes.output.strengths),
          aiRisksJson: JSON.stringify(evalRes.output.risks),
          openQuestionsJson: JSON.stringify(evalRes.output.openQuestionsForDebrief ?? []),
          evaluatorInputTokens: evalRes.inputTokens,
          evaluatorOutputTokens: evalRes.outputTokens,
          evaluatorCostUsd: evalRes.estimatedCostUsd,
        },
      });
      return true;
    });
    if (committed) {
      unrecordedEvalIn = 0;
      unrecordedEvalOut = 0;
      unrecordedEvalCost = 0;
    }
    if (!committed) return;

    await appendTimelineEvent({
      sessionId,
      type: "EVALUATION_COMPLETED",
      actorRole: "SYSTEM",
      visibility: "INTERVIEWER_ONLY",
      payload: {
        aiWeightedScore: evalRes.aiWeightedScore,
        hiddenPassed: metrics.hiddenPassed,
        hiddenTotal: metrics.hiddenTotal,
      },
    });
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const message = redactDiagnosticSecrets(rawMessage);
    const failedCommitted = await prisma.$transaction(async (tx) => {
      const failedUpdate = await tx.interviewSession.updateMany({
        where: { id: sessionId, status: "EVALUATING", evaluationEpoch },
        data: {
          status: "EVALUATION_FAILED",
          evaluationLeaseUntil: null,
          ...(unrecordedEvalIn > 0
            ? { totalEvaluatorInputTokens: { increment: unrecordedEvalIn } }
            : {}),
          ...(unrecordedEvalOut > 0
            ? { totalEvaluatorOutputTokens: { increment: unrecordedEvalOut } }
            : {}),
          ...(unrecordedEvalCost > 0
            ? { totalEvaluatorCostUsd: { increment: unrecordedEvalCost } }
            : {}),
        },
      });
      if (failedUpdate.count === 0) return false;
      const session = await tx.interviewSession.findUnique({ where: { id: sessionId } });
      const preservedMetricsJson = computedMetrics ? JSON.stringify(computedMetrics) : "{}";
      if (session) {
        await tx.evaluationReport.upsert({
          where: { sessionId },
          update: {
            evaluationEpoch,
            status: "FAILED",
            errorMessage: message,
            deterministicMetricsJson: preservedMetricsJson,
            aiDimensionScoresJson: "[]",
            aiWeightedScore: null,
            aiSummary: "",
            aiStrengthsJson: "[]",
            aiRisksJson: "[]",
            openQuestionsJson: "[]",
            evaluatorInputTokens: 0,
            evaluatorOutputTokens: 0,
            evaluatorCostUsd: 0,
            interviewerOverridesJson: null,
            finalWeightedScore: null,
            humanAiDelta: null,
          },
          create: {
            sessionId,
            evaluationEpoch,
            evaluatorModelId: session.evaluatorModelId,
            status: "FAILED",
            errorMessage: message,
            deterministicMetricsJson: preservedMetricsJson,
            aiDimensionScoresJson: "[]",
            aiWeightedScore: null,
            aiSummary: "",
            aiStrengthsJson: "[]",
            aiRisksJson: "[]",
            openQuestionsJson: "[]",
          },
        });
      }
      return true;
    });
    if (failedCommitted) {
      unrecordedEvalIn = 0;
      unrecordedEvalOut = 0;
      unrecordedEvalCost = 0;
    }
    if (!failedCommitted) return;

    await appendTimelineEvent({
      sessionId,
      type: "EVALUATION_FAILED",
      actorRole: "SYSTEM",
      visibility: "INTERVIEWER_ONLY",
      payload: { error: message },
    });
  } finally {
    clearInterval(leaseRenewer);
    // Independent of epoch/resume status, flush any buffered billable evaluator spend so
    // an interview resumed mid-evaluation never drops already-incurred LLM costs.
    if (unrecordedEvalIn > 0 || unrecordedEvalOut > 0 || unrecordedEvalCost > 0) {
      await prisma.interviewSession
        .update({
          where: { id: sessionId },
          data: {
            totalEvaluatorInputTokens: { increment: unrecordedEvalIn },
            totalEvaluatorOutputTokens: { increment: unrecordedEvalOut },
            totalEvaluatorCostUsd: { increment: unrecordedEvalCost },
          },
        })
        .catch(() => undefined);
    }
  }
}
