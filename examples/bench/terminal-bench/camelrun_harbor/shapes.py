"""camelRun API calls per shape: native v2, the Claude Managed Agents facade (CMA) and the OpenAI Agents facade.

Every shape ends up as one keyed camelRun agent (`agentKey`) running one run (`runId`); the adapter watches that run
with the native `/v2` run record (status, usage, cost), whatever shape created it. What differs per shape is how
the agent, the session and the turn are created, and, with `transport="facade"`, how a client tool call is found
and answered:

| shape  | create                                                            | facade tool call / answer |
|--------|-------------------------------------------------------------------|---------------------------|
| native | `PUT /v2/agents/:key` (`builtins: []`, `tools: [shell]`)           | n/a (WebSocket only)      |
| cma    | `/anthropic/v1` environment + agent (`custom` tool) + session      | SSE `agent.custom_tool_use` / `user.custom_tool_result` |
| openai | `/openai/v1` agent (`function` tool) + session (`environment: none`) | session `required_actions` / `agent.session.input.tool_result` |

The facades declare the tool `client: true`. A WebSocket client registered on the session's camelRun agent takes
precedence over the client-tool input (v2/docs/compat/anthropic-managed-agents.md, "The two engine features under
it"), so `transport="ws"` works on every shape: the adapter connects to `/v2/agents/<camelrun agent key>/ws`.
"""

from __future__ import annotations

import asyncio
import json
import time
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Awaitable, Callable

import httpx

from .relay import TOOL_DESCRIPTION, TOOL_NAME, TOOL_PARAMETERS
from .tracing import redact

ANTHROPIC_HEADERS = {"anthropic-version": "2023-06-01", "anthropic-beta": "managed-agents-2026-04-01"}
TERMINAL_RUN_STATUSES = {"completed", "failed", "cancelled"}


class CamelRunApiError(RuntimeError):
    def __init__(self, method: str, path: str, status: int, body: str):
        self.method, self.path, self.status, self.body = method, path, status, redact(body[:2000])
        super().__init__(f"{method} {path} -> {status}: {self.body}")


class Api:
    """A thin JSON client. The key is sent as a header only; it is never logged."""

    def __init__(self, base_url: str, api_key: str, http: httpx.AsyncClient | None = None, timeout: float = 60.0):
        self.base_url = base_url.rstrip("/")
        self.auth_headers = {"Authorization": f"Bearer {api_key}"}
        self.http = http or httpx.AsyncClient(base_url=self.base_url, timeout=timeout)

    async def request(self, method: str, path: str, body: Any = None, *, headers: dict[str, str] | None = None,
                      ok404: bool = False) -> tuple[Any, httpx.Headers]:
        h = {**self.auth_headers, **(headers or {})}
        resp = await self.http.request(method, path, headers=h, json=body if body is not None else None)
        if ok404 and resp.status_code == 404:
            return None, resp.headers
        if resp.status_code >= 400:
            raise CamelRunApiError(method, path, resp.status_code, resp.text)
        if not resp.content:
            return None, resp.headers
        try:
            return resp.json(), resp.headers
        except ValueError:
            return resp.text, resp.headers

    async def json(self, method: str, path: str, body: Any = None, **kw) -> Any:
        return (await self.request(method, path, body, **kw))[0]

    def stream(self, path: str, *, headers: dict[str, str] | None = None):
        return self.http.stream("GET", path, headers={**self.auth_headers, "Accept": "text/event-stream", **(headers or {})},
                                timeout=httpx.Timeout(30.0, read=90.0))

    async def aclose(self) -> None:
        await self.http.aclose()


async def iter_sse(lines: AsyncIterator[str]) -> AsyncIterator[tuple[str | None, str]]:
    """Parse `event:`/`data:` frames from an SSE line stream."""
    event: str | None = None
    data: list[str] = []
    async for line in lines:
        if line == "":
            if data:
                yield event, "\n".join(data)
            event, data = None, []
            continue
        if line.startswith(":"):
            continue
        name, _, value = line.partition(":")
        value = value[1:] if value.startswith(" ") else value
        if name == "event":
            event = value
        elif name == "data":
            data.append(value)
    if data:
        yield event, "\n".join(data)


@dataclass
class PendingCall:
    call_id: str
    name: str
    args: Any
    turn_id: str | None = None


@dataclass
class Session:
    """What a shape created, enough to watch the run and clean up."""

    shape: str
    agent_key: str
    agent_id: str | None = None
    run_id: str | None = None
    created: dict[str, str] = field(default_factory=dict)  # resource kind -> id, for cleanup and the summary


