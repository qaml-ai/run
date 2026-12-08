"""Harbor external agent: camelRun drives the model, the task container runs one `shell` tool.

    harbor run -p <task> -e docker \\
      -a camelrun_harbor.agent:CamelRunAgent -m claude-haiku-5-5 --ak shape=cma

Options (`--ak key=value`): `shape` (native | cma | openai), `transport` (ws | facade), `spend_limit_usd`,
`keep_agents`, `camelrun_base_url`. The key is read from `CAMELRUN_API_KEY` in the environment, never from a flag.
"""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import time
import uuid
from pathlib import Path
from typing import Any, Literal

from pydantic import Field

from harbor.agents.base import BaseAgent
from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.options import AgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

from .history import atif_trajectory, model_turns, run_messages
from .relay import TOOL_NAME, ArgumentError, run_shell, tool_content
from .shapes import SHAPES, Api, PendingCall, Session, wait_for_run
from .tracing import TraceWriter
from .ws_tools import WsToolClient, ws_url

ADAPTER_VERSION = "0.1.0"
DEFAULT_BASE_URL = "https://run.camelai.com"
TRUNCATED_IN_TRACE = 4_000  # characters of each tool result kept in trace.jsonl (the full result went to the model)


def _adapter_commit() -> str | None:
    try:
        out = subprocess.run(["git", "rev-parse", "--short=12", "HEAD"], cwd=Path(__file__).parent,
                             capture_output=True, text=True, timeout=5)
        return out.stdout.strip() or None
    except Exception:
        return None


class CamelRunOptions(AgentOptions):
    shape: Literal["native", "cma", "openai"] = Field(default="native", description="How the camelRun agent is created and driven.")
    transport: Literal["ws", "facade"] = Field(
        default="ws",
        description="ws: the shell tool is a WebSocket local tool on the camelRun agent (all shapes). "
                    "facade: the facade's own client-tool protocol (cma, openai).",
    )
    spend_limit_usd: float = Field(default=2.0, description="camelRun spendLimitUsd for the trial's run (facade budget for cma/openai).")
    keep_agents: bool = Field(default=False, description="Leave the camelRun agent/session after the trial instead of deleting it.")
    camelrun_base_url: str = Field(default=DEFAULT_BASE_URL, description="camelRun origin (CAMELRUN_BASE_URL overrides the default).")
    poll_sec: float = Field(default=2.0, description="Run status poll interval.")
    input_wait_limit_sec: float = Field(default=120.0, description="ws transport: fail the trial if the run waits this long on a client input nobody serves.")


