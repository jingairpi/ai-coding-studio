import unittest
from controller import NodeHealthController
from events import TelemetryEvent
from state_store import ClusterStateStore, NodeRecord


def make_cluster(count: int = 10) -> ClusterStateStore:
    return ClusterStateStore([NodeRecord(node_id=f"gpu-{i}", rack_id="rack-1") for i in range(count)])


class TestPhase2FlappingSuppression(unittest.TestCase):
    def test_three_ib_flaps_within_600s_cordon_and_ticket_idempotently(self):
        store = make_cluster(10)
        ctrl = NodeHealthController(store, max_unavailable_ratio=0.20)
        r1 = ctrl.process_event(TelemetryEvent("f1", "gpu-0", "rack-1", "IB_LINK_FLAP", 100.0))
        r2 = ctrl.process_event(TelemetryEvent("f2", "gpu-0", "rack-1", "IB_LINK_FLAP", 300.0))
        self.assertEqual(r1, "IGNORED_TRANSIENT")
        self.assertEqual(r2, "IGNORED_TRANSIENT")
        self.assertEqual(store.get("gpu-0").state, "READY")

        r3 = ctrl.process_event(TelemetryEvent("f3", "gpu-0", "rack-1", "IB_LINK_FLAP", 650.0))
        self.assertEqual(r3, "CORDONED_AND_TICKETED")
        self.assertEqual(store.get("gpu-0").state, "CORDONED")
        self.assertEqual(len(ctrl.tickets), 1)
        self.assertEqual(ctrl.tickets[0].incident_key, "ib-flap:gpu-0")

        # Additional flap must not duplicate ticket
        ctrl.process_event(TelemetryEvent("f4", "gpu-0", "rack-1", "IB_LINK_FLAP", 660.0))
        self.assertEqual(len(ctrl.tickets), 1)

    def test_flaps_outside_600s_window_do_not_trigger_cordon(self):
        store = make_cluster(10)
        ctrl = NodeHealthController(store, max_unavailable_ratio=0.20)
        ctrl.process_event(TelemetryEvent("f1", "gpu-1", "rack-1", "IB_LINK_FLAP", 100.0))
        ctrl.process_event(TelemetryEvent("f2", "gpu-1", "rack-1", "IB_LINK_FLAP", 750.0))
        r3 = ctrl.process_event(TelemetryEvent("f3", "gpu-1", "rack-1", "IB_LINK_FLAP", 1400.0))
        self.assertEqual(r3, "IGNORED_TRANSIENT")
        self.assertEqual(store.get("gpu-1").state, "READY")
        self.assertEqual(len(ctrl.tickets), 0)

    def test_out_of_order_stale_flap_does_not_trigger_false_cordon(self):
        store = make_cluster(10)
        ctrl = NodeHealthController(store, max_unavailable_ratio=0.20)
        ctrl.process_event(TelemetryEvent("o1", "gpu-2", "rack-1", "IB_LINK_FLAP", 1100.0))
        ctrl.process_event(TelemetryEvent("o2", "gpu-2", "rack-1", "IB_LINK_FLAP", 1200.0))
        r3 = ctrl.process_event(TelemetryEvent("o3", "gpu-2", "rack-1", "IB_LINK_FLAP", 100.0))
        self.assertIn(r3, ("IGNORED_STALE", "IGNORED_TRANSIENT"))
        self.assertEqual(store.get("gpu-2").state, "READY")
        self.assertEqual(len(ctrl.tickets), 0)
