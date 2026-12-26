import { calculateSliceMicroUsd } from "./pricing.ts";
import { isSlaCreditEligible } from "./sla_credit.ts";
import type { BillingSlice, LifecycleEventKind, UsageEvent } from "./types.ts";

const TERMINAL_KINDS = new Set<LifecycleEventKind>([
  "USER_STOPPED",
  "SPOT_PREEMPTED",
  "NODE_FAILURE",
]);

export function meterInstanceEvents(events: UsageEvent[]): BillingSlice[] {
  if (events.length < 2) return [];
  const seen = new Set<string>();
  const deduped: UsageEvent[] = [];
  for (const evt of events) {
    if (seen.has(evt.eventId)) continue;
    seen.add(evt.eventId);
    deduped.push(evt);
  }
  deduped.sort((a, b) => a.timestampSec - b.timestampSec);

  const slices: BillingSlice[] = [];
  const startTs = deduped[0].timestampSec;
  for (let i = 1; i < deduped.length; i++) {
    const prev = deduped[i - 1];
    const curr = deduped[i];
    const durationSec = curr.timestampSec - prev.timestampSec;
    if (durationSec > 0) {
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
    if (TERMINAL_KINDS.has(curr.kind)) {
      // Phase 2 Spot grace window: waive all charges if SPOT instance preempted within 120s of allocation
      if (
        curr.kind === "SPOT_PREEMPTED" &&
        deduped[0].tier === "SPOT" &&
        curr.timestampSec - startTs <= 120
      ) {
        for (const s of slices) {
          s.grossMicroUsd = 0;
          s.slaCreditMicroUsd = 0;
          s.netMicroUsd = 0;
        }
      }
      break;
    }
  }
  return slices;
}
