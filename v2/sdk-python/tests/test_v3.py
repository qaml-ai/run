import json
import re
from pathlib import Path
from typing import get_args

import httpx
import pytest

from camelai_run import ApprovalPrompt, SandboxConfig
from camelai_run.v3 import AsyncCamelRun, CamelRun, CamelRunError, SessionState
from conftest import API_KEY, BASE_URL, json_response


def test_openapi_routes(api):
    assert "queued" in get_args(SessionState)
    spec = Path(__file__).with_name("v3-openapi.json")
    if not spec.exists():
        spec = Path(__file__).resolve().parents[3] / "docs/v3/openapi.json"
    with httpx.Client(transport=httpx.MockTransport(api.handler)) as http:
        client = CamelRun(API_KEY, BASE_URL, http_client=http)
        for path, methods in json.loads(spec.read_text())["paths"].items():
            params = re.findall(r"{(\w+)}", path)
            target = path.format(**{key: key for key in params})
            for method, operation in methods.items():
                name = operation["operationId"]
                api.add(method.upper(), target, json_response({"operation": name}))
                schema = operation.get("requestBody", {}).get("content", {}).get("application/json", {}).get("schema", {})
                fields = {key: "test" for key in schema.get("required", [])}
                assert getattr(client, name)(*params, **fields) == {"operation": name}
                assert api.requests[-1].headers["authorization"] == f"Bearer {API_KEY}"


def test_update_session_config(api):
    api.add("PATCH", "/v3/sessions/help/config", json_response({"key": "help"}))
    with httpx.Client(transport=httpx.MockTransport(api.handler)) as http:
        client = CamelRun(API_KEY, BASE_URL, http_client=http)
        client.update_session_config("help", instructions="Brief", mcp_servers=[], tools=[], builtin_tools=None)
        assert api.body(api.requests[-1]) == {"instructions": "Brief", "mcpServers": [], "tools": [], "builtinTools": None}
        sandbox: SandboxConfig = {"instanceType": {"vcpu": 8, "memoryMib": 24576, "diskMb": 40000}}
        client.update_session_config("help", sandbox=sandbox)
        assert api.body(api.requests[-1]) == {"sandbox": sandbox}
        client.update_session_config("help", sandbox=None)
        assert api.body(api.requests[-1]) == {"sandbox": None}


async def test_custom_sandbox_size(api):
    sandbox: SandboxConfig = {"instanceType": {"vcpu": 0.0625, "memoryMib": 256, "diskMb": 2000}}
    api.add("PATCH", "/v3/agents/help", json_response({"config": {"sandbox": sandbox}}))
    api.add("POST", "/v3/sessions", json_response({"sandbox": sandbox}))
    async with httpx.AsyncClient(transport=httpx.MockTransport(api.handler)) as http:
        client = AsyncCamelRun(API_KEY, BASE_URL, http_client=http)
        agent = await client.update_agent("help", sandbox=sandbox)
        assert api.body(api.requests[-1]) == {"sandbox": sandbox}
        session = await client.create_session(agent="help", sandbox=agent["config"]["sandbox"])
        assert api.body(api.requests[-1]) == {"agent": "help", "sandbox": sandbox}
        assert session["sandbox"] == sandbox


def test_agent_secret_source(api):
    with httpx.Client(transport=httpx.MockTransport(api.handler)) as http:
        client = CamelRun(API_KEY, BASE_URL, http_client=http)
        for method, write in [("POST", client.create_agent), ("PUT", client.replace_agent), ("PATCH", client.update_agent)]:
            path = "/v3/agents" if method == "POST" else "/v3/agents/copy"
            api.add(method, path, json_response({}))
            write("copy", secrets_from="original")
            request = api.requests[-1]
            assert request.url.params["secretsFrom"] == "original"
            assert "secretsFrom" not in api.body(request)


def test_approval_person(api):
    prompt: ApprovalPrompt = {"summary": "Refund $240", "person": {"id": "42", "name": "Clara Moss"}}
    approval = {"kind": "approval", "prompt": prompt}
    api.add("GET", "/v3/sessions/review/inputs", json_response({"runs": [{"inputs": [approval]}]}))
    with httpx.Client(transport=httpx.MockTransport(api.handler)) as http:
        client = CamelRun(API_KEY, BASE_URL, http_client=http)
        assert client.list_inputs("review")["runs"][0]["inputs"][0]["prompt"] == prompt


