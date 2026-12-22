import uuid

import httpx
import pytest

from camelai_run import AsyncCamelRun, CamelRun, CamelRunError, v3
from conftest import API_KEY, BASE_URL, FakeAPI, json_response, run_record, sse_frame, sse_response

TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
ENDPOINT = "https://collector.example.com"


def mock_runs(api: FakeAPI) -> None:
    api.add("PUT", "/v2/agents/help", json_response({"id": "agt_1", "key": "help"}))
    api.add("POST", "/v2/agents/agt_1/runs", json_response(run_record("run_1", "running")))
    api.add("POST", "/v2/agents/agt_1/inputs/inp_1", json_response(run_record("run_2", "running")))
    api.add("GET", "/v2/agents/agt_1/runs/run_1", json_response(run_record("run_1", "completed")))
    api.add("GET", "/v2/agents/agt_1/events", sse_response(sse_frame(1, "run_1", "run_completed", {})))


def check_headers(api: FakeAPI) -> None:
    assert api.requests[0].headers["if-none-match"] == "*"
    assert [api.body(r).get("prompt") for r in api.requests if r.headers.get("traceparent") == TRACEPARENT] == [
        "initial", "wait", "queue", "stream", None,
    ]
    assert api.body(api.requests[-1]) == {"answer": "done"}
    assert all("traceparent" not in api.body(r) for r in api.requests if r.content)
    assert all("traceparent" not in r.headers for r in api.requests if r.method == "GET")


def test_traceparent(api: FakeAPI, client: CamelRun) -> None:
    mock_runs(api)
    agent = client.agents.upsert("help", prompt="initial", create_only=True, traceparent=TRACEPARENT)
    agent.run("wait", traceparent=TRACEPARENT)
    agent.submit("queue", traceparent=TRACEPARENT)
    agent.stream("stream", traceparent=TRACEPARENT).final_run()
    agent.answer_input("inp_1", answer="done", traceparent=TRACEPARENT)
    check_headers(api)
    agent.submit("ignore", traceparent=TRACEPARENT[:-1] + "\n")
    assert "traceparent" not in api.requests[-1].headers


async def test_async_traceparent(api: FakeAPI, aclient: AsyncCamelRun) -> None:
    mock_runs(api)
    agent = await aclient.agents.upsert("help", prompt="initial", create_only=True, traceparent=TRACEPARENT)
    await agent.run("wait", traceparent=TRACEPARENT)
    await agent.submit("queue", traceparent=TRACEPARENT)
    await agent.stream("stream", traceparent=TRACEPARENT).final_run()
    await agent.answer_input("inp_1", answer="done", traceparent=TRACEPARENT)
    check_headers(api)


def test_v3_traceparent(api: FakeAPI) -> None:
    for suffix in ("", "/s/messages", "/s/runs", "/s/inputs/inp_1"):
        api.add("POST", "/v3/sessions" + suffix, json_response({}))
    with httpx.Client(transport=httpx.MockTransport(api.handler)) as http:
        client = v3.CamelRun(API_KEY, BASE_URL, http_client=http)
        client.create_session(prompt="hi", idempotency_key="retry", traceparent=TRACEPARENT)
        client.send_message("s", "hi", traceparent=TRACEPARENT)
        client.start_run("s", "hi", traceparent=TRACEPARENT)
        client.answer_input("s", "inp_1", answer="done", traceparent=TRACEPARENT)
    assert api.requests[0].headers["idempotency-key"] == "retry"
    for req in api.requests:
        assert req.headers["traceparent"] == TRACEPARENT
        assert api.body(req) == ({"answer": "done"} if req.url.path.endswith("/inputs/inp_1") else {"prompt": "hi"})


def mock_otel(api: FakeAPI) -> None:
    view = {
        "agentId": None, "endpoint": ENDPOINT, "headers": {}, "configured": True,
        "status": {"pending": 0, "failed": 0, "dropped": 0, "lastError": None, "lastSuccessAt": None},
    }
    for method in ("PUT", "GET", "DELETE"):
        api.add(method, "/v2/otel", json_response({**view, "configured": method != "DELETE"}))
    api.add("POST", "/v2/otel/test", json_response({**view, "test": {"ok": True}}))


def test_otel_account(api: FakeAPI, client: CamelRun) -> None:
    mock_otel(api)
    assert client.otel.set(ENDPOINT)["configured"]
    assert client.otel.get()["configured"]
    assert client.otel.test()["test"]["ok"]
    assert not client.otel.delete()["configured"]
    assert api.body(api.requests[0]) == {"endpoint": ENDPOINT}
    assert all(not r.url.params for r in api.requests)


async def test_otel_override(api: FakeAPI, aclient: AsyncCamelRun) -> None:
    mock_otel(api)
    await aclient.otel.set(ENDPOINT, headers={"X-Collector": ""}, agent_id="agt_1")
    assert (await aclient.otel.get("agt_1"))["configured"]
    assert (await aclient.otel.test("agt_1"))["test"]["ok"]
    assert not (await aclient.otel.delete("agt_1"))["configured"]
    assert list(api.body(api.requests[0])["headers"]) == ["X-Collector"]
    assert all(dict(r.url.params) == {"agentId": "agt_1"} and "X-Collector" not in r.headers for r in api.requests)


def test_otel_proxy_errors_are_safe(api: FakeAPI, client: CamelRun) -> None:
    marker = str(uuid.uuid4())
    api.add("PUT", "/v2/otel", json_response({"error": {"code": marker, "message": marker}}, 400))
    with pytest.raises(CamelRunError) as caught:
        client.otel.set(ENDPOINT, headers={"Authorization": marker})
    safe = marker not in repr(caught.value)
    assert safe
    assert caught.value.status == 400
    assert caught.value.code == "http_400"


async def test_async_otel_proxy_errors_are_safe(api: FakeAPI, aclient: AsyncCamelRun) -> None:
    marker = str(uuid.uuid4())
    api.add("GET", "/v2/otel", json_response({"error": {"code": "forbidden", "message": marker}}, 403))
    with pytest.raises(CamelRunError) as caught:
        await aclient.otel.get()
    safe = marker not in repr(caught.value)
    assert safe
    assert caught.value.code == "forbidden"
    api.add("POST", "/v2/otel/test", json_response({
        "agentId": None, "endpoint": ENDPOINT, "headers": {"Authorization": marker}, "configured": True,
        "status": {"pending": 0, "failed": 1, "dropped": 0, "lastError": marker, "lastSuccessAt": None},
        "sealed_headers": marker, "test": {"ok": False, "error": marker},
    }))
    view = await aclient.otel.test()
    safe = marker not in repr(view)
    assert safe
    assert view["headers"] == {"Authorization": "***"}
    assert view["test"]["error"] == "export failed"
