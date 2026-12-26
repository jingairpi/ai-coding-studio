# Interviewer Guide — GPU Per-Second Metering & SLA Billing Engine

## Core Signals to Observe
- Does the candidate eliminate floating-point division via exact `BigInt` numerator multiplication before dividing by `3600n`?
- Does the candidate handle deduplication (`eventId`), out-of-order sorting (`timestampSec`), AND truncating after the first terminal event (`USER_STOPPED`, `NODE_FAILURE`, `SPOT_PREEMPTED`)?
- Does the candidate preserve mid-run `PRICE_CHANGE` slice pricing accurately?
- Does the candidate handle `creditLimitMicroUsd <= 0` safely when computing `OK` / `SOFT_WARN` / `HARD_STOP`?

## Phase 2 Discussion (`phase-2-spot-billing`)
Reveal **Phase 2: Spot Preemption Grace Window** when core tests pass early:
- Evaluate how cleanly the candidate handles waiving charges for Spot sessions preempted within 120 seconds without double-crediting overlapping cluster-wide SLA outages.
