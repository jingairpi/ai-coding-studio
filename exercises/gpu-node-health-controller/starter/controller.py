from dataclasses import dataclass
from typing import List
from blast_radius import can_isolate_node
from events import TelemetryEvent
from policy import classify_event
from state_store import ClusterStateStore, UNAVAILABLE_STATES


@dataclass(frozen=True)
class RepairTicket:
    node_id: str
    incident_key: str
    reason: str


class NodeHealthController:
    def __init__(self, store: ClusterStateStore, max_unavailable_ratio: float = 0.15) -> None:
        self.store = store
        self.max_unavailable_ratio = max_unavailable_ratio
        self.tickets: List[RepairTicket] = []
        self.warnings: List[str] = []
        self.escalations: List[str] = []

    def process_event(self, event: TelemetryEvent) -> str:
        node = self.store.get(event.node_id)
        severity = classify_event(event)

        if severity == "HEARTBEAT":
            updated = self.store.apply_heartbeat(event.node_id, event.timestamp)
            return "HEARTBEAT_APPLIED" if updated else "IGNORED_STALE"

        if severity == "USER_FAULT":
            self.warnings.append(f"user_fault:{event.node_id}:xid_{event.xid_code}")
            return "LOGGED_USER_FAULT"

        if severity == "FATAL_HARDWARE":
            if event.timestamp < node.last_updated_ts:
                return "IGNORED_STALE"
            already_isolated = node.state in UNAVAILABLE_STATES
            if not already_isolated and not can_isolate_node(
                self.store.all_nodes(), event.node_id, self.max_unavailable_ratio
            ):
                self.escalations.append(f"blast_radius_blocked:{event.node_id}")
                return "BLOCKED_BLAST_RADIUS"

            reason = f"xid_{event.xid_code}"
            if not already_isolated:
                self.store.transition_state(event.node_id, "CORDONED", event.timestamp, reason)
            inc_key = event.incident_key or reason
            self.tickets.append(RepairTicket(node_id=event.node_id, incident_key=inc_key, reason=reason))
            return "CORDONED_AND_TICKETED"

        return "IGNORED_TRANSIENT"

    def process_batch(self, events: List[TelemetryEvent]) -> List[str]:
        return [self.process_event(e) for e in events]
