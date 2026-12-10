"""Per-trial trace (`trace.jsonl`) and summary (`summary.json`) under `<trial>/agent/camelrun/`."""

from __future__ import annotations

import json
import re
import threading
import time
from pathlib import Path
from typing import Any

# Never let a credential reach a trace file, whatever an error message or event carries.
_SECRET_PATTERNS = [
    (re.compile(r"cr_(?:live|test)_[A-Za-z0-9_\-]+"), "[redacted]"),
    (re.compile(r"sk-[A-Za-z0-9_\-]{16,}"), "[redacted]"),
    (re.compile(r"(?i)\b(bearer\s+)[A-Za-z0-9._\-]{16,}"), r"\1[redacted]"),
]


def redact(value: Any) -> Any:
    if isinstance(value, str):
        for pattern, repl in _SECRET_PATTERNS:
            value = pattern.sub(repl, value)
        return value
    if isinstance(value, dict):
        return {k: redact(v) for k, v in value.items()}
    if isinstance(value, list):
        return [redact(v) for v in value]
    return value


class TraceWriter:
    """Appends one JSON object per line, in order, each with a wall-clock `ts` and `t_ms` since the trial began."""

    def __init__(self, directory: Path, clock=time.time):
        self.directory = directory
        self.directory.mkdir(parents=True, exist_ok=True)
        self.path = directory / "trace.jsonl"
        self._clock = clock
        self._t0 = clock()
        self._lock = threading.Lock()
        self._fh = self.path.open("a", encoding="utf-8")

    def emit(self, kind: str, **fields: Any) -> None:
        now = self._clock()
        record = {"ts": round(now, 3), "t_ms": int((now - self._t0) * 1000), "kind": kind, **redact(fields)}
        line = json.dumps(record, ensure_ascii=False, default=str)
        with self._lock:
            self._fh.write(line + "\n")
            self._fh.flush()

    def write_json(self, name: str, data: Any) -> Path:
        path = self.directory / name
        path.write_text(json.dumps(redact(data), indent=2, ensure_ascii=False, default=str) + "\n", encoding="utf-8")
        return path

    def close(self) -> None:
        with self._lock:
            if not self._fh.closed:
                self._fh.close()
