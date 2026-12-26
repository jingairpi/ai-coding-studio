from typing import Any, Dict, List, Optional

_DELETED = object()


class TransactionalKVStore:
    """Reference implementation supporting nested transactions with delete tombstones."""

    def __init__(self) -> None:
        self._base: Dict[str, Any] = {}
        self._stack: List[Dict[str, Any]] = []

    def begin(self) -> None:
        self._stack.append({})

    def set(self, key: str, value: Any) -> None:
        if self._stack:
            self._stack[-1][key] = value
        else:
            self._base[key] = value

    def delete(self, key: str) -> None:
        if self._stack:
            self._stack[-1][key] = _DELETED
        else:
            self._base.pop(key, None)

    def get(self, key: str) -> Optional[Any]:
        for frame in reversed(self._stack):
            if key in frame:
                val = frame[key]
                return None if val is _DELETED else val
        return self._base.get(key)

    def commit(self) -> None:
        if not self._stack:
            raise RuntimeError("No active transaction")
        top = self._stack.pop()
        if self._stack:
            self._stack[-1].update(top)
        else:
            for k, v in top.items():
                if v is _DELETED:
                    self._base.pop(k, None)
                else:
                    self._base[k] = v

    def rollback(self) -> None:
        if not self._stack:
            raise RuntimeError("No active transaction")
        self._stack.pop()
