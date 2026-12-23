"""Opt-in v3 REST clients. Methods match OpenAPI operation IDs and return JSON objects."""

from __future__ import annotations

from typing import Any, Coroutine, Callable, Generic, Literal, TypeVar

import httpx

from . import _base as b
from ._async_client import AsyncCamelRun as _AsyncTransport
from ._client import CamelRun as _Transport
from ._errors import CamelRunError as CamelRunError

SessionState = Literal["active", "waiting", "queued", "idle", "deleting"]
_Json = dict[str, Any]
_Result = TypeVar("_Result")


def _segment(value: str) -> str:
    if not value or any(ord(c) < 32 for c in value) or value in (".", "..") or "/" in value or "\\" in value:
        raise CamelRunError("Invalid path parameter", code="invalid_request")
    return b.seg(value)


class _Operations(Generic[_Result]):
    """Share the v3 operation list between synchronous and asynchronous HTTP transports."""

    def __init__(self, request: Callable[..., _Result]) -> None:
        self._request = request

    def _send(self, method: str, path: str, fields: _Json, *, traceparent: str | None = None) -> _Result:
        options = {b.camel(key): value for key, value in fields.items()}
        if method in ("GET", "DELETE"):
            return self._request(method, path, params=b.compact(options))
        # Preserve explicit nulls on writes (e.g. clearing a spend limit).
        headers = b.trace_headers(traceparent)
        if path == "/v3/sessions" and "idempotencyKey" in options:
            retry_key = options.pop("idempotencyKey")
            if retry_key is not None:
                headers["Idempotency-Key"] = retry_key
        params = {}
        if path == "/v3/agents" or path.startswith("/v3/agents/"):
            source = options.pop("secretsFrom", None)
            if source is not None:
                params["secretsFrom"] = source
        return self._request(method, path, params=params, json=options, headers=headers)

    def list_models(self, **options: Any) -> _Result:
        return self._send("GET", "/v3/models", options)

    def get_model(self, model_id: str, **options: Any) -> _Result:
        for part in model_id.split("/"):
            _segment(part)
        return self._send("GET", f"/v3/models/{b.seg(model_id)}", options)

    def create_agent(self, slug: str, **options: Any) -> _Result:
        return self._send("POST", "/v3/agents", dict(options, slug=slug))

    def list_agents(self) -> _Result:
        return self._send("GET", "/v3/agents", {})

    def get_agent(self, agent: str) -> _Result:
        return self._send("GET", f"/v3/agents/{_segment(agent)}", {})

    def replace_agent(self, agent: str, **options: Any) -> _Result:
        return self._send("PUT", f"/v3/agents/{_segment(agent)}", options)

    def update_agent(self, agent: str, **options: Any) -> _Result:
        return self._send("PATCH", f"/v3/agents/{_segment(agent)}", options)

    def delete_agent(self, agent: str) -> _Result:
        return self._send("DELETE", f"/v3/agents/{_segment(agent)}", {})

    def create_session(
        self, *, agent: str | None = None, key: str | None = None,
        idempotency_key: str | None = None, traceparent: str | None = None, **options: Any,
    ) -> _Result:
        """Omit agent to create a new Untitled agent alongside the session."""
        options.update(b.compact({"agent": agent, "key": key, "idempotencyKey": idempotency_key}))
        return self._send("POST", "/v3/sessions", options, traceparent=traceparent)

    def list_sessions(self, *, state: SessionState | None = None, **options: Any) -> _Result:
        return self._send("GET", "/v3/sessions", dict(options, state=state))

    def get_session(self, session: str) -> _Result:
        return self._send("GET", f"/v3/sessions/{_segment(session)}", {})

    def delete_session(self, session: str, **options: Any) -> _Result:
        return self._send("DELETE", f"/v3/sessions/{_segment(session)}", options)

    def get_session_deletion(self, session: str) -> _Result:
        return self._send("GET", f"/v3/sessions/{_segment(session)}/deletion", {})

    def reset_session_models(self, **options: Any) -> _Result:
        """Pass ids or model_differs=True with optional agent. Use dry_run=True to preview."""
        return self._send("POST", "/v3/sessions/reset-models", options)

    def update_session_config(self, session: str, **options: Any) -> _Result:
        """Replace supplied settings. Empty tools or mcp_servers lists clear them.

        Pass a SandboxConfig as sandbox to replace the environment and VM size.
        Pass sandbox=None to clear both, or omit sandbox to keep both.
        """
        return self._send("PATCH", f"/v3/sessions/{_segment(session)}/config", options)

    def update_session_model(self, session: str, **options: Any) -> _Result:
        return self._send("PATCH", f"/v3/sessions/{_segment(session)}/model", options)

    def update_session_spend_limit(self, session: str, **options: Any) -> _Result:
        return self._send("PATCH", f"/v3/sessions/{_segment(session)}/spend-limit", options)

    def ensure_session_repo(self, session: str) -> _Result:
        return self._send("PUT", f"/v3/sessions/{_segment(session)}/repo", {})

    def upload_files(self, session: str, files: list[_Json]) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/files", {"files": files})

    def send_message(self, session: str, prompt: str, *, traceparent: str | None = None, **options: Any) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/messages", dict(options, prompt=prompt), traceparent=traceparent)

    def start_run(self, session: str, prompt: str, *, traceparent: str | None = None, **options: Any) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/runs", dict(options, prompt=prompt), traceparent=traceparent)

    def list_session_runs(self, session: str) -> _Result:
        return self._send("GET", f"/v3/sessions/{_segment(session)}/runs", {})

    def get_session_run(self, session: str, run_id: str, **options: Any) -> _Result:
        return self._send("GET", f"/v3/sessions/{_segment(session)}/runs/{_segment(run_id)}", options)

    def list_session_calls(self, session: str, run_id: str, **options: Any) -> _Result:
        return self._send("GET", f"/v3/sessions/{_segment(session)}/runs/{_segment(run_id)}/calls", options)

    def get_session_run_artifacts(self, session: str, run_id: str, **options: Any) -> _Result:
        return self._send("GET", f"/v3/sessions/{_segment(session)}/runs/{_segment(run_id)}/artifacts", options)

    def cancel_session_run(self, session: str, run_id: str) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/runs/{_segment(run_id)}/cancel", {})

    def replay_run(self, session: str, run_id: str, **options: Any) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/runs/{_segment(run_id)}/replay", options)

    def get_replay(self, replay_id: str, **options: Any) -> _Result:
        return self._send("GET", f"/v3/replays/{_segment(replay_id)}", options)

    def cancel_replay(self, replay_id: str) -> _Result:
        return self._send("POST", f"/v3/replays/{_segment(replay_id)}/cancel", {})

    def abort_session(self, session: str, **options: Any) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/abort", options)

    def list_events(self, session: str, **options: Any) -> _Result:
        return self._send("GET", f"/v3/sessions/{_segment(session)}/events", options)

    def get_history(self, session: str, **options: Any) -> _Result:
        return self._send("GET", f"/v3/sessions/{_segment(session)}/history", options)

    def import_history(self, session: str, **options: Any) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/import-history", options)

    def compact_session(self, session: str, **options: Any) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/compact", options)

    def reset_context(self, session: str, **options: Any) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/reset-context", options)

    def fork_session(self, session: str, **options: Any) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/fork", options)

    def list_inputs(self, session: str) -> _Result:
        return self._send("GET", f"/v3/sessions/{_segment(session)}/inputs", {})

    def answer_input(self, session: str, input_id: str, *, traceparent: str | None = None, **options: Any) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/inputs/{_segment(input_id)}", options, traceparent=traceparent)

    def start_workflow(self, session: str, code: str, **options: Any) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/workflows", dict(options, code=code))

    def list_workflows(self, session: str, **options: Any) -> _Result:
        return self._send("GET", f"/v3/sessions/{_segment(session)}/workflows", options)

    def get_workflow(self, session: str, workflow_id: str) -> _Result:
        return self._send("GET", f"/v3/sessions/{_segment(session)}/workflows/{_segment(workflow_id)}", {})

    def resume_workflow(self, session: str, workflow_id: str, **options: Any) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/workflows/{_segment(workflow_id)}/resume", options)

    def cancel_workflow(self, session: str, workflow_id: str) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/workflows/{_segment(workflow_id)}/cancel", {})

    def start_workflow_entry(self, code: str, **options: Any) -> _Result:
        return self._send("POST", "/v3/workflows", dict(options, code=code))

    def get_workflow_entry(self, handle: str, **options: Any) -> _Result:
        return self._send("GET", f"/v3/workflows/{_segment(handle)}", options)

    def cancel_workflow_entry(self, handle: str) -> _Result:
        return self._send("POST", f"/v3/workflows/{_segment(handle)}/cancel", {})

    def validate_workflow(self, code: str, **options: Any) -> _Result:
        return self._send("POST", "/v3/workflows/validate", dict(options, code=code))

    def create_schedule(self, session: str, **options: Any) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/schedules", options)

    def list_schedules(self, session: str) -> _Result:
        return self._send("GET", f"/v3/sessions/{_segment(session)}/schedules", {})

    def delete_schedule(self, session: str, schedule_id: str) -> _Result:
        return self._send("DELETE", f"/v3/sessions/{_segment(session)}/schedules/{_segment(schedule_id)}", {})

    def dream(self, session: str) -> _Result:
        return self._send("POST", f"/v3/sessions/{_segment(session)}/dream", {})

    def run_stateless(self, input: str, **options: Any) -> _Result:
        return self._send("POST", "/v3/runs", dict(options, input=input))

    def list_issues(self, **options: Any) -> _Result:
        return self._send("GET", "/v3/issues", options)

    def get_issue(self, id: str) -> _Result:
        return self._send("GET", f"/v3/issues/{_segment(id)}", {})

    def update_issue(self, id: str, state: Literal["open", "resolved", "ignored"]) -> _Result:
        return self._send("PATCH", f"/v3/issues/{_segment(id)}", {"state": state})

    def list_runs(self, **options: Any) -> _Result:
        return self._send("GET", "/v3/runs", options)

    def summarize_runs(self, **options: Any) -> _Result:
        return self._send("GET", "/v3/runs/summary", options)

    def get_run(self, run_id: str, **options: Any) -> _Result:
        return self._send("GET", f"/v3/runs/{_segment(run_id)}", options)

    def list_calls(self, run_id: str, **options: Any) -> _Result:
        return self._send("GET", f"/v3/runs/{_segment(run_id)}/calls", options)

    def get_run_artifacts(self, run_id: str, **options: Any) -> _Result:
        return self._send("GET", f"/v3/runs/{_segment(run_id)}/artifacts", options)

    def cancel_run(self, run_id: str) -> _Result:
        return self._send("POST", f"/v3/runs/{_segment(run_id)}/cancel", {})

    def get_me(self) -> _Result:
        return self._send("GET", "/v3/me", {})

    def get_limits(self) -> _Result:
        return self._send("GET", "/v3/limits", {})

    def get_billing(self, **options: Any) -> _Result:
        return self._send("GET", "/v3/billing", options)

    def get_usage(self, **options: Any) -> _Result:
        return self._send("GET", "/v3/usage", options)

    def list_experiments(self) -> _Result:
        return self._send("GET", "/v3/experiments", {})

    def get_experiment(self, experiment_id: str) -> _Result:
        return self._send("GET", f"/v3/experiments/{_segment(experiment_id)}", {})

    def get_experiment_results(self, experiment_id: str) -> _Result:
        return self._send("GET", f"/v3/experiments/{_segment(experiment_id)}/results", {})

    def list_people(self, **options: Any) -> _Result:
        return self._send("GET", "/v3/people", options)

    def get_person(self, person_id: str) -> _Result:
        return self._send("GET", f"/v3/people/{_segment(person_id)}", {})

    def list_goals(self, **options: Any) -> _Result:
        return self._send("GET", "/v3/goals", options)

    def get_goal(self, slug: str) -> _Result:
        return self._send("GET", f"/v3/goals/{_segment(slug)}", {})

    def list_customer_events(self, **options: Any) -> _Result:
        return self._send("GET", "/v3/events", options)

    def list_admission_events(self, **options: Any) -> _Result:
        return self._send("GET", "/v3/admission-events", options)

    def summarize_admission(self, **options: Any) -> _Result:
        return self._send("GET", "/v3/admission-events/summary", options)

    def get_slot_history(
        self, *, since: int | str | None = None, until: int | str | None = None,
        bucket_ms: int | None = None, agent: str | None = None, group_by: Literal["tenant", "agent"] | None = None,
        cursor: str | None = None,
    ) -> _Result:
        """Read slot peaks and time at the limit. Absolute bounds are inclusive.

        An agent filter implies group_by="agent".
        """
        return self._send("GET", "/v3/slots/history", dict(
            since=since, until=until, bucket_ms=bucket_ms, agent=agent, group_by=group_by, cursor=cursor,
        ))

    def query_sql(self, sql: str, **options: Any) -> _Result:
        return self._send("POST", "/v3/analytics/sql", dict(options, sql=sql))

    def list_webhooks(self) -> _Result:
        return self._send("GET", "/v3/webhooks", {})

    def create_webhook(self, url: str, **options: Any) -> _Result:
        """Keep the returned signing secret private."""
        return self._send("POST", "/v3/webhooks", dict(options, url=url))

    def update_webhook(self, webhook_id: str, **options: Any) -> _Result:
        return self._send("PATCH", f"/v3/webhooks/{_segment(webhook_id)}", options)

    def test_webhook(self, webhook_id: str) -> _Result:
        return self._send("POST", f"/v3/webhooks/{_segment(webhook_id)}/test", {})

    def delete_webhook(self, webhook_id: str) -> _Result:
        return self._send("DELETE", f"/v3/webhooks/{_segment(webhook_id)}", {})

    def get_credential(self, key: str) -> _Result:
        return self._send("GET", f"/v3/credentials/{_segment(key)}", {})

    def put_credential(self, key: str, **options: Any) -> _Result:
        """Configure an AWS role using aws_role_arn, env_name and allowed_hosts."""
        return self._send("PUT", f"/v3/credentials/{_segment(key)}", options)

    def delete_credential(self, key: str) -> _Result:
        return self._send("DELETE", f"/v3/credentials/{_segment(key)}", {})


class CamelRun(_Operations[_Json]):
    """Synchronous v3 client. Defaults to CAMELRUN_API_KEY."""

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str = b.DEFAULT_BASE_URL,
        timeout: b.TimeoutTypes = b.DEFAULT_TIMEOUT,
        http_client: httpx.Client | None = None,
    ) -> None:
        self._transport = _Transport(api_key, base_url, timeout, http_client)
        super().__init__(self._transport._request)

    def close(self) -> None:
        self._transport.close()

    def __enter__(self) -> CamelRun:
        return self

    def __exit__(self, *args: object) -> None:
        self.close()


class AsyncCamelRun(_Operations[Coroutine[Any, Any, _Json]]):
    """Asynchronous v3 client. Await each operation."""

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str = b.DEFAULT_BASE_URL,
        timeout: b.TimeoutTypes = b.DEFAULT_TIMEOUT,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self._transport = _AsyncTransport(api_key, base_url, timeout, http_client)
        super().__init__(self._transport._request)

    async def aclose(self) -> None:
        await self._transport.aclose()

    async def __aenter__(self) -> AsyncCamelRun:
        return self

    async def __aexit__(self, *args: object) -> None:
        await self.aclose()
