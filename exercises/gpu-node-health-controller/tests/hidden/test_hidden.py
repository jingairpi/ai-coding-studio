import unittest
from controller import NodeHealthController
from events import TelemetryEvent
from state_store import ClusterStateStore, NodeRecord


def make_cluster(count: int = 10) -> ClusterStateStore:
    return ClusterStateStore([NodeRecord(node_id=f"gpu-{i}", rack_id="rack-1") for i in range(count)])


class TestHiddenNodeHealthInvariants(unittest.TestCase):
    def test_inc403_blast_radius_counts_draining_and_projects_target(self):
        # 10 nodes, cap 15% => at most 1 node unavailable (1/10 = 0.10 <= 0.15; 2/10 = 0.20 > 0.15)
        store = make_cluster(10)
        store.transition_state("gpu-0", "DRAINING", 50.0, "maintenance")
        ctrl = NodeHealthController(store, max_unavailable_ratio=0.15)
        res = ctrl.process_event(TelemetryEvent("e1", "gpu-1", "rack-1", "XID", 100.0, xid_code=79))
        self.assertEqual(res, "BLOCKED_BLAST_RADIUS")
        self.assertEqual(store.get("gpu-1").state, "READY")
        self.assertEqual(len(ctrl.escalations), 1)

    def test_inc403_batch_dynamically_enforces_blast_radius(self):
        store = make_cluster(10)
        ctrl = NodeHealthController(store, max_unavailable_ratio=0.15)
        results = ctrl.process_batch([
            TelemetryEvent("b1", "gpu-0", "rack-1", "XID", 100.0, xid_code=48, incident_key="k0"),
            TelemetryEvent("b2", "gpu-1", "rack-1", "XID", 101.0, xid_code=95, incident_key="k1"),
        ])
        self.assertEqual(results, ["CORDONED_AND_TICKETED", "BLOCKED_BLAST_RADIUS"])
        self.assertEqual(store.get("gpu-0").state, "CORDONED")
        self.assertEqual(store.get("gpu-1").state, "READY")

    def test_inc404_idempotent_ticket_deduplication_on_replayed_xid(self):
        store = make_cluster(10)
        ctrl = NodeHealthController(store)
        ctrl.process_event(TelemetryEvent("r1", "gpu-3", "rack-1", "XID", 100.0, xid_code=79, incident_key="bus-drop-1"))
        ctrl.process_event(TelemetryEvent("r2", "gpu-3", "rack-1", "XID", 105.0, xid_code=79, incident_key="bus-drop-1"))
        self.assertEqual(len(ctrl.tickets), 1)

    def test_manual_uncordon_restores_node_to_ready(self):
        store = make_cluster(10)
        ctrl = NodeHealthController(store)
        ctrl.process_event(TelemetryEvent("u1", "gpu-4", "rack-1", "XID", 100.0, xid_code=79, incident_key="k4"))
        self.assertEqual(store.get("gpu-4").state, "CORDONED")
        store.uncordon_node("gpu-4", 200.0)
        self.assertEqual(store.get("gpu-4").state, "READY")
        res = ctrl.process_event(TelemetryEvent("u2", "gpu-4", "rack-1", "HEARTBEAT_OK", 210.0))
        self.assertEqual(res, "HEARTBEAT_APPLIED")
