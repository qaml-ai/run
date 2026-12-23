from __future__ import annotations

import httpx
import pytest

from camelai_run import AsyncAgentHandle, AsyncCamelRun, AsyncRunStream, CamelRunError, WebhookDelivery
from conftest import API_KEY, BASE_URL, FakeAPI, json_response, run_record, sse_frame, sse_response

AGENT = {"id": "agt_1", "key": "support", "created": True}


async def handle(api: FakeAPI, client: AsyncCamelRun) -> AsyncAgentHandle:
    api.add("PUT", "/v2/agents/support", json_response(AGENT))
    return await client.agents.upsert("support", model="openrouter/meta/muse-ember", idle_ttl_seconds=60)


async def test_create_only_upsert(api: FakeAPI, aclient: AsyncCamelRun) -> None:
    api.add("PUT", "/v2/agents/support", json_response(AGENT))
    await aclient.agents.upsert("support", instructions="first", create_only=True)
    await aclient.agents.upsert("support", instructions="second")
    create, update = api.calls("PUT", "/v2/agents/support")
    assert create.headers["if-none-match"] == "*"
    assert "if-none-match" not in update.headers
    assert api.body(create) == {"instructions": "first"}
    assert api.body(update) == {"instructions": "second"}


async def test_upsert_clears_sandbox_only_when_explicit(api: FakeAPI, aclient: AsyncCamelRun) -> None:
    api.add("PUT", "/v2/agents/support", json_response(AGENT))
    await aclient.agents.upsert("support", sandbox=None, repo_id=None)
    assert api.body(api.requests[-1]) == {"sandbox": None}


async def test_missing_api_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CAMELRUN_API_KEY", raising=False)
    with pytest.raises(CamelRunError) as info:
        AsyncCamelRun()
    assert info.value.code == "missing_api_key"


async def test_upsert_and_run_polling(api: FakeAPI, aclient: AsyncCamelRun) -> None:
    agent = await handle(api, aclient)
    assert api.body(api.requests[0]) == {"model": "openrouter/meta/muse-ember", "idleTtlSeconds": 60}
    assert api.requests[0].headers["authorization"] == f"Bearer {API_KEY}"
    api.add("POST", "/v2/agents/agt_1/runs", json_response(run_record("run_1", "queued")))
    api.add(
        "GET",
        "/v2/agents/agt_1/runs/run_1",
        json_response(run_record("run_1", "running")),
        json_response(run_record("run_1", "completed", text="done")),
    )
    run = await agent.run("Go", spend_limit_usd=0.25, actor="user_9", output_schema_retries=1)
    assert run["text"] == "done"
    assert api.body(api.calls("POST", "/v2/agents/agt_1/runs")[0]) == {
        "prompt": "Go",
        "wait": True,
        "outputSchemaRetries": 1,
        "spendLimitUsd": 0.25,
        "actor": "user_9",
    }
    assert len(api.calls("GET", "/v2/agents/agt_1/runs/run_1")) == 2


async def test_run_failed_raises(api: FakeAPI, aclient: AsyncCamelRun) -> None:
    agent = await handle(api, aclient)
    api.add("POST", "/v2/agents/agt_1/runs", json_response(run_record("run_1", "failed", error="nope")))
    with pytest.raises(CamelRunError) as info:
        await agent.run("Go")
    assert (info.value.code, info.value.message) == ("run_failed", "nope")
    assert (await agent.run("Go", throw_on_error=False))["status"] == "failed"


async def test_submit(api: FakeAPI, aclient: AsyncCamelRun) -> None:
    agent = await handle(api, aclient)
    api.add("POST", "/v2/agents/agt_1/runs", json_response(run_record("run_1", "queued")))
    assert (await agent.submit("Go", while_running="steer"))["status"] == "queued"
    assert api.body(api.requests[-1]) == {"prompt": "Go", "wait": False, "whileRunning": "steer"}


async def test_stream(api: FakeAPI, aclient: AsyncCamelRun) -> None:
    agent = await handle(api, aclient)
    api.add("POST", "/v2/agents/agt_1/runs", json_response(run_record("run_1", "queued")))
    body = (
        ": heartbeat\n\n"
        + sse_frame(1, "run_1", "text_delta", {"delta": "Hi "})
        + sse_frame(2, "run_x", "text_delta", {"delta": "other"})
        + 'id: 3\nevent: text_delta\ndata: {"seq": 3, "runId": "run_1",\ndata: "type": "text_delta", "data": {"delta": "there"}}\n\n'
        + sse_frame(4, "run_1", "input_required", {"inputId": "inp_1"})
        + sse_frame(5, "run_1", "text_delta", {"delta": "late"})
    )
    api.add("GET", "/v2/agents/agt_1/events", sse_response(body))
    api.add("GET", "/v2/agents/agt_1/runs/run_1", json_response(run_record("run_1", "input_required")))
    stream = agent.stream("Hi")
    assert isinstance(stream, AsyncRunStream)
    seqs = [event["seq"] async for event in stream]
    assert seqs == [1, 3, 4]
    assert stream.text == "Hi there"
    assert stream.result["status"] == "input_required"
    assert (await stream.final_run())["status"] == "input_required"
    req = api.calls("GET", "/v2/agents/agt_1/events")[0]
    assert req.headers["accept"] == "text/event-stream"
    assert dict(req.url.params) == {"after": "0", "runId": "run_1"}


