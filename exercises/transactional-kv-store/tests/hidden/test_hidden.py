import unittest
from kv_store import TransactionalKVStore


class TestHiddenKVStore(unittest.TestCase):
    def test_nested_delete_commit_and_empty_error(self):
        kv = TransactionalKVStore()
        kv.set("k", "v1")
        kv.begin()
        kv.begin()
        kv.delete("k")
        kv.commit()
        self.assertIsNone(kv.get("k"))
        kv.commit()
        self.assertIsNone(kv.get("k"))
        with self.assertRaises(RuntimeError):
            kv.rollback()
