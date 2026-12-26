# Phase 2 Extension: Spot Preemption Grace Window

Enterprise tenants are adopting preemptible H100 Spot instances with a 120-second grace rule.

## New Requirement
- If a `SPOT` session is preempted (`SPOT_PREEMPTED`) within 120 seconds of its `ALLOCATED` timestamp, waive charges completely (`netMicroUsd = 0`).
- Explain how to prevent double-crediting when a preempted session overlaps with a cluster-wide SLA outage window.
