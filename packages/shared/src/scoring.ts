import type {
  AiDimensionScore,
  InterviewerOverride,
  RubricDimension,
} from "./types.ts";

export function roundToOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Deterministic weighted score on a 0..100 scale from 1..4 rubric dimension scores.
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
): number {
  const map = new Map<string, number>();
  for (const item of aiScores) {
    map.set(item.dimensionKey, item.score);
  }
  return computeWeightedScore(rubric, map);
}

export function computeFinalScoreWithOverrides(
  rubric: ReadonlyArray<RubricDimension>,
  aiScores: ReadonlyArray<AiDimensionScore>,
  overrides: ReadonlyArray<InterviewerOverride>
): {
  aiWeightedScore: number;
  finalWeightedScore: number;
  humanAiDelta: number;
  effectiveScores: Record<string, number>;
} {
  const aiWeightedScore = computeAiWeightedScore(rubric, aiScores);
  const effectiveMap = new Map<string, number>();
  for (const item of aiScores) {
    effectiveMap.set(item.dimensionKey, item.score);
  }
  for (const ov of overrides) {
    if (effectiveMap.has(ov.dimensionKey)) {
      effectiveMap.set(ov.dimensionKey, Math.min(4, Math.max(1, ov.score)));
    }
  }
  const finalWeightedScore = computeWeightedScore(rubric, effectiveMap);
  const humanAiDelta = roundToOneDecimal(finalWeightedScore - aiWeightedScore);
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
