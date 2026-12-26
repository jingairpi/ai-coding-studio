# Incident: GPU Per-Second Metering & SLA Billing Engine

This GPU cloud billing pipeline (`src/pricing.ts`, `src/metering.ts`, `src/sla_credit.ts`, `src/billing_service.ts`) turns raw GPU instance lifecycle events into auditable micro-dollar (`1 USD = 1_000_000 microUsd`) charges.

## Finance & Customer Incident Tickets
1. **FIN-201 (Floating-Point Billing Drift)**: Multi-GPU runs billed at non-3600-divisible hourly rates drifted by micro-dollars due to intermediate floating-point division in `src/pricing.ts`. Per-slice charges must be computed with exact integer arithmetic (`floor(durationSec * gpuCount * hourlyRateMicroUsd / 3600)`) without floating-point precision loss.
2. **FIN-202 (Duplicate Heartbeats & Out-of-Order Termination)**: Replayed events with the same `eventId` double-billed customers, and late `HEARTBEAT` events arriving after termination extended billing past termination (or produced negative slices). Events must be deduplicated by `eventId`, sorted by `timestampSec`, and truncated at the earliest `USER_STOPPED` / `NODE_FAILURE` / `SPOT_PREEMPTED` event.
3. **FIN-203 (Wrong SLA Credits)**: Provider hardware faults (`NODE_FAILURE`) must receive 100% SLA credit (`waived` for the affected final faulted slice), whereas `SPOT_PREEMPTED` and `USER_STOPPED` are expected lifecycle events and must NEVER receive SLA hardware credits.
4. **FIN-204 (Credit Limit Guard)**: `evaluateTenantBilling()` must accurately report `creditStatus`: `OK` (<80% of `creditLimitMicroUsd`), `SOFT_WARN` (>=80% and <100%), and `HARD_STOP` (>=100%).
