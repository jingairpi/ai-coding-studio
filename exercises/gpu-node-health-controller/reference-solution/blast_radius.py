from typing import List
from state_store import NodeRecord, UNAVAILABLE_STATES


def can_isolate_node(
    nodes: List[NodeRecord],
    target_node_id: str,
    max_unavailable_ratio: float = 0.15,
) -> bool:
    """Returns True iff isolating target_node_id keeps unavailable ratio <= max_unavailable_ratio."""
    if not nodes:
        return False
    unavailable = sum(1 for n in nodes if n.state in UNAVAILABLE_STATES)
    target = next((n for n in nodes if n.node_id == target_node_id), None)
    projected = unavailable if (target and target.state in UNAVAILABLE_STATES) else unavailable + 1
    return (projected / len(nodes)) <= max_unavailable_ratio
