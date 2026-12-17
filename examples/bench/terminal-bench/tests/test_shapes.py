import asyncio
import json
import os
import sys
import unittest

import httpx

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))

from camelrun_harbor import shapes  # noqa: E402
from camelrun_harbor.relay import TOOL_DESCRIPTION, TOOL_PARAMETERS  # noqa: E402
from fakes import Router  # noqa: E402


def make_api(router: Router) -> shapes.Api:
    http = httpx.AsyncClient(base_url="https://cr.test", transport=router.transport())
    return shapes.Api("https://cr.test", "cr_live_secret", http=http)


def noop(*_a, **_k):
    pass


class SseTest(unittest.IsolatedAsyncioTestCase):
    async def test_parses_frames(self):
        async def lines():
            for line in ["event: a", "data: {\"x\":1}", "", ": ping", "", "data: one", "data: two", "", "event: tail", "data: z"]:
                yield line
        frames = [f async for f in shapes.iter_sse(lines())]
        self.assertEqual(frames, [("a", '{"x":1}'), (None, "one\ntwo"), ("tail", "z")])


class NativeShapeTest(unittest.IsolatedAsyncioTestCase):
    async def test_create_has_no_builtins_and_one_tool(self):
        r = Router()
        r.add("PUT", "/v2/agents/tb-l1", lambda req: httpx.Response(201, json={"id": "agt_1", "key": "tb-l1"}))
        r.add("POST", "/v2/agents/tb-l1/runs", {"runId": "run_1", "status": "queued"})
        api = make_api(r)
        shape = shapes.NativeShape(api, "anthropic/claude-haiku-5-5", 2.0, "l1", noop)
        s = await shape.create()
        self.assertEqual((s.agent_key, s.agent_id), ("tb-l1", "agt_1"))
        put = r.requests[0]
        self.assertEqual(put.headers["if-none-match"], "*")
        self.assertEqual(put.headers["authorization"], "Bearer cr_live_secret")
        body = json.loads(put.content)
        self.assertEqual(body["builtins"], [])
        self.assertEqual(body["tools"], [{"name": "shell", "description": TOOL_DESCRIPTION, "parameters": TOOL_PARAMETERS}])
        self.assertEqual(await shape.start(s, "do it"), "run_1")
        self.assertEqual(r.bodies("POST", "/v2/agents/tb-l1/runs"), [{"prompt": "do it", "spendLimitUsd": 2.0, "whileRunning": "queue"}])
        await api.aclose()

    async def test_api_error_is_redacted(self):
        r = Router()
        r.add("PUT", "/v2/agents/", lambda req: httpx.Response(401, text="bad key cr_live_secret"))
        api = make_api(r)
        with self.assertRaises(shapes.CamelRunApiError) as ctx:
            await shapes.NativeShape(api, "m", 1, "l", noop).create()
        self.assertNotIn("cr_live_secret", str(ctx.exception))
        await api.aclose()


