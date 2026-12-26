"""XID & telemetry severity classification policy."""

from events import TelemetryEvent

FATAL_XID_CODES = {31, 48, 79, 95}
USER_FAULT_XID_CODES = set()


def classify_event(event: TelemetryEvent) -> str:
    """Returns one of: FATAL_HARDWARE | USER_FAULT | HEARTBEAT | TRANSIENT."""
    if event.kind == "HEARTBEAT_OK":
        return "HEARTBEAT"
    if event.kind == "XID" and event.xid_code is not None:
        if event.xid_code in FATAL_XID_CODES:
            return "FATAL_HARDWARE"
        if event.xid_code in USER_FAULT_XID_CODES:
            return "USER_FAULT"
    return "TRANSIENT"
