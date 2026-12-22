"""OTLP trace export settings shared by the sync and async clients."""

from __future__ import annotations

import re
from typing import Any, Callable, Generic, Mapping, TypeVar

from ._base import compact
from ._errors import CamelRunError
from ._types import OtelExportView

_Result = TypeVar("_Result")


def otel_request_error(error: Exception) -> CamelRunError:
    """A proxy can echo a settings PUT in an error message or code."""
    api = error if isinstance(error, CamelRunError) else None
    status = api.status if api else None
    known = (
        "invalid_request", "invalid_webhook_url", "agent_not_found", "forbidden", "unauthorized",
        "rate_limited", "auth_rate_limited", "timeout", "connection_error", "invalid_response",
    )
    code = api.code if api and api.code in known else f"http_{status}" if status else "otel_request_failed"
    return CamelRunError(f"OTLP settings request failed ({code})", code=code, status=status)


def _delivery_error(error: str) -> str:
    if re.fullmatch(r"HTTP [0-9]{3}|transport|timeout|aborted|too_large|status|collector rejected spans|queue full", error):
        return error
    return "export failed"


def otel_view(data: dict[str, Any]) -> OtelExportView:
    if not isinstance(data["headers"], dict):
        raise CamelRunError("Invalid OTLP response", code="invalid_response")
    status = data["status"]
    view: OtelExportView = {
        "agentId": data["agentId"], "configured": data["configured"], "endpoint": data["endpoint"],
        "headers": {name: "***" for name in data["headers"]},
        "status": {
            "pending": status["pending"], "failed": status["failed"], "dropped": status["dropped"],
            "lastError": _delivery_error(status["lastError"]) if status["lastError"] else None,
            "lastSuccessAt": status["lastSuccessAt"],
        },
    }
    if test := data.get("test"):
        view["test"] = {"ok": test["ok"]}
        if test.get("error"):
            view["test"]["error"] = _delivery_error(test["error"])
    return view


class Otel(Generic[_Result]):
    """Admin access to the account default or a single agent override."""

    def __init__(self, request: Callable[..., _Result]) -> None:
        self._request = request

    def get(self, agent_id: str | None = None) -> _Result:
        return self._request("GET", "/v2/otel", params=compact({"agentId": agent_id}))

    def set(self, endpoint: str, *, headers: Mapping[str, str] | None = None, agent_id: str | None = None) -> _Result:
        """Replace the destination. Omitting headers clears any stored headers."""
        body = compact({"endpoint": endpoint, "headers": dict(headers) if headers is not None else None})
        return self._request("PUT", "/v2/otel", params=compact({"agentId": agent_id}), json=body)

    def test(self, agent_id: str | None = None) -> _Result:
        return self._request("POST", "/v2/otel/test", params=compact({"agentId": agent_id}))

    def delete(self, agent_id: str | None = None) -> _Result:
        return self._request("DELETE", "/v2/otel", params=compact({"agentId": agent_id}))
