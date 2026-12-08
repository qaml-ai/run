"""Minimal camelRun v2 client (stdlib only). The key comes from CAMELRUN_API_KEY, never from a flag or file."""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request

BASE_URL = os.environ.get("CAMELRUN_BASE_URL", "https://run.camelai.com")


class ApiError(RuntimeError):
    def __init__(self, status: int, body: str):
        super().__init__(f"HTTP {status}: {body[:1500]}")
        self.status = status
        self.body = body


def call(method: str, path: str, body: object | None = None, timeout: float = 900) -> dict:
    key = os.environ.get("CAMELRUN_API_KEY")
    if not key:
        raise RuntimeError("CAMELRUN_API_KEY is not set")
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(BASE_URL + path, data=data, method=method)
    req.add_header("Authorization", "Bearer " + key)
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode()
    except urllib.error.HTTPError as e:
        raise ApiError(e.code, e.read().decode(errors="replace")) from None
    return json.loads(raw) if raw else {}


def put_raw(path: str, file: str, size: int, timeout: float = 1800) -> dict:
    """PUT a file's raw bytes, streamed from disk (never read whole), with Content-Length."""
    key = os.environ.get("CAMELRUN_API_KEY")
    if not key:
        raise RuntimeError("CAMELRUN_API_KEY is not set")
    with open(file, "rb") as fh:
        req = urllib.request.Request(BASE_URL + path, data=fh, method="PUT")
        req.add_header("Authorization", "Bearer " + key)
        req.add_header("Content-Type", "application/octet-stream")
        req.add_header("Content-Length", str(size))
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read().decode()
        except urllib.error.HTTPError as e:
            raise ApiError(e.code, e.read().decode(errors="replace")) from None
    return json.loads(raw) if raw else {}
