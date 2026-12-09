"""The asynchronous client (``httpx.AsyncClient``)."""

from __future__ import annotations

import asyncio
import time
from contextlib import asynccontextmanager
from types import TracebackType
from typing import Any, AsyncGenerator, AsyncIterator, Dict, List, Mapping, Optional, Sequence, Type, Union, cast

import httpx

from . import _base as b
from ._errors import CamelRunError, error_from_response, run_failure
from ._sse import ACTIVE_STATUSES, SSEDecoder, event_from_message, is_terminal, normalize_event
from ._types import (
    AgentConfig,
    AgentEvent,
    AgentSummary,
    ApiToken,
    DecisionResult,
    EventsPage,
    HistoryMessage,
    HistoryPage,
    Model,
    RunRecord,
    SwarmDetail,
    SwarmIndexEntry,
    SwarmItemRecord,
    SwarmItemStatus,
    SwarmStatus,
    SwarmSummary,
    TenantInfo,
    ToolDefinition,
    WebhookEndpoint,
    WebhookEvent,
    WebhookTestResult,
    WhileRunning,
    WorkflowRunResult,
)
from ._webhooks import DEFAULT_TOLERANCE_SECONDS, verify_webhook

TimeoutTypes = Union[float, httpx.Timeout, None]


class AsyncCamelRun:
    """camelRun v2 API client (async).

    ``api_key`` defaults to the ``CAMELRUN_API_KEY`` environment variable; without either the
    constructor raises ``CamelRunError(code="missing_api_key")``. Pass ``http_client`` to reuse
    your own ``httpx.AsyncClient`` (this client then leaves closing it to you).
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: str = b.DEFAULT_BASE_URL,
        timeout: TimeoutTypes = b.DEFAULT_TIMEOUT,
        http_client: Optional[httpx.AsyncClient] = None,
    ) -> None:
        self.api_key = b.resolve_api_key(api_key)
        self.base_url = b.resolve_base_url(base_url)
        self.timeout = timeout if isinstance(timeout, httpx.Timeout) else httpx.Timeout(timeout)
        self._owns_http = http_client is None
        self._http = http_client if http_client is not None else httpx.AsyncClient()
        self.agents = AsyncAgents(self)
        self.models = AsyncModels(self)
        self.tokens = AsyncTokens(self)
        self.runs = AsyncRuns(self)
        self.swarms = AsyncSwarms(self)
        self.decisions = AsyncDecisions(self)
        self.webhooks = AsyncWebhooks(self)

    # ---- lifecycle ----

    async def aclose(self) -> None:
        if self._owns_http:
            await self._http.aclose()

    async def __aenter__(self) -> "AsyncCamelRun":
        return self

    async def __aexit__(
        self,
        exc_type: Optional[Type[BaseException]],
        exc: Optional[BaseException],
        tb: Optional[TracebackType],
    ) -> None:
        await self.aclose()

    # ---- endpoints ----

    async def me(self) -> TenantInfo:
        """``GET /v2/me``: the tenant, its balance and tier."""
        return cast(TenantInfo, await self._request("GET", "/v2/me"))

    # ---- transport ----

    def _headers(self, extra: Optional[Mapping[str, str]] = None) -> Dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "User-Agent": b.USER_AGENT,
            "Accept": "application/json",
        }
        if extra:
            headers.update(extra)
        return headers

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: Optional[Mapping[str, Any]] = None,
        json: Any = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> Any:
        try:
            response = await self._http.request(
                method,
                self.base_url + path,
                params=dict(params) if params else None,
                json=json,
                headers=self._headers(headers),
                timeout=self.timeout,
            )
        except httpx.TransportError as exc:
            raise b.transport_error(exc, method, path) from exc
        if response.status_code >= 400:
            raise error_from_response(response, response.content)
        return b.decode_json(response)

    @asynccontextmanager
    async def _stream(self, path: str, params: Mapping[str, Any]) -> AsyncIterator[httpx.Response]:
        request = self._http.build_request(
            "GET",
            self.base_url + path,
            params=dict(params),
            headers=self._headers({"Accept": "text/event-stream"}),
            timeout=b.stream_timeout(self.timeout),
        )
        try:
            response = await self._http.send(request, stream=True)
        except httpx.TransportError as exc:
            raise b.transport_error(exc, "GET", path) from exc
        try:
            if response.status_code >= 400:
                raise error_from_response(response, await response.aread())
            yield response
        finally:
            await response.aclose()


class AsyncModels:
    def __init__(self, client: AsyncCamelRun) -> None:
        self._client = client

    async def list(self, provider: Optional[str] = None, include_unavailable: bool = False) -> List[Model]:
        """``GET /v2/models``: usable models, or every model (each with ``unavailableReason``)."""
        params = b.compact({"provider": provider, "include": "unavailable" if include_unavailable else None})
        return cast(List[Model], b.unwrap_list(await self._client._request("GET", "/v2/models", params=params), "models"))


class AsyncTokens:
    def __init__(self, client: AsyncCamelRun) -> None:
        self._client = client

    async def create(self, name: Optional[str] = None, scopes: Optional[Sequence[str]] = None) -> ApiToken:
        """``POST /v2/tokens``. The returned ``token`` is shown only once."""
        body = b.compact({"name": name, "scopes": list(scopes) if scopes is not None else None})
        return cast(ApiToken, await self._client._request("POST", "/v2/tokens", json=body))

    async def list(self) -> List[ApiToken]:
        return cast(List[ApiToken], b.unwrap_list(await self._client._request("GET", "/v2/tokens"), "tokens"))

    async def delete(self, token_id: str) -> Dict[str, Any]:
        return cast(Dict[str, Any], await self._client._request("DELETE", f"/v2/tokens/{b.seg(token_id)}"))


class AsyncAgents:
    def __init__(self, client: AsyncCamelRun) -> None:
        self._client = client

    async def upsert(
        self,
        key: str,
        config: Optional[Union[AgentConfig, Mapping[str, Any]]] = None,
        /,
        *,
        create_only: bool = False,
        **options: Any,
    ) -> "AsyncAgentHandle":
        """``PUT /v2/agents/:key``: create or update a keyed agent.

        Give the config as a dict in the API's camelCase (``{"spendLimitUsd": 5}``), as keyword
        arguments (``spend_limit_usd=5``, converted to camelCase), or both (keywords win).
        With ``create_only=True``, an existing key raises a 412 ``agent_exists`` error.
        """
        body = b.agent_body(config, options)
        headers = {"If-None-Match": "*"} if create_only else None
        summary = await self._client._request("PUT", f"/v2/agents/{b.seg(key)}", json=body, headers=headers)
        return AsyncAgentHandle(self._client, cast(AgentSummary, summary))

    async def get(self, id_or_key: str) -> "AsyncAgentHandle":
        summary = await self._client._request("GET", f"/v2/agents/{b.seg(id_or_key)}")
        return AsyncAgentHandle(self._client, cast(AgentSummary, summary))

    async def list(self) -> List[AgentSummary]:
        return cast(List[AgentSummary], b.unwrap_list(await self._client._request("GET", "/v2/agents"), "agents"))

    async def delete(self, id_or_key: str, wait: bool = False, timeout: float = 120.0) -> Dict[str, Any]:
        """``DELETE /v2/agents/:idOrKey``: starts the agent's deletion (``202``, ``status: "deleting"``). It finishes in
        the background; ``wait=True`` polls ``deletion`` until it is ``deleted`` or ``failed`` (up to ``timeout``)."""
        accepted = cast(Dict[str, Any], await self._client._request("DELETE", f"/v2/agents/{b.seg(id_or_key)}"))
        return (await _wait_deletion(self._client, accepted, timeout)) if wait else accepted

    async def deletion(self, id: str) -> Dict[str, Any]:
        """``GET /v2/agents/:id/deletion``: the deletion's status, also after the agent is gone."""
        return cast(Dict[str, Any], await self._client._request("GET", f"/v2/agents/{b.seg(id)}/deletion"))