class CamelRunAgent(BaseAgent):
    options_model = CamelRunOptions
    # reasoning_effort: Harbor's --effort, passed to the surface's own effort field (see shapes.Shape).
    capabilities = AgentCapabilities(atif=True, reasoning_effort=True)
    # Test seams: an httpx transport for the API and a WebSocket connect function (None: the real ones).
    _http_transport: Any = None
    _ws_connect: Any = None

    @staticmethod
    def name() -> str:
        return "camelrun"

    def version(self) -> str | None:
        return ADAPTER_VERSION

    async def setup(self, environment: BaseEnvironment) -> None:
        # Nothing is installed in the task container: the tool runs through environment.exec.
        return None

    # -- helpers -----------------------------------------------------------------------------------------------

    def _opts(self) -> CamelRunOptions:
        opts = self.options if isinstance(self.options, CamelRunOptions) else CamelRunOptions()
        return opts

    def _model(self) -> str:
        model = (self.model_name or "").strip()
        if not model:
            raise ValueError("camelrun agent: pass the model with -m (e.g. claude-haiku-5-5, gpt-6-luna)")
        return model

    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        opts = self._opts()
        api_key = os.environ.get("CAMELRUN_API_KEY")
        if not api_key:
            raise RuntimeError("CAMELRUN_API_KEY is not set")
        if opts.shape == "native" and opts.transport == "facade":
            raise ValueError("transport=facade needs shape=cma or shape=openai")
        base_url = os.environ.get("CAMELRUN_BASE_URL") or opts.camelrun_base_url
        model = self._model()
        out_dir = Path(self.logs_dir) / "camelrun"
        trace = TraceWriter(out_dir)
        label = f"{(self.session_id or 'trial')[:40]}-{uuid.uuid4().hex[:8]}".replace("_", "-").lower()
        stats: dict[str, Any] = {"tool_calls": 0, "tool_errors": 0, "tool_timeouts": 0, "ws_connects": 0, "model_turns": 0}
        started = time.time()
        http = None
        if self._http_transport is not None:
            import httpx

            http = httpx.AsyncClient(base_url=base_url, transport=self._http_transport)
        api = Api(base_url, api_key, http=http)
        shape = SHAPES[opts.shape](api, model, opts.spend_limit_usd, label, trace.emit, effort=opts.reasoning_effort)
        session: Session | None = None
        run: dict[str, Any] | None = None
        cleanup_log: list[str] = []
        error: str | None = None
        ws: WsToolClient | None = None
        stop = asyncio.Event()
        facade_task: asyncio.Task | None = None

        trace.emit("trial_start", shape=opts.shape, transport=opts.transport, model=model, base_url=base_url,
                   spend_limit_usd=opts.spend_limit_usd, reasoning_effort=opts.reasoning_effort, adapter_version=ADAPTER_VERSION, instruction_chars=len(instruction))

        async def exec_tool(name: str, args: Any, call_id: str) -> tuple[Any, str | None]:
            stats["tool_calls"] += 1
            if name != TOOL_NAME:
                stats["tool_errors"] += 1
                trace.emit("tool_call", call_id=call_id, name=name, args=args, error="unknown tool")
                return None, f"Unknown tool: {name}"
            trace.emit("tool_call", call_id=call_id, name=name, args=args)
            try:
                call = await run_shell(environment, args)
            except ArgumentError as err:
                stats["tool_errors"] += 1
                trace.emit("tool_result", call_id=call_id, error=str(err))
                return None, str(err)
            if call.timed_out:
                stats["tool_timeouts"] += 1
            if call.error:
                stats["tool_errors"] += 1
            trace.emit("tool_result", call_id=call_id, exit_code=call.exit_code, timed_out=call.timed_out,
                       error=call.error, duration_ms=call.duration_ms, output_chars=call.output_chars,
                       truncated=call.truncated, text=call.text[:TRUNCATED_IN_TRACE])
            if call.error:
                return None, call.text
            return tool_content(call.text), None

        def on_ws_event(frame: dict[str, Any]) -> None:
            ev = frame.get("event") if isinstance(frame.get("event"), dict) else frame
            etype = ev.get("type") if isinstance(ev, dict) else None
            if etype in ("text_delta", "thinking_delta", "tool_call_delta"):
                return  # streaming partials: the whole message is recorded when it ends
            trace.emit("agent_event", seq=frame.get("seq"), run_id=frame.get("runId"), event=ev)

        try:
            session = await shape.create()
            trace.emit("session_created", agent_key=session.agent_key, agent_id=session.agent_id, created=session.created)
            try:
                c = await shape.agent_config(session)
                c = c if isinstance(c, dict) else {}
                session.agent_id = session.agent_id or c.get("id")
                stats["thinking_level"] = c.get("thinkingLevel")
                trace.emit("agent_config", agent_id=c.get("id"), model=c.get("model"), thinking_level=c.get("thinkingLevel"),
                           builtins=c.get("builtins"), builtin_tools=c.get("builtinTools"), mcp_servers=c.get("mcpServers"),
                           tools=[{"name": t.get("name"), "client": t.get("client", False)} for t in c.get("tools", []) if isinstance(t, dict)])
            except Exception as err:
                trace.emit("agent_config_unreadable", error=str(err))

            if opts.transport == "ws":
                ws = WsToolClient(
                    ws_url(base_url, session.agent_key), dict(api.auth_headers), [TOOL_NAME], exec_tool,
                    on_event=on_ws_event, on_status=lambda kind, f: trace.emit(kind, **f),
                    **({"connect": self._ws_connect} if self._ws_connect is not None else {}),
                )
                await ws.start()
            else:
                async def facade_handler(call: PendingCall) -> tuple[Any, str | None]:
                    return await exec_tool(call.name, call.args, call.call_id)
                facade_task = asyncio.create_task(shape.serve_facade_tools(session, facade_handler, stop))
                await asyncio.sleep(0.5)  # let the stream open before the turn starts

            session.run_id = await shape.start(session, instruction)
            trace.emit("run_started", run_id=session.run_id, agent_key=session.agent_key)

            input_since: list[float] = []

            def on_change(r: dict[str, Any]) -> None:
                trace.emit("run_status", run_id=r.get("id"), status=r.get("status"), usage=r.get("usage"),
                           error=r.get("error"), pending_inputs=[i.get("id") for i in r.get("inputs") or [] if i.get("status") == "pending"])
                input_since[:] = [time.monotonic()] if r.get("status") == "input_required" else []
                _fill_context(context, r)

            async def watch() -> dict[str, Any]:
                return await wait_for_run(api, session.agent_key, session.run_id, poll_sec=opts.poll_sec, on_change=on_change)

            watcher = asyncio.create_task(watch())
            while not watcher.done():
                await asyncio.wait({watcher}, timeout=1)
                if opts.transport == "ws" and input_since and time.monotonic() - input_since[0] > opts.input_wait_limit_sec:
                    trace.emit("error", error="run is waiting on a client input the WebSocket did not serve; interrupting")
                    await shape.interrupt(session)
                    input_since.clear()
                    error = "unserved_client_input"
            run = watcher.result()
        except asyncio.CancelledError:
            # Harbor's agent timeout cancels run(): stop the camelRun run so it stops spending.
            error = "cancelled (agent timeout)"
            trace.emit("cancelled", reason="harbor cancelled the agent (timeout)")
            raise
        except Exception as err:
            error = f"{type(err).__name__}: {err}"
            trace.emit("error", error=error)
            raise
        finally:
            stop.set()
            if facade_task is not None:
                facade_task.cancel()
                await asyncio.gather(facade_task, return_exceptions=True)
            if ws is not None:
                stats["ws_connects"] = ws.connects
                await ws.close()
            await self._finish(api, shape, session, run, opts, trace, stats, context, started, error, cleanup_log, model)

    async def _finish(self, api, shape, session, run, opts, trace, stats, context, started, error, cleanup_log, model) -> None:
        async def guarded(coro, what: str):
            try:
                return await asyncio.wait_for(coro, 60)
            except Exception as err:
                trace.emit("finish_step_failed", step=what, error=f"{type(err).__name__}: {err}")
                return None

        if session is not None and session.run_id:
            if run is None or run.get("status") not in ("completed", "failed", "cancelled"):
                await guarded(shape.interrupt(session), "interrupt")
                await asyncio.sleep(2)
            final = await guarded(api.json("GET", f"/v2/agents/{session.agent_key}/runs/{session.run_id}"), "read run")
            if isinstance(final, dict):
                run = final
                _fill_context(context, run)
            events = await guarded(_read_events(api, session.agent_key, session.run_id), "read events")
            if events is not None:
                trace.write_json("events.json", events)
            history = await guarded(_read_history(api, session.agent_key), "read history")
            if history is not None:
                msgs = run_messages(history, session.run_id)
                trace.write_json("history.json", msgs)
                turns = model_turns(msgs)
                stats["model_turns"] = len(turns)
                for i, turn in enumerate(turns, start=1):
                    trace.emit("model_turn", index=i, **turn)
                try:
                    from harbor.models.trajectories.trajectory import Trajectory

                    traj = atif_trajectory(msgs, session_id=self.session_id, agent_name=self.name(), agent_version=ADAPTER_VERSION,
                                           model=model, usage=(run or {}).get("usage"),
                                           extra={"shape": opts.shape, "transport": opts.transport, "camelrun_run_id": session.run_id})
                    Trajectory.model_validate(traj)
                    (Path(self.logs_dir) / "trajectory.json").write_text(json.dumps(traj, indent=2, ensure_ascii=False) + "\n")
                except Exception as err:
                    trace.emit("atif_failed", error=f"{type(err).__name__}: {err}")
        if session is not None or getattr(shape, "_partial", None):
            if opts.keep_agents:
                cleanup_log.append("kept (keep_agents=true)")
            else:
                done = await guarded(shape.cleanup(session), "cleanup")
                cleanup_log.extend(done or [])
            trace.emit("cleanup", deleted=cleanup_log)
        usage = (run or {}).get("usage") or {}
        summary = {
            "task": self.session_id,
            "model": model,
            "shape": opts.shape,
            "transport": opts.transport,
            "reward": None,  # Harbor's verifier runs after the agent; see result.json in the trial dir
            "wall_time_sec": round(time.time() - started, 1),
            "run_status": (run or {}).get("status"),
            "run_error": (run or {}).get("error"),
            "adapter_error": error,
            "model_turns": stats["model_turns"],
            "tool_calls": stats["tool_calls"],
            "tool_errors": stats["tool_errors"],
            "tool_timeouts": stats["tool_timeouts"],
            "camelrun_tool_calls": len((run or {}).get("toolCalls") or []),
            "input_tokens": usage.get("inputTokens"),
            "cached_tokens": usage.get("cacheReadTokens"),
            "cache_write_tokens": usage.get("cacheWriteTokens"),
            "output_tokens": usage.get("outputTokens"),
            "cost_usd": usage.get("costUsd"),
            "agent_ms": usage.get("agentMs"),
            "spend_limit_usd": opts.spend_limit_usd,
            "reasoning_effort": opts.reasoning_effort,
            "thinking_level": stats.get("thinking_level"),
            "camelrun_agent_key": session.agent_key if session else None,
            "camelrun_agent_id": session.agent_id if session else None,
            "camelrun_run_id": session.run_id if session else None,
            "facade_ids": session.created if session else getattr(shape, "_partial", None),
            "ws_connects": stats["ws_connects"],
            "cleanup": cleanup_log,
            "adapter_version": ADAPTER_VERSION,
            "adapter_commit": _adapter_commit(),
            "final_text": ((run or {}).get("text") or "")[:2000],
        }
        trace.emit("trial_end", **{k: summary[k] for k in ("run_status", "cost_usd", "tool_calls", "model_turns", "wall_time_sec")})
        trace.write_json("summary.json", summary)
        context.metadata = {**(context.metadata or {}), "camelrun": {k: summary[k] for k in (
            "shape", "transport", "camelrun_agent_key", "camelrun_run_id", "run_status", "tool_calls", "model_turns")}}
        trace.close()
        await api.aclose()


