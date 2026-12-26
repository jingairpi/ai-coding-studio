# Phase 2 Extension: Priority Preemption & Gang Eviction

A high-priority 16-GPU training job arrives while the cluster is full with low-priority inference workloads.

## New Requirement
- Design gang preemption that evicts the minimum number of lower-priority jobs within a single NVLink domain while guaranteeing atomic rollback if insufficient capacity can be freed.
