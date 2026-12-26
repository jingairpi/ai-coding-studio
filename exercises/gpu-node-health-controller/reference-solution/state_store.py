from dataclasses import dataclass
from typing import Dict, List

UNAVAILABLE_STATES = {"DRAINING", "CORDONED", "REPAIRING"}


@dataclass
class NodeRecord:
    node_id: str
    rack_id: str
    state: str = "READY"  # READY | DRAINING | CORDONED | REPAIRING
    last_updated_ts: float = 0.0
    last_reason: str = ""


class ClusterStateStore:
    def __init__(self, nodes: List[NodeRecord]) -> None:
        self._nodes: Dict[str, NodeRecord] = {n.node_id: n for n in nodes}

    def get(self, node_id: str) -> NodeRecord:
        return self._nodes[node_id]

    def all_nodes(self) -> List[NodeRecord]:
        return list(self._nodes.values())

    def apply_heartbeat(self, node_id: str, ts: float) -> bool:
        node = self._nodes[node_id]
        if ts < node.last_updated_ts:
            return False
        if node.state in {"CORDONED", "REPAIRING"}:
            node.last_updated_ts = ts
            return False
        node.state = "READY"
        node.last_updated_ts = ts
        return True

    def transition_state(self, node_id: str, new_state: str, ts: float, reason: str) -> bool:
        node = self._nodes[node_id]
        if ts < node.last_updated_ts:
            return False
        node.state = new_state
        node.last_updated_ts = ts
        node.last_reason = reason
        return True

    def uncordon_node(self, node_id: str, ts: float) -> bool:
        node = self._nodes[node_id]
        node.state = "READY"
        node.last_updated_ts = max(node.last_updated_ts, ts)
        node.last_reason = "manual_uncordon"
        return True
