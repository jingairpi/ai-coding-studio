from typing import Any, Dict, List, Optional


class TransactionalKVStore:
    """In-memory key-value store supporting nested transactions."""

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
            self._stack[-1].pop(key, None)
        else:
            self._base.pop(key, None)

    def get(self, key: str) -> Optional[Any]:
        for frame in reversed(self._stack):
            if key in frame:
                return frame[key]
        return self._base.get(key)

    def commit(self) -> None:
        if not self._stack:
            raise RuntimeError("No active transaction")
        top = self._stack.pop()
        target = self._stack[-1] if self._stack else self._base
        target.update(top)

    def rollback(self) -> None:
        if not self._stack:
            raise RuntimeError("No active transaction")
        self._stack.pop()
