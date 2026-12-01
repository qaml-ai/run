from __future__ import annotations

import json
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple, Union

import httpx
import pytest

Responder = Union[httpx.Response, Callable[[httpx.Request], httpx.Response]]

API_KEY = "cr_live_tenant.key_secret"
BASE_URL = "https://run.test"


def json_response(body: Any, status: int = 200) -> httpx.Response:
    return httpx.Response(status, json=body)


def sse_response(text: str) -> httpx.Response:
    return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=text.encode("utf-8"))


def sse_frame(seq: int, run_id: Optional[str], type_: str, data: Any) -> str:
    payload = json.dumps({"seq": seq, "runId": run_id, "type": type_, "data": data, "createdAt": 1700000000000 + seq})
    return f"id: {seq}\nevent: {type_}\ndata: {payload}\n\n"


def run_record(run_id: str, status: str, **extra: Any) -> Dict[str, Any]:
    rec: Dict[str, Any] = {
        "id": run_id,
        "agentId": "agt_1",
        "status": status,
        "text": "",
        "output": None,
        "inputs": [],
        "toolCalls": [],
        "filesChanged": [],
        "usage": {"inputTokens": 0, "outputTokens": 0, "costUsd": 0, "vmMs": 0},
        "error": None,
    }
    rec.update(extra)
    return rec


class FakeAPI:
    """Routes (method, path) to queued responses; the last response for a route repeats."""

    def __init__(self) -> None:
        self.routes: Dict[Tuple[str, str], List[Responder]] = {}
        self.requests: List[httpx.Request] = []

    def add(self, method: str, path: str, *responses: Responder) -> "FakeAPI":
        self.routes.setdefault((method, path), []).extend(responses)
        return self

    def handler(self, request: httpx.Request) -> httpx.Response:
        request.read()
        self.requests.append(request)
        queue = self.routes.get((request.method, request.url.path))
        if not queue:
            return httpx.Response(404, json={"error": {"code": "no_route", "message": f"{request.method} {request.url.path}"}})
        responder = queue.pop(0) if len(queue) > 1 else queue[0]
        return responder(request) if callable(responder) else responder

    def calls(self, method: str, path: str) -> List[httpx.Request]:
        return [r for r in self.requests if r.method == method and r.url.path == path]

    def body(self, request: httpx.Request) -> Any:
        return json.loads(request.content)


@pytest.fixture
def api() -> FakeAPI:
    return FakeAPI()


@pytest.fixture
def client(api: FakeAPI) -> Iterator[Any]:
    from camelai_run import CamelRun

    http = httpx.Client(transport=httpx.MockTransport(api.handler))
    with CamelRun(api_key=API_KEY, base_url=BASE_URL, http_client=http) as c:
        yield c
    http.close()


@pytest.fixture
async def aclient(api: FakeAPI) -> Any:
    from camelai_run import AsyncCamelRun

    http = httpx.AsyncClient(transport=httpx.MockTransport(api.handler))
    async with AsyncCamelRun(api_key=API_KEY, base_url=BASE_URL, http_client=http) as c:
        yield c
    await http.aclose()
