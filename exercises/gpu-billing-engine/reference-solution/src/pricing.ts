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
  const exact =
    (BigInt(Math.trunc(durationSec)) *
      BigInt(Math.trunc(gpuCount)) *
      BigInt(Math.trunc(hourlyRateMicroUsd))) /
    3600n;
  return Number(exact);
}
