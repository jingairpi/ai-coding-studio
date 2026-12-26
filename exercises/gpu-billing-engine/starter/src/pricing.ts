/**
 * Calculates exact micro-USD charge for a GPU usage slice.
 * 1 USD = 1_000_000 microUsd.
 */
export function calculateSliceMicroUsd(
  durationSec: number,
  gpuCount: number,
  hourlyRateMicroUsd: number
): number {
  if (durationSec <= 0 || gpuCount <= 0 || hourlyRateMicroUsd <= 0) return 0;
  const perSecond = hourlyRateMicroUsd / 3600;
  return Math.floor(perSecond * durationSec * gpuCount);
}
