import type {
  AiDimensionScore,
  InterviewerOverride,
  RubricDimension,
} from "./types.ts";

export function roundToOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Pure phase-applicability filter shared by sandbox evaluation, rubric scoring,
 * export packets, and analytics. Items without a `phaseId` belong to the base
 * problem and are always applicable; phase-scoped items apply only once revealed.
 */
export function filterApplicableByPhases<T extends { phaseId?: string }>(
  items: ReadonlyArray<T>,
  revealedPhaseIds: ReadonlyArray<string>
): T[] {
  const revealed = new Set(revealedPhaseIds);
  return items.filter((item) => !item.phaseId || revealed.has(item.phaseId));
}

export function getApplicableRubric(
  rubric: ReadonlyArray<RubricDimension>,
  revealedPhaseIds: ReadonlyArray<string>
): RubricDimension[] {
  return filterApplicableByPhases(rubric, revealedPhaseIds);
}

/**
 * Deterministic weighted score on a 0..100 scale from 1..4 rubric dimension scores.
 * Automatically renormalizes across the applicable dimensions passed in `rubric`.
 * 1.0 -> 0.0, 2.0 -> 33.3, 3.0 -> 66.7, 4.0 -> 100.0
 */
export function computeWeightedScore(
  rubric: ReadonlyArray<RubricDimension>,
  scoresByKey: ReadonlyMap<string, number>
): number {
  if (rubric.length === 0) return 0;
  let weightedSum = 0;
  let totalWeight = 0;

  for (const dim of rubric) {
    const rawScore = scoresByKey.get(dim.key);
    if (typeof rawScore !== "number" || Number.isNaN(rawScore)) {
      throw new Error(`Missing score for rubric dimension: ${dim.key}`);
    }
    const clamped = Math.min(4, Math.max(1, rawScore));
    const normalized = (clamped - 1) / 3;
    weightedSum += dim.weight * normalized;
    totalWeight += dim.weight;
  }

  if (totalWeight <= 0) return 0;
  return roundToOneDecimal((weightedSum / totalWeight) * 100);
}

export function computeAiWeightedScore(
  rubric: ReadonlyArray<RubricDimension>,
  aiScores: ReadonlyArray<AiDimensionScore>
): number | null {
  if (rubric.length === 0) return null;
  const map = new Map<string, number>();
  for (const item of aiScores) {
    if (item.insufficientEvidence) {
      return null;
    }
    map.set(item.dimensionKey, item.score);
  }
  for (const dim of rubric) {
    if (!map.has(dim.key)) return null;
  }
  return computeWeightedScore(rubric, map);
}

export function computeFinalScoreWithOverrides(
  rubric: ReadonlyArray<RubricDimension>,
  aiScores: ReadonlyArray<AiDimensionScore>,
  overrides: ReadonlyArray<InterviewerOverride>
): {
  aiWeightedScore: number | null;
  finalWeightedScore: number;
  humanAiDelta: number | null;
  effectiveScores: Record<string, number>;
} {
  const hasCompleteAiScores =
    aiScores.length > 0 &&
    rubric.every((dim) => aiScores.some((s) => s.dimensionKey === dim.key && !s.insufficientEvidence));

  const aiWeightedScore = hasCompleteAiScores ? computeAiWeightedScore(rubric, aiScores) : null;
  const effectiveMap = new Map<string, number>();
  for (const item of aiScores) {
    if (!item.insufficientEvidence) {
      effectiveMap.set(item.dimensionKey, item.score);
    }
  }
  const allowedKeys = new Set(rubric.map((d) => d.key));
  for (const ov of overrides) {
    if (allowedKeys.has(ov.dimensionKey)) {
      effectiveMap.set(ov.dimensionKey, Math.min(4, Math.max(1, ov.score)));
    }
  }
  const finalWeightedScore = computeWeightedScore(rubric, effectiveMap);
  const humanAiDelta =
    aiWeightedScore !== null ? roundToOneDecimal(finalWeightedScore - aiWeightedScore) : null;
  const effectiveScores: Record<string, number> = {};
  for (const [k, v] of effectiveMap.entries()) {
    effectiveScores[k] = v;
  }
  return {
    aiWeightedScore,
    finalWeightedScore,
    humanAiDelta,
    effectiveScores,
  };
}
