# Incident: GPU Node Health & Remediation Controller

You are on call for an H100 fleet control plane (`events.py`, `policy.py`, `state_store.py`, `blast_radius.py`, `controller.py`).
A controller consumes DCGM / XID / heartbeat telemetry and decides when to cordon nodes and open hardware repair tickets.

## Production Incident Tickets to Resolve
1. **INC-401 (False Fleet-Wide Cordon)**: A customer launched a buggy CUDA kernel triggering `XID 31` (GPU memory page fault — user-code fault, NOT hardware failure). The controller treated `XID 31` as `FATAL` and cordoned healthy physical H100 hosts. Only hardware-fatal XIDs (`48`, `79`, `95`) should trigger `FATAL` remediation; `XID 31` must be classified as `USER_FAULT` (record warning, NEVER cordon or open hardware ticket).
2. **INC-402 (Stale Heartbeat Reviving Broken Nodes)**: Delayed/out-of-order `HEARTBEAT_OK` events (with `timestamp < node.last_updated_ts`) reverted `CORDONED` / `REPAIRING` nodes back to `READY`, causing new training jobs to fail on broken GPUs. State transitions must ignore stale timestamps, and `CORDONED`/`REPAIRING` nodes must NEVER auto-return to `READY` via heartbeat (only via explicit `uncordon_node()`).
3. **INC-403 (Blast Radius Breached During Rack Fault)**: The safety cap forbids auto-isolating nodes if unavailable nodes (`DRAINING`, `CORDONED`, `REPAIRING`) would exceed `max_unavailable_ratio` (default `0.15` = 15%). Currently `blast_radius.py` forgets to count `DRAINING` nodes and checks the ratio before adding the candidate node instead of projecting the post-isolation ratio.
4. **INC-404 (Duplicate Hardware Tickets)**: Replayed `XID 79` telemetry opened duplicate hardware repair tickets for the same `(node_id, incident_key)`. Ticket creation must be strictly idempotent per `(node_id, incident_key)`.
