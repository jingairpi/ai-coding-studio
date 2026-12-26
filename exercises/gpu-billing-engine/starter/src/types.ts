export type GpuModel = "H100" | "H200" | "L40S";
export type BillingTier = "RESERVED" | "ON_DEMAND" | "SPOT";
export type LifecycleEventKind = "ALLOCATED" | "HEARTBEAT" | "PRICE_CHANGE" | "USER_STOPPED" | "SPOT_PREEMPTED" | "NODE_FAILURE";

export interface UsageEvent {
  eventId: string;
  tenantId: string;
  instanceId: string;
  gpuModel: GpuModel;
  gpuCount: number;
  tier: BillingTier;
  kind: LifecycleEventKind;
  timestampSec: number;
  hourlyRateMicroUsd: number;
}

export interface BillingSlice {
  instanceId: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  gpuCount: number;
  hourlyRateMicroUsd: number;
  grossMicroUsd: number;
  slaCreditMicroUsd: number;
  netMicroUsd: number;
}