class AsyncRuns:
    def __init__(self, client: AsyncCamelRun) -> None:
        self._client = client

    async def create(
        self,
        input: str,
        model: Optional[str] = None,
        instructions: Optional[str] = None,
        output_schema: Optional[Mapping[str, Any]] = None,
        tools: Optional[Sequence[Union[ToolDefinition, Mapping[str, Any]]]] = None,
        max_steps: Optional[int] = None,
    ) -> RunRecord:
        """``POST /v2/runs``: a one-shot stateless run (no agent is kept)."""
        body = b.compact(
            {
                "input": input,
                "model": model,
                "instructions": instructions,
                "outputSchema": output_schema,
                "tools": list(tools) if tools is not None else None,
                "maxSteps": max_steps,
            }
        )
        return cast(RunRecord, await self._client._request("POST", "/v2/runs", json=body))


class AsyncSwarms:
    def __init__(self, client: AsyncCamelRun) -> None:
        self._client = client

    async def create(
        self,
        items: Sequence[Union[str, Mapping[str, Any]]],
        *,
        target: Optional[Union[str, Mapping[str, Any]]] = None,
        concurrency: Optional[int] = None,
        output_schema: Optional[Mapping[str, Any]] = None,
        spend_limit_usd: Optional[float] = None,
        item_spend_limit_usd: Optional[float] = None,
        timeout_seconds: Optional[int] = None,
        branch: Optional[str] = None,
        fork: Optional[bool] = None,
        keep_agents: Optional[bool] = None,
        idempotency_key: Optional[str] = None,
        metadata: Optional[Mapping[str, Any]] = None,
        wait: Optional[bool] = None,
    ) -> Union[SwarmSummary, SwarmDetail]:
        """``POST /v2/swarms``: start a durable fan-out across worker agents."""
        body = b.compact(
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
                "keepAgents": keep_agents,
                "idempotencyKey": idempotency_key,
                "metadata": metadata,
                "wait": wait,
            }
        )
        return cast(Union[SwarmSummary, SwarmDetail], await self._client._request("POST", "/v2/swarms", json=body))

    async def get(
        self,
        swarm_id: str,
        *,
        include_items: Optional[bool] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        status: Optional[SwarmItemStatus] = None,
    ) -> SwarmDetail:
        """``GET /v2/swarms/:swarmId``: read progress, cost so far, and paginated per-item results."""
        params = b.compact(
            {
                "includeItems": None if include_items is None else ("true" if include_items else "false"),
                "limit": limit,
                "cursor": cursor,
                "status": status,
            }
        )
        return cast(SwarmDetail, await self._client._request("GET", f"/v2/swarms/{b.seg(swarm_id)}", params=params))

    async def get_item(self, swarm_id: str, index: int) -> SwarmItemRecord:
        """``GET /v2/swarms/:swarmId/items/:index``: read one item's full result."""
        return cast(
            SwarmItemRecord,
            await self._client._request("GET", f"/v2/swarms/{b.seg(swarm_id)}/items/{index}"),
        )

    async def list(
        self,
        *,
        limit: Optional[int] = None,
        status: Optional[SwarmStatus] = None,
    ) -> List[SwarmIndexEntry]:
        """``GET /v2/swarms``: list recent swarms for this tenant."""
        params = b.compact({"limit": limit, "status": status})
        return cast(
            List[SwarmIndexEntry],
            b.unwrap_list(await self._client._request("GET", "/v2/swarms", params=params), "swarms"),
        )

    async def cancel(self, swarm_id: str) -> SwarmSummary:
        """``POST /v2/swarms/:swarmId/cancel``: cancel pending and in-flight work."""
        return cast(SwarmSummary, await self._client._request("POST", f"/v2/swarms/{b.seg(swarm_id)}/cancel", json={}))

    async def delete(self, swarm_id: str) -> Dict[str, Any]:
        """``DELETE /v2/swarms/:swarmId``: cancel (if running) and delete a swarm's stored results."""
        return cast(Dict[str, Any], await self._client._request("DELETE", f"/v2/swarms/{b.seg(swarm_id)}"))

    async def wait(
        self,
        swarm_id: str,
        *,
        poll_interval: float = 0.5,
        timeout: Optional[float] = None,
        include_items: bool = True,
        limit: Optional[int] = None,
    ) -> SwarmDetail:
        """Poll ``GET /v2/swarms/:swarmId`` until the swarm settles."""
        deadline = None if timeout is None else (time.monotonic() + timeout)
        while True:
            state = await self.get(swarm_id, include_items=False)
            if state.get("status") != "running":
                return (await self.get(swarm_id, include_items=True, limit=limit)) if include_items else state
            if deadline is not None and time.monotonic() >= deadline:
                raise TimeoutError(f"swarm {swarm_id} is still running after {timeout} s")
            await asyncio.sleep(max(0.05, poll_interval))


