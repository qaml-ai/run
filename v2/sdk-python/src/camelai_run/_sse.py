"""Server-sent events: a line decoder and the agent-event shape."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Iterable, Iterator, List, Optional

from ._types import AgentEvent

TERMINAL_EVENT_TYPES = frozenset({"run_completed", "run_failed", "run_cancelled", "input_required"})
"""Event types after which a run's stream ends."""

ACTIVE_STATUSES = frozenset({"queued", "running"})


@dataclass(frozen=True)
class SSEMessage:
    event: str
    data: str
    id: Optional[str] = None


class SSEDecoder:
    """Decodes SSE lines (without their line terminator) into messages, per the WHATWG rules.

    Comment lines (``: heartbeat``) are skipped, multiple ``data:`` lines are joined with ``\\n``,
    and a blank line ends a message.
    """

    def __init__(self) -> None:
        self._event = ""
        self._data: List[str] = []
        self._id: Optional[str] = None
        self.last_event_id: Optional[str] = None

    def decode(self, line: str) -> Optional[SSEMessage]:
        line = line.rstrip("\r\n")
        if line == "":
            return self.flush()
        if line.startswith(":"):
            return None
        field, sep, value = line.partition(":")
        if sep and value.startswith(" "):
            value = value[1:]
        if field == "event":
            self._event = value
        elif field == "data":
            self._data.append(value)
        elif field == "id" and "\0" not in value:
            self._id = value
            self.last_event_id = value
        return None

    def flush(self) -> Optional[SSEMessage]:
        if not self._data:
            self._event = ""
            return None
        msg = SSEMessage(event=self._event or "message", data="\n".join(self._data), id=self._id)
        self._event = ""
        self._data = []
        return msg


def iter_sse(lines: Iterable[str]) -> Iterator[SSEMessage]:
    decoder = SSEDecoder()
    for line in lines:
        msg = decoder.decode(line)
        if msg is not None:
            yield msg
    tail = decoder.flush()
    if tail is not None:
        yield tail


def normalize_event(raw: Any, sse_id: Optional[str] = None, sse_event: Optional[str] = None) -> AgentEvent:
    """Turn an SSE payload or a JSON-page entry into an ``AgentEvent``."""
    fallback_seq = 0
    if sse_id is not None:
        try:
            fallback_seq = int(sse_id)
        except ValueError:
            fallback_seq = 0
    fallback_type = sse_event if sse_event and sse_event != "message" else "message"
    if not isinstance(raw, dict):
        return {"seq": fallback_seq, "type": fallback_type, "data": raw}
    ev: dict[str, Any] = dict(raw)
    seq = ev.get("seq")
    ev["seq"] = seq if isinstance(seq, int) and not isinstance(seq, bool) else fallback_seq
    if not isinstance(ev.get("type"), str):
        ev["type"] = fallback_type
    return ev  # type: ignore[return-value]


def event_from_message(msg: SSEMessage) -> Optional[AgentEvent]:
    if not msg.data or msg.data == "[DONE]":
        return None
    try:
        raw: Any = json.loads(msg.data)
    except ValueError:
        raw = msg.data
    return normalize_event(raw, msg.id, msg.event)


def is_terminal(event: AgentEvent) -> bool:
    return event["type"] in TERMINAL_EVENT_TYPES
