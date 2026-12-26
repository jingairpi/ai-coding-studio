import type { LifecycleEventKind } from "./types.ts";

/**
 * Returns true ONLY when the terminal reason is a provider hardware failure
 * eligible for automatic SLA credit.
 */
export function isSlaCreditEligible(terminalKind: LifecycleEventKind): boolean {
  return terminalKind === "SPOT_PREEMPTED" || terminalKind === "USER_STOPPED";
}
