from dataclasses import dataclass
from typing import Optional


@dataclass(frozen=True)
class TelemetryEvent:
    event_id: str
    node_id: str
    rack_id: str
    kind: str  # "XID" | "HEARTBEAT_OK" | "IB_LINK_FLAP"
    timestamp: float
    xid_code: Optional[int] = None
    incident_key: Optional[str] = None
