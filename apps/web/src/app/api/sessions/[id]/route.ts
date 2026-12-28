import { AiPolicySnapshotSchema, computeRemainingSec, parseJsonWithSchema } from "@ais/shared";
import { decryptSecret } from "@ais/ai";
import { requireStaff } from "@/lib/auth";
import { ensureDbReady, prisma } from "@/lib/prisma";
import {
  checkAndEnforceTimeout,
  extractLegacyRunFilterBySeq,
  recoverInterruptedSessionsOnce,
} from "@/lib/session-service";

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  await ensureDbReady();
  void recoverInterruptedSessionsOnce().catch(() => undefined);
  const auth = await requireStaff(["ADMIN", "INTERVIEWER"]);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;

  await checkAndEnforceTimeout(id);

  const session = await prisma.interviewSession.findUnique({
    where: { id },
    include: {
      interviewer: { select: { id: true, name: true, email: true } },
      codingModel: { select: { id: true, name: true, provider: true, modelId: true } },
      evaluatorModel: { select: { id: true, name: true, provider: true, modelId: true } },
      files: { orderBy: { path: "asc" } },
      snapshots: { orderBy: { seq: "asc" } },
      aiMessages: { orderBy: { seq: "asc" } },
      runs: { orderBy: { seq: "desc" } },
      notes: {
        orderBy: { createdAt: "desc" },
        include: { author: { select: { id: true, name: true } } },
      },
      timeline: { orderBy: { seq: "asc" } },
      evaluation: {
        include: { decidedBy: { select: { id: true, name: true, email: true } } },
      },
    },
  });

  if (!session) {
    return Response.json({ error: "Session not found" }, { status: 404 });
  }
  if (auth.staff.role !== "ADMIN" && session.interviewerId !== auth.staff.userId) {
    return Response.json(
      { error: "Only the assigned interviewer or an admin can view this session" },
      { status: 403 }
    );
  }

  const aiPolicySnapshot = parseJsonWithSchema(session.aiPolicySnapshotJson, AiPolicySnapshotSchema);
  const legacyRunFilterBySeq = extractLegacyRunFilterBySeq(session.timeline);

  return Response.json({
    session: {
      id: session.id,
      candidateName: session.candidateName,
      candidateEmail: session.candidateEmail,
      status: session.status,
      evaluationEpoch: session.evaluationEpoch,
      inviteToken: (() => {
        try {
          return decryptSecret(session.inviteTokenEncrypted);
        } catch {
          return null;
        }
      })(),
      hasCandidateBinding: Boolean(session.candidateBindingHash),
      interviewer: session.interviewer,
      codingModel: aiPolicySnapshot.codingModel
        ? {
            id: aiPolicySnapshot.codingModel.id,
            name: aiPolicySnapshot.codingModel.name,
            provider: aiPolicySnapshot.codingModel.provider,
            modelId: aiPolicySnapshot.codingModel.modelId,
          }
        : session.codingModel,
      evaluatorModel: aiPolicySnapshot.evaluatorModel
        ? {
            id: aiPolicySnapshot.evaluatorModel.id,
            name: aiPolicySnapshot.evaluatorModel.name,
            provider: aiPolicySnapshot.evaluatorModel.provider,
            modelId: aiPolicySnapshot.evaluatorModel.modelId,
          }
        : session.evaluatorModel,
      problemVersion: session.problemVersion,
      problemSnapshot: JSON.parse(session.problemSnapshotJson),
      rubricSnapshot: JSON.parse(session.rubricSnapshotJson),
      aiPolicySnapshot,
      revealedPhaseIds: JSON.parse(session.revealedPhaseIdsJson || "[]"),
      followUpPrompts: JSON.parse(session.followUpPromptsJson || "[]"),
      candidateActiveFile: session.candidateActiveFile,
      candidateLastSeenAt: session.candidateLastSeenAt?.toISOString() ?? null,
      candidateOnline: Boolean(
        session.candidateLastSeenAt &&
          Date.now() - session.candidateLastSeenAt.getTime() < 25_000
      ),
      endedByInterviewer: session.endedByInterviewer,
      durationSec: session.durationSec,
      extraTimeSec: session.extraTimeSec,
      remainingSec:
        session.status === "ACTIVE" ? computeRemainingSec(session.expiresAt) : 0,
      startedAt: session.startedAt?.toISOString() ?? null,
      expiresAt: session.expiresAt?.toISOString() ?? null,
      submittedAt: session.submittedAt?.toISOString() ?? null,
      completedAt: session.completedAt?.toISOString() ?? null,
      aiTurnsUsed: session.aiTurnsUsed,
      aiTokensUsed: session.aiTokensUsed,
      estimatedCodingCostUsd: session.estimatedCodingCostUsd,
      lastSeq: session.lastSeq,
      files: session.files.map((f) => ({
        path: f.path,
        content: f.content,
        readOnly: f.readOnly,
        updatedAt: f.updatedAt.toISOString(),
      })),
      snapshots: session.snapshots.map((s) => ({
        id: s.id,
        seq: s.seq,
        trigger: s.trigger,
        files: JSON.parse(s.filesJson),
        diffSummary: JSON.parse(s.diffSummaryJson),
        createdAt: s.createdAt.toISOString(),
      })),
      aiMessages: session.aiMessages.map((m) => ({
        id: m.id,
        seq: m.seq,
        role: m.role,
        content: m.content,
        contextMeta: JSON.parse(m.contextMetaJson || "{}"),
        modelId: m.modelId,
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        latencyMs: m.latencyMs,
        estimatedCostUsd: m.estimatedCostUsd,
        planMode: m.planMode,
        appliedCount: m.appliedCount,
        hunksKept: m.hunksKept,
        hunksUndone: m.hunksUndone,
        createdAt: m.createdAt.toISOString(),
      })),
      runs: session.runs.map((r) => ({
        id: r.id,
        seq: r.seq,
        evaluationEpoch: r.evaluationEpoch,
        kind: r.kind,
        language: r.language,
        sandboxMode: r.sandboxMode,
        status: r.status,
        passedCount: r.passedCount,
        totalCount: r.totalCount,
        exitCode: r.exitCode,
        durationMs: r.durationMs,
        stdout: r.stdout,
        stderr: r.stderr,
        testNameFilter: r.testNameFilter ?? legacyRunFilterBySeq.get(r.seq) ?? null,
        testCases: JSON.parse(r.testCasesJson || "[]"),
        createdAt: r.createdAt.toISOString(),
      })),
      notes: session.notes
        .filter((n) => auth.staff.role === "ADMIN" || n.authorId === auth.staff.userId)
        .map((n) => ({
          id: n.id,
          elapsedSec: n.elapsedSec,
          rubricDimensionKey: n.rubricDimensionKey,
          content: n.content,
          author: n.author,
          createdAt: n.createdAt.toISOString(),
        })),
      timeline: session.timeline.map((e) => ({
        id: e.id,
        seq: e.seq,
        type: e.type,
        actorRole: e.actorRole,
        visibility: e.visibility,
        payload: JSON.parse(e.payloadJson || "{}"),
        createdAt: e.createdAt.toISOString(),
      })),
      evaluation:
        session.evaluation && session.evaluation.evaluationEpoch === session.evaluationEpoch
          ? {
            id: session.evaluation.id,
            evaluationEpoch: session.evaluation.evaluationEpoch,
            status: session.evaluation.status,
            errorMessage: session.evaluation.errorMessage,
            deterministicMetrics: JSON.parse(session.evaluation.deterministicMetricsJson || "{}"),
            aiDimensionScores: JSON.parse(session.evaluation.aiDimensionScoresJson || "[]"),
            aiWeightedScore: session.evaluation.aiWeightedScore,
            aiSummary: session.evaluation.aiSummary,
            aiStrengths: JSON.parse(session.evaluation.aiStrengthsJson || "[]"),
            aiRisks: JSON.parse(session.evaluation.aiRisksJson || "[]"),
            openQuestions: JSON.parse(session.evaluation.openQuestionsJson || "[]"),
            evaluatorInputTokens: session.evaluation.evaluatorInputTokens,
            evaluatorOutputTokens: session.evaluation.evaluatorOutputTokens,
            evaluatorCostUsd: session.evaluation.evaluatorCostUsd,
            interviewerOverrides: session.evaluation.interviewerOverridesJson
              ? JSON.parse(session.evaluation.interviewerOverridesJson)
              : [],
            finalWeightedScore: session.evaluation.finalWeightedScore,
            humanAiDelta: session.evaluation.humanAiDelta,
            interviewerSummary: session.evaluation.interviewerSummary,
            decision: session.evaluation.decision,
            decisionRationale: session.evaluation.decisionRationale,
            decidedBy: session.evaluation.decidedBy,
            decidedAt: session.evaluation.decidedAt?.toISOString() ?? null,
          }
        : null,
    },
  });
}

/**
 * Policy-driven session deletion (cascade removes files, snapshots, chat, runs, notes, report).
 * Strictly restricted to ADMIN and allowed regardless of DECIDED business lock.
 */
export async function DELETE(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN"]);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;

  const existing = await prisma.interviewSession.findUnique({ where: { id }, select: { id: true } });
  if (!existing) {
    return Response.json({ error: "Session not found" }, { status: 404 });
  }
  await prisma.interviewSession.delete({ where: { id } });
  return Response.json({ ok: true, deletedId: id });
}
