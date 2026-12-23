"""camelRun's local-tool WebSocket protocol (`GET /v2/agents/:idOrKey/ws`), client side, in Python.

docs/guides/tools.md "Local tools over the WebSocket": the client sends `{"type":"register_tools","tools":[...]}`
and gets `{"type":"tools_registered"}`; each call arrives as `{"type":"tool_call","callId","name","args"}` and is
answered with `{"type":"tool_result","callId","result","error"}`. The same socket streams the agent's live events
(`{"type":"event","seq","runId","event"}`), which the trace records.

A call parks in camelRun for at most 5 minutes and fails at once if the socket closes, so this client reconnects
(and registers again) right away; a call in flight on a dropped socket is lost on camelRun's side and the model
sees `Tool WebSocket closed …`.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, Awaitable, Callable

# (name, args, call_id) -> (result, error). Exactly one of them is not None.
ToolHandler = Callable[[str, Any, str], Awaitable[tuple[Any, str | None]]]
EventSink = Callable[[dict[str, Any]], None]

REGISTER_TIMEOUT_SEC = 15.0
MAX_FRAME_BYTES = 16 * 1024 * 1024


def ws_url(base_url: str, agent_id_or_key: str) -> str:
    from urllib.parse import quote

    base = base_url.rstrip("/")
    if base.startswith("https://"):
        base = "wss://" + base[len("https://"):]
    elif base.startswith("http://"):
        base = "ws://" + base[len("http://"):]
    return f"{base}/v2/agents/{quote(agent_id_or_key, safe='')}/ws"


def _default_connect(url: str, headers: dict[str, str]):
    from websockets.asyncio.client import connect

    return connect(url, additional_headers=headers, max_size=MAX_FRAME_BYTES, ping_interval=20, ping_timeout=30,
                   open_timeout=20)


class WsToolClient:
    def __init__(
        self,
        url: str,
        headers: dict[str, str],
        tools: list[str],
        handler: ToolHandler,
        on_event: EventSink | None = None,
        on_status: Callable[[str, dict[str, Any]], None] | None = None,
        connect: Callable[[str, dict[str, str]], Any] = _default_connect,
        reconnect_delays: tuple[float, ...] = (0.0, 0.5, 1.0, 2.0, 5.0),
    ):
        self.url = url
        self._headers = headers
        self.tools = list(tools)
        self._handler = handler
        self._on_event = on_event or (lambda _e: None)
        self._on_status = on_status or (lambda _k, _f: None)
        self._connect = connect
        self._delays = reconnect_delays
        self._ws: Any = None
        self._loop_task: asyncio.Task | None = None
        self._call_tasks: set[asyncio.Task] = set()
        self._closing = False
        self._registered = asyncio.Event()
        self.connects = 0
        self.calls = 0

    async def start(self) -> None:
        """Connect and register; raise if camelRun does not acknowledge the registration."""
        await self._open()
        self._loop_task = asyncio.create_task(self._read_loop())
        try:
            await asyncio.wait_for(self._registered.wait(), REGISTER_TIMEOUT_SEC)
        except asyncio.TimeoutError:
            await self.close()
            raise RuntimeError(f"camelRun did not acknowledge register_tools within {REGISTER_TIMEOUT_SEC:.0f} s") from None

    async def _open(self) -> None:
        self._registered.clear()
        self._ws = await self._connect(self.url, self._headers)
        self.connects += 1
        await self._ws.send(json.dumps({"type": "register_tools", "tools": self.tools}))
        self._on_status("ws_connected", {"connects": self.connects, "tools": self.tools})

    async def _read_loop(self) -> None:
        attempt = 0
        while not self._closing:
            ws = self._ws
            try:
                async for raw in ws:
                    attempt = 0
                    self._dispatch(raw)
            except asyncio.CancelledError:
                raise
            except Exception as err:  # ConnectionClosed and friends
                if self._closing:
                    return
                self._on_status("ws_disconnected", {"error": f"{type(err).__name__}: {err}"})
            else:
                if self._closing:
                    return
                self._on_status("ws_disconnected", {"error": "closed by server"})
            # Reconnect until closed; registration is per socket.
            while not self._closing:
                delay = self._delays[min(attempt, len(self._delays) - 1)]
                attempt += 1
                if delay:
                    await asyncio.sleep(delay)
                try:
                    await self._open()
                    break
                except asyncio.CancelledError:
                    raise
                except Exception as err:
                    self._on_status("ws_reconnect_failed", {"attempt": attempt, "error": f"{type(err).__name__}: {err}"})

    def _dispatch(self, raw: Any) -> None:
        if isinstance(raw, (bytes, bytearray)):
            raw = raw.decode("utf-8", errors="replace")
        try:
            msg = json.loads(raw)
        except (TypeError, ValueError):
            return
        if not isinstance(msg, dict):
            return
        kind = msg.get("type")
        if kind in ("tools_registered", "registered", "ack", "ready"):
            self._registered.set()
            self._on_status("ws_tools_registered", {"tools": msg.get("tools", self.tools)})
        elif kind == "tool_call" and isinstance(msg.get("callId"), str) and isinstance(msg.get("name"), str):
            self._registered.set()
            task = asyncio.create_task(self._handle_call(msg))
            self._call_tasks.add(task)
            task.add_done_callback(self._call_tasks.discard)
        elif kind == "event" or isinstance(msg.get("seq"), int):
            self._on_event(msg)
        elif kind == "error":
            self._on_status("ws_error_frame", {"message": msg.get("message")})

    async def _handle_call(self, msg: dict[str, Any]) -> None:
        call_id, name = msg["callId"], msg["name"]
        args = msg.get("args")
        if isinstance(args, str):
            try:
                args = json.loads(args)
            except ValueError:
                pass
        self.calls += 1
        if name not in self.tools:
            result, error = None, f"Unknown attached tool: {name}"
        else:
            try:
                result, error = await self._handler(name, args if args is not None else {}, call_id)
            except Exception as err:
                result, error = None, f"{type(err).__name__}: {err}"
        frame = json.dumps({"type": "tool_result", "callId": call_id, "result": result, "error": error})
        try:
            await self._ws.send(frame)
        except Exception as err:
            self._on_status("ws_result_send_failed", {"callId": call_id, "error": f"{type(err).__name__}: {err}"})

    async def close(self) -> None:
        self._closing = True
        for task in list(self._call_tasks):
            task.cancel()
        if self._ws is not None:
            try:
                await self._ws.close()
            except Exception:
                pass
        if self._loop_task is not None:
            self._loop_task.cancel()
            try:
                await self._loop_task
            except (asyncio.CancelledError, Exception):
                pass
