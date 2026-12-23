from __future__ import annotations

from typing import Any

import httpx
import pytest

from camelai_run import AgentConfig, CamelRun, CamelRunError, RunStream, SandboxConfig, WebhookTestResult
from conftest import API_KEY, BASE_URL, FakeAPI, json_response, run_record, sse_frame, sse_response

AGENT = {"id": "agt_1", "key": "support", "agentToken": "agt_tok_x", "model": "openrouter/meta/muse-ember", "created": True}


def handle(api: FakeAPI, client: CamelRun) -> Any:
    api.add("PUT", "/v2/agents/support", json_response(AGENT))
    return client.agents.upsert("support")


def test_create_only_upsert(api: FakeAPI, client: CamelRun) -> None:
    api.add("PUT", "/v2/agents/support", json_response(AGENT))
    client.agents.upsert("support", instructions="first", create_only=True)
    client.agents.upsert("support", instructions="second")
    create, update = api.calls("PUT", "/v2/agents/support")
    assert create.headers["if-none-match"] == "*"
    assert "if-none-match" not in update.headers
    assert api.body(create) == {"instructions": "first"}
    assert api.body(update) == {"instructions": "second"}


def test_custom_sandbox_size(api: FakeAPI, client: CamelRun) -> None:
    sandbox: SandboxConfig = {"instanceType": {"vcpu": 8, "memoryMib": 24576, "diskMb": 40000}}
    config: AgentConfig = {"sandbox": sandbox}
    api.add("PUT", "/v2/agents/support", json_response({**AGENT, "sandbox": sandbox}))
    agent = client.agents.upsert("support", config)
    assert api.body(api.requests[-1]) == config
    assert agent.summary["sandbox"] == sandbox
    client.agents.upsert("support", sandbox={"instanceType": None})
    assert api.body(api.requests[-1]) == {"sandbox": {"instanceType": None}}


def test_upsert_clears_sandbox_only_when_explicit(api: FakeAPI, client: CamelRun) -> None:
    api.add("PUT", "/v2/agents/support", json_response(AGENT))
    client.agents.upsert("support", instructions="Keep the size.", repo_id=None)
    assert api.body(api.requests[-1]) == {"instructions": "Keep the size."}
    client.agents.upsert("support", {"sandbox": None}, repo_id=None)
    assert api.body(api.requests[-1]) == {"sandbox": None}
    client.agents.upsert("support", {"sandbox": {"instanceType": "standard-4"}}, sandbox=None)
    assert api.body(api.requests[-1]) == {"sandbox": None}


def test_missing_api_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CAMELRUN_API_KEY", raising=False)
    with pytest.raises(CamelRunError) as info:
        CamelRun()
    assert info.value.code == "missing_api_key"
    assert "CAMELRUN_API_KEY" in str(info.value)


def test_api_key_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CAMELRUN_API_KEY", "cr_live_env")
    with CamelRun() as c:
        assert c.api_key == "cr_live_env"
        assert c.base_url == "https://run.camelai.com"


def test_upsert_sends_config_and_auth(api: FakeAPI, client: CamelRun) -> None:
    api.add("PUT", "/v2/agents/support", json_response(AGENT))
    agent = client.agents.upsert(
        "support",
        {"model": "openrouter/meta/muse-ember", "builtins": ["files"]},
        instructions="Be concise.",
        spend_limit_usd=5,
        mcp_servers=[{"name": "docs", "url": "https://docs.test/mcp"}],
        repo_id=None,
    )
    (req,) = api.calls("PUT", "/v2/agents/support")
    assert req.headers["authorization"] == f"Bearer {API_KEY}"
    assert req.headers["user-agent"].startswith("camelai-run-python/")
    assert str(req.url).startswith(BASE_URL)
    assert api.body(req) == {
        "model": "openrouter/meta/muse-ember",
        "builtins": ["files"],
        "instructions": "Be concise.",
        "spendLimitUsd": 5,
        "mcpServers": [{"name": "docs", "url": "https://docs.test/mcp"}],
    }
    assert agent.id == "agt_1"
    assert agent.key == "support"
    assert agent.agent_token == "agt_tok_x"


def test_agent_key_is_path_quoted(api: FakeAPI, client: CamelRun) -> None:
    api.add("GET", "/v2/agents/a/b", json_response({"id": "agt_2", "key": "a/b"}))
    agent = client.agents.get("a/b")
    assert agent.id == "agt_2"
    assert api.requests[0].url.raw_path == b"/v2/agents/a%2Fb"


