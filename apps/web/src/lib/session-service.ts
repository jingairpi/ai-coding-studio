import {
  computeRemainingSec,
  computeWorkspaceDiff,
  FollowUpPromptSchema,
  isSessionExpired,
  parseJsonWithSchema,
  ProblemSnapshotSchema,
  RubricSchema,
  AiPolicySnapshotSchema,
  type CodeFile,
  type DeterministicMetrics,
  type SessionStatus,
} from "@ais/shared";
import { executeInSandbox } from "@ais/sandbox";
import {
  evaluateInterviewWithRubric,
  sha256Hex,
  type RuntimeModelConfig,
} from "@ais/ai";
import { getCandidateCookie } from "./auth.ts";
import { appendTimelineEvent } from "./event-bus.ts";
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
    hasApiKey: Boolean(model.encryptedApiKey || model.apiKeyEnvVar || model.provider === "MOCK"),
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

export function toRuntimeModelConfig(model: ModelProfile): RuntimeModelConfig {
  return {
    id: model.id,
    name: model.name,
    provider: model.provider as RuntimeModelConfig["provider"],
    modelId: model.modelId,
    baseUrl: model.baseUrl,
    apiKeyEnvVar: model.apiKeyEnvVar,
    encryptedApiKey: model.encryptedApiKey,
    temperature: model.temperature,
    maxOutputTokens: model.maxOutputTokens,
    inputCostPer1k: model.inputCostPer1k,
    outputCostPer1k: model.outputCostPer1k,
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
  visibleRuns: ExecutionRun[]
) {
  const problemSnapshot = parseJsonWithSchema(session.problemSnapshotJson, ProblemSnapshotSchema);
  const aiPolicy = parseJsonWithSchema(session.aiPolicySnapshotJson, AiPolicySnapshotSchema);
  const followUps = parseJsonWithSchema(session.followUpPromptsJson, z.array(FollowUpPromptSchema));
  const revealedPhaseIds = JSON.parse(session.revealedPhaseIdsJson || "[]") as string[];
  const revealedPhases = (problemSnapshot.hiddenPhases ?? [])
    .filter((ph) => revealedPhaseIds.includes(ph.id))
    .map((ph) => ({ id: ph.id, title: ph.title, filePaths: ph.files.map((f) => f.path) }));

  return {
    sessionId: session.id,
    candidateName: session.candidateName,
    status: session.status as SessionStatus,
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
      modelDisplayName: session.codingModel?.name ?? "AI Assistant",
      allowFileContext: aiPolicy.allowFileContext,
      maxTurns: aiPolicy.maxTurns,
      turnsUsed: session.aiTurnsUsed,
      turnsRemaining: Math.max(0, aiPolicy.maxTurns - session.aiTurnsUsed),
      maxTokens: aiPolicy.maxTokens,
      tokensUsed: session.aiTokensUsed,
      tokensRemaining: Math.max(0, aiPolicy.maxTokens - session.aiTokensUsed),
    },
    followUpPrompts: followUps,
    files: files
      .map((f) => ({
        path: f.path,
        content: f.content,
        readOnly: f.readOnly,
        updatedAt: f.updatedAt.toISOString(),
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    aiMessages: aiMessages
      .sort((a, b) => a.seq - b.seq)
      .map((m) => ({
        id: m.id,
        seq: m.seq,
        role: m.role,
        content: m.content,
        planMode: m.planMode,
        appliedCount: m.appliedCount,
        hunksKept: m.hunksKept,
        hunksUndone: m.hunksUndone,
        createdAt: m.createdAt.toISOString(),
      })),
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
        testCases: JSON.parse(r.testCasesJson || "[]"),
        createdAt: r.createdAt.toISOString(),
      })),
  };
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

export async function createWorkspaceSnapshot(
  sessionId: string,
  trigger: "INIT" | "PERIODIC" | "RUN" | "AI_APPLY" | "SUBMIT"
): Promise<void> {
  const session = await prisma.interviewSession.findUnique({
    where: { id: sessionId },
    include: { files: true },
  });
  if (!session) return;

  const problemSnapshot = parseJsonWithSchema(session.problemSnapshotJson, ProblemSnapshotSchema);
  const currentFiles: CodeFile[] = session.files.map((f) => ({
    path: f.path,
    content: f.content,
    readOnly: f.readOnly,
  }));
  const { summary } = computeWorkspaceDiff(problemSnapshot.starterFiles, currentFiles);

  const evt = await appendTimelineEvent({
    sessionId,
    type: "SNAPSHOT_CREATED",
    actorRole: "SYSTEM",
    visibility: "INTERVIEWER_ONLY",
    payload: { trigger, diffSummary: summary },
  });

  await prisma.workspaceSnapshot.create({
    data: {
      sessionId,
      seq: evt.seq,
      trigger,
      filesJson: JSON.stringify(currentFiles),
      diffSummaryJson: JSON.stringify(summary),
    },
  });
}

export async function checkAndEnforceTimeout(sessionId: string): Promise<InterviewSession | null> {
  const session = await prisma.interviewSession.findUnique({ where: { id: sessionId } });
  if (!session) return null;
  if (!isSessionExpired(session.status as SessionStatus, session.expiresAt)) {
    return session;
  }

  const res = await prisma.interviewSession.updateMany({
    where: { id: sessionId, status: "ACTIVE" },
    data: {
      status: "TIMED_OUT",
      submittedAt: new Date(),
    },
  });

  if (res.count > 0) {
    await createWorkspaceSnapshot(sessionId, "SUBMIT");
    await appendTimelineEvent({
      sessionId,
      type: "STATUS_CHANGED",
      actorRole: "SYSTEM",
      visibility: "ALL",
      payload: { from: "ACTIVE", to: "TIMED_OUT", reason: "Timer expired" },
    });
    triggerEvaluationAsync(sessionId);
  }

  return prisma.interviewSession.findUnique({ where: { id: sessionId } });
}

const activeEvaluations = new Set<string>();

export function triggerEvaluationAsync(sessionId: string): void {
  if (activeEvaluations.has(sessionId)) return;
  activeEvaluations.add(sessionId);
  void runEvaluationPipeline(sessionId)
    .catch((err) => {
      console.error(`[Evaluator] Failed for session ${sessionId}:`, err);
    })
    .finally(() => {
      activeEvaluations.delete(sessionId);
    });
}

export async function runEvaluationPipeline(sessionId: string): Promise<void> {
  await ensureDbReady();

  // Atomically claim transition into EVALUATING and capture evaluationEpoch
  const claimed = await prisma.interviewSession.updateMany({
    where: {
      id: sessionId,
      status: { in: ["SUBMITTED", "TIMED_OUT", "EVALUATION_FAILED", "REVIEWED"] },
    },
    data: { status: "EVALUATING" },
  });
  if (claimed.count === 0) return;

  const initialSession = await prisma.interviewSession.findUnique({
    where: { id: sessionId },
    select: { evaluationEpoch: true },
  });
  if (!initialSession) return;
  const evaluationEpoch = initialSession.evaluationEpoch;

  await appendTimelineEvent({
    sessionId,
    type: "STATUS_CHANGED",
    actorRole: "SYSTEM",
    visibility: "ALL",
    payload: { to: "EVALUATING" },
  });

  try {
    const session = await prisma.interviewSession.findUnique({
      where: { id: sessionId },
      include: {
        files: true,
        aiMessages: { orderBy: { seq: "asc" } },
        runs: { orderBy: { seq: "asc" } },
        timeline: { orderBy: { seq: "asc" } },
        evaluatorModel: true,
      },
    });
    if (!session) throw new Error("Session vanished during evaluation");

    const problemSnapshot = parseJsonWithSchema(session.problemSnapshotJson, ProblemSnapshotSchema);
    const rubric = parseJsonWithSchema(session.rubricSnapshotJson, RubricSchema);
    const currentFiles: CodeFile[] = session.files.map((f) => ({
      path: f.path,
      content: f.content,
      readOnly: f.readOnly,
    }));

    // Run both visible & hidden evaluation tests against final candidate workspace
    const visibleEval = await executeInSandbox({
      language: problemSnapshot.language,
      workspaceFiles: currentFiles,
      testFiles: problemSnapshot.visibleTests,
    });
    const hiddenEval = await executeInSandbox({
      language: problemSnapshot.language,
      workspaceFiles: currentFiles,
      testFiles: problemSnapshot.hiddenTests,
    });

    const runEvt = await appendTimelineEvent({
      sessionId,
      type: "RUN_COMPLETED",
      actorRole: "SYSTEM",
      visibility: "INTERVIEWER_ONLY",
      payload: {
        kind: "HIDDEN_EVAL",
        status: hiddenEval.status,
        passedCount: hiddenEval.passedCount,
        totalCount: hiddenEval.totalCount,
      },
    });

    const hiddenRunRecord = await prisma.executionRun.create({
      data: {
        sessionId,
        seq: runEvt.seq,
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

    const { summary: diffSummary, unifiedDiff } = computeWorkspaceDiff(
      problemSnapshot.starterFiles,
      currentFiles
    );

    // Derive process telemetry counts from timeline
    let aiApplyCount = 0;
    let firstApplySeq = Infinity;
    let postApplyEditCount = 0;
    let largePasteCount = 0;
    let tabBlurCount = 0;

    for (const evt of session.timeline) {
      if (evt.type === "AI_CODE_APPLIED") {
        aiApplyCount += 1;
        if (evt.seq < firstApplySeq) firstApplySeq = evt.seq;
      } else if (evt.type === "FILE_SAVED" && evt.seq > firstApplySeq) {
        postApplyEditCount += 1;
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

    const hunksKept = session.aiMessages.reduce((acc, m) => acc + (m.hunksKept || 0), 0);
    const hunksUndone = session.aiMessages.reduce((acc, m) => acc + (m.hunksUndone || 0), 0);
    const planModeTurns = session.aiMessages.filter((m) => m.role === "USER" && m.planMode).length;

    const metrics: DeterministicMetrics = {
      visiblePassed: visibleEval.passedCount,
      visibleTotal: visibleEval.totalCount,
      visiblePassRate:
        visibleEval.totalCount > 0 ? visibleEval.passedCount / visibleEval.totalCount : 0,
      hiddenPassed: hiddenEval.passedCount,
      hiddenTotal: hiddenEval.totalCount,
      hiddenPassRate:
        hiddenEval.totalCount > 0 ? hiddenEval.passedCount / hiddenEval.totalCount : 0,
      sandboxUnavailable:
        visibleEval.status === "UNAVAILABLE" || hiddenEval.status === "UNAVAILABLE",
      totalRuns: session.runs.filter((r) => r.kind === "VISIBLE").length,
      timeSpentSec,
      filesModified: diffSummary.filesChanged,
      linesAdded: diffSummary.linesAdded,
      linesRemoved: diffSummary.linesRemoved,
      aiTurnsUsed: session.aiTurnsUsed,
      aiTokensUsed: session.aiTokensUsed,
      estimatedCodingCostUsd: session.estimatedCodingCostUsd,
      aiApplyCount,
      hunksKept,
      hunksUndone,
      planModeTurns,
      postApplyEditCount,
      largePasteCount,
      tabBlurCount,
    };

    const allRuns = [...session.runs, hiddenRunRecord].map((r) => ({
      id: r.id,
      kind: r.kind as "VISIBLE" | "HIDDEN_EVAL",
      status: r.status,
      passedCount: r.passedCount,
      totalCount: r.totalCount,
    }));

    const evalRes = await evaluateInterviewWithRubric(
      toRuntimeModelConfig(session.evaluatorModel),
      {
        problemTitle: problemSnapshot.title,
        problemDescriptionMd: problemSnapshot.descriptionMd,
        rubric,
        metrics,
        unifiedDiff,
        finalFilePaths: currentFiles.filter((f) => !f.readOnly).map((f) => f.path),
        chatTranscript: session.aiMessages.map((m) => ({
          id: m.id,
          role: m.role as "USER" | "ASSISTANT",
          content: m.content,
          appliedCount: m.appliedCount,
        })),
        runs: allRuns,
      }
    );

    // Epoch guard: if the interviewer resumed the session while evaluation was running,
    // discard stale results instead of overwriting the active session.
    const finalized = await prisma.interviewSession.updateMany({
      where: { id: sessionId, status: "EVALUATING", evaluationEpoch },
      data: {
        status: "REVIEWED",
        completedAt: new Date(),
      },
    });
    if (finalized.count === 0) {
      return;
    }

    await prisma.evaluationReport.upsert({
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
    const message = err instanceof Error ? err.message : String(err);
    const failedUpdate = await prisma.interviewSession.updateMany({
      where: { id: sessionId, status: "EVALUATING", evaluationEpoch },
      data: { status: "EVALUATION_FAILED" },
    });
    if (failedUpdate.count === 0) return;

    const session = await prisma.interviewSession.findUnique({ where: { id: sessionId } });
    if (session) {
      await prisma.evaluationReport.upsert({
        where: { sessionId },
        update: { evaluationEpoch, status: "FAILED", errorMessage: message },
        create: {
          sessionId,
          evaluationEpoch,
          evaluatorModelId: session.evaluatorModelId,
          status: "FAILED",
          errorMessage: message,
          deterministicMetricsJson: "{}",
          aiDimensionScoresJson: "[]",
          aiWeightedScore: 0,
          aiSummary: "",
        },
      });
    }
    await appendTimelineEvent({
      sessionId,
      type: "EVALUATION_FAILED",
      actorRole: "SYSTEM",
      visibility: "INTERVIEWER_ONLY",
      payload: { error: message },
    });
  }
}
