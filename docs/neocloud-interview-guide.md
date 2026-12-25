# Neocloud Interviewer Playbook — Phase 2 Follow-Up Prompts

Use the **Send Follow-Up** control in the Interviewer Console once a candidate passes Phase 1 visible tests (typically 20–30 minutes in). Live follow-ups test how candidates evolve architecture under shifting requirements rather than relying on one-shot AI generation.

---

## 1. GPU Node Health & Remediation Controller (`neocloud-gpu-node-health-controller`, Python)
- **Target Role**: SRE / GPU Fleet Control Plane / Infra Backend
- **Recommended Phase 2 Follow-Up**:
  > "Phase 2 Requirement: Add flapping suppression — if a node emits `IB_LINK_FLAP` >= 3 times within any rolling 600-second window, automatically cordon it (subject to blast-radius guard) and open a deduplicated repair ticket with incident_key `ib_flapping`. Ensure normal single transient flaps remain ignored."
- **Signal to Watch**: Does the candidate notice how rolling time-window pruning interacts with out-of-order timestamps and blast-radius accounting?

---

## 2. GPU Per-Second Metering & SLA Billing Engine (`neocloud-gpu-billing-engine`, TypeScript)
- **Target Role**: Cloud Platform / Billing / API Backend
- **Recommended Phase 2 Follow-Up**:
  > "Phase 2 Requirement: Add Reserved Commitment offset — if a tenant has pre-purchased `reservedGpuCount` H100s, bill up to `reservedGpuCount` concurrent GPUs at $0 overage and charge only overflow GPUs at On-Demand rate, returning both `reservedCoveredMicroUsd` and `overflowMicroUsd`."
- **Signal to Watch**: Does the candidate recognize this requires sweep-line / interval intersection across concurrent instances rather than per-instance summation?

---

## 3. Topology-Aware GPU Gang Scheduler (`neocloud-gpu-gang-scheduler`, Go)
- **Target Role**: Cluster Scheduling / K8s / Distributed Infra
- **Recommended Phase 2 Follow-Up**:
  > "Phase 2 Requirement: Introduce a two-phase Reservation Lease (`ReserveGang` with 30s TTL -> `ConfirmBind(jobID)`). Unconfirmed leases expire automatically and return both GPUs and tenant quota without evicting confirmed jobs."
- **Signal to Watch**: Does the candidate keep lock scope tight, avoid timer goroutine leaks on confirmed leases, and prevent double-release of quota on expiry vs cancel races?