def test_agents_list_and_delete(api: FakeAPI, client: CamelRun) -> None:
    api.add("GET", "/v2/agents", json_response({"agents": [AGENT]}))
    api.add("DELETE", "/v2/agents/support", json_response({"deleted": True}))
    assert client.agents.list()[0]["key"] == "support"
    assert client.agents.delete("support") == {"deleted": True}


def test_agent_delete_waits_for_the_deletion(api: FakeAPI, client: CamelRun) -> None:
    accepted = {"agentId": "agt_1", "status": "deleting", "statusUrl": "/v2/agents/agt_1/deletion"}
    api.add("DELETE", "/v2/agents/support", json_response(accepted, status=202))
    api.add("GET", "/v2/agents/agt_1/deletion", json_response({**accepted, "status": "deleted"}))
    assert client.agents.delete("support", wait=True, timeout=5)["status"] == "deleted"
    assert client.agents.deletion("agt_1")["status"] == "deleted"


def test_run_polls_until_settled(api: FakeAPI, client: CamelRun) -> None:
    agent = handle(api, client)
    api.add("POST", "/v2/agents/agt_1/runs", json_response(run_record("run_1", "running")))
    api.add(
        "GET",
        "/v2/agents/agt_1/runs/run_1",
        json_response(run_record("run_1", "queued")),
        json_response(run_record("run_1", "running")),
        json_response(run_record("run_1", "completed", text="Hello!")),
    )
    run = agent.run("Hi", idempotency_key="k1", max_steps=3, output_schema={"type": "object"}, while_running="queue")
    assert run["status"] == "completed"
    assert run["text"] == "Hello!"
    (post,) = api.calls("POST", "/v2/agents/agt_1/runs")
    assert api.body(post) == {
        "prompt": "Hi",
        "wait": True,
        "idempotencyKey": "k1",
        "whileRunning": "queue",
        "outputSchema": {"type": "object"},
        "maxSteps": 3,
    }
    assert len(api.calls("GET", "/v2/agents/agt_1/runs/run_1")) == 3


def test_run_without_wait_does_not_poll(api: FakeAPI, client: CamelRun) -> None:
    agent = handle(api, client)
    api.add("POST", "/v2/agents/agt_1/runs", json_response(run_record("run_1", "queued")))
    run = agent.run("Hi", wait=False)
    assert run["status"] == "queued"
    assert api.body(api.calls("POST", "/v2/agents/agt_1/runs")[0])["wait"] is False
    assert api.calls("GET", "/v2/agents/agt_1/runs/run_1") == []


def test_submit_sends_browser_credentials(api: FakeAPI, client: CamelRun) -> None:
    agent = handle(api, client)
    api.add("POST", "/v2/agents/agt_1/runs", json_response(run_record("run_1", "queued")))
    creds = [{"origin": "https://app.test", "headers": {"X-Key": "k"}}]
    agent.submit("Log in", browser_credentials=creds)
    body = api.body(api.calls("POST", "/v2/agents/agt_1/runs")[0])
    assert body["browserCredentials"] == creds
    assert "browser_credentials" not in body


def test_run_failed_raises_with_run(api: FakeAPI, client: CamelRun) -> None:
    agent = handle(api, client)
    failed = run_record("run_1", "failed", error={"code": "model_error", "message": "upstream broke"})
    api.add("POST", "/v2/agents/agt_1/runs", json_response(failed))
    with pytest.raises(CamelRunError) as info:
        agent.run("Hi")
    assert info.value.code == "model_error"
    assert info.value.message == "upstream broke"
    assert info.value.run is not None and info.value.run["id"] == "run_1"
    assert agent.run("Hi", throw_on_error=False)["status"] == "failed"


def test_input_required_is_returned(api: FakeAPI, client: CamelRun) -> None:
    agent = handle(api, client)
    paused = run_record("run_1", "input_required", inputs=[{"id": "inp_1", "kind": "approval", "status": "pending"}])
    api.add("POST", "/v2/agents/agt_1/runs", json_response(paused))
    api.add("POST", "/v2/agents/agt_1/inputs/inp_1", json_response(run_record("run_1", "running")))
    run = agent.run("Delete it")
    assert run["status"] == "input_required"
    agent.answer_input(run["inputs"][0]["id"], approved=False, message="not today")
    (req,) = api.calls("POST", "/v2/agents/agt_1/inputs/inp_1")
    assert api.body(req) == {"approved": False, "message": "not today"}