def _fill_context(context: AgentContext, run: dict[str, Any]) -> None:
    usage = run.get("usage") or {}
    if not usage:
        return
    if usage.get("inputTokens") is not None:
        context.n_input_tokens = int(usage["inputTokens"])  # camelRun's inputTokens already include cache reads/writes
    if usage.get("cacheReadTokens") is not None:
        context.n_cache_tokens = int(usage["cacheReadTokens"])
    if usage.get("outputTokens") is not None:
        context.n_output_tokens = int(usage["outputTokens"])
    if usage.get("costUsd") is not None:
        context.cost_usd = float(usage["costUsd"])


async def _read_events(api: Api, agent_key: str, run_id: str) -> list[dict[str, Any]]:
    """All of the run's stored events (`GET /v2/agents/:key/events?runId=`), page by page."""
    out: list[dict[str, Any]] = []
    after = 0
    for _ in range(200):
        page = await api.json("GET", f"/v2/agents/{agent_key}/events?after={after}&runId={run_id}")
        items = page.get("events", page.get("data", [])) if isinstance(page, dict) else (page or [])
        if not items:
            break
        out.extend(items)
        seqs = [e.get("seq") for e in items if isinstance(e, dict) and isinstance(e.get("seq"), int)]
        if not seqs or max(seqs) <= after:
            break
        after = max(seqs)
    return out


async def _read_history(api: Api, agent_key: str) -> list[dict[str, Any]]:
    """The agent's whole history (`GET /v2/agents/:key/history`), page by page. A trial's agent has one run."""
    out: list[dict[str, Any]] = []
    after = 0
    for _ in range(500):
        page = await api.json("GET", f"/v2/agents/{agent_key}/history?after={after}&limit=200")
        items = (page or {}).get("messages", []) if isinstance(page, dict) else []
        if not items:
            break
        seen = {m.get("seq") for m in out}
        out.extend(m for m in items if m.get("seq") not in seen)
        nxt = page.get("nextAfter")
        if not isinstance(nxt, int) or nxt <= after:
            break
        after = nxt
    return out
