"""Pieces shared by the sync and async clients: options, request bodies, response decoding."""

from __future__ import annotations

import json
import os
import re
from typing import Any, Dict, List, Mapping, Optional, Sequence, Union
from urllib.parse import quote

import httpx

from ._errors import CamelRunError
from ._types import AgentConfig
from ._version import __version__

DEFAULT_BASE_URL = "https://run.camelai.com"
API_KEY_ENV = "CAMELRUN_API_KEY"
# A run with ``wait: true`` is held open until it settles, so reads are allowed to take a while.
DEFAULT_TIMEOUT = httpx.Timeout(600.0, connect=10.0)
# The event stream sends a heartbeat every 10 seconds; a minute of silence means the connection is gone.
STREAM_READ_TIMEOUT = 60.0
USER_AGENT = f"camelai-run-python/{__version__}"

POLL_INITIAL_SECONDS = 0.04
POLL_MAX_SECONDS = 0.25


def resolve_api_key(api_key: Optional[str]) -> str:
    key = api_key if api_key is not None else os.environ.get(API_KEY_ENV)
    if not key or not key.strip():
        raise CamelRunError(
            f"No camelRun API key: pass api_key=... or set the {API_KEY_ENV} environment variable",
            code="missing_api_key",
        )
    return key.strip()


def resolve_base_url(base_url: str) -> str:
    url = base_url.strip().rstrip("/")
    if not url.startswith(("https://", "http://")):
        raise CamelRunError(f"base_url must be an http(s) URL, got {base_url!r}", code="invalid_base_url")
    return url


def seg(value: str) -> str:
    """Quote one path segment (an id, key or slug)."""
    return quote(value, safe="")


def compact(values: Mapping[str, Any]) -> Dict[str, Any]:
    """Drop ``None`` values: the API treats an absent field and a default the same way."""
    return {k: v for k, v in values.items() if v is not None}


_SNAKE = re.compile(r"_([a-z0-9])")


def camel(name: str) -> str:
    """``spend_limit_usd`` -> ``spendLimitUsd``; camelCase names pass through unchanged."""
    return _SNAKE.sub(lambda m: m.group(1).upper(), name)


def agent_body(config: Optional[Union[AgentConfig, Mapping[str, Any]]], options: Mapping[str, Any]) -> Dict[str, Any]:
    body: Dict[str, Any] = dict(config or {})
    for name, value in options.items():
        body[camel(name)] = value
    return compact(body)


def run_body(
    prompt: str,
    *,
    wait: bool,
    idempotency_key: Optional[str],
    while_running: Optional[str],
    output_schema: Optional[Mapping[str, Any]],
    output_schema_retries: Optional[int],
    max_steps: Optional[int],
    spend_limit_usd: Optional[float],
    actor: Optional[str],
    browser_credentials: Optional[Sequence[Mapping[str, Any]]] = None,
    verify: Union[str, Mapping[str, Any], None, bool] = None,
) -> Dict[str, Any]:
    # browser_credentials: short-lived [{origin, headers?, cookies?}] for this run's browser sessions, one exact origin each.
    # verify: a command (or {command, timeoutSeconds?, env?, cwd?}) run in the sandbox after the agent's turns and
    # recorded as the run's `verification`; None leaves the agent's default, False sends null (no verify step).
    body = compact(
        {
            "prompt": prompt,
            "wait": wait,
            "idempotencyKey": idempotency_key,
            "whileRunning": while_running,
            "outputSchema": output_schema,
            "outputSchemaRetries": output_schema_retries,
            "maxSteps": max_steps,
            "spendLimitUsd": spend_limit_usd,
            "actor": actor,
            "browserCredentials": list(browser_credentials) if browser_credentials is not None else None,
            "verify": verify if verify is not False else None,
        }
    )
    if verify is False:
        body["verify"] = None
    return body


def history_params(after: Optional[int], before: Union[int, str, None], limit: Optional[int]) -> Dict[str, Any]:
    if after is not None and before is not None:
        raise CamelRunError("history() takes either after or before, not both", code="invalid_request")
    return compact({"after": after, "before": before, "limit": limit})


def decode_json(response: httpx.Response) -> Any:
    raw = response.content
    if not raw.strip():
        return {}
    try:
        return json.loads(raw)
    except ValueError as exc:
        raise CamelRunError(
            f"{response.request.method} {response.request.url.path} returned a body that is not JSON",
            code="invalid_response",
            status=response.status_code,
        ) from exc


def unwrap_list(value: Any, key: str) -> List[Any]:
    if isinstance(value, list):
        return value
    if isinstance(value, dict):
        inner = value.get(key)
        if isinstance(inner, list):
            return inner
    raise CamelRunError(f"Expected a list in {key!r}, got {type(value).__name__}", code="invalid_response")


def transport_error(exc: httpx.TransportError, method: str, path: str) -> CamelRunError:
    if isinstance(exc, httpx.TimeoutException):
        return CamelRunError(f"{method} {path} timed out: {exc}", code="timeout")
    return CamelRunError(f"{method} {path} failed: {exc}", code="connection_error")


def is_event_stream(response: httpx.Response) -> bool:
    return "text/event-stream" in response.headers.get("content-type", "")


def stream_timeout(base: httpx.Timeout) -> httpx.Timeout:
    return httpx.Timeout(
        connect=base.connect,
        read=STREAM_READ_TIMEOUT,
        write=base.write,
        pool=base.pool,
    )

