"""Pieces shared by the sync and async clients: options, request bodies, response decoding."""

from __future__ import annotations

import json
import os
import re
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple, Union, cast
from urllib.parse import quote

import httpx

from ._errors import CamelRunError, run_failure
from ._sse import is_terminal, normalize_event
from ._types import (
    AgentConfig,
    AgentEvent,
    AgentSummary,
    EventsPage,
    RunRecord,
    SwarmItemStatus,
    ToolDefinition,
)
from ._version import __version__

TimeoutTypes = Union[float, httpx.Timeout, None]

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
    # A null sandbox clears the environment and VM size. Omitting it preserves the saved settings.
    return {k: v for k, v in body.items() if v is not None or k == "sandbox"}


def trace_headers(traceparent: Optional[str]) -> Dict[str, str]:
    """Skip malformed input that could break HTTP. The server validates the IDs and version."""
    if traceparent and re.fullmatch(r"[0-9a-f-]{55}", traceparent):
        return {"traceparent": traceparent}
    return {}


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


def models_params(provider: Optional[str], include_unavailable: bool) -> Dict[str, Any]:
    return compact({"provider": provider, "include": "unavailable" if include_unavailable else None})


def token_create_body(name: Optional[str], scopes: Optional[Sequence[str]]) -> Dict[str, Any]:
    return compact({"name": name, "scopes": list(scopes) if scopes is not None else None})


def stateless_run_body(
    input: str,
    model: Optional[str],
    instructions: Optional[str],
    output_schema: Optional[Mapping[str, Any]],
    tools: Optional[Sequence[Union[ToolDefinition, Mapping[str, Any]]]],
    max_steps: Optional[int],
) -> Dict[str, Any]:
    return compact(
        {
            "input": input,
            "model": model,
            "instructions": instructions,
            "outputSchema": output_schema,
            "tools": list(tools) if tools is not None else None,
            "maxSteps": max_steps,
        }
    )


def swarm_create_body(
    items: Sequence[Union[str, Mapping[str, Any]]],
    *,
    target: Optional[Union[str, Mapping[str, Any]]],
    concurrency: Optional[int],
    output_schema: Optional[Mapping[str, Any]],
    spend_limit_usd: Optional[float],
    item_spend_limit_usd: Optional[float],
    timeout_seconds: Optional[int],
    branch: Optional[str],
    collect: Optional[Sequence[str]] = None,
    collect_to: Optional[str] = None,
    fork: Optional[bool],
    keep_agents: Optional[bool],
    idempotency_key: Optional[str],
    metadata: Optional[Mapping[str, Any]],
    wait: Optional[bool],
) -> Dict[str, Any]:
    return compact(
        {
            "target": target,
            "items": list(items),
            "concurrency": concurrency,
            "outputSchema": output_schema,
            "spendLimitUsd": spend_limit_usd,
            "itemSpendLimitUsd": item_spend_limit_usd,
            "timeoutSeconds": timeout_seconds,
            "branch": branch,
            "fork": fork,
            "collect": list(collect) if collect is not None else None,
            "collectTo": collect_to,
            "keepAgents": keep_agents,
            "idempotencyKey": idempotency_key,
            "metadata": metadata,
            "wait": wait,
        }
    )


def swarm_get_params(
    include_items: Optional[bool],
    limit: Optional[int],
    cursor: Optional[str],
    status: Optional[SwarmItemStatus],
) -> Dict[str, Any]:
    return compact(
        {
            "includeItems": None if include_items is None else ("true" if include_items else "false"),
            "limit": limit,
            "cursor": cursor,
            "status": status,
        }
    )


def decide_body(
    input: str,
    choices: Sequence[str],
    instructions: Optional[str],
    model: Optional[str],
    fallback_models: Optional[Sequence[str]],
) -> Dict[str, Any]:
    return compact(
        {
            "input": input,
            "choices": list(choices),
            "instructions": instructions,
            "model": model,
            "fallbackModels": list(fallback_models) if fallback_models is not None else None,
        }
    )


def webhook_create_body(
    url: str,
    events: Optional[Sequence[str]],
    secret: Optional[str],
) -> Dict[str, Any]:
    return compact({"url": url, "events": list(events) if events is not None else None, "secret": secret})