class Shape:
    name = "base"

    def __init__(self, api: Api, model: str, spend_limit_usd: float, label: str, emit: Callable[..., None],
                 effort: str | None = None):
        self.api, self.model, self.spend_limit_usd, self.label, self.emit = api, model, spend_limit_usd, label, emit
        # Passed through unchanged to the surface's own field (native thinkingLevel, CMA model.effort, OpenAI
        # reasoning.effort); None keeps the surface's default. The surface validates the value.
        self.effort = effort

    async def create(self) -> Session:
        raise NotImplementedError

    async def start(self, session: Session, instruction: str) -> str:
        raise NotImplementedError

    async def serve_facade_tools(self, session: Session, handler: Callable[[PendingCall], Awaitable[tuple[Any, str | None]]],
                                 stop: asyncio.Event) -> None:
        raise NotImplementedError(f"shape {self.name} has no facade client-tool transport; use transport=ws")

    async def interrupt(self, session: Session) -> None:
        await self.api.request("POST", f"/v2/agents/{session.agent_key}/abort", {})

    async def cleanup(self, session: Session) -> list[str]:
        raise NotImplementedError

    async def agent_config(self, session: Session) -> Any:
        return await self.api.json("GET", f"/v2/agents/{session.agent_key}")


class NativeShape(Shape):
    name = "native"

    async def create(self) -> Session:
        key = f"tb-{self.label}"
        body = {
            "model": self.model,
            "builtins": [],
            "tools": [{"name": TOOL_NAME, "description": TOOL_DESCRIPTION, "parameters": TOOL_PARAMETERS}],
        }
        if self.effort:
            body["thinkingLevel"] = self.effort
        out = await self.api.json("PUT", f"/v2/agents/{key}", body, headers={"If-None-Match": "*"})
        return Session(shape=self.name, agent_key=key, agent_id=out.get("id"), created={"agent": key})

    async def start(self, session: Session, instruction: str) -> str:
        run = await self.api.json("POST", f"/v2/agents/{session.agent_key}/runs",
                                  {"prompt": instruction, "spendLimitUsd": self.spend_limit_usd, "whileRunning": "queue"})
        return run.get("runId") or run["id"]

    async def cleanup(self, session: Session) -> list[str]:
        await self.api.request("DELETE", f"/v2/agents/{session.agent_key}", ok404=True)
        return [f"v2 agent {session.agent_key}"]


