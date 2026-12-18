from __future__ import annotations

import json
from typing import Any, Optional

import httpx

from ._types import RunRecord


class CamelRunError(Exception):
    """An error from the camelRun API or from this client.

    ``code`` is the API's error code (``{"error": {"code": ...}}``), ``http_<status>`` when the
    body carried none, or one of this client's codes: ``missing_api_key``, ``invalid_response``,
    ``timeout``, ``connection_error``, ``run_failed``. ``status`` is the HTTP status when there was
    a response. ``run`` is set when a run failed (``throw_on_error``). ``workflow`` holds a failed start record (422).
    """

    def __init__(
        self,
        message: str,
        code: str = "camelrun_error",
        status: Optional[int] = None,
        run: Optional[RunRecord] = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status
        self.workflow: Optional[dict[str, Any]] = None
        self.run = run

    def __repr__(self) -> str:
        return f"CamelRunError(code={self.code!r}, status={self.status!r}, message={self.message!r})"


class WebhookVerificationError(Exception):
    """A webhook delivery whose signature, timestamp or body failed verification."""


def error_from_response(response: httpx.Response, raw: bytes) -> CamelRunError:
    """Map a non-2xx response (body already read) to a ``CamelRunError``."""
    status = response.status_code
    code = f"http_{status}"
    text = raw.decode("utf-8", errors="replace")
    message = text or f"{response.request.method} {response.request.url.path} failed with status {status}"
    if text:
        try:
            parsed = json.loads(text)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict):
            err = parsed.get("error")
            if isinstance(err, dict):
                if isinstance(err.get("code"), str) and err["code"]:
                    code = err["code"]
                if isinstance(err.get("message"), str) and err["message"]:
                    message = err["message"]
            elif isinstance(err, str) and err:
                message = err
            elif isinstance(parsed.get("message"), str) and parsed["message"]:
                message = parsed["message"]
    error = CamelRunError(message, code=code, status=status)
    if status == 422 and text and isinstance(parsed, dict) and parsed.get("status") == "failed" and isinstance(parsed.get("workflowId"), str):
        error.workflow = parsed
    return error


def run_failure(run: RunRecord) -> CamelRunError:
    err = run.get("error")
    if isinstance(err, str) and err:
        return CamelRunError(err, code="run_failed", run=run)
    if isinstance(err, dict):
        message = err.get("message") or f"Run {run['id']} failed"
        return CamelRunError(message, code=err.get("code") or "run_failed", run=run)
    return CamelRunError(f"Run {run['id']} failed", code="run_failed", run=run)
