# Incident: Topology-Aware GPU Gang Scheduler

Fix this multi-tenant GPU Gang Scheduler (`topology.go`, `quota.go`, `placer.go`, `scheduler.go`) managing H100 nodes.

## Production Incident Tickets
1. **INFRA-101 (NVLink Locality Broken)**: 8-GPU gang jobs are fragmented across multiple partially-free nodes even when a single healthy node has >= 8 free GPUs. `PlanPlacement()` must prefer a single healthy node (same NVLink domain) whenever possible, and NEVER place onto `CORDONED` or `XID_ERROR` nodes.
2. **INFRA-102 (Quota & GPU Leak on Failed Gang Placement)**: When a Gang job cannot fit all requested GPUs, partially allocated GPUs and reserved tenant quota must be rolled back atomically (All-or-Nothing).
3. **INFRA-103 (Non-Atomic Preemption)**: High-priority `Reserved` jobs may preempt `Spot` jobs to free GPUs, but if evicting all eligible `Spot` jobs STILL cannot satisfy the gang requirement, ZERO `Spot` jobs may be evicted.