class CmaShape(Shape):
    """Claude Managed Agents facade at `/anthropic/v1`."""

    name = "cma"
    base = "/anthropic/v1"

    async def _j(self, method: str, path: str, body: Any = None, **kw) -> tuple[Any, httpx.Headers]:
        return await self.api.request(method, self.base + path, body, headers=ANTHROPIC_HEADERS, **kw)

    async def create(self) -> Session:
        env, _ = await self._j("POST", "/environments", {"name": f"tb-{self.label}", "config": {"type": "cloud"}})
        created = {"environment": env["id"]}
        try:
            agent, _ = await self._j("POST", "/agents", {
                "name": f"tb-{self.label}",
                "model": {"id": self.model, "effort": self.effort} if self.effort else self.model,
                # No agent_toolset: the session agent gets no camelRun builtins, only this custom tool.
                "tools": [{"type": "custom", "name": TOOL_NAME, "description": TOOL_DESCRIPTION, "input_schema": TOOL_PARAMETERS}],
            })
            created["agent"] = agent["id"]
            cents = str(max(1, int(round(self.spend_limit_usd * 100))))
            sess, _ = await self._j("POST", "/sessions", {
                "agent": agent["id"], "environment_id": env["id"],
                "budget": {"max_list_cost": {"amount": cents, "currency": "USD"}},
            })
        except Exception:
            self._partial = created
            raise
        created["session"] = sess["id"]
        return Session(shape=self.name, agent_key=sess["camelrun_agent_key"], agent_id=sess.get("camelrun_agent_id"),
                       created=created)

    async def start(self, session: Session, instruction: str) -> str:
        _, headers = await self._j("POST", f"/sessions/{session.created['session']}/events", {
            "events": [{"type": "user.message", "content": [{"type": "text", "text": instruction}]}],
        })
        run_ids = (headers.get("x-camelrun-run-id") or "").split(",")
        if not run_ids or not run_ids[0]:
            raise RuntimeError("CMA facade did not return x-camelrun-run-id for the user.message")
        return run_ids[0]

    async def serve_facade_tools(self, session, handler, stop) -> None:
        """Follow the session's SSE stream; answer each `agent.custom_tool_use` with `user.custom_tool_result`.

        After a dropped stream, the event list is read once so a tool use sent while it was down is not lost.
        """
        sid = session.created["session"]
        answered: set[str] = set()
        inflight: set[asyncio.Task] = set()

        async def answer(ev: dict[str, Any]) -> None:
            call = PendingCall(call_id=ev["id"], name=ev.get("name", ""), args=ev.get("input") or {})
            result, error = await handler(call)
            content = result["content"] if isinstance(result, dict) and "content" in result else [{"type": "text", "text": error or ""}]
            payload = {"type": "user.custom_tool_result", "custom_tool_use_id": call.call_id, "content": content}
            if error is not None:
                payload["is_error"] = True
            await self._j("POST", f"/sessions/{sid}/events", {"events": [payload]})

        def take(ev: dict[str, Any]) -> None:
            if ev.get("type") == "agent.custom_tool_use" and ev.get("id") and ev["id"] not in answered:
                answered.add(ev["id"])
                t = asyncio.create_task(answer(ev))
                inflight.add(t)
                t.add_done_callback(inflight.discard)
            elif ev.get("type") == "user.custom_tool_result" and ev.get("custom_tool_use_id"):
                answered.add(ev["custom_tool_use_id"])

        async def catch_up() -> None:
            page = await self._j("GET", f"/sessions/{sid}/events?limit=1000")
            events = (page[0] or {}).get("data", [])
            results = {e.get("custom_tool_use_id") for e in events if e.get("type") == "user.custom_tool_result"}
            answered.update(r for r in results if r)
            for e in events:
                take(e)

        first = True
        while not stop.is_set():
            try:
                async with self.api.stream(f"{self.base}/sessions/{sid}/events/stream", headers=ANTHROPIC_HEADERS) as resp:
                    if resp.status_code >= 400:
                        raise CamelRunApiError("GET", "events/stream", resp.status_code, (await resp.aread()).decode(errors="replace"))
                    if not first:
                        await catch_up()
                    first = False
                    async for _event, data in iter_sse(resp.aiter_lines()):
                        if stop.is_set():
                            break
                        try:
                            ev = json.loads(data)
                        except ValueError:
                            continue
                        if isinstance(ev, dict):
                            take(ev)
                # The stream ended (the facade closes it after a while): open it again.
                if not stop.is_set():
                    await asyncio.sleep(0.5)
            except asyncio.CancelledError:
                raise
            except Exception as err:
                self.emit("facade_stream_error", shape=self.name, error=f"{type(err).__name__}: {err}")
                first = False
                await asyncio.sleep(1.0)
        for t in list(inflight):
            t.cancel()

    async def interrupt(self, session: Session) -> None:
        await self._j("POST", f"/sessions/{session.created['session']}/events", {"events": [{"type": "user.interrupt"}]})

    async def cleanup(self, session: Session | None) -> list[str]:
        created = session.created if session else getattr(self, "_partial", {})
        done: list[str] = []
        if "session" in created:
            sid = created["session"]
            for attempt in range(10):
                try:
                    await self._j("DELETE", f"/sessions/{sid}", ok404=True)
                    done.append(f"cma session {sid} (and its camelRun agent)")
                    break
                except CamelRunApiError as err:
                    # A session still running (or finishing an interrupt) refuses delete: interrupt and retry.
                    if err.status != 400 or attempt == 9:
                        raise
                    try:
                        await self._j("POST", f"/sessions/{sid}/events", {"events": [{"type": "user.interrupt"}]})
                    except CamelRunApiError:
                        pass
                    await asyncio.sleep(2.0)
        if "agent" in created:
            await self._j("POST", f"/agents/{created['agent']}/archive", {}, ok404=True)
            done.append(f"cma agent {created['agent']} (archived)")
        if "environment" in created:
            await self._j("DELETE", f"/environments/{created['environment']}", ok404=True)
            done.append(f"cma environment {created['environment']}")
        return done


