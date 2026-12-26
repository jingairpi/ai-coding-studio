import { DeterministicMetricsSchema, parseJsonWithSchema, roundToOneDecimal } from "@ais/shared";
import { detectLocalRuntimeCapabilities } from "@ais/sandbox";
import { requireStaff } from "@/lib/auth";
import { ensureDbReady, prisma } from "@/lib/prisma";

const HIRE_DECISIONS = new Set(["STRONG_HIRE", "HIRE", "LEAN_HIRE"]);

export async function GET(req: Request) {
  await ensureDbReady();
  const auth = await requireStaff(["ADMIN"]);
  if ("error" in auth) return auth.error;

  const url = new URL(req.url);
  const problemId = url.searchParams.get("problemId") || undefined;
  const language = url.searchParams.get("language") || undefined;
  const modelId = url.searchParams.get("modelId") || undefined;

  const sessions = await prisma.interviewSession.findMany({
    where: {
      ...(problemId ? { problemId } : {}),
      ...(modelId ? { codingModelId: modelId } : {}),
      ...(language ? { problem: { language } } : {}),
    },
    include: {
      problem: { select: { id: true, title: true, language: true, difficulty: true } },
      interviewer: { select: { id: true, name: true } },
      codingModel: { select: { id: true, name: true, provider: true, modelId: true } },
      evaluation: true,
    },
    orderBy: { createdAt: "desc" },
  });

  const totalSessions = sessions.length;
  const startedSessions = sessions.filter((s) => s.startedAt !== null);
  const completedSessions = startedSessions.filter((s) =>
    ["SUBMITTED", "TIMED_OUT", "EVALUATING", "EVALUATION_FAILED", "REVIEWED", "DECIDED"].includes(
      s.status
    )
  );
  const hasCurrentEval = (s: (typeof sessions)[number]) =>
    Boolean(s.evaluation && s.evaluation.evaluationEpoch === s.evaluationEpoch);

  const decidedSessions = sessions.filter((s) => hasCurrentEval(s) && s.evaluation?.decision);
  const hiredSessions = decidedSessions.filter(
    (s) => s.evaluation?.decision && HIRE_DECISIONS.has(s.evaluation.decision)
  );

  const decisionCounts: Record<string, number> = {
    STRONG_HIRE: 0,
    HIRE: 0,
    LEAN_HIRE: 0,
    LEAN_NO_HIRE: 0,
    NO_HIRE: 0,
  };
  for (const s of decidedSessions) {
    const d = s.evaluation?.decision;
    if (d && d in decisionCounts) decisionCounts[d] += 1;
  }

  let totalCodingTokens = 0;
  let totalEvaluatorTokens = 0;
  let totalAiTurns = 0;
  let totalCodingCostUsd = 0;
  let totalEvalCostUsd = 0;
  const aiScores: number[] = [];
  const finalScores: number[] = [];
  const absDeltas: number[] = [];

  const problemMap = new Map<
    string,
    {
      problemId: string;
      title: string;
      language: string;
      difficulty: string;
      sessionCount: number;
      scores: number[];
      hiddenPassedSum: number;
      hiddenTotalSum: number;
      incompleteHiddenRuns: number;
      durations: number[];
    }
  >();

  const modelMap = new Map<
    string,
    {
      modelProfileId: string;
      name: string;
      provider: string;
      sessionCount: number;
      totalTurns: number;
      totalTokens: number;
      totalCostUsd: number;
    }
  >();

  const interviewerMap = new Map<
    string,
    {
      interviewerId: string;
      name: string;
      sessionCount: number;
      decidedCount: number;
      hireCount: number;
      decisionCounts: Record<string, number>;
      avgFinalScoreSum: number;
      avgFinalScoreCount: number;
      deltaSum: number;
      deltaCount: number;
    }
  >();

  for (const s of sessions) {
    totalCodingTokens += s.aiTokensUsed;
    totalAiTurns += s.aiTurnsUsed;
    totalCodingCostUsd += s.estimatedCodingCostUsd;
    // Use cumulative session-level evaluator spend & tokens so reruns/resumes never erase history
    const cumulativeEvalTokens = s.totalEvaluatorInputTokens + s.totalEvaluatorOutputTokens;
    const legacyEvalTokens =
      (s.evaluation?.evaluatorInputTokens ?? 0) + (s.evaluation?.evaluatorOutputTokens ?? 0);
    totalEvaluatorTokens += cumulativeEvalTokens > 0 ? cumulativeEvalTokens : legacyEvalTokens;
    const sessionEvalCost =
      s.totalEvaluatorCostUsd > 0
        ? s.totalEvaluatorCostUsd
        : (s.evaluation?.evaluatorCostUsd ?? 0);
    totalEvalCostUsd += sessionEvalCost;

    const pEntry = problemMap.get(s.problem.id) ?? {
      problemId: s.problem.id,
      title: s.problem.title,
      language: s.problem.language,
      difficulty: s.problem.difficulty,
      sessionCount: 0,
      scores: [],
      hiddenPassedSum: 0,
      hiddenTotalSum: 0,
      incompleteHiddenRuns: 0,
      durations: [],
    };
    pEntry.sessionCount += 1;

    const mEntry = modelMap.get(s.codingModel.id) ?? {
      modelProfileId: s.codingModel.id,
      name: s.codingModel.name,
      provider: s.codingModel.provider,
      sessionCount: 0,
      totalTurns: 0,
      totalTokens: 0,
      totalCostUsd: 0,
    };
    mEntry.sessionCount += 1;
    mEntry.totalTurns += s.aiTurnsUsed;
    mEntry.totalTokens += s.aiTokensUsed;
    mEntry.totalCostUsd += s.estimatedCodingCostUsd;
    modelMap.set(s.codingModel.id, mEntry);

    const iEntry = interviewerMap.get(s.interviewer.id) ?? {
      interviewerId: s.interviewer.id,
      name: s.interviewer.name,
      sessionCount: 0,
      decidedCount: 0,
      hireCount: 0,
      decisionCounts: {},
      avgFinalScoreSum: 0,
      avgFinalScoreCount: 0,
      deltaSum: 0,
      deltaCount: 0,
    };
    iEntry.sessionCount += 1;

    if (s.evaluation && s.evaluation.evaluationEpoch === s.evaluationEpoch) {
      const hasCompletedAi = s.evaluation.status === "COMPLETED";
      const aiScore = hasCompletedAi ? s.evaluation.aiWeightedScore : null;
      if (aiScore !== null) {
        aiScores.push(aiScore);
      }
      const effectiveScore = s.evaluation.finalWeightedScore ?? aiScore;
      if (effectiveScore !== null) {
        pEntry.scores.push(effectiveScore);
      }

      if (s.evaluation.finalWeightedScore !== null) {
        finalScores.push(s.evaluation.finalWeightedScore);
        iEntry.avgFinalScoreSum += s.evaluation.finalWeightedScore;
        iEntry.avgFinalScoreCount += 1;
      }
      if (aiScore !== null && s.evaluation.humanAiDelta !== null) {
        absDeltas.push(Math.abs(s.evaluation.humanAiDelta));
        iEntry.deltaSum += s.evaluation.humanAiDelta;
        iEntry.deltaCount += 1;
      }
      if (s.evaluation.decision) {
        iEntry.decidedCount += 1;
        iEntry.decisionCounts[s.evaluation.decision] =
          (iEntry.decisionCounts[s.evaluation.decision] ?? 0) + 1;
        if (HIRE_DECISIONS.has(s.evaluation.decision)) iEntry.hireCount += 1;
      }
      // Deterministic sandbox metrics (hidden pass rate, duration) are independent of whether
      // the LLM rubric evaluator succeeded or the session was completed via manual decision.
      if (
        s.evaluation.deterministicMetricsJson &&
        s.evaluation.deterministicMetricsJson !== "{}"
      ) {
        try {
          const metrics = parseJsonWithSchema(
            s.evaluation.deterministicMetricsJson,
            DeterministicMetricsSchema
          );
          if (!metrics.sandboxUnavailable) {
            const hiddenStatusOk =
              !metrics.hiddenStatus ||
              metrics.hiddenStatus === "PASSED" ||
              metrics.hiddenStatus === "FAILED";
            if (metrics.hiddenTotal > 0 && hiddenStatusOk) {
              pEntry.hiddenPassedSum += metrics.hiddenPassed;
              pEntry.hiddenTotalSum += metrics.hiddenTotal;
            } else if (metrics.hiddenApplicable === true) {
              // Track incomplete (timed out / errored / partial load failure) hidden suites separately without distorting pass rate
              pEntry.incompleteHiddenRuns += 1;
            }
          }
          if (metrics.timeSpentSec > 0) pEntry.durations.push(metrics.timeSpentSec);
        } catch {
          // ignore
        }
      }
    }

    problemMap.set(s.problem.id, pEntry);
    interviewerMap.set(s.interviewer.id, iEntry);
  }

  const avg = (arr: number[]) =>
    arr.length === 0 ? 0 : roundToOneDecimal(arr.reduce((a, b) => a + b, 0) / arr.length);

  return Response.json({
    overview: {
      totalSessions,
      completedCount: completedSessions.length,
      completionRatePct:
        startedSessions.length > 0
          ? roundToOneDecimal((completedSessions.length / startedSessions.length) * 100)
          : 0,
      decidedCount: decidedSessions.length,
      hireRatePct:
        decidedSessions.length > 0
          ? roundToOneDecimal((hiredSessions.length / decidedSessions.length) * 100)
          : 0,
      avgAiScore: avg(aiScores),
      avgFinalScore: avg(finalScores),
      meanAbsHumanAiDelta: avg(absDeltas),
      totalAiTurns,
      avgAiTurnsPerSession:
        totalSessions > 0 ? roundToOneDecimal(totalAiTurns / totalSessions) : 0,
      totalAiTokens: totalCodingTokens + totalEvaluatorTokens,
      totalCodingTokens,
      totalEvaluatorTokens,
      totalCodingCostUsd: Math.round(totalCodingCostUsd * 10000) / 10000,
      totalEvaluatorCostUsd: Math.round(totalEvalCostUsd * 10000) / 10000,
    },
    decisionCounts,
    byProblem: Array.from(problemMap.values()).map((p) => ({
      problemId: p.problemId,
      title: p.title,
      language: p.language,
      difficulty: p.difficulty,
      sessionCount: p.sessionCount,
      avgScore: avg(p.scores),
      avgHiddenPassRatePct:
        p.hiddenTotalSum > 0
          ? roundToOneDecimal((p.hiddenPassedSum / p.hiddenTotalSum) * 100)
          : null,
      incompleteHiddenRuns: p.incompleteHiddenRuns,
      avgDurationSec: Math.round(avg(p.durations)),
    })),
    byModel: Array.from(modelMap.values()).map((m) => ({
      ...m,
      totalCostUsd: Math.round(m.totalCostUsd * 10000) / 10000,
    })),
    byInterviewer: Array.from(interviewerMap.values()).map((i) => ({
      interviewerId: i.interviewerId,
      name: i.name,
      sessionCount: i.sessionCount,
      decidedCount: i.decidedCount,
      decisionCounts: i.decisionCounts,
      hireRatePct:
        i.decidedCount > 0 ? roundToOneDecimal((i.hireCount / i.decidedCount) * 100) : 0,
      avgFinalScore:
        i.avgFinalScoreCount > 0
          ? roundToOneDecimal(i.avgFinalScoreSum / i.avgFinalScoreCount)
          : null,
      avgHumanAiDelta:
        i.deltaCount > 0 ? roundToOneDecimal(i.deltaSum / i.deltaCount) : null,
    })),
    runtimeCapabilities: detectLocalRuntimeCapabilities(),
  });
}