def test_upload_files(api):
    files = [{"name": "a", "base64": "AA==", "contentType": "application/octet-stream"}]
    refs = [{"path": "uploads/id/a", "commit": "a" * 64, "contentType": "application/octet-stream"}]
    api.add("POST", "/v3/sessions/ticket/files", json_response({"files": refs}))
    api.add("POST", "/v3/sessions/ticket/messages", json_response({"id": "run"}))
    with httpx.Client(transport=httpx.MockTransport(api.handler)) as http:
        client = CamelRun(API_KEY, BASE_URL, http_client=http)
        uploaded = client.upload_files("ticket", files)
        assert api.body(api.requests[-1]) == {"files": files}
        client.send_message("ticket", "Read", **uploaded)
        assert api.body(api.requests[-1]) == {"prompt": "Read", "files": refs}

def test_workflow_cursor_and_failed_start(api):
    record = {"workflowId": "wf_1", "taskId": "workflow:work:wf_1", "status": "failed",
              "error": {"message": "agent definition", "code": "script_failed"}}
    api.add("POST", "/v3/workflows", json_response(record, 422))
    api.add("GET", "/v3/sessions/work/workflows", json_response({"workflows": []}))
    with httpx.Client(transport=httpx.MockTransport(api.handler)) as http:
        client = CamelRun(API_KEY, BASE_URL, http_client=http)
        with pytest.raises(CamelRunError) as caught:
            client.start_workflow_entry("throw Error()")
        assert caught.value.status == 422
        assert caught.value.workflow == record
        client.list_workflows("work", cursor="wf_1")
        assert api.requests[-1].url.params["cursor"] == "wf_1"


def test_aws_role_credential(api):
    api.add("PUT", "/v3/credentials/monitor", json_response({"key": "monitor"}, 201))
    arn = "arn:aws:iam::123456789012:role/Monitor"
    hosts = ["cloudtrail.us-east-1.amazonaws.com"]
    with httpx.Client(transport=httpx.MockTransport(api.handler)) as http:
        client = CamelRun(API_KEY, BASE_URL, http_client=http)
        client.put_credential("monitor", aws_role_arn=arn, env_name="AWS_ACCESS_KEY_ID", allowed_hosts=hosts)
        assert api.body(api.requests[-1]) == {"awsRoleArn": arn, "envName": "AWS_ACCESS_KEY_ID", "allowedHosts": hosts}


def test_model_id(api):
    api.add("GET", "/v3/models/mock/default", json_response({"id": "mock/default"}))
    with httpx.Client(transport=httpx.MockTransport(api.handler)) as http:
        client = CamelRun(API_KEY, BASE_URL, http_client=http)
        assert client.get_model("mock/default")["id"] == "mock/default"
        assert api.requests[-1].url.raw_path == b"/v3/models/mock%2Fdefault"
        with pytest.raises(CamelRunError):
            client.get_model("mock/../default")


def test_sessions_and_runs(api):
    api.add("POST", "/v3/agents", json_response({"id": "agent_123"}))
    api.add("POST", "/v3/sessions", json_response({"id": "agt_a", "agent": "support", "agentId": "agent_123", "agentName": "Support", "state": "idle"}), json_response({"id": "agt_b"}))
    api.add("GET", "/v3/sessions", json_response({"sessions": [], "nextCursor": "more"}))
    api.add("POST", "/v3/sessions/reset-models", json_response({"wouldSwitch": 1}))
    api.add("POST", "/v3/sessions/agt_a/runs", json_response({"id": "run_1", "sessionId": "agt_a"}, 202))
    api.add("GET", "/v3/runs/run_1/calls", json_response({"calls": [{"kind": "model"}]}))
    with httpx.Client(transport=httpx.MockTransport(api.handler)) as http:
        with CamelRun(API_KEY, BASE_URL, http_client=http) as client:
            agent = client.create_agent(slug="support", spend_limit_usd=5)
            assert api.body(api.requests[-1]) == {"slug": "support", "spendLimitUsd": 5}
            session = client.create_session(agent=agent["id"], key="ticket")
            assert session["state"] == "idle"
            assert (session["agent"], session["agentId"], session["agentName"]) == ("support", agent["id"], "Support")
            assert api.body(api.requests[-1]) == {"agent": "agent_123", "key": "ticket"}
            client.create_session(instructions="Be brief", idempotency_key="inline")
            assert api.body(api.requests[-1]) == {"instructions": "Be brief"}
            assert api.requests[-1].headers["idempotency-key"] == "inline"
            assert client.list_sessions(state="waiting", include_system=True)["nextCursor"] == "more"
            assert dict(api.requests[-1].url.params) == {"includeSystem": "true", "state": "waiting"}
            assert client.reset_session_models(model_differs=True, dry_run=True)["wouldSwitch"] == 1
            assert api.body(api.requests[-1]) == {"modelDiffers": True, "dryRun": True}
            run = client.start_run(session["id"], "Hi", wait=False, idempotency_key="retry")
            assert api.body(api.requests[-1]) == {"prompt": "Hi", "wait": False, "idempotencyKey": "retry"}
            assert client.list_calls(run["id"], response_offset=3)["calls"][0]["kind"] == "model"
            assert api.requests[-1].url.params["responseOffset"] == "3"
        assert not http.is_closed