async def test_stream_final_run_and_reconnect(api: FakeAPI, aclient: AsyncCamelRun) -> None:
    agent = await handle(api, aclient)
    api.add("POST", "/v2/agents/agt_1/runs", json_response(run_record("run_1", "queued")))
    api.add(
        "GET",
        "/v2/agents/agt_1/events",
        # The last frame has no trailing blank line: it is still delivered when the stream ends.
        sse_response(sse_frame(1, "run_1", "text_delta", {"delta": "a"}).rstrip("\n")),
        sse_response(sse_frame(2, "run_1", "run_completed", {})),
    )
    api.add(
        "GET",
        "/v2/agents/agt_1/runs/run_1",
        json_response(run_record("run_1", "running")),
        json_response(run_record("run_1", "completed", text="a")),
    )
    async with agent.stream("Hi") as stream:
        final = await stream.final_run()
    assert final["text"] == "a"
    assert stream.text == "a"
    assert [r.url.params["after"] for r in api.calls("GET", "/v2/agents/agt_1/events")] == ["0", "1"]


async def test_history_events(api: FakeAPI, aclient: AsyncCamelRun) -> None:
    agent = await handle(api, aclient)
    msgs = [{"seq": 1, "runId": "run_1", "role": "user", "content": "Hi", "tokensEst": 1, "createdAt": 1}]
    api.add("GET", "/v2/agents/agt_1/history", json_response({"messages": msgs, "compaction": None, "nextAfter": 1}))
    api.add("GET", "/v2/agents/agt_1/events", json_response({"events": [{"seq": 1, "type": "run_started"}], "nextAfter": 1}))
    assert await agent.history(limit=5) == msgs
    assert dict(api.requests[-1].url.params) == {"limit": "5"}
    assert (await agent.events())[0]["type"] == "run_started"


async def test_runs_decisions_webhooks(api: FakeAPI, aclient: AsyncCamelRun) -> None:
    api.add("POST", "/v2/runs", json_response(run_record("run_s", "completed", text="ok")))
    api.add("POST", "/v2/decisions", json_response({"choice": "spam", "confidence": 1.0, "scores": {"spam": 1.0}, "costUsd": 0}))
    api.add("GET", "/v2/webhooks", json_response({"webhooks": []}))
    assert (await aclient.runs.create("x", instructions="be brief", max_steps=1))["text"] == "ok"
    assert api.body(api.requests[-1]) == {"input": "x", "instructions": "be brief", "maxSteps": 1}
    assert (await aclient.decisions.decide("buy now", ["ham", "spam"], model="cloudflare/clef"))["choice"] == "spam"
    assert api.body(api.requests[-1]) == {"input": "buy now", "choices": ["ham", "spam"], "model": "cloudflare/clef"}
    assert await aclient.webhooks.list() == []

    url = "https://hook.test/new"
    path = "/v2/webhooks/wh/1"
    paused = {"id": "wh/1", "enabled": False}
    edited = {**paused, "url": url, "events": ["run.completed"]}
    api.add("PATCH", path, json_response(paused), json_response(edited))
    assert await aclient.webhooks.update("wh/1", enabled=False) == paused
    assert api.body(api.requests[-1]) == {"enabled": False}
    assert await aclient.webhooks.update("wh/1", url=url, events=("run.completed",)) == edited
    assert api.body(api.requests[-1]) == {"url": url, "events": ["run.completed"]}
    assert api.requests[-1].url.raw_path == b"/v2/webhooks/wh%2F1"

    delivery: WebhookDelivery = {
        "at": 100, "eventId": "evt_test", "eventType": "webhook.test", "ok": False,
        "status": 500, "error": "http_500", "attempt": 1, "durationMs": 2,
    }
    result = {"delivery": delivery}
    api.add("POST", path + "/test", json_response(result))
    assert await aclient.webhooks.test("wh/1") == result
    assert api.requests[-1].url.raw_path == b"/v2/webhooks/wh%2F1/test"
    assert api.requests[-1].content == b""


async def test_error_mapping(api: FakeAPI, aclient: AsyncCamelRun) -> None:
    api.add("GET", "/v2/me", json_response({"error": {"code": "unauthorized", "message": "Bad key"}}, 401))
    with pytest.raises(CamelRunError) as info:
        await aclient.me()
    assert (info.value.code, info.value.status, info.value.message) == ("unauthorized", 401, "Bad key")


async def test_stream_http_error(api: FakeAPI, aclient: AsyncCamelRun) -> None:
    agent = await handle(api, aclient)
    api.add("POST", "/v2/agents/agt_1/runs", json_response(run_record("run_1", "queued")))
    api.add("GET", "/v2/agents/agt_1/events", json_response({"error": {"code": "agent_busy", "message": "busy"}}, 429))
    with pytest.raises(CamelRunError) as info:
        async for _ in agent.stream("Hi"):
            pass
    assert (info.value.code, info.value.status) == ("agent_busy", 429)


async def test_timeout_is_wrapped() -> None:
    def slow(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=request)

    async with httpx.AsyncClient(transport=httpx.MockTransport(slow)) as http:
        async with AsyncCamelRun(api_key=API_KEY, base_url=BASE_URL, http_client=http) as c:
            with pytest.raises(CamelRunError) as info:
                await c.me()
    assert info.value.code == "timeout"
