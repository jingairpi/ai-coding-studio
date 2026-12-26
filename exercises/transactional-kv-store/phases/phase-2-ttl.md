# Phase 2: Transaction-Safe Key Expiration

Add optional TTL support to `set(key, value, ttl_sec=None)`:
- Expired keys should behave as absent on `get(key)`.
- Setting or updating a TTL inside an uncommitted transaction must revert cleanly on `rollback()`.
- Discuss how to clean up expired entries without blocking readers.