async def test_slot_history(api):
    page = {"buckets": [], "scope": {"groupBy": "agent"}, "coverage": {"truncated": True}, "nextCursor": None}
    api.add("GET", "/v3/slots/history", json_response(page))
    async with httpx.AsyncClient(transport=httpx.MockTransport(api.handler)) as http:
        async with AsyncCamelRun(API_KEY, BASE_URL, http_client=http) as client:
            for selector in ({"agent": "help"}, {"cursor": "agent_" + "a" * 32}):
                assert await client.get_slot_history(
                    since=0, until="1970-01-01T02:00:00Z", bucket_ms=3_600_000, group_by="agent", **selector,
                ) == page
                assert dict(api.requests[-1].url.params) == {
                    "since": "0", "until": "1970-01-01T02:00:00Z", "bucketMs": "3600000", "groupBy": "agent", **selector,
                }


async def test_async_console_reads_and_webhooks(api):
    page = {"events": [], "scope": {}, "coverage": {}, "nextCursor": None}
    api.add("GET", "/v3/events", json_response(page))
    api.add("POST", "/v3/analytics/sql", json_response({"rows": []}))
    api.add("POST", "/v3/webhooks", json_response({"id": "hook", "schemaVersion": "v3"}))
    api.add("PATCH", "/v3/webhooks/hook", json_response({"id": "hook"}))
    async with httpx.AsyncClient(transport=httpx.MockTransport(api.handler)) as http:
        async with AsyncCamelRun(API_KEY, BASE_URL, http_client=http) as client:
            assert await client.list_customer_events(person_id="one", cursor=None) == page
            assert dict(api.requests[-1].url.params) == {"personId": "one"}
            sql = "SELECT session_id FROM runs"
            await client.query_sql(sql, schema_version="v3")
            assert api.body(api.requests[-1]) == {"sql": sql, "schemaVersion": "v3"}
            url = "https://example.org/events"
            hook = await client.create_webhook(url)
            assert api.body(api.requests[-1]) == {"url": url}
            await client.update_webhook(hook["id"], events=None, enabled=False)
            assert api.body(api.requests[-1]) == {"events": None, "enabled": False}


async def test_async_events_history_and_errors(api):
    api.add("GET", "/v3/sessions/a?b/events", json_response({"events": []}))
    api.add("GET", "/v3/sessions/a?b/history", json_response({"messages": []}))
    async with httpx.AsyncClient(transport=httpx.MockTransport(api.handler)) as http:
        async with AsyncCamelRun(API_KEY, BASE_URL, http_client=http) as client:
            assert await client.list_events("a?b", run_id="r") == {"events": []}
            assert api.requests[-1].url.raw_path == b"/v3/sessions/a%3Fb/events?runId=r"
            assert await client.get_history("a?b", before=7) == {"messages": []}
            assert api.requests[-1].url.params["before"] == "7"
            for noun in ("agent", "session"):
                code = f"{noun}_not_found"
                api.add("GET", f"/v3/{noun}s/lost", json_response({"error": {"code": code, "message": "lost"}}, 404))
                with pytest.raises(CamelRunError) as raised:
                    await getattr(client, f"get_{noun}")("lost")
                assert (raised.value.code, raised.value.status) == (code, 404)
            with pytest.raises(CamelRunError, match="Invalid path"):
                await client.get_session("..")
        assert not http.is_closed


def test_replay_results(api):
    api.add("POST", "/v3/sessions/help/runs/run_1/replay", json_response({"id": "evr_1"}, 202))
    api.add("GET", "/v3/replays/evr_1", json_response({"results": []}))
    api.add("POST", "/v3/replays/evr_1/cancel", json_response({"cancelling": True}))
    with httpx.Client(transport=httpx.MockTransport(api.handler)) as http:
        client = CamelRun(API_KEY, BASE_URL, http_client=http)
        replay = client.replay_run("help", "run_1", at_seq=42, budget={"maxSpendUsd": 1})
        assert api.body(api.requests[-1]) == {"atSeq": 42, "budget": {"maxSpendUsd": 1}}
        assert client.get_replay(replay["id"], results_limit=5, results_cursor="a/b")["results"] == []
        assert dict(api.requests[-1].url.params) == {"resultsLimit": "5", "resultsCursor": "a/b"}
        assert client.cancel_replay(replay["id"])["cancelling"]
