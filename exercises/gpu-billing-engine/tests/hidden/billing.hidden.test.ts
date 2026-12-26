import test from "node:test";
import assert from "node:assert/strict";
import { evaluateTenantBilling } from "../src/billing_service.ts";
import type { UsageEvent } from "../src/types.ts";

test("out-of-order events and post-termination heartbeats never overbill or produce negative slices", () => {
  const events: UsageEvent[] = [
    { eventId: "e3", tenantId: "t1", instanceId: "i1", gpuModel: "H200", gpuCount: 2, tier: "ON_DEMAND", kind: "USER_STOPPED", timestampSec: 1200, hourlyRateMicroUsd: 3_600_000 },
    { eventId: "e4", tenantId: "t1", instanceId: "i1", gpuModel: "H200", gpuCount: 2, tier: "ON_DEMAND", kind: "HEARTBEAT", timestampSec: 1800, hourlyRateMicroUsd: 3_600_000 },
    { eventId: "e1", tenantId: "t1", instanceId: "i1", gpuModel: "H200", gpuCount: 2, tier: "ON_DEMAND", kind: "ALLOCATED", timestampSec: 0, hourlyRateMicroUsd: 3_600_000 },
    { eventId: "e2", tenantId: "t1", instanceId: "i1", gpuModel: "H200", gpuCount: 2, tier: "ON_DEMAND", kind: "HEARTBEAT", timestampSec: 600, hourlyRateMicroUsd: 3_600_000 },
  ];
  const summary = evaluateTenantBilling("t1", events, 100_000_000);
  assert.equal(summary.netMicroUsd, 2_400_000);
  assert.ok(summary.slices.every((s) => s.durationSec >= 0));
});

test("mid-run SPOT price change applies new rate only after PRICE_CHANGE timestamp", () => {
  const events: UsageEvent[] = [
    { eventId: "p1", tenantId: "t1", instanceId: "i2", gpuModel: "H100", gpuCount: 1, tier: "SPOT", kind: "ALLOCATED", timestampSec: 0, hourlyRateMicroUsd: 1_800_000 },
    { eventId: "p2", tenantId: "t1", instanceId: "i2", gpuModel: "H100", gpuCount: 1, tier: "SPOT", kind: "PRICE_CHANGE", timestampSec: 1800, hourlyRateMicroUsd: 3_600_000 },
    { eventId: "p3", tenantId: "t1", instanceId: "i2", gpuModel: "H100", gpuCount: 1, tier: "SPOT", kind: "USER_STOPPED", timestampSec: 3600, hourlyRateMicroUsd: 3_600_000 },
  ];
  const summary = evaluateTenantBilling("t1", events, 100_000_000);
  // First 30m at $1.80/hr = 900_000; second 30m at $3.60/hr = 1_800_000; total = 2_700_000
  assert.equal(summary.netMicroUsd, 2_700_000);
});

test("FIN-204: accurately classifies OK, SOFT_WARN (>=80%), and HARD_STOP (>=100%)", () => {
  const events: UsageEvent[] = [
    { eventId: "c1", tenantId: "t1", instanceId: "i1", gpuModel: "H100", gpuCount: 1, tier: "ON_DEMAND", kind: "ALLOCATED", timestampSec: 0, hourlyRateMicroUsd: 3_600_000 },
    { eventId: "c2", tenantId: "t1", instanceId: "i1", gpuModel: "H100", gpuCount: 1, tier: "ON_DEMAND", kind: "USER_STOPPED", timestampSec: 3600, hourlyRateMicroUsd: 3_600_000 },
  ];
  assert.equal(evaluateTenantBilling("t1", events, 10_000_000).creditStatus, "OK");
  assert.equal(evaluateTenantBilling("t1", events, 4_000_000).creditStatus, "SOFT_WARN");
  assert.equal(evaluateTenantBilling("t1", events, 3_600_000).creditStatus, "HARD_STOP");
});
