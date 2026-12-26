import test from "node:test";
import assert from "node:assert/strict";
import { evaluateTenantBilling } from "../src/billing_service.ts";
import type { UsageEvent } from "../src/types.ts";

test("Phase 2: SPOT preemption within 120-second grace window waives charges completely", () => {
  const events: UsageEvent[] = [
    { eventId: "g1", tenantId: "t1", instanceId: "i-grace", gpuModel: "H100", gpuCount: 4, tier: "SPOT", kind: "ALLOCATED", timestampSec: 1000, hourlyRateMicroUsd: 3_600_000 },
    { eventId: "g2", tenantId: "t1", instanceId: "i-grace", gpuModel: "H100", gpuCount: 4, tier: "SPOT", kind: "SPOT_PREEMPTED", timestampSec: 1090, hourlyRateMicroUsd: 3_600_000 },
  ];
  const summary = evaluateTenantBilling("t1", events, 100_000_000);
  assert.equal(summary.grossMicroUsd, 0);
  assert.equal(summary.netMicroUsd, 0);
});
