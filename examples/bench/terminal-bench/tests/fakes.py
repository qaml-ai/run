"""Fakes for the tests: a task environment, a camelRun WebSocket and a scripted camelRun HTTP API."""

from __future__ import annotations

import asyncio
import json
import types
from typing import Any, Callable

import httpx


class FakeEnv:
    def __init__(self, behaviour: Callable[[str, str | None, int | None], Any] | None = None):
        self.calls: list[dict[str, Any]] = []
        self.behaviour = behaviour or (lambda cmd, cwd, t: types.SimpleNamespace(stdout=f"ran: {cmd}\n", stderr=None, return_code=0))

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
        self.calls.append({"command": command, "cwd": cwd, "timeout_sec": timeout_sec})
        out = self.behaviour(command, cwd, timeout_sec)
        if isinstance(out, BaseException):
            raise out
        if asyncio.iscoroutine(out):
            out = await out
        return out


class Closed(Exception):
    pass


class FakeSocket:
    """One WebSocket connection: frames the 'server' pushes are queued; frames the client sends are recorded."""

    def __init__(self, server: "FakeServer"):
        self.server = server
        self.incoming: asyncio.Queue = asyncio.Queue()
        self.sent: list[dict[str, Any]] = []
        self.closed = False

    async def send(self, frame: str) -> None:
        if self.closed:
            raise Closed("socket closed")
        msg = json.loads(frame)
        self.sent.append(msg)
        self.server.on_client_frame(self, msg)

    def push(self, msg: dict[str, Any] | None) -> None:
        self.incoming.put_nowait(msg)

    def drop(self) -> None:
        """The server closes the connection."""
        self.push(None)

    def __aiter__(self):
        return self

    async def __anext__(self):
        msg = await self.incoming.get()
        if msg is None:
            self.closed = True
            raise Closed("connection closed by server")
        return json.dumps(msg)

    async def close(self) -> None:
        self.closed = True
        self.incoming.put_nowait(None)


class FakeServer:
    """camelRun's side of /ws: acks register_tools and records tool results."""

    def __init__(self):
        self.sockets: list[FakeSocket] = []
        self.results: dict[str, dict[str, Any]] = {}
        self.result_event = asyncio.Event()
        self.urls: list[str] = []
        self.headers: list[dict[str, str]] = []
        self.on_register: Callable[[FakeSocket], None] | None = None

    async def connect(self, url: str, headers: dict[str, str]) -> FakeSocket:
        self.urls.append(url)
        self.headers.append(headers)
        s = FakeSocket(self)
        self.sockets.append(s)
        return s

    def on_client_frame(self, sock: FakeSocket, msg: dict[str, Any]) -> None:
        if msg.get("type") == "register_tools":
            sock.push({"type": "tools_registered", "tools": msg.get("tools")})
            if self.on_register:
                self.on_register(sock)
        elif msg.get("type") == "tool_result":
            self.results[msg["callId"]] = msg
            self.result_event.set()

    async def wait_results(self, n: int, timeout: float = 5.0) -> None:
        async def loop():
            while len(self.results) < n:
                self.result_event.clear()
                await self.result_event.wait()
        await asyncio.wait_for(loop(), timeout)


class Router:
    """A scripted camelRun API for httpx.MockTransport. Routes are (method, path-prefix) -> handler(request)."""

    def __init__(self):
        self.routes: list[tuple[str, str, Callable[[httpx.Request], httpx.Response]]] = []
        self.requests: list[httpx.Request] = []

    def add(self, method: str, prefix: str, handler: Callable[[httpx.Request], httpx.Response] | dict | list) -> None:
        if not callable(handler):
            body = handler
            handler = lambda _r, body=body: httpx.Response(200, json=body)
        self.routes.append((method, prefix, handler))

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.raw_path.decode()
        for method, prefix, handler in reversed(self.routes):
            if request.method == method and path.startswith(prefix):
                return handler(request)
        return httpx.Response(404, json={"error": f"no route {request.method} {path}"})

    def bodies(self, method: str, prefix: str) -> list[Any]:
        out = []
        for r in self.requests:
            if r.method == method and r.url.raw_path.decode().startswith(prefix):
                out.append(json.loads(r.content) if r.content else None)
        return out

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self)