def test_stream_parses_sse_filters_and_stops_at_terminal(api: FakeAPI, client: CamelRun) -> None:
    agent = handle(api, client)
    api.add("POST", "/v2/agents/agt_1/runs", json_response(run_record("run_1", "queued")))
    multi_line = (
        'id: 3\nevent: text_delta\ndata: {"seq": 3, "runId": "run_1", "type": "text_delta",\n'
        'data:  "data": {"delta": "lo"}, "createdAt": 3}\n\n'
    )
    body = (
        ": connected\n\n"
        + sse_frame(1, "run_1", "run_started", {})
        + ": heartbeat\n\n"
        + sse_frame(2, "run_1", "text_delta", {"delta": "Hel"})
        + sse_frame(2, "run_1", "text_delta", {"delta": "DUPLICATE"})
        + sse_frame(9, "run_other", "text_delta", {"delta": "other run"})
        + multi_line.replace("\n", "\r\n")
        + sse_frame(4, "run_1", "run_completed", {"status": "completed"})
        + sse_frame(5, "run_1", "text_delta", {"delta": "after terminal"})
    )
    api.add("GET", "/v2/agents/agt_1/events", sse_response(body))
    api.add("GET", "/v2/agents/agt_1/runs/run_1", json_response(run_record("run_1", "completed", text="Hello")))

    stream = agent.stream("Hi", max_steps=2)
    assert isinstance(stream, RunStream)
    with pytest.raises(CamelRunError) as info:
        _ = stream.result
    assert info.value.code == "stream_not_finished"
    events = list(stream)
    assert [(e["seq"], e["type"]) for e in events] == [
        (1, "run_started"),
        (2, "text_delta"),
        (3, "text_delta"),
        (4, "run_completed"),
    ]
    assert stream.text == "Hello"
    assert stream.run_id == "run_1"
    assert stream.result["text"] == "Hello"
    assert stream.final_run()["status"] == "completed"

    post = api.calls("POST", "/v2/agents/agt_1/runs")[0]
    assert api.body(post) == {"prompt": "Hi", "wait": False, "maxSteps": 2}
    (events_req,) = api.calls("GET", "/v2/agents/agt_1/events")
    assert events_req.headers["accept"] == "text/event-stream"
    assert dict(events_req.url.params) == {"after": "0", "runId": "run_1"}


def test_stream_replaces_preview_on_reset_and_completion(api: FakeAPI, client: CamelRun) -> None:
    agent = handle(api, client)
    api.add("POST", "/v2/agents/agt_1/runs", json_response(run_record("run_1", "queued")))
    body = (
        sse_frame(1, "run_1", "text_delta", {"delta": "draft"})
        + sse_frame(2, "run_1", "text_reset", {"text": "dr"})
        + sse_frame(3, "run_1", "text_reset", {"text": ""})
        + sse_frame(4, "run_1", "text_delta", {"delta": "new"})
    )
    api.add("GET", "/v2/agents/agt_1/events", sse_response(body))
    api.add("GET", "/v2/agents/agt_1/runs/run_1", json_response(run_record("run_1", "completed", text="new answer")))
    stream = agent.stream("Hi")
    assert [stream.text for _ in stream] == ["draft", "dr", "", "new"]
    assert stream.text == "new answer"


def test_stream_reconnects_after_drop(api: FakeAPI, client: CamelRun) -> None:
    agent = handle(api, client)
    api.add("POST", "/v2/agents/agt_1/runs", json_response(run_record("run_1", "queued")))
    api.add(
        "GET",
        "/v2/agents/agt_1/events",
        sse_response(sse_frame(1, "run_1", "text_delta", {"delta": "a"})),
        sse_response(sse_frame(1, "run_1", "text_delta", {"delta": "a"}) + sse_frame(2, "run_1", "run_failed", {"error": "x"})),
    )
    api.add(
        "GET",
        "/v2/agents/agt_1/runs/run_1",
        json_response(run_record("run_1", "running")),
        json_response(run_record("run_1", "failed", error="boom")),
    )
    stream = agent.stream("Hi", throw_on_error=True)
    seen = []
    with pytest.raises(CamelRunError) as info:
        for event in stream:
            seen.append(event["seq"])
    assert seen == [1, 2]
    assert info.value.message == "boom"
    reqs = api.calls("GET", "/v2/agents/agt_1/events")
    assert [r.url.params["after"] for r in reqs] == ["0", "1"]
    assert stream.result["status"] == "failed"


