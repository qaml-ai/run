from __future__ import annotations

import pytest

from camelai_run import AsyncCamelRun, CamelRun, SwarmItemRecord, workflow_map_script
from conftest import FakeAPI, json_response


SWARM_RUNNING = {
    "id": "swm_py1",
    "status": "running",
    "idempotencyKey": "k-py",
    "target": {"definition": "worker"},
    "concurrency": 15,
    "progress": {"total": 2, "pending": 2, "running": 0, "completed": 0, "failed": 0, "cancelled": 0, "skipped": 0},
    "costUsd": 0.0,
    "spendLimitUsd": 2.0,
    "itemSpendLimitUsd": 0.5,
    "budgetExceeded": False,
    "usage": {"inputTokens": 0, "outputTokens": 0, "costUsd": 0.0, "vmMs": 0, "agentMs": 0},
    "metadata": None,
    "createdAt": 1000,
    "startedAt": 1000,
    "endedAt": None,
    "cancelledAt": None,
    "error": None,
}

SWARM_DONE = {
    **SWARM_RUNNING,
    "status": "completed",
    "progress": {"total": 2, "pending": 0, "running": 0, "completed": 2, "failed": 0, "cancelled": 0, "skipped": 0},
    "costUsd": 0.004,
    "endedAt": 2000,
    "items": [
        {"index": 0, "status": "completed", "text": "r0", "output": {"v": 0}, "costUsd": 0.002},
        {"index": 1, "status": "completed", "text": "r1", "collected": ["reports/a.txt"], "output": {"v": 1}, "costUsd": 0.002},
    ],
    "nextCursor": None,
}


def test_sync_swarms_and_workflow_helpers(api: FakeAPI, client: CamelRun) -> None:
    api.add("POST", "/v2/swarms", json_response(SWARM_RUNNING, status=202))
    api.add("GET", "/v2/swarms/swm_py1", json_response(SWARM_RUNNING), json_response(SWARM_DONE), json_response(SWARM_DONE))
    api.add("GET", "/v2/swarms/swm_py1/items/1", json_response(SWARM_DONE["items"][1]))
    api.add("GET", "/v2/swarms", json_response({"swarms": [{"id": "swm_py1", "status": "completed"}]}))
    api.add("POST", "/v2/swarms/swm_py1/cancel", json_response({**SWARM_RUNNING, "status": "cancelled"}))

    created = client.swarms.create(
        ["first", {"input": {"n": 2}}],
        target={"definition": "worker"},
        collect=["*.txt"],
        collect_to="reports",
        concurrency=15,
        spend_limit_usd=2.0,
        item_spend_limit_usd=0.5,
        idempotency_key="k-py",
    )
    assert created["id"] == "swm_py1"
    (post_req,) = api.calls("POST", "/v2/swarms")
    assert api.body(post_req) == {
        "target": {"definition": "worker"},
        "items": ["first", {"input": {"n": 2}}],
        "collect": ["*.txt"],
        "collectTo": "reports",
        "concurrency": 15,
        "spendLimitUsd": 2.0,
        "itemSpendLimitUsd": 0.5,
        "idempotencyKey": "k-py",
    }

    settled = client.swarms.wait("swm_py1", poll_interval=0.05)
    assert settled["status"] == "completed"
    assert len(settled["items"]) == 2

    item1: SwarmItemRecord = client.swarms.get_item("swm_py1", 1)
    assert item1["collected"] == ["reports/a.txt"]
    assert item1["output"] == {"v": 1}

    listed = client.swarms.list(limit=10, status="completed")
    assert listed[0]["id"] == "swm_py1"

    cancelled = client.swarms.cancel("swm_py1")
    assert cancelled["status"] == "cancelled"

    code = workflow_map_script(
        {"definition": "worker"},
        ["a", "b"],
        collect=["**/*.txt"],
        collect_to="",
        concurrency=10,
        spend_limit_usd=0.25,
    )
    assert '"collect": ["**/*.txt"]' in code
    assert '"collectTo": ""' in code
    assert '"branch": "none"' in workflow_map_script({"definition": "worker"}, ["a"], branch="none")
    assert "wf.map(__items" in code
    assert '"concurrency": 10' in code
    assert '"spendLimitUsd": 0.25' in code


def test_sync_agent_workflow_methods(api: FakeAPI, client: CamelRun) -> None:
    api.add("PUT", "/v2/agents/leader", json_response({"id": "agt_l", "key": "leader"}))
    api.add("POST", "/v2/agents/agt_l/workflows", json_response({"workflowId": "wf_1", "status": "completed", "result": [1, 2]}))
    api.add("GET", "/v2/agents/agt_l/workflows/wf_1", json_response({"workflowId": "wf_1", "status": "completed", "result": [1, 2]}))

    leader = client.agents.upsert("leader")
    wf = leader.run_workflow("return [1, 2];", idempotency_key="wf-k1")
    assert wf["workflowId"] == "wf_1"
    assert leader.get_workflow("wf_1")["result"] == [1, 2]


@pytest.mark.asyncio
async def test_async_swarms_and_workflows(api: FakeAPI, aclient: AsyncCamelRun) -> None:
    api.add("POST", "/v2/swarms", json_response(SWARM_RUNNING, status=202))
    api.add("GET", "/v2/swarms/swm_py1", json_response(SWARM_DONE), json_response(SWARM_DONE))
    api.add("GET", "/v2/swarms/swm_py1/items/0", json_response(SWARM_DONE["items"][0]))
    api.add("GET", "/v2/swarms", json_response({"swarms": [{"id": "swm_py1", "status": "completed"}]}))
    api.add("POST", "/v2/swarms/swm_py1/cancel", json_response({**SWARM_RUNNING, "status": "cancelled"}))
    api.add("PUT", "/v2/agents/leader", json_response({"id": "agt_l", "key": "leader"}))
    api.add("POST", "/v2/agents/agt_l/workflows", json_response({"workflowId": "wf_a1", "status": "completed", "result": "ok"}))
    api.add("GET", "/v2/agents/agt_l/workflows/wf_a1", json_response({"workflowId": "wf_a1", "status": "completed", "result": "ok"}))

    created = await aclient.swarms.create(["a"], target={"definition": "worker"}, concurrency=5, branch="none")
    (req,) = api.calls("POST", "/v2/swarms")
    assert api.body(req)["branch"] == "none"
    assert created["id"] == "swm_py1"
    settled = await aclient.swarms.wait("swm_py1", poll_interval=0.05)
    assert settled["status"] == "completed"
    assert (await aclient.swarms.get_item("swm_py1", 0))["text"] == "r0"
    assert (await aclient.swarms.list())[0]["id"] == "swm_py1"
    assert (await aclient.swarms.cancel("swm_py1"))["status"] == "cancelled"

    leader = await aclient.agents.upsert("leader")
    wf = await leader.run_workflow("return 'ok';")
    assert wf["workflowId"] == "wf_a1"
    assert (await leader.get_workflow("wf_a1"))["result"] == "ok"