def webhook_update_body(
    url: Optional[str],
    events: Optional[Sequence[str]],
    enabled: Optional[bool],
) -> Dict[str, Any]:
    return compact({"url": url, "events": list(events) if events is not None else None, "enabled": enabled})


def answer_input_body(
    approved: Optional[bool],
    answer: Any,
    message: Optional[str],
    wait: Optional[bool],
) -> Dict[str, Any]:
    return compact({"approved": approved, "answer": answer, "message": message, "wait": wait})


def events_page_from_raw(page: Any) -> EventsPage:
    events = [normalize_event(raw) for raw in unwrap_list(page, "events")]
    out: Dict[str, Any] = dict(page) if isinstance(page, dict) else {}
    out["events"] = events
    return cast(EventsPage, out)


class _BaseClient:
    def __init__(self, api_key: Optional[str], base_url: str, timeout: TimeoutTypes, owns_http: bool) -> None:
        self.api_key = resolve_api_key(api_key)
        self.base_url = resolve_base_url(base_url)
        self.timeout = timeout if isinstance(timeout, httpx.Timeout) else httpx.Timeout(timeout)
        self._owns_http = owns_http

    def _headers(self, extra: Optional[Mapping[str, str]] = None) -> Dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "User-Agent": USER_AGENT,
            "Accept": "application/json",
        }
        if extra:
            headers.update(extra)
        return headers


class _BaseAgentHandle:
    def __init__(self, summary: AgentSummary) -> None:
        self.summary = summary
        self.id: str = summary.get("id", "")
        self.key: str = summary.get("key", "")
        if not self.id and not self.key:
            raise CamelRunError("The API returned an agent without an id or key", code="invalid_response")
        self.agent_token: Optional[str] = summary.get("agentToken")
        self.model: Optional[str] = summary.get("model")
        self._path = f"/v2/agents/{seg(self.id or self.key)}"

    def __repr__(self) -> str:
        return f"{type(self).__name__}(id={self.id!r}, key={self.key!r})"


class _BaseRunStream:
    def __init__(self, body: Dict[str, Any], throw_on_error: bool, traceparent: Optional[str]) -> None:
        self._body = body
        self._headers = trace_headers(traceparent)
        self._throw_on_error = throw_on_error
        self._result: Optional[RunRecord] = None
        self._text: List[str] = []
        self.submitted: Optional[RunRecord] = None
        """The record ``POST .../runs`` returned, once iteration has started."""

    @property
    def run_id(self) -> Optional[str]:
        return self.submitted["id"] if self.submitted else None

    @property
    def text(self) -> str:
        """The current preview, replaced on reset and reconciled with the completed run."""
        return "".join(self._text)

    @property
    def result(self) -> RunRecord:
        """The settled run. Raises ``CamelRunError(code="stream_not_finished")`` before the stream ends."""
        if self._result is None:
            raise CamelRunError("The run stream has not finished; iterate it or call final_run()", code="stream_not_finished")
        return self._result

    def _accept(self, event: AgentEvent, run_id: str, cursor: int) -> bool:
        rid = event.get("runId")
        if rid and rid != run_id:
            return False
        seq = event["seq"]
        return not (0 < seq <= cursor)

    def _observe(self, event: AgentEvent) -> None:
        data = event.get("data")
        if not isinstance(data, dict):
            return
        if event["type"] == "text_delta" and isinstance(data.get("delta"), str):
            self._text.append(data["delta"])
        elif event["type"] in ("text_reset", "run_completed") and isinstance(data.get("text"), str):
            self._text = [data["text"]]

    def _step(self, event: Optional[AgentEvent], run_id: str, cursor: int) -> Optional[Tuple[AgentEvent, int, bool]]:
        if event is None or not self._accept(event, run_id, cursor):
            return None
        self._observe(event)
        return event, max(cursor, event["seq"]), is_terminal(event)

    def _finish(self, final: RunRecord) -> None:
        self._result = final
        if final["status"] == "completed" and "text" in final:
            self._text = [final["text"]]
        if final["status"] == "failed" and self._throw_on_error:
            raise run_failure(final)

