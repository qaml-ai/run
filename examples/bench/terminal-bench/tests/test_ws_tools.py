import asyncio
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))

from camelrun_harbor.ws_tools import WsToolClient, ws_url  # noqa: E402
from fakes import FakeServer  # noqa: E402


class WsUrlTest(unittest.TestCase):
    def test_scheme_and_quoting(self):
        self.assertEqual(ws_url("https://run.camelai.com/", "cma_sesn_1"), "wss://run.camelai.com/v2/agents/cma_sesn_1/ws")
        self.assertEqual(ws_url("http://localhost:8787", "a/b"), "ws://localhost:8787/v2/agents/a%2Fb/ws")


class WsProtocolTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.server = FakeServer()
        self.events = []
        self.status = []
        self.seen_calls = []

        async def handler(name, args, call_id):
            self.seen_calls.append((name, args, call_id))
            if args.get("fail"):
                raise ValueError("handler blew up")
            if args.get("error"):
                return None, "bad command"
            return {"content": [{"type": "text", "text": f"ok {args['command']}"}]}, None

        self.client = WsToolClient("wss://x/v2/agents/k/ws", {"Authorization": "Bearer t"}, ["shell"], handler,
                                   on_event=self.events.append, on_status=lambda k, f: self.status.append(k),
                                   connect=self.server.connect, reconnect_delays=(0.0,))
        await self.client.start()

    async def asyncTearDown(self):
        await self.client.close()

    async def test_registers_on_connect_with_auth_header(self):
        sock = self.server.sockets[0]
        self.assertEqual(sock.sent[0], {"type": "register_tools", "tools": ["shell"]})
        self.assertEqual(self.server.headers[0], {"Authorization": "Bearer t"})
        self.assertIn("ws_tools_registered", self.status)

    async def test_tool_call_gets_a_tool_result(self):
        sock = self.server.sockets[0]
        sock.push({"type": "tool_call", "callId": "c1", "name": "shell", "args": {"command": "ls"}})
        sock.push({"type": "tool_call", "callId": "c2", "name": "shell", "args": '{"command": "pwd"}'})  # JSON-string args
        await self.server.wait_results(2)
        self.assertEqual(self.server.results["c1"], {"type": "tool_result", "callId": "c1",
                                                      "result": {"content": [{"type": "text", "text": "ok ls"}]}, "error": None})
        self.assertEqual(self.server.results["c2"]["result"]["content"][0]["text"], "ok pwd")

    async def test_errors_become_error_results(self):
        sock = self.server.sockets[0]
        sock.push({"type": "tool_call", "callId": "e1", "name": "shell", "args": {"command": "x", "error": True}})
        sock.push({"type": "tool_call", "callId": "e2", "name": "shell", "args": {"command": "x", "fail": True}})
        sock.push({"type": "tool_call", "callId": "e3", "name": "bash", "args": {"command": "x"}})
        await self.server.wait_results(3)
        self.assertEqual(self.server.results["e1"]["error"], "bad command")
        self.assertIsNone(self.server.results["e1"]["result"])
        self.assertEqual(self.server.results["e2"]["error"], "ValueError: handler blew up")
        self.assertEqual(self.server.results["e3"]["error"], "Unknown attached tool: bash")
        self.assertEqual([c[2] for c in self.seen_calls], ["e1", "e2"])  # an unregistered tool never reaches the handler

    async def test_events_are_forwarded(self):
        sock = self.server.sockets[0]
        sock.push({"type": "event", "seq": 3, "runId": "r", "event": {"type": "tool_call_start", "data": {}}})
        sock.push({"type": "pong"})
        await asyncio.sleep(0.05)
        self.assertEqual(self.events, [{"type": "event", "seq": 3, "runId": "r", "event": {"type": "tool_call_start", "data": {}}}])

    async def test_reconnects_and_registers_again(self):
        self.server.sockets[0].drop()
        for _ in range(100):
            if len(self.server.sockets) == 2 and self.server.sockets[1].sent:
                break
            await asyncio.sleep(0.01)
        self.assertEqual(len(self.server.sockets), 2)
        self.assertEqual(self.server.sockets[1].sent[0], {"type": "register_tools", "tools": ["shell"]})
        self.assertIn("ws_disconnected", self.status)
        # calls on the new socket are answered on it
        self.server.sockets[1].push({"type": "tool_call", "callId": "after", "name": "shell", "args": {"command": "ls"}})
        await self.server.wait_results(1)
        self.assertEqual(self.client.connects, 2)


class WsRegisterTimeoutTest(unittest.IsolatedAsyncioTestCase):
    async def test_no_ack_fails_start(self):
        import camelrun_harbor.ws_tools as mod

        server = FakeServer()
        server.on_client_frame = lambda sock, msg: None  # never acks
        old = mod.REGISTER_TIMEOUT_SEC
        mod.REGISTER_TIMEOUT_SEC = 0.1
        try:
            client = WsToolClient("wss://x", {}, ["shell"], None, connect=server.connect)
            with self.assertRaises(RuntimeError):
                await client.start()
        finally:
            mod.REGISTER_TIMEOUT_SEC = old


if __name__ == "__main__":
    unittest.main()
