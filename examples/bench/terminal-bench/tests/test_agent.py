"""CamelRunAgent end to end against a scripted camelRun (HTTP + WebSocket fakes) and a fake task container."""

import asyncio
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path

import httpx

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))

try:
    from harbor.models.agent.context import AgentContext
    from camelrun_harbor.agent import CamelRunAgent
except ImportError:  # pragma: no cover - harbor not installed in this interpreter
    CamelRunAgent = None

from fakes import FakeEnv, FakeServer, Router  # noqa: E402

USAGE = {"inputTokens": 1000, "outputTokens": 50, "cacheReadTokens": 600, "cacheWriteTokens": 300, "costUsd": 0.0123, "agentMs": 900}


@unittest.skipIf(CamelRunAgent is None, "harbor is not importable; run with Harbor's Python")
class AgentEndToEndTest(unittest.IsolatedAsyncioTestCase):
    async def test_native_ws_trial(self):
        os.environ["CAMELRUN_API_KEY"] = "cr_live_testkey"
        router = Router()
        server = FakeServer()
        state = {"status": "running"}

        router.add("PUT", "/v2/agents/", lambda r: httpx.Response(201, json={"id": "agt_1"}))
        router.add("GET", "/v2/agents/tb-", {"id": "agt_1", "model": "m", "builtins": [], "tools": [{"name": "shell"}]})

        def start_run(req):
            # camelRun calls the tool over the registered socket, then finishes the run once it has the result.
            server.sockets[-1].push({"type": "event", "seq": 1, "runId": "run_1", "event": {"type": "run_started", "data": {}}})
            server.sockets[-1].push({"type": "event", "seq": 2, "runId": "run_1", "event": {"type": "text_delta", "data": {"delta": "x"}}})
            server.sockets[-1].push({"type": "tool_call", "callId": "call_1", "name": "shell", "args": {"command": "echo hi"}})
            return httpx.Response(200, json={"runId": "run_1", "status": "queued"})

        def get_run(req):
            if "call_1" in server.results:
                state["status"] = "completed"
            return httpx.Response(200, json={"id": "run_1", "status": state["status"], "usage": USAGE if state["status"] == "completed" else {},
                                             "toolCalls": [{"id": "call_1", "name": "shell", "ok": True}], "text": "done"})

        history = {"messages": [
            {"seq": 7, "runId": "run_1", "role": "user", "content": {"text": "task"}, "createdAt": 1},
            {"seq": 8, "runId": "run_1", "role": "assistant", "content": {"toolCalls": [{"id": "call_1", "name": "shell", "args": {"command": "echo hi"}}]}, "createdAt": 2},
            {"seq": 9, "runId": "run_1", "role": "tool", "content": {"toolCallId": "call_1", "toolName": "shell", "text": "exit code: 0\nhi"}, "createdAt": 3},
            {"seq": 10, "runId": "run_1", "role": "assistant", "content": {"text": "done"}, "createdAt": 4},
        ], "nextAfter": 10}
        router.add("POST", "/v2/agents/", start_run)
        router.add("GET", "/v2/agents/tb-", lambda r: get_run(r) if "/runs/run_1" in r.url.path else
                   httpx.Response(200, json=history if r.url.path.endswith("/history") else
                                  ({"events": [], "nextAfter": 0} if r.url.path.endswith("/events") else
                                   {"id": "agt_1", "model": "m", "builtins": [], "tools": [{"name": "shell"}]})))
        router.add("DELETE", "/v2/agents/", lambda r: httpx.Response(202, json={"status": "deleting"}))

        env = FakeEnv(lambda c, w, t: types.SimpleNamespace(stdout="hi\n", stderr=None, return_code=0))
        with tempfile.TemporaryDirectory() as d:
            agent = CamelRunAgent(logs_dir=Path(d), model_name="anthropic/claude-haiku-5-5", shape="native", poll_sec=0.01,
                                  camelrun_base_url="https://cr.test")
            agent._http_transport = router.transport()
            agent._ws_connect = server.connect
            agent.session_id = "hello__abc__agent"
            ctx = AgentContext()
            await asyncio.wait_for(agent.run("task", env, ctx), 10)

            summary = json.loads((Path(d) / "camelrun" / "summary.json").read_text())
            trace = [json.loads(line) for line in (Path(d) / "camelrun" / "trace.jsonl").read_text().splitlines()]
            traj = json.loads((Path(d) / "trajectory.json").read_text())

        self.assertEqual(env.calls, [{"command": "echo hi", "cwd": None, "timeout_sec": 120}])
        self.assertEqual(server.results["call_1"]["result"], {"content": [{"type": "text", "text": "exit code: 0\nhi\n"}]})
        self.assertTrue(server.urls[0].startswith("wss://cr.test/v2/agents/tb-hello--abc--agent-"))
        self.assertEqual(server.headers[0], {"Authorization": "Bearer cr_live_testkey"})
        self.assertEqual((ctx.n_input_tokens, ctx.n_cache_tokens, ctx.n_output_tokens, ctx.cost_usd), (1000, 600, 50, 0.0123))
        self.assertEqual(summary["run_status"], "completed")
        self.assertEqual(summary["tool_calls"], 1)
        self.assertEqual(summary["model_turns"], 2)
        self.assertEqual(summary["cost_usd"], 0.0123)
        self.assertEqual(summary["camelrun_run_id"], "run_1")
        self.assertEqual(len(summary["cleanup"]), 1)
        kinds = [t["kind"] for t in trace]
        for k in ("trial_start", "session_created", "agent_config", "ws_tools_registered", "run_started", "tool_call", "tool_result",
                  "run_status", "model_turn", "cleanup", "trial_end"):
            self.assertIn(k, kinds)
        self.assertLess(kinds.index("tool_call"), kinds.index("tool_result"))
        self.assertNotIn("text_delta", json.dumps(trace))  # streaming partials are not traced
        self.assertNotIn("cr_live_testkey", json.dumps(trace))
        self.assertEqual([s["source"] for s in traj["steps"]], ["user", "agent", "agent"])
        self.assertEqual(traj["steps"][1]["observation"]["results"][0]["content"], "exit code: 0\nhi")
        self.assertTrue(any(r.method == "DELETE" for r in router.requests))


if __name__ == "__main__":
    unittest.main()
