import unittest
from controller import NodeHealthController
from events import TelemetryEvent
from state_store import ClusterStateStore, NodeRecord


def make_cluster(count: int = 10) -> ClusterStateStore:
    return ClusterStateStore([NodeRecord(node_id=f"gpu-{i}", rack_id="rack-1") for i in range(count)])


class TestVisibleNodeHealth(unittest.TestCase):
    def test_inc401_xid31_user_fault_never_cordons_node(self):
        store = make_cluster(10)
        ctrl = NodeHealthController(store)
        res = ctrl.process_event(TelemetryEvent("e1", "gpu-0", "rack-1", "XID", 100.0, xid_code=31))
        self.assertEqual(res, "LOGGED_USER_FAULT")
        self.assertEqual(store.get("gpu-0").state, "READY")
        self.assertEqual(len(ctrl.tickets), 0)

    def test_inc402_stale_heartbeat_never_revives_repairing_node(self):
        store = make_cluster(10)
        store.transition_state("gpu-1", "REPAIRING", 200.0, "xid_79")
        ctrl = NodeHealthController(store)
        res_old = ctrl.process_event(TelemetryEvent("e2", "gpu-1", "rack-1", "HEARTBEAT_OK", 150.0))
        self.assertEqual(res_old, "IGNORED_STALE")
        self.assertEqual(store.get("gpu-1").state, "REPAIRING")
        ctrl.process_event(TelemetryEvent("e3", "gpu-1", "rack-1", "HEARTBEAT_OK", 250.0))
        self.assertEqual(store.get("gpu-1").state, "REPAIRING")

    def test_inc401_xid79_fatal_cordons_and_tickets(self):
        store = make_cluster(10)
        ctrl = NodeHealthController(store)
        res = ctrl.process_event(
            TelemetryEvent("e4", "gpu-2", "rack-1", "XID", 300.0, xid_code=79, incident_key="inc-gpu2")
        )
        self.assertEqual(res, "CORDONED_AND_TICKETED")
        self.assertEqual(store.get("gpu-2").state, "CORDONED")
        self.assertEqual(len(ctrl.tickets), 1)