class AsyncDecisions:
    def __init__(self, client: AsyncCamelRun) -> None:
        self._client = client

    async def decide(
        self,
        input: str,
        choices: Sequence[str],
        instructions: Optional[str] = None,
        model: Optional[str] = None,
        fallback_models: Optional[Sequence[str]] = None,
    ) -> DecisionResult:
        """``POST /v2/decisions``: pick one of ``choices`` for ``input``."""
        body = b.compact(
            {
                "input": input,
                "choices": list(choices),
                "instructions": instructions,
                "model": model,
                "fallbackModels": list(fallback_models) if fallback_models is not None else None,
            }
        )
        return cast(DecisionResult, await self._client._request("POST", "/v2/decisions", json=body))


class AsyncWebhooks:
    def __init__(self, client: AsyncCamelRun) -> None:
        self._client = client

    async def create(self, url: str, events: Optional[Sequence[str]] = None, secret: Optional[str] = None) -> WebhookEndpoint:
        body = b.compact({"url": url, "events": list(events) if events is not None else None, "secret": secret})
        return cast(WebhookEndpoint, await self._client._request("POST", "/v2/webhooks", json=body))

    async def list(self) -> List[WebhookEndpoint]:
        return cast(List[WebhookEndpoint], b.unwrap_list(await self._client._request("GET", "/v2/webhooks"), "webhooks"))

    async def update(
        self,
        webhook_id: str,
        *,
        url: Optional[str] = None,
        events: Optional[Sequence[str]] = None,
        enabled: Optional[bool] = None,
    ) -> WebhookEndpoint:
        body = b.compact({"url": url, "events": list(events) if events is not None else None, "enabled": enabled})
        return cast(WebhookEndpoint, await self._client._request("PATCH", f"/v2/webhooks/{b.seg(webhook_id)}", json=body))

    async def delete(self, webhook_id: str) -> Dict[str, Any]:
        return cast(Dict[str, Any], await self._client._request("DELETE", f"/v2/webhooks/{b.seg(webhook_id)}"))

    async def test(self, webhook_id: str) -> WebhookTestResult:
        return cast(WebhookTestResult, await self._client._request("POST", f"/v2/webhooks/{b.seg(webhook_id)}/test"))

    @staticmethod
    def verify(
        payload: Union[bytes, str],
        signature_header: Optional[str],
        secret: str,
        tolerance_seconds: Optional[float] = DEFAULT_TOLERANCE_SECONDS,
        now: Optional[float] = None,
    ) -> WebhookEvent:
        """Same as :func:`camelai_run.verify_webhook`."""
        return verify_webhook(payload, signature_header, secret, tolerance_seconds=tolerance_seconds, now=now)


