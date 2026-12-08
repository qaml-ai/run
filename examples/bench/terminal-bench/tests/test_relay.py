import asyncio
import os
import sys
import types
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))

from camelrun_harbor import relay  # noqa: E402
from camelrun_harbor.tracing import TraceWriter, redact  # noqa: E402
from fakes import FakeEnv  # noqa: E402


def run(coro):
    return asyncio.run(coro)


class TruncateTest(unittest.TestCase):
    def test_short_text_is_unchanged(self):
        self.assertEqual(relay.truncate("abc", limit=10, head=4), ("abc", False))

    def test_keeps_head_and_tail(self):
        text, cut = relay.truncate("0123456789ABCDEFGHIJ", limit=10, head=4)
        self.assertTrue(cut)
        self.assertTrue(text.startswith("0123\n[... 10 characters truncated ...]\n"))
        self.assertTrue(text.endswith("EFGHIJ"))


class ParseArgsTest(unittest.TestCase):
    def test_defaults(self):
        self.assertEqual(relay.parse_args({"command": "ls"}), ("ls", relay.DEFAULT_TIMEOUT_SEC, None))

    def test_timeout_is_capped(self):
        self.assertEqual(relay.parse_args({"command": "ls", "timeout_sec": 9999, "cwd": "/app"})[1:], (relay.MAX_TIMEOUT_SEC, "/app"))

    def test_bad_arguments(self):
        for bad in [None, "ls", {}, {"command": ""}, {"command": "ls", "timeout_sec": "x"},
                    {"command": "ls", "timeout_sec": 0}, {"command": "ls", "cwd": 3}]:
            with self.subTest(bad=bad), self.assertRaises(relay.ArgumentError):
                relay.parse_args(bad)


class RunShellTest(unittest.TestCase):
    def test_success_passes_cwd_and_timeout(self):
        env = FakeEnv()
        call = run(relay.run_shell(env, {"command": "echo hi", "cwd": "/app", "timeout_sec": 5}))
        self.assertEqual(env.calls, [{"command": "echo hi", "cwd": "/app", "timeout_sec": 5}])
        self.assertEqual(call.exit_code, 0)
        self.assertEqual(call.text, "exit code: 0\nran: echo hi\n")
        self.assertEqual(relay.tool_content(call.text), {"content": [{"type": "text", "text": call.text}]})

    def test_nonzero_exit_and_stderr(self):
        env = FakeEnv(lambda c, w, t: types.SimpleNamespace(stdout="out", stderr="boom", return_code=2))
        call = run(relay.run_shell(env, {"command": "false"}))
        self.assertEqual(call.exit_code, 2)
        self.assertIsNone(call.error)
        self.assertEqual(call.text, "exit code: 2\n--- stdout ---\nout\n--- stderr ---\nboom")

    def test_no_output(self):
        env = FakeEnv(lambda c, w, t: types.SimpleNamespace(stdout=None, stderr=None, return_code=0))
        self.assertEqual(run(relay.run_shell(env, {"command": "true"})).text, "exit code: 0\n(no output)")

    def test_harbor_timeout_is_a_result(self):
        env = FakeEnv(lambda c, w, t: RuntimeError(f"Command timed out after {t} seconds"))
        call = run(relay.run_shell(env, {"command": "sleep 999", "timeout_sec": 3}))
        self.assertTrue(call.timed_out)
        self.assertIsNone(call.error)
        self.assertIn("timed out after 3 s", call.text)

    def test_environment_failure_is_an_error(self):
        env = FakeEnv(lambda c, w, t: OSError("docker gone"))
        call = run(relay.run_shell(env, {"command": "ls"}))
        self.assertEqual(call.error, "OSError: docker gone")
        self.assertIn("shell failed to run the command", call.text)

    def test_long_output_is_truncated(self):
        env = FakeEnv(lambda c, w, t: types.SimpleNamespace(stdout="x" * 100_000, stderr=None, return_code=0))
        call = run(relay.run_shell(env, {"command": "yes"}))
        self.assertTrue(call.truncated)
        self.assertEqual(call.output_chars, 100_000)
        self.assertLess(len(call.text), relay.MAX_OUTPUT_CHARS + 100)


class TracingTest(unittest.TestCase):
    def test_redacts_keys(self):
        self.assertEqual(redact({"e": ["Authorization: Bearer abcdefghijklmnopqrstuvwxyz", "key cr_live_abc_123"]}),
                         {"e": ["Authorization: Bearer [redacted]", "key [redacted]"]})

    def test_trace_lines_are_ordered_json(self):
        import json
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as d:
            t = TraceWriter(Path(d) / "camelrun")
            t.emit("a", x=1)
            t.emit("b", secret="cr_live_zzz")
            t.close()
            lines = [json.loads(line) for line in (Path(d) / "camelrun" / "trace.jsonl").read_text().splitlines()]
        self.assertEqual([r["kind"] for r in lines], ["a", "b"])
        self.assertEqual(lines[1]["secret"], "[redacted]")
        self.assertIn("ts", lines[0])


if __name__ == "__main__":
    unittest.main()
