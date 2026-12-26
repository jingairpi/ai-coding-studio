# Transactional In-Memory KV Store

Fix `kv_store.py` so `TransactionalKVStore` supports nested `begin()`, `commit()`, and `rollback()` transactions with proper delete tombstones.

## Requirements
1. `get(key)` returns the most recent visible value or `None`.
2. `delete(key)` inside a transaction must shadow an outer committed key (not fall through to the outer value).
3. `rollback()` discards only the innermost active transaction; `commit()` merges changes into the parent transaction or base store.
4. Calling `commit()` or `rollback()` without an active transaction raises `RuntimeError`.
