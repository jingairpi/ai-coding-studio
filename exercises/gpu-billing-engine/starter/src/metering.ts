import { calculateSliceMicroUsd } from "./pricing.ts";
import { isSlaCreditEligible } from "./sla_credit.ts";
import type { BillingSlice, UsageEvent } from "./types.ts";

export function meterInstanceEvents(events: UsageEvent[]): BillingSlice[] {
  if (events.length < 2) return [];
  const slices: BillingSlice[] = [];
  for (let i = 1; i < events.length; i++) {
    const prev = events[i - 1];
    const curr = events[i];
    const durationSec = curr.timestampSec - prev.timestampSec;
    const gross = calculateSliceMicroUsd(durationSec, prev.gpuCount, prev.hourlyRateMicroUsd);
    const credit = isSlaCreditEligible(curr.kind) ? gross : 0;
    slices.push({
      instanceId: prev.instanceId,
      startSec: prev.timestampSec,
      endSec: curr.timestampSec,
      durationSec,
      gpuCount: prev.gpuCount,
      hourlyRateMicroUsd: prev.hourlyRateMicroUsd,
      grossMicroUsd: gross,
      slaCreditMicroUsd: credit,
      netMicroUsd: gross - credit,
    });
  }
  return slices;
}