def test_stream_ends_when_run_settles_without_terminal_event(api: FakeAPI, client: CamelRun) -> None:
    agent = handle(api, client)
    api.add("POST", "/v2/agents/agt_1/runs", json_response(run_record("run_1", "queued")))
    api.add("GET", "/v2/agents/agt_1/events", sse_response(": heartbeat\n\n"))
    api.add("GET", "/v2/agents/agt_1/runs/run_1", json_response(run_record("run_1", "cancelled")))
    with agent.stream("Hi") as stream:
        assert list(stream) == []
    assert stream.result["status"] == "cancelled"


def test_stream_http_error(api: FakeAPI, client: CamelRun) -> None:
    agent = handle(api, client)
    api.add("POST", "/v2/agents/agt_1/runs", json_response(run_record("run_1", "queued")))
    api.add("GET", "/v2/agents/agt_1/events", json_response({"error": {"code": "forbidden", "message": "no"}}, 403))
    with pytest.raises(CamelRunError) as info:
        list(agent.stream("Hi"))
    assert (info.value.code, info.value.status) == ("forbidden", 403)


def test_events_json_page(api: FakeAPI, client: CamelRun) -> None:
    agent = handle(api, client)
    api.add(
        "GET",
        "/v2/agents/agt_1/events",
        json_response({"events": [{"seq": 7, "runId": "run_1", "type": "text_delta", "data": {"delta": "x"}}], "nextAfter": 7}),
    )
    page = agent.events_page(after=6, run_id="run_1")
    assert page["nextAfter"] == 7
    assert agent.events(after=6)[0]["data"] == {"delta": "x"}
    req = api.calls("GET", "/v2/agents/agt_1/events")[0]
    assert req.headers["accept"] == "application/json"
    assert dict(req.url.params) == {"after": "6", "runId": "run_1"}


def test_history(api: FakeAPI, client: CamelRun) -> None:
    agent = handle(api, client)
    messages = [
        {"seq": 1, "runId": "run_1", "role": "user", "content": "Hi", "tokensEst": 1, "createdAt": 1},
        {"seq": 2, "runId": "run_1", "role": "assistant", "content": "Hello", "tokensEst": 1, "createdAt": 2},
    ]
    api.add("GET", "/v2/agents/agt_1/history", json_response({"messages": messages, "compaction": None, "nextAfter": 2}))
    assert agent.history(after=0, limit=10) == messages
    assert dict(api.requests[-1].url.params) == {"after": "0", "limit": "10"}
    page = agent.history_page(before="latest", limit=1)
    assert page["nextAfter"] == 2
    assert dict(api.requests[-1].url.params) == {"before": "latest", "limit": "1"}
    with pytest.raises(CamelRunError):
        agent.history(after=1, before=5)


def test_abort_fork_delete(api: FakeAPI, client: CamelRun) -> None:
    agent = handle(api, client)
    api.add("POST", "/v2/agents/agt_1/abort", json_response({"aborted": True}))
    api.add("POST", "/v2/agents/agt_1/fork", json_response({"id": "agt_2", "key": "support-fork"}))
    api.add("DELETE", "/v2/agents/agt_1", json_response({"deleted": True}))
    assert agent.abort(keep_queued=True) == {"aborted": True}
    assert api.body(api.calls("POST", "/v2/agents/agt_1/abort")[0]) == {"keepQueued": True}
    fork = agent.fork(key="support-fork", at_seq=4)
    assert fork.id == "agt_2"
    assert api.body(api.calls("POST", "/v2/agents/agt_1/fork")[0]) == {"key": "support-fork", "atSeq": 4}
    assert agent.delete() == {"deleted": True}


def test_runs_create(api: FakeAPI, client: CamelRun) -> None:
    api.add("POST", "/v2/runs", json_response(run_record("run_s", "completed", output={"ok": True})))
    run = client.runs.create("Summarize", model="openrouter/x/y", output_schema={"type": "object"})
    assert run["output"] == {"ok": True}
    assert api.body(api.requests[0]) == {"input": "Summarize", "model": "openrouter/x/y", "outputSchema": {"type": "object"}}


def test_decisions(api: FakeAPI, client: CamelRun) -> None:
    result = {"choice": "billing", "confidence": 0.9, "scores": {"billing": 0.9, "spam": 0.1}, "costUsd": 0.0001}
    api.add("POST", "/v2/decisions", json_response(result))
    assert client.decisions.decide("Refund me", ("billing", "spam"), instructions="Route it")["choice"] == "billing"
    assert api.body(api.requests[0]) == {"input": "Refund me", "choices": ["billing", "spam"], "instructions": "Route it"}


