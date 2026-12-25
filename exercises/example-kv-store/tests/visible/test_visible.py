import unittest
from kv_store import TransactionalKVStore


class TestVisibleKVStore(unittest.TestCase):
    def test_delete_shadows_outer_key_in_transaction(self):
        kv = TransactionalKVStore()
        kv.set("a", 1)
        kv.begin()
        kv.delete("a")
        self.assertIsNone(kv.get("a"))
        kv.rollback()
        self.assertEqual(kv.get("a"), 1)
