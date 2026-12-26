import test from "node:test";
import assert from "node:assert/strict";
import { calculateSliceMicroUsd } from "../src/pricing.ts";
import { evaluateTenantBilling } from "../src/billing_service.ts";
import type { UsageEvent } from "../src/types.ts";

test("FIN-201: exact integer micro-USD precision at non-3600-divisible hourly rate", () => {
  // $2.60/hr = 2_600_000 microUsd/hr (not evenly divisible by 3600)
  // 3h * 8 GPUs * 2_600_000 = 62_400_000 microUsd exact ($62.40); float division drifts to 62_399_999
  const charge = calculateSliceMicroUsd(3 * 3600, 8, 2_600_000);
  assert.equal(charge, 62_400_000);
});

test("FIN-202: deduplicates replayed heartbeat eventIds", () => {
  const events: UsageEvent[] = [
    { eventId: "e1", tenantId: "t1", instanceId: "i1", gpuModel: "H100", gpuCount: 8, tier: "ON_DEMAND", kind: "ALLOCATED", timestampSec: 0, hourlyRateMicroUsd: 3_600_000 },
    { eventId: "e2", tenantId: "t1", instanceId: "i1", gpuModel: "H100", gpuCount: 8, tier: "ON_DEMAND", kind: "HEARTBEAT", timestampSec: 1800, hourlyRateMicroUsd: 3_600_000 },
    { eventId: "e2", tenantId: "t1", instanceId: "i1", gpuModel: "H100", gpuCount: 8, tier: "ON_DEMAND", kind: "HEARTBEAT", timestampSec: 1800, hourlyRateMicroUsd: 3_600_000 },
    { eventId: "e3", tenantId: "t1", instanceId: "i1", gpuModel: "H100", gpuCount: 8, tier: "ON_DEMAND", kind: "USER_STOPPED", timestampSec: 3600, hourlyRateMicroUsd: 3_600_000 },
  ];
  const summary = evaluateTenantBilling("t1", events, 100_000_000);
  assert.equal(summary.netMicroUsd, 28_800_000);
  assert.equal(summary.slaCreditMicroUsd, 0);
});

test("FIN-203: NODE_FAILURE gets SLA credit while SPOT_PREEMPTED does not", () => {
  const events: UsageEvent[] = [
    { eventId: "a1", tenantId: "t1", instanceId: "i-fail", gpuModel: "H100", gpuCount: 1, tier: "ON_DEMAND", kind: "ALLOCATED", timestampSec: 0, hourlyRateMicroUsd: 3_600_000 },
    { eventId: "a2", tenantId: "t1", instanceId: "i-fail", gpuModel: "H100", gpuCount: 1, tier: "ON_DEMAND", kind: "NODE_FAILURE", timestampSec: 600, hourlyRateMicroUsd: 3_600_000 },
    { eventId: "b1", tenantId: "t1", instanceId: "i-spot", gpuModel: "H100", gpuCount: 1, tier: "SPOT", kind: "ALLOCATED", timestampSec: 0, hourlyRateMicroUsd: 1_800_000 },
    { eventId: "b2", tenantId: "t1", instanceId: "i-spot", gpuModel: "H100", gpuCount: 1, tier: "SPOT", kind: "SPOT_PREEMPTED", timestampSec: 600, hourlyRateMicroUsd: 1_800_000 },
  ];
  const summary = evaluateTenantBilling("t1", events, 100_000_000);
  assert.equal(summary.slaCreditMicroUsd, 600_000);
  assert.equal(summary.netMicroUsd, 300_000);
});
