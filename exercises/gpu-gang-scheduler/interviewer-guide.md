# Interviewer Guide — Topology-Aware GPU Gang Scheduler

## Core Signals to Observe
- Does the candidate filter out `HealthCordoned` and `HealthXIDError` nodes cleanly in `PlanPlacement()`?
- Does the candidate try single-node placement (NVLink domain) first before falling back to multi-node packing?
- Does the candidate simulate Spot preemption on cloned node capacities before mutating live `s.nodes`, `s.allocations`, and `s.quota`?
- Does the candidate release reserved tenant quota when `Schedule()` fails?

## Phase 2 Discussion (`phase-2-preemption`)
Reveal **Phase 2: Priority Preemption & Checkpointing** if time permits to discuss minimum-victim preemption within a single NVLink domain and checkpoint-aware eviction ordering.