def test_me_models_tokens_webhooks(api: FakeAPI, client: CamelRun) -> None:
    api.add("GET", "/v2/me", json_response({"tenantId": "t1", "name": "Acme", "balanceUsd": 3.5, "tier": "free", "busyAgents": {"active": 0, "limit": 5}}))
    api.add("GET", "/v2/models", json_response([{"id": "openrouter/a/b", "provider": "openrouter", "available": True}]))
    api.add("POST", "/v2/tokens", json_response({"id": "key_1", "token": "cr_live_new", "scopes": ["*"]}, 201))
    api.add("GET", "/v2/tokens", json_response({"tokens": [{"id": "key_1"}]}))
    api.add("DELETE", "/v2/tokens/key_1", json_response({"deleted": True}))
    api.add("POST", "/v2/webhooks", json_response({"id": "wh_1", "url": "https://hook.test", "events": ["run_completed"], "secret": "s"}, 201))
    api.add("GET", "/v2/webhooks", json_response({"webhooks": [{"id": "wh_1"}]}))
    api.add("DELETE", "/v2/webhooks/wh_1", json_response({"deleted": True}))

    assert client.me()["tenantId"] == "t1"
    assert client.models.list(provider="openrouter", include_unavailable=True)[0]["id"] == "openrouter/a/b"
    assert dict(api.requests[-1].url.params) == {"provider": "openrouter", "include": "unavailable"}
    client.models.list()
    assert dict(api.requests[-1].url.params) == {}
    assert client.tokens.create(name="ci", scopes=["agent:read"])["token"] == "cr_live_new"
    assert api.body(api.requests[-1]) == {"name": "ci", "scopes": ["agent:read"]}
    assert client.tokens.list() == [{"id": "key_1"}]
    assert client.tokens.delete("key_1") == {"deleted": True}
    assert client.webhooks.create("https://hook.test", events=["run_completed"])["id"] == "wh_1"
    assert api.body(api.requests[-1]) == {"url": "https://hook.test", "events": ["run_completed"]}
    assert client.webhooks.list() == [{"id": "wh_1"}]

    url = "https://hook.test/new"
    path = "/v2/webhooks/wh/1"
    paused = {"id": "wh/1", "enabled": False}
    edited = {**paused, "url": url, "events": ["run.completed"]}
    api.add("PATCH", path, json_response(paused), json_response(edited))
    assert client.webhooks.update("wh/1", enabled=False) == paused
    assert api.body(api.requests[-1]) == {"enabled": False}
    assert client.webhooks.update("wh/1", url=url, events=("run.completed",)) == edited
    assert api.body(api.requests[-1]) == {"url": url, "events": ["run.completed"]}
    assert api.requests[-1].url.raw_path == b"/v2/webhooks/wh%2F1"

    result: WebhookTestResult = {"delivery": {
        "at": 100, "eventId": "evt_test", "eventType": "webhook.test", "ok": True,
        "status": 200, "error": None, "attempt": 1, "durationMs": 2,
    }}
    api.add("POST", path + "/test", json_response(result))
    assert client.webhooks.test("wh/1") == result
    assert api.requests[-1].url.raw_path == b"/v2/webhooks/wh%2F1/test"
    assert api.requests[-1].content == b""
    assert client.webhooks.delete("wh_1") == {"deleted": True}


def test_error_mapping(api: FakeAPI, client: CamelRun) -> None:
    api.add("GET", "/v2/agents/nope", json_response({"error": {"code": "agent_not_found", "message": "No agent 'nope'"}}, 404))
    api.add("GET", "/v2/me", httpx.Response(502, text="Bad gateway"))
    api.add("GET", "/v2/agents", httpx.Response(200, text="<html>"))
    with pytest.raises(CamelRunError) as info:
        client.agents.get("nope")
    assert (info.value.code, info.value.status, info.value.message) == ("agent_not_found", 404, "No agent 'nope'")
    with pytest.raises(CamelRunError) as info:
        client.me()
    assert (info.value.code, info.value.status, info.value.message) == ("http_502", 502, "Bad gateway")
    with pytest.raises(CamelRunError) as info:
        client.agents.list()
    assert info.value.code == "invalid_response"


def test_transport_error_is_wrapped() -> None:
    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    http = httpx.Client(transport=httpx.MockTransport(boom))
    with CamelRun(api_key=API_KEY, base_url=BASE_URL, http_client=http) as c:
        with pytest.raises(CamelRunError) as info:
            c.me()
    assert info.value.code == "connection_error"
    assert isinstance(info.value.__cause__, httpx.ConnectError)
    assert not http.is_closed  # a caller's client is left open
    http.close()
