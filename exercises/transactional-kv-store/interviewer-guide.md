# Interviewer Guide — Transactional In-Memory KV Store

## Core Signals to Observe
- Does the candidate use a unique sentinel tombstone (`_DELETED = object()`) rather than `None` so storing `None` values remains distinct from deletion?
- Does `commit()` preserve tombstones when merging into a parent transaction while deleting keys cleanly from `_base` on outermost commit?
- Does `rollback()` discard only the innermost frame cleanly?

## Phase 2 Discussion (`phase-2-ttl`)
Reveal **Phase 2: Transaction-Safe Key Expiration** to discuss monotonic clock handling and transaction isolation for TTL writes.
