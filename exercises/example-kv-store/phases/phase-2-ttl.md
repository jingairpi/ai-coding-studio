# Phase 2: Transaction-Safe Key Expiration

Extend `set(key, value, ttl_sec=None, now=0.0)` so keys can expire cleanly even across nested `begin()` / `commit()` / `rollback()` boundaries.