class CmaShapeTest(unittest.IsolatedAsyncioTestCase):
    def router(self) -> Router:
        r = Router()
        r.add("POST", "/anthropic/v1/environments", {"id": "env_1"})
        r.add("POST", "/anthropic/v1/agents", {"id": "agent_1"})
        r.add("POST", "/anthropic/v1/sessions", {"id": "sesn_1", "camelrun_agent_key": "cma_sesn_1", "camelrun_agent_id": "agt_9"})
        return r

    async def test_create_and_start(self):
        r = self.router()
        r.add("POST", "/anthropic/v1/sessions/sesn_1/events",
              lambda req: httpx.Response(200, json={"data": []}, headers={"x-camelrun-run-id": "run_7"}))
        api = make_api(r)
        shape = shapes.CmaShape(api, "claude-haiku-5-5", 2.0, "l", noop)
        s = await shape.create()
        self.assertEqual(s.agent_key, "cma_sesn_1")
        self.assertEqual(s.created, {"environment": "env_1", "agent": "agent_1", "session": "sesn_1"})
        agent_body = r.bodies("POST", "/anthropic/v1/agents")[0]
        self.assertEqual(agent_body["tools"], [{"type": "custom", "name": "shell", "description": TOOL_DESCRIPTION, "input_schema": TOOL_PARAMETERS}])
        self.assertEqual(r.bodies("POST", "/anthropic/v1/sessions")[0]["budget"], {"max_list_cost": {"amount": "200", "currency": "USD"}})
        self.assertEqual(r.requests[0].headers["anthropic-beta"], "managed-agents-2026-04-01")
        self.assertEqual(await shape.start(s, "task"), "run_7")
        await api.aclose()

    async def test_facade_tools_answer_custom_tool_use(self):
        r = self.router()
        results = []
        stream_opened = asyncio.Event()

        def events(req):
            body = json.loads(req.content)
            results.extend(body["events"])
            return httpx.Response(200, json={"data": []})

        sse = (
            'event: agent.custom_tool_use\ndata: {"type":"agent.custom_tool_use","id":"sevt_t1","name":"shell","input":{"command":"ls"}}\n\n'
            'event: agent.custom_tool_use\ndata: {"type":"agent.custom_tool_use","id":"sevt_t1","name":"shell","input":{"command":"ls"}}\n\n'
            'event: agent.custom_tool_use\ndata: {"type":"agent.custom_tool_use","id":"sevt_t2","name":"shell","input":{"command":"bad"}}\n\n'
        )

        def stream(req):
            stream_opened.set()
            return httpx.Response(200, text=sse, headers={"content-type": "text/event-stream"})

        r.add("POST", "/anthropic/v1/sessions/sesn_1/events", events)
        r.add("GET", "/anthropic/v1/sessions/sesn_1/events/stream", stream)
        r.add("GET", "/anthropic/v1/sessions/sesn_1/events?", {"data": []})
        api = make_api(r)
        shape = shapes.CmaShape(api, "claude-haiku-5-5", 2.0, "l", noop)
        s = shapes.Session(shape="cma", agent_key="cma_sesn_1", created={"session": "sesn_1"})
        stop = asyncio.Event()

        async def handler(call):
            if call.args["command"] == "bad":
                return None, "no such command"
            return {"content": [{"type": "text", "text": "exit code: 0"}]}, None

        task = asyncio.create_task(shape.serve_facade_tools(s, handler, stop))
        for _ in range(200):
            if len(results) >= 2:
                break
            await asyncio.sleep(0.01)
        stop.set()
        await asyncio.wait_for(task, 5)
        self.assertEqual(sorted(results, key=lambda e: e["custom_tool_use_id"]), [
            {"type": "user.custom_tool_result", "custom_tool_use_id": "sevt_t1", "content": [{"type": "text", "text": "exit code: 0"}]},
            {"type": "user.custom_tool_result", "custom_tool_use_id": "sevt_t2", "content": [{"type": "text", "text": "no such command"}], "is_error": True},
        ])
        await api.aclose()


