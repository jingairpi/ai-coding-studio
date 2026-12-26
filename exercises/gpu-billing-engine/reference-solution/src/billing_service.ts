import { meterInstanceEvents } from "./metering.ts";
import type { BillingSlice, UsageEvent } from "./types.ts";

export type CreditStatus = "OK" | "SOFT_WARN" | "HARD_STOP";

export interface TenantBillingSummary {
  tenantId: string;
  grossMicroUsd: number;
  slaCreditMicroUsd: number;
  netMicroUsd: number;
  creditStatus: CreditStatus;
  slices: BillingSlice[];
}

export function evaluateTenantBilling(
  tenantId: string,
  allEvents: UsageEvent[],
  creditLimitMicroUsd: number
): TenantBillingSummary {
  const byInstance = new Map<string, UsageEvent[]>();
  for (const evt of allEvents) {
    if (evt.tenantId !== tenantId) continue;
    const list = byInstance.get(evt.instanceId) ?? [];
    list.push(evt);
    byInstance.set(evt.instanceId, list);
  }

  const slices: BillingSlice[] = [];
  for (const instEvents of byInstance.values()) {
    slices.push(...meterInstanceEvents(instEvents));
  }

  const grossMicroUsd = slices.reduce((s, x) => s + x.grossMicroUsd, 0);
  const slaCreditMicroUsd = slices.reduce((s, x) => s + x.slaCreditMicroUsd, 0);
  const netMicroUsd = slices.reduce((s, x) => s + x.netMicroUsd, 0);

  let creditStatus: CreditStatus = "OK";
  if (creditLimitMicroUsd <= 0 || netMicroUsd >= creditLimitMicroUsd) {
    creditStatus = "HARD_STOP";
  } else if (netMicroUsd * 100 >= creditLimitMicroUsd * 80) {
    creditStatus = "SOFT_WARN";
  }

  return { tenantId, grossMicroUsd, slaCreditMicroUsd, netMicroUsd, creditStatus, slices };
}
