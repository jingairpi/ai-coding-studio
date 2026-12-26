from dataclasses import dataclass
from typing import Dict, List, Set, Tuple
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
        self._ticket_keys: Set[Tuple[str, str]] = set()
        self._flap_windows: Dict[str, List[float]] = {}
        self.warnings: List[str] = []
        self.escalations: List[str] = []

    def _cordon_and_ticket(self, node_id: str, ts: float, inc_key: str, reason: str) -> str:
        node = self.store.get(node_id)
        if ts < node.last_updated_ts:
            return "IGNORED_STALE"
        already_isolated = node.state in UNAVAILABLE_STATES
        if not already_isolated and not can_isolate_node(
            self.store.all_nodes(), node_id, self.max_unavailable_ratio
        ):
            self.escalations.append(f"blast_radius_blocked:{node_id}")
            return "BLOCKED_BLAST_RADIUS"

        if not already_isolated:
            self.store.transition_state(node_id, "CORDONED", ts, reason)
        dedup_key = (node_id, inc_key)
        if dedup_key not in self._ticket_keys:
            self._ticket_keys.add(dedup_key)
            self.tickets.append(RepairTicket(node_id=node_id, incident_key=inc_key, reason=reason))
        return "CORDONED_AND_TICKETED"

    def process_event(self, event: TelemetryEvent) -> str:
        severity = classify_event(event)

        if severity == "HEARTBEAT":
            updated = self.store.apply_heartbeat(event.node_id, event.timestamp)
            return "HEARTBEAT_APPLIED" if updated else "IGNORED_STALE"

        if severity == "USER_FAULT":
            self.warnings.append(f"user_fault:{event.node_id}:xid_{event.xid_code}")
            return "LOGGED_USER_FAULT"

        if severity == "FATAL_HARDWARE":
            reason = f"xid_{event.xid_code}"
            inc_key = event.incident_key or reason
            return self._cordon_and_ticket(event.node_id, event.timestamp, inc_key, reason)

        if event.kind == "IB_LINK_FLAP":
            history = self._flap_windows.setdefault(event.node_id, [])
            max_seen = max(history) if history else event.timestamp
            latest_ts = max(max_seen, event.timestamp)
            if event.timestamp < latest_ts - 600.0:
                return "IGNORED_STALE"
            history.append(event.timestamp)
            cutoff = latest_ts - 600.0
            history = [t for t in history if t >= cutoff]
            self._flap_windows[event.node_id] = history
            if len(history) >= 3:
                return self._cordon_and_ticket(
                    event.node_id,
                    latest_ts,
                    f"ib-flap:{event.node_id}",
                    "ib_link_flap",
                )

        return "IGNORED_TRANSIENT"

    def process_batch(self, events: List[TelemetryEvent]) -> List[str]:
        return [self.process_event(e) for e in events]