class OpenAIShapeTest(unittest.IsolatedAsyncioTestCase):
    async def test_create_start_and_facade_tools(self):
        r = Router()
        r.add("POST", "/openai/v1/agents", {"id": "agent_1"})
        r.add("POST", "/openai/v1/agents/sessions", {"id": "sess_1"})
        runs = {"runs": []}
        posted = []

        def events(req):
            body = json.loads(req.content)
            posted.extend(body["events"])
            if body["events"][0]["type"] == "agent.session.input.message":
                runs["runs"] = [{"id": "run_5"}]
            return httpx.Response(202)

        r.add("POST", "/openai/v1/agents/sessions/sess_1/events", events)
        r.add("GET", "/v2/agents/oai_sess_1/runs", lambda req: httpx.Response(200, json=runs))
        api = make_api(r)
        shape = shapes.OpenAIShape(api, "gpt-6-luna", 2.0, "l", noop)
        s = await shape.create()
        self.assertEqual(s.agent_key, "oai_sess_1")
        sess_body = r.bodies("POST", "/openai/v1/agents/sessions")[0]
        self.assertEqual(sess_body, {"agent_id": "agent_1", "environment": {"type": "none"}, "spend_control": {"limit": 2.0}})
        self.assertNotIn("input", sess_body)
        agent_body = r.bodies("POST", "/openai/v1/agents")[0]
        self.assertEqual(agent_body["tools"], [{"type": "function", "name": "shell", "description": TOOL_DESCRIPTION, "parameters": TOOL_PARAMETERS}])
        self.assertEqual(await shape.start(s, "task"), "run_5")

        actions = [{"type": "function_call", "call_id": "call_a", "name": "shell", "arguments": '{"command":"ls"}', "turn_id": "run_5"},
                   {"type": "function_call", "call_id": "call_b", "name": "shell", "arguments": '{"command":"bad"}', "turn_id": "run_5"}]
        r.add("GET", "/openai/v1/agents/sessions/sess_1", {"id": "sess_1", "status": "requires_action", "required_actions": actions})

        async def handler(call):
            if call.args["command"] == "bad":
                return None, "nope"
            return {"content": [{"type": "text", "text": "out"}]}, None

        stop = asyncio.Event()
        task = asyncio.create_task(shape.serve_facade_tools(s, handler, stop))
        for _ in range(200):
            if len(posted) >= 3:
                break
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.6)  # a second poll must not answer the same calls again
        stop.set()
        await asyncio.wait_for(task, 5)
        answers = sorted([p for p in posted if p["type"] == "agent.session.input.tool_result"], key=lambda e: e["call_id"])
        self.assertEqual(answers, [
            {"type": "agent.session.input.tool_result", "call_id": "call_a", "success": True, "turn_id": "run_5", "output": "out"},
            {"type": "agent.session.input.tool_result", "call_id": "call_b", "success": False, "turn_id": "run_5", "error": "nope"},
        ])
        await api.aclose()


class EffortTest(unittest.IsolatedAsyncioTestCase):
    """--effort goes to each surface's own field, unchanged; without it nothing is sent (the surface default)."""

    async def test_each_surface_field(self):
        r = Router()
        r.add("PUT", "/v2/agents/", lambda req: httpx.Response(201, json={"id": "agt_1"}))
        r.add("POST", "/anthropic/v1/environments", {"id": "env_1"})
        r.add("POST", "/anthropic/v1/agents", {"id": "agent_1"})
        r.add("POST", "/anthropic/v1/sessions", {"id": "sesn_1", "camelrun_agent_key": "cma_sesn_1"})
        r.add("POST", "/openai/v1/agents", {"id": "agent_2"})
        r.add("POST", "/openai/v1/agents/sessions", {"id": "sess_1"})
        api = make_api(r)
        for cls in (shapes.NativeShape, shapes.CmaShape, shapes.OpenAIShape):
            await cls(api, "m", 1.0, "l", noop, effort="high").create()
            await cls(api, "m", 1.0, "l", noop).create()
        native = r.bodies("PUT", "/v2/agents/")
        self.assertEqual(native[0]["thinkingLevel"], "high")
        self.assertNotIn("thinkingLevel", native[1])
        cma = r.bodies("POST", "/anthropic/v1/agents")
        self.assertEqual([b["model"] for b in cma], [{"id": "m", "effort": "high"}, "m"])
        oai = [b for b in r.bodies("POST", "/openai/v1/agents") if "tools" in b]
        self.assertEqual(oai[0]["reasoning"], {"effort": "high"})
        self.assertNotIn("reasoning", oai[1])
        await api.aclose()


class WaitForRunTest(unittest.IsolatedAsyncioTestCase):
    async def test_reports_changes_until_terminal(self):
        r = Router()
        seq = iter(["queued", "running", "running", "completed"])
        r.add("GET", "/v2/agents/k/runs/run_1", lambda req: httpx.Response(200, json={"id": "run_1", "status": next(seq)}))
        api = make_api(r)
        changes = []
        run = await shapes.wait_for_run(api, "k", "run_1", poll_sec=0, on_change=lambda x: changes.append(x["status"]))
        self.assertEqual(run["status"], "completed")
        self.assertEqual(changes, ["queued", "running", "completed"])
        await api.aclose()


if __name__ == "__main__":
    unittest.main()
