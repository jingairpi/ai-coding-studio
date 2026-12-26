from typing import List
from state_store import NodeRecord


def can_isolate_node(
    nodes: List[NodeRecord],
    target_node_id: str,
    max_unavailable_ratio: float = 0.15,
) -> bool:
    """Returns True iff isolating target_node_id keeps unavailable ratio <= max_unavailable_ratio."""
    if not nodes:
        return False
    unavailable = sum(1 for n in nodes if n.state in {"CORDONED", "REPAIRING"})
    return (unavailable / len(nodes)) <= max_unavailable_ratio