class AsyncAgentHandle:
    """A keyed agent (async). Returned by ``client.agents.upsert/get`` and ``fork``."""

    def __init__(self, client: AsyncCamelRun, summary: AgentSummary) -> None:
        self._client = client
        self.summary = summary
        self.id: str = summary.get("id", "")
        self.key: str = summary.get("key", "")
        if not self.id and not self.key:
            raise CamelRunError("The API returned an agent without an id or key", code="invalid_response")
        self.agent_token: Optional[str] = summary.get("agentToken")
        self.model: Optional[str] = summary.get("model")
        self._path = f"/v2/agents/{b.seg(self.id or self.key)}"

    def __repr__(self) -> str:
        return f"AsyncAgentHandle(id={self.id!r}, key={self.key!r})"

    async def run(
        self,
        prompt: str,
        *,
        wait: bool = True,
        idempotency_key: Optional[str] = None,
        while_running: Optional[WhileRunning] = None,
        output_schema: Optional[Mapping[str, Any]] = None,
        output_schema_retries: Optional[int] = None,
        max_steps: Optional[int] = None,
        spend_limit_usd: Optional[float] = None,
        actor: Optional[str] = None,
        browser_credentials: Optional[Sequence[Mapping[str, Any]]] = None,
        verify: Union[str, Mapping[str, Any], None, bool] = None,
        throw_on_error: bool = True,
    ) -> RunRecord:
        """Start a run. With ``wait`` (the default), return once it is no longer queued or running.

        A failed run raises ``CamelRunError`` (with ``.run``) unless ``throw_on_error=False``.
        ``input_required`` and ``cancelled`` runs are returned, not raised.
        """
        body = b.run_body(
            prompt,
            wait=wait,
            idempotency_key=idempotency_key,
            while_running=while_running,
            output_schema=output_schema,
            output_schema_retries=output_schema_retries,
            max_steps=max_steps,
            spend_limit_usd=spend_limit_usd,
            actor=actor,
            browser_credentials=browser_credentials,
            verify=verify,
        )
        run = cast(RunRecord, await self._client._request("POST", f"{self._path}/runs", json=body))
        if wait:
            delay = b.POLL_INITIAL_SECONDS
            while run["status"] in ACTIVE_STATUSES:
                await asyncio.sleep(delay)
                delay = min(b.POLL_MAX_SECONDS, delay * 2)
                run = await self.get_run(run["id"])
        if run["status"] == "failed" and throw_on_error:
            raise run_failure(run)
        return run

    async def submit(
        self,
        prompt: str,
        *,
        idempotency_key: Optional[str] = None,
        while_running: Optional[WhileRunning] = None,
        output_schema: Optional[Mapping[str, Any]] = None,
        output_schema_retries: Optional[int] = None,
        max_steps: Optional[int] = None,
        spend_limit_usd: Optional[float] = None,
        actor: Optional[str] = None,
        browser_credentials: Optional[Sequence[Mapping[str, Any]]] = None,
        verify: Union[str, Mapping[str, Any], None, bool] = None,
    ) -> RunRecord:
        """Start a run without waiting (``wait: false``); returns the queued/running record."""
        body = b.run_body(
            prompt,
            wait=False,
            idempotency_key=idempotency_key,
            while_running=while_running,
            output_schema=output_schema,
            output_schema_retries=output_schema_retries,
            max_steps=max_steps,
            spend_limit_usd=spend_limit_usd,
            actor=actor,
            browser_credentials=browser_credentials,
            verify=verify,
        )
        return cast(RunRecord, await self._client._request("POST", f"{self._path}/runs", json=body))

    def stream(
        self,
        prompt: str,
        *,
        idempotency_key: Optional[str] = None,
        while_running: Optional[WhileRunning] = None,
        output_schema: Optional[Mapping[str, Any]] = None,
        output_schema_retries: Optional[int] = None,
        max_steps: Optional[int] = None,
        spend_limit_usd: Optional[float] = None,
        actor: Optional[str] = None,
        browser_credentials: Optional[Sequence[Mapping[str, Any]]] = None,
        verify: Union[str, Mapping[str, Any], None, bool] = None,
        throw_on_error: bool = False,
    ) -> "AsyncRunStream":
        """Start a run and iterate over its events until it settles.

        The run is submitted when iteration starts. After iteration, ``.result`` is the final
        ``RunRecord``; ``final_run()`` drains any remaining events and returns it. A failed run
        raises at the end of iteration only with ``throw_on_error=True``.
        """
        body = b.run_body(
            prompt,
            wait=False,
            idempotency_key=idempotency_key,
            while_running=while_running,
            output_schema=output_schema,
            output_schema_retries=output_schema_retries,
            max_steps=max_steps,
            spend_limit_usd=spend_limit_usd,
            actor=actor,
            browser_credentials=browser_credentials,
            verify=verify,
        )
        return AsyncRunStream(self, body, throw_on_error)

    async def get_run(self, run_id: str) -> RunRecord:
        return cast(RunRecord, await self._client._request("GET", f"{self._path}/runs/{b.seg(run_id)}"))

    async def events_page(self, after: int = 0, run_id: Optional[str] = None) -> EventsPage:
        """``GET /v2/agents/:idOrKey/events`` as JSON: ``{events, nextAfter}``."""
        params = b.compact({"after": after, "runId": run_id})
        page = await self._client._request("GET", f"{self._path}/events", params=params)
        events = [normalize_event(raw) for raw in b.unwrap_list(page, "events")]
        out: Dict[str, Any] = dict(page) if isinstance(page, dict) else {}
        out["events"] = events
        return cast(EventsPage, out)

    async def events(self, after: int = 0, run_id: Optional[str] = None) -> List[AgentEvent]:
        """Stored events after sequence ``after`` (optionally of one run)."""
        return (await self.events_page(after=after, run_id=run_id))["events"]

    async def history_page(
        self, after: Optional[int] = None, before: Union[int, str, None] = None, limit: Optional[int] = None
    ) -> HistoryPage:
        """``GET /v2/agents/:idOrKey/history``: ``{messages, compaction, nextAfter, nextBefore}``.

        Page forward with ``after`` or backward with ``before`` (a sequence or ``"latest"``).
        """
        page = await self._client._request("GET", f"{self._path}/history", params=b.history_params(after, before, limit))
        b.unwrap_list(page, "messages")
        return cast(HistoryPage, page)

    async def history(
        self, after: Optional[int] = None, before: Union[int, str, None] = None, limit: Optional[int] = None
    ) -> List[HistoryMessage]:
        """The conversation's messages (see ``history_page`` for the cursors)."""
        return (await self.history_page(after=after, before=before, limit=limit))["messages"]

    async def abort(self, keep_queued: Optional[bool] = None) -> Dict[str, Any]:
        """``POST /v2/agents/:idOrKey/abort``: cancel the active run (and queued ones unless ``keep_queued``)."""
        return cast(Dict[str, Any], await self._client._request("POST", f"{self._path}/abort", json=b.compact({"keepQueued": keep_queued})))

    async def answer_input(
        self,
        input_id: str,
        approved: Optional[bool] = None,
        answer: Any = None,
        message: Optional[str] = None,
        wait: Optional[bool] = None,
    ) -> RunRecord:
        """``POST /v2/agents/:idOrKey/inputs/:inputId``: approve/deny or answer a paused run's input."""
        body = b.compact({"approved": approved, "answer": answer, "message": message, "wait": wait})
        return cast(RunRecord, await self._client._request("POST", f"{self._path}/inputs/{b.seg(input_id)}", json=body))

    async def fork(self, key: Optional[str] = None, at_seq: Optional[int] = None) -> "AsyncAgentHandle":
        """``POST /v2/agents/:idOrKey/fork``: a new agent with this one's history (up to ``at_seq``) and files."""
        summary = await self._client._request("POST", f"{self._path}/fork", json=b.compact({"key": key, "atSeq": at_seq}))
        return AsyncAgentHandle(self._client, cast(AgentSummary, summary))

    async def run_workflow(
        self,
        code: str,
        *,
        idempotency_key: Optional[str] = None,
        wait: bool = True,
        name: Optional[str] = None,
        description: Optional[str] = None,
        phases: Optional[Sequence[Mapping[str, Any]]] = None,
        budget_usd: Optional[float] = None,
        timeout_seconds: Optional[int] = None,
        max_children: Optional[int] = None,
        pause_on_budget: Optional[bool] = None,
    ) -> WorkflowRunResult:
        """``POST /v2/agents/:idOrKey/workflows``: execute a deterministic replay-cached workflow script."""
        body = b.compact(
            {
                "code": code,
                "idempotencyKey": idempotency_key,
                "wait": wait,
                "name": name,
                "description": description,
                "phases": list(phases) if phases is not None else None,
                "budgetUsd": budget_usd,
                "timeoutSeconds": timeout_seconds,
                "maxChildren": max_children,
                "pauseOnBudget": pause_on_budget,
            }
        )
        return cast(WorkflowRunResult, await self._client._request("POST", f"{self._path}/workflows", json=body))

    async def get_workflow(self, workflow_id: str) -> WorkflowRunResult:
        """``GET /v2/agents/:idOrKey/workflows/:workflowId``: read a workflow's status and result."""
        return cast(WorkflowRunResult, await self._client._request("GET", f"{self._path}/workflows/{b.seg(workflow_id)}"))

    async def list_workflows(
        self,
        *,
        limit: Optional[int] = None,
        status: Optional[str] = None,
    ) -> List[WorkflowRunResult]:
        """``GET /v2/agents/:idOrKey/workflows``: list workflows on this agent."""
        params = b.compact({"limit": limit, "status": status})
        res = cast(Dict[str, Any], await self._client._request("GET", f"{self._path}/workflows", params=params))
        return cast(List[WorkflowRunResult], res.get("workflows", []))

    async def cancel_workflow(self, workflow_id: str) -> WorkflowRunResult:
        """``POST /v2/agents/:idOrKey/workflows/:workflowId/cancel``: stop a running or idle workflow."""
        return cast(
            WorkflowRunResult,
            await self._client._request("POST", f"{self._path}/workflows/{b.seg(workflow_id)}/cancel", json={}),
        )

    async def resume_workflow(
        self,
        workflow_id: str,
        *,
        budget_usd: Optional[float] = None,
    ) -> WorkflowRunResult:
        """``POST /v2/agents/:idOrKey/workflows/:workflowId/resume``: resume an idle workflow."""
        body = b.compact({"budgetUsd": budget_usd})
        return cast(
            WorkflowRunResult,
            await self._client._request("POST", f"{self._path}/workflows/{b.seg(workflow_id)}/resume", json=body),
        )

    async def delete(self, wait: bool = False, timeout: float = 120.0) -> Dict[str, Any]:
        """Starts this agent's deletion (see ``Agents.delete``)."""
        accepted = cast(Dict[str, Any], await self._client._request("DELETE", self._path))
        return (await _wait_deletion(self._client, accepted, timeout)) if wait else accepted


