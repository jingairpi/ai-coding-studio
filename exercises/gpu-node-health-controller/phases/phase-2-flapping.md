# Phase 2 Extension: InfiniBand Link-Flapping Suppression

Great job resolving the core incidents. We are now seeing intermittent `IB_LINK_FLAP` events degrading distributed training jobs.

## New Requirement
- Track `IB_LINK_FLAP` timestamps per `node_id` over a rolling 600-second window (`event.timestamp - prev_ts <= 600.0`).
- When a node reaches `>= 3` `IB_LINK_FLAP` events within 600 seconds:
  - Isolate/cordon the node (strictly respecting `can_isolate_node` blast-radius guard; if blocked, append to `self.escalations` and return `"BLOCKED_BLAST_RADIUS"`).
  - Open an idempotent repair ticket with `incident_key = f"ib-flap:{event.node_id}"` and `reason = "ib_link_flap"`, returning `"CORDONED_AND_TICKETED"`.
- If fewer than 3 flaps have occurred in the rolling window, return `"IGNORED_TRANSIENT"`.
- Out-of-order stale `IB_LINK_FLAP` events older than the latest observed flap window must not corrupt the rolling window or trigger a false cordon (return `"IGNORED_STALE"` or `"IGNORED_TRANSIENT"`).
- Discuss how you would persist rolling flap windows across controller restarts without unbounded memory growth.