class OpenAIShape(Shape):
    """OpenAI Agents facade at `/openai/v1`."""

    name = "openai"
    base = "/openai/v1"

    async def _j(self, method: str, path: str, body: Any = None, **kw) -> tuple[Any, httpx.Headers]:
        return await self.api.request(method, self.base + path, body, **kw)

    async def create(self) -> Session:
        body: dict[str, Any] = {
            "name": f"tb-{self.label}",
            "model": self.model,
            "tools": [{"type": "function", "name": TOOL_NAME, "description": TOOL_DESCRIPTION, "parameters": TOOL_PARAMETERS}],
        }
        if self.effort:
            body["reasoning"] = {"effort": self.effort}
        agent, _ = await self._j("POST", "/agents", body)
        created = {"agent": agent["id"]}
        try:
            # No input yet: the WebSocket must be registered before the first turn can call the tool.
            sess, _ = await self._j("POST", "/agents/sessions", {
                "agent_id": agent["id"],
                "environment": {"type": "none"},
                "spend_control": {"limit": self.spend_limit_usd},
            })
        except Exception:
            self._partial = created
            raise
        created["session"] = sess["id"]
        return Session(shape=self.name, agent_key=f"oai_{sess['id']}", created=created)

    async def start(self, session: Session, instruction: str) -> str:
        before = await self._run_ids(session)
        await self._j("POST", f"/agents/sessions/{session.created['session']}/events", {
            "events": [{"type": "agent.session.input.message", "input": instruction}],
        })
        # The events endpoint answers 202 with no body: the turn id (= camelRun run id) is the new run.
        for _ in range(30):
            new = [r for r in await self._run_ids(session) if r not in before]
            if new:
                return new[0]
            await asyncio.sleep(0.5)
        raise RuntimeError("OpenAI facade: the turn did not appear in the session's camelRun runs")

    async def _run_ids(self, session: Session) -> list[str]:
        state = await self.api.json("GET", f"/v2/agents/{session.agent_key}/runs")
        runs = state.get("runs", []) if isinstance(state, dict) else []
        return [r["id"] for r in runs if isinstance(r, dict) and r.get("id")]

    async def serve_facade_tools(self, session, handler, stop) -> None:
        """Poll the session for `required_actions` and answer each with `agent.session.input.tool_result`."""
        sid = session.created["session"]
        seen: set[str] = set()
        inflight: set[asyncio.Task] = set()

        async def answer(call: PendingCall) -> None:
            result, error = await handler(call)
            ev: dict[str, Any] = {"type": "agent.session.input.tool_result", "call_id": call.call_id, "success": error is None}
            if call.turn_id:
                ev["turn_id"] = call.turn_id
            if error is None:
                ev["output"] = "\n".join(p.get("text", "") for p in result.get("content", []) if isinstance(p, dict))
            else:
                ev["error"] = error
            await self._j("POST", f"/agents/sessions/{sid}/events", {"events": [ev]})

        while not stop.is_set():
            try:
                sess, _ = await self._j("GET", f"/agents/sessions/{sid}")
                for a in sess.get("required_actions") or []:
                    if a.get("type") != "function_call" or a.get("call_id") in seen:
                        continue
                    seen.add(a["call_id"])
                    raw = a.get("arguments")
                    try:
                        args = json.loads(raw) if isinstance(raw, str) else (raw or {})
                    except ValueError:
                        args = raw
                    t = asyncio.create_task(answer(PendingCall(a["call_id"], a.get("name", ""), args, a.get("turn_id"))))
                    inflight.add(t)
                    t.add_done_callback(inflight.discard)
            except asyncio.CancelledError:
                raise
            except Exception as err:
                self.emit("facade_poll_error", shape=self.name, error=f"{type(err).__name__}: {err}")
            try:
                await asyncio.wait_for(stop.wait(), 0.5)
            except asyncio.TimeoutError:
                pass
        for t in list(inflight):
            t.cancel()

    async def interrupt(self, session: Session) -> None:
        await self._j("POST", f"/agents/sessions/{session.created['session']}/events", {"events": [{"type": "agent.session.input.cancel"}]})

    async def cleanup(self, session: Session | None) -> list[str]:
        created = session.created if session else getattr(self, "_partial", {})
        done: list[str] = []
        if "session" in created:
            await self._j("DELETE", f"/agents/sessions/{created['session']}", ok404=True)
            done.append(f"openai session {created['session']} (and its camelRun agent)")
        if "agent" in created:
            await self._j("DELETE", f"/agents/{created['agent']}", ok404=True)
            done.append(f"openai agent {created['agent']}")
        return done


SHAPES: dict[str, type[Shape]] = {"native": NativeShape, "cma": CmaShape, "openai": OpenAIShape}


async def wait_for_run(api: Api, agent_key: str, run_id: str, *, poll_sec: float = 2.0,
                       on_change: Callable[[dict[str, Any]], None] | None = None,
                       clock: Callable[[], float] = time.monotonic) -> dict[str, Any]:
    """Poll `GET /v2/agents/:key/runs/:runId` until the run ends; report each status change."""
    last_status = None
    while True:
        run = await api.json("GET", f"/v2/agents/{agent_key}/runs/{run_id}")
        status = run.get("status")
        if status != last_status:
            last_status = status
            if on_change:
                on_change(run)
        if status in TERMINAL_RUN_STATUSES:
            return run
        await asyncio.sleep(poll_sec)