class AsyncRunStream:
    """Events of one run, from ``AsyncAgentHandle.stream``. ``async for`` over it, then read ``.result``."""

    def __init__(self, handle: AsyncAgentHandle, body: Dict[str, Any], throw_on_error: bool) -> None:
        self._handle = handle
        self._body = body
        self._throw_on_error = throw_on_error
        self._iterator: Optional[AsyncGenerator[AgentEvent, None]] = None
        self._result: Optional[RunRecord] = None
        self._text: List[str] = []
        self.submitted: Optional[RunRecord] = None
        """The record ``POST .../runs`` returned, once iteration has started."""

    @property
    def run_id(self) -> Optional[str]:
        return self.submitted["id"] if self.submitted else None

    @property
    def text(self) -> str:
        """The ``text_delta`` text received so far."""
        return "".join(self._text)

    @property
    def result(self) -> RunRecord:
        """The settled run. Raises ``CamelRunError(code="stream_not_finished")`` before the stream ends."""
        if self._result is None:
            raise CamelRunError("The run stream has not finished; iterate it or call final_run()", code="stream_not_finished")
        return self._result

    def _gen(self) -> AsyncGenerator[AgentEvent, None]:
        if self._iterator is None:
            self._iterator = self._events()
        return self._iterator

    def __aiter__(self) -> AsyncIterator[AgentEvent]:
        return self._gen()

    async def __anext__(self) -> AgentEvent:
        return await self._gen().__anext__()

    async def final_run(self) -> RunRecord:
        """Consume the remaining events and return the settled run."""
        async for _ in self._gen():
            pass
        return self.result

    async def aclose(self) -> None:
        """Stop reading events (closes the HTTP stream). The run itself keeps going."""
        if self._iterator is not None:
            await self._iterator.aclose()

    async def __aenter__(self) -> "AsyncRunStream":
        return self

    async def __aexit__(
        self,
        exc_type: Optional[Type[BaseException]],
        exc: Optional[BaseException],
        tb: Optional[TracebackType],
    ) -> None:
        await self.aclose()

    def _accept(self, event: AgentEvent, run_id: str, cursor: int) -> bool:
        rid = event.get("runId")
        if rid and rid != run_id:
            return False
        seq = event["seq"]
        return not (0 < seq <= cursor)

    def _observe(self, event: AgentEvent) -> None:
        if event["type"] == "text_delta":
            data = event.get("data")
            if isinstance(data, dict) and isinstance(data.get("delta"), str):
                self._text.append(data["delta"])

    async def _events(self) -> AsyncGenerator[AgentEvent, None]:
        handle = self._handle
        client = handle._client
        run = cast(RunRecord, await client._request("POST", f"{handle._path}/runs", json=self._body))
        self.submitted = run
        run_id = run["id"]
        cursor = 0
        backoff = b.POLL_MAX_SECONDS
        while True:
            terminal = False
            received = False
            async with client._stream(f"{handle._path}/events", {"after": cursor, "runId": run_id}) as response:
                if b.is_event_stream(response):
                    decoder = SSEDecoder()
                    try:
                        async for line in response.aiter_lines():
                            message = decoder.decode(line)
                            if message is None:
                                continue
                            event = event_from_message(message)
                            if event is None or not self._accept(event, run_id, cursor):
                                continue
                            cursor = max(cursor, event["seq"])
                            received = True
                            self._observe(event)
                            yield event
                            if is_terminal(event):
                                terminal = True
                                break
                        else:
                            tail = decoder.flush()
                            event = event_from_message(tail) if tail is not None else None
                            if event is not None and self._accept(event, run_id, cursor):
                                cursor = max(cursor, event["seq"])
                                received = True
                                self._observe(event)
                                yield event
                                terminal = is_terminal(event)
                    except (httpx.ReadError, httpx.ReadTimeout, httpx.RemoteProtocolError):
                        pass  # The stream dropped; the status check below decides whether to reconnect.
                else:
                    await response.aread()
                    for raw in b.unwrap_list(b.decode_json(response), "events"):
                        event = normalize_event(raw)
                        if not self._accept(event, run_id, cursor):
                            continue
                        cursor = max(cursor, event["seq"])
                        received = True
                        self._observe(event)
                        yield event
                        if is_terminal(event):
                            terminal = True
                            break
            if terminal:
                break
            if (await handle.get_run(run_id))["status"] not in ACTIVE_STATUSES:
                break
            backoff = b.POLL_MAX_SECONDS if received else min(2.0, backoff * 2)
            await asyncio.sleep(backoff)
        final = await handle.get_run(run_id)
        delay = b.POLL_INITIAL_SECONDS
        while final["status"] in ACTIVE_STATUSES:  # the terminal event can land just before the record settles
            await asyncio.sleep(delay)
            delay = min(b.POLL_MAX_SECONDS, delay * 2)
            final = await handle.get_run(run_id)
        self._result = final
        if final["status"] == "failed" and self._throw_on_error:
            raise run_failure(final)


async def _wait_deletion(client: Any, accepted: Dict[str, Any], timeout: float) -> Dict[str, Any]:
    """Polls a deletion's ``statusUrl`` until it is no longer ``deleting``, or raises after ``timeout`` seconds."""
    status = accepted
    deadline = time.monotonic() + timeout
    while status.get("status") == "deleting":
        if time.monotonic() >= deadline:
            raise TimeoutError(f"agent {accepted.get('agentId')} is still deleting after {timeout} s")
        await asyncio.sleep(0.5)
        status = cast(Dict[str, Any], await client._request("GET", str(accepted["statusUrl"])))
    return status
