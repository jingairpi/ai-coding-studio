# Interviewer Guide — GPU Node Health & Remediation Controller

## Core Signals to Observe
- Does the candidate inspect all 5 modules (`events.py`, `policy.py`, `state_store.py`, `blast_radius.py`, `controller.py`) before editing?
- Does the candidate spot both parts of `INC-402` (monotonic timestamp guard AND blocking heartbeat auto-recovery from `CORDONED`/`REPAIRING`)?
- Does the candidate project `(unavailable + 1) / len(nodes)` AND count `DRAINING` in `blast_radius.py`?
- Does the candidate use `(node_id, incident_key)` idempotency rather than deduplicating on `node_id` alone?

## Phase 2 Trigger (`phase-2-flapping`)
Reveal **Phase 2: InfiniBand Link-Flapping Suppression** once the candidate resolves the core visible tests with >= 10 minutes remaining:
- Look for rolling 600-second window pruning (`ts - t <= 600.0`), blast-radius compliance, and idempotent ticket key `ib-flap:<node_id>`.
- Follow-up discussion: How would you persist rolling flap windows across controller restarts without unbounded memory growth?
