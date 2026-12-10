"""Bounded retry of transient workflow failures in bridge.workflow / _bash_short / bash (stdlib only, no network).

A fake v2 API stands in for POST/GET /v2/agents/:key/workflows with the server's idempotencyKey semantics (a POST
under the key of a still-running workflow returns that workflow), and a fake clock makes the waits instant.
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
import time as real_time
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

BRIDGE_ROOT = Path(__file__).resolve().parent.parent
if str(BRIDGE_ROOT) not in sys.path:
    sys.path.insert(0, str(BRIDGE_ROOT))

from camelrun_native import bridge as B  # noqa: E402
from camelrun_native import run as R  # noqa: E402
from camelrun_native.api import ApiError  # noqa: E402


class FakeTime:
    def __init__(self):
        self.now = 1_000_000.0
        self.sleeps: list[float] = []

    def time(self) -> float:
        return self.now

    def sleep(self, s: float) -> None:
        self.sleeps.append(s)
        self.now += s


class FakeApi:
    """The v2 workflow API as the bridge sees it, on a fake clock. A workflow finishes `run_s` seconds after it
    starts, with `status` / `result` / `error`. Under an idempotency key, as the server does: a POST while a workflow
    runs under the key returns that workflow; after one `completed`, a new POST is a new workflow whose wf.bash replays
    the step cache (the command does not run again); after one `failed`, the cache was cleared and it runs again.
    `post_errors` / `get_errors`: exceptions raised by the next POSTs / GETs; `lost_posts`: POSTs that start their
    workflow but whose answer is lost (raise a 502 after)."""

    def __init__(self, clock: FakeTime, run_s: float = 5, result=None, status: str = "completed", error=None):
        self.clock = clock
        self.run_s = run_s
        self.result = result if result is not None else {"exitCode": 0, "stdout": "ok\n", "stderr": ""}
        self.status = status
        self.error = error
        self.post_errors: list[BaseException] = []
        self.get_errors: list[BaseException] = []
        self.lost_posts = 0
        self.posts: list[dict] = []
        self.gets: list[str] = []
        self.workflows: dict[str, dict] = {}   # id -> {key, code, done_at, replay}
        self.started: list[str] = []          # ids of workflows whose command really ran
        self.results_for: dict[str, object] = {}   # code substring -> result (bash() polls)

    def record(self, wid: str) -> dict:
        w = self.workflows[wid]
        if self.clock.now < w["done_at"]:
            return {"workflowId": wid, "scope": f"wf:{w['key']}", "status": "running", "result": None, "error": None}
        if w.get("replay"):
            return {"workflowId": wid, "scope": f"wf:{w['key']}", "status": "completed", "result": w["replay"], "error": None}
        result = self.result
        for needle, res in self.results_for.items():
            if needle in w["code"]:
                result = res
        return {"workflowId": wid, "scope": f"wf:{w['key']}", "status": self.status, "result": result, "error": self.error}

    def __call__(self, method: str, path: str, body=None, timeout: float = 900):
        if method == "POST" and path.endswith("/workflows"):
            self.posts.append(body)
            if self.post_errors:
                raise self.post_errors.pop(0)
            k = body.get("idempotencyKey")
            replay = None
            for wid, w in self.workflows.items():
                if k and w["key"] == k:
                    rec = self.record(wid)
                    if rec["status"] == "running":
                        return rec   # the running workflow under this key, not a second one
                    if rec["status"] == "completed":
                        replay = rec["result"]   # the step cache answers; the command does not run again
            wid = f"wf_{len(self.workflows) + 1}"
            self.workflows[wid] = {"key": k, "code": body["code"], "done_at": self.clock.now + (0 if replay else self.run_s), "replay": replay}
            if not replay:
                self.started.append(wid)
            if self.lost_posts:
                self.lost_posts -= 1
                raise ApiError(502, "bad gateway (the workflow started)")
            return self.record(wid)
        if method == "GET" and re.match(r"^/v2/agents/[^/]+/workflows\?", path):
            return {"workflows": [self.record(wid) for wid in reversed(list(self.workflows))]}
        m = re.match(r"^/v2/agents/[^/]+/workflows/([^/?]+)$", path)
        if method == "GET" and m:
            self.gets.append(m.group(1))
            if self.get_errors:
                raise self.get_errors.pop(0)
            return self.record(m.group(1))
        raise AssertionError(f"unexpected call {method} {path}")


class RetryCase(unittest.TestCase):
    def setUp(self):
        self.clock = FakeTime()
        B.WORKFLOW_RETRIES.clear()
        patches = [
            mock.patch.object(B, "time", self.clock),
            mock.patch.object(B.random, "uniform", lambda a, b: 1.0),
            mock.patch("sys.stderr", new_callable=lambda: __import__("io").StringIO()),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def api(self, **kw) -> FakeApi:
        api = FakeApi(self.clock, **kw)
        p = mock.patch.object(B, "call", api)
        p.start()
        self.addCleanup(p.stop)
        return api


class TestWorkflowRetry(RetryCase):
    def test_success_first_try_has_no_retries(self):
        api = self.api(run_s=5)
        r = B._bash_short("agent", "echo ok", 60)
        self.assertEqual(r["exitCode"], 0)
        self.assertEqual(len(api.posts), 1)
        self.assertTrue(api.posts[0]["idempotencyKey"].startswith("cr-bash-"))
        self.assertEqual(B.WORKFLOW_RETRIES, [])

    def test_workflow_that_stays_running_is_reattached_not_rerun(self):
        # Running for 200 s (a slow VM boot): the first wait (60 + 60 s) gives up, the retry's POST under the same
        # key gets the SAME workflow back, and polling it again sees it finish. The command started once.
        api = self.api(run_s=200)
        r = B._bash_short("agent", "cat /tmp/cr-job-1/exit", 60)
        self.assertEqual(r["status"], "completed")
        self.assertEqual(r["exitCode"], 0)
        self.assertEqual(api.started, ["wf_1"])
        self.assertEqual(len(api.posts), 1, "a workflow whose id is known is never POSTed again")
        self.assertEqual(len(B.WORKFLOW_RETRIES), 1)
        rec = B.WORKFLOW_RETRIES[0]
        self.assertEqual(rec["workflowId"], "wf_1")
        self.assertEqual(rec["attempt"], 1)
        self.assertIn("WorkflowTimeout", rec["error"])
        self.assertIn(10.0, self.clock.sleeps)   # the first backoff
        self.assertIn("attempt 2 of 3", sys.stderr.getvalue())

    def test_workflow_running_forever_gives_up_after_three_attempts(self):
        api = self.api(run_s=10**9)
        with self.assertRaises(B.WorkflowTimeout) as cm:
            B._bash_short("agent", "echo stuck", 60)
        self.assertEqual(cm.exception.workflow_id, "wf_1")
        self.assertEqual(api.started, ["wf_1"])
        self.assertEqual(len(api.posts), 1)
        self.assertEqual([r["attempt"] for r in B.WORKFLOW_RETRIES], [1, 2])
        self.assertEqual({r["workflowId"] for r in B.WORKFLOW_RETRIES}, {"wf_1"})
        self.assertEqual([r["backoff_s"] for r in B.WORKFLOW_RETRIES], [10.0, 20.0])
        self.assertIsInstance(cm.exception, TimeoutError)   # callers catching TimeoutError still do

    def test_5xx_on_start_is_retried_under_the_same_key(self):
        api = self.api(run_s=5)
        api.post_errors = [ApiError(502, "bad gateway")]
        r = B._bash_short("agent", "echo ok", 60)
        self.assertEqual(r["exitCode"], 0)
        self.assertEqual(len(api.posts), 2)
        self.assertEqual(api.posts[0]["idempotencyKey"], api.posts[1]["idempotencyKey"])
        self.assertEqual(api.started, ["wf_1"])
        self.assertEqual(len(B.WORKFLOW_RETRIES), 1)
        self.assertIn("HTTP 502", B.WORKFLOW_RETRIES[0]["error"])

    def test_connection_error_on_start_is_retried(self):
        api = self.api(run_s=5)
        api.post_errors = [urllib.error.URLError("connection reset"), ConnectionResetError("reset")]
        r = B._bash_short("agent", "echo ok", 60)
        self.assertEqual(r["exitCode"], 0)
        self.assertEqual(len(api.posts), 3)
        self.assertEqual(len(B.WORKFLOW_RETRIES), 2)

    def test_5xx_and_connection_errors_while_polling_are_polled_through(self):
        api = self.api(run_s=10)
        api.get_errors = [ApiError(503, "unavailable"), urllib.error.URLError("timed out")]
        r = B._bash_short("agent", "echo ok", 60)
        self.assertEqual(r["exitCode"], 0)
        self.assertEqual(len(api.posts), 1)
        self.assertEqual(B.WORKFLOW_RETRIES, [])

    def test_4xx_is_not_retried(self):
        api = self.api()
        api.post_errors = [ApiError(404, "agent_not_found")]
        with self.assertRaises(ApiError):
            B._bash_short("agent", "echo ok", 60)
        self.assertEqual(len(api.posts), 1)
        self.assertEqual(B.WORKFLOW_RETRIES, [])

    def test_failed_command_is_returned_not_retried(self):
        api = self.api(result={"exitCode": 2, "stdout": "", "stderr": "boom"})
        r = B._bash_short("agent", "false", 60)
        self.assertEqual(r["exitCode"], 2)
        self.assertEqual(len(api.posts), 1)
        self.assertEqual(B.WORKFLOW_RETRIES, [])

    def test_failed_workflow_is_returned_not_retried(self):
        # e.g. workflow_step_interrupted: the step may have partly run, so it is never run again
        err = {"code": "workflow_step_interrupted", "message": "may have partially executed"}
        api = self.api(status="failed", result={}, error=err)
        r = B._bash_short("agent", "apt-get install -y foo", 60)
        self.assertEqual(r["status"], "failed")
        self.assertEqual(r["error"], err)
        self.assertEqual(len(api.posts), 1)
        self.assertEqual(B.WORKFLOW_RETRIES, [])

    def test_workflow_that_fails_during_backoff_is_returned_not_rerun(self):
        # Gemini #3: wf_1 outlives the client's wait, then fails in-process during the backoff (the server clears its
        # step cache). The retry polls wf_1 and returns its failure; a second POST would have run the command again.
        err = {"code": "workflow_failed", "message": "Bash command failed"}
        api = self.api(run_s=125, status="failed", result={}, error=err)
        r = B._bash_short("agent", "apt-get install -y foo", 60)
        self.assertEqual(r["status"], "failed")
        self.assertEqual(r["error"], err)
        self.assertEqual(api.started, ["wf_1"])
        self.assertEqual(len(api.posts), 1)
        self.assertEqual(len(B.WORKFLOW_RETRIES), 1)

    def test_lost_post_answer_is_found_by_key_not_posted_again(self):
        # The POST started wf_1 but its answer was lost (502): the retry finds wf_1 by its idempotency key.
        api = self.api(run_s=5)
        api.lost_posts = 1
        r = B._bash_short("agent", "echo ok", 60)
        self.assertEqual(r["exitCode"], 0)
        self.assertEqual(len(api.posts), 1)
        self.assertEqual(api.started, ["wf_1"])
        self.assertIn("wf_1", api.gets)

    def test_completed_on_the_last_get_is_returned_not_a_timeout(self):
        # Gemini #7: the GET that sees `completed` lands exactly at the deadline.
        api = self.api(run_s=10)
        r = B.workflow("agent", "return 1;", 10)
        self.assertEqual(r["status"], "completed")
        self.assertEqual(len(api.posts), 1)

    def test_workflow_alone_never_reposts(self):
        api = self.api()
        api.post_errors = [ApiError(502, "bad gateway")]
        with self.assertRaises(ApiError):
            B.workflow("agent", "return 1;", 60)   # retrying is the caller's, under its idempotency key
        self.assertEqual(len(api.posts), 1)


class TestLongBashRetry(RetryCase):
    def test_stuck_poll_is_retried_on_the_same_job(self):
        api = self.api(run_s=5)
        api.results_for = {"cat /tmp/cr-job-": {"exitCode": 0, "stdout": "0\n@@\nbuilt\n", "stderr": ""},
                           "echo started": {"exitCode": 0, "stdout": "started\n", "stderr": ""}}
        polls = []
        real_post = api.__call__

        def call(method, path, body=None, timeout=900):
            if method == "POST" and "cat /tmp/cr-job-" in body["code"]:
                polls.append(body)
                api.run_s = 200 if len(polls) == 1 else 5   # the first poll hangs (> its 120 s wait)
            elif method == "POST":
                api.run_s = 5
            return real_post(method, path, body, timeout)

        with mock.patch.object(B, "call", call):
            r = B.bash("agent", "make all", 600)
        self.assertEqual(r["exitCode"], 0)
        self.assertEqual(r["stdout"], "built\n")
        starts = [p for p in api.posts if "echo started" in p["code"]]
        self.assertEqual(len(starts), 1)
        self.assertIn("/launched 2>/dev/null; then", starts[0]["code"])
        # the hung poll's own workflow was polled again (GET), never a second poll workflow behind it
        self.assertEqual(len(polls), 1)
        self.assertEqual(len(api.workflows), 2)   # one start, one poll workflow
        self.assertEqual(len(B.WORKFLOW_RETRIES), 1)
        self.assertEqual(B.WORKFLOW_RETRIES[0]["workflowId"], "wf_2")

    def poll_api(self, fail_polls: int, error: BaseException | None = None) -> tuple[FakeApi, list]:
        """The first `fail_polls` poll POSTs fail with `error` (a 503 by default); the job's exit is then readable."""
        api = self.api(run_s=5)
        api.results_for = {"cat /tmp/cr-job-": {"exitCode": 0, "stdout": "0\n@@\nbuilt\n", "stderr": ""},
                           "echo started": {"exitCode": 0, "stdout": "started\n", "stderr": ""}}
        polls = []
        real_post = api.__call__

        def call(method, path, body=None, timeout=900):
            if method == "POST" and "cat /tmp/cr-job-" in body["code"]:
                polls.append(body)
                if len(polls) <= fail_polls:
                    raise error or ApiError(503, "unavailable")
            return real_post(method, path, body, timeout)

        p = mock.patch.object(B, "call", call)
        p.start()
        self.addCleanup(p.stop)
        return api, polls

    def test_many_consecutive_poll_failures_are_tolerated(self):
        api, polls = self.poll_api(fail_polls=6)   # more than WF_ATTEMPTS in a row
        r = B.bash("agent", "make all", 3600)
        self.assertEqual(r["exitCode"], 0)
        self.assertEqual(len([p for p in api.posts if "echo started" in p["code"]]), 1)
        self.assertEqual(len(polls), 7)
        self.assertEqual(len({p["idempotencyKey"] for p in polls}), 1)   # the same poll, attached again
        self.assertEqual([r["attempt"] for r in B.WORKFLOW_RETRIES], [1, 2, 3, 4, 5, 6])
        self.assertEqual(max(r["backoff_s"] for r in B.WORKFLOW_RETRIES), B.WF_BACKOFF_MAX_S)
        self.assertTrue(all(r["of"] == "until the command timeout" for r in B.WORKFLOW_RETRIES))

    def test_polls_failing_until_the_command_timeout_return_a_timeout(self):
        api, polls = self.poll_api(fail_polls=10**6, error=urllib.error.URLError("down"))
        t0 = self.clock.now
        r = B.bash("agent", "make all", 600)
        self.assertEqual(r["status"], "failed")
        self.assertEqual(r["error"]["code"], "timeout")
        self.assertIsNone(r["exitCode"])
        self.assertLess(self.clock.now - t0, 600 + 130)   # the timeout, the last poll's wait and the pkill
        # no retry is logged (or slept) past the command's timeout, which counts from the end of the start call
        started = next(w["done_at"] for w in api.workflows.values() if "echo started" in w["code"])
        # (the client sees the start finish on its next GET, at most 2 s after it did)
        self.assertTrue(all(r["at"] - started < 602 for r in B.WORKFLOW_RETRIES))
        self.assertLessEqual(max(r["at"] + r["backoff_s"] for r in B.WORKFLOW_RETRIES) - started, 602.2)
        self.assertEqual(len([p for p in api.posts if "echo started" in p["code"]]), 1)
        self.assertTrue(any("pkill" in p["code"] for p in api.posts))

    def test_non_transient_poll_error_raises(self):
        self.poll_api(fail_polls=1, error=ApiError(404, "agent_not_found"))
        with self.assertRaises(ApiError):
            B.bash("agent", "make all", 600)
        self.assertEqual(B.WORKFLOW_RETRIES, [])

    def start_command(self, command: str) -> str:
        captured = {}

        def fake_short(key, cmd, timeout_s):
            captured.setdefault("start", cmd)
            return {"status": "completed", "error": None, "exitCode": 1, "stdout": "", "stderr": ""}

        with mock.patch.object(B, "_bash_short", fake_short):
            B.bash("agent", command, 600)
        return captured["start"]

    def test_start_fails_when_the_job_dir_cannot_be_made(self):
        # Gemini #6: a mkdir/base64 failure fails the start instead of printing `started`
        start = self.start_command("echo hi")
        m = re.search(r"/tmp/cr-job-[0-9a-f-]+", start)
        bad = start.replace(m.group(0), "/proc/cr-no-such-dir/job")
        p = subprocess.run(["bash", "-c", bad], capture_output=True, text=True)
        self.assertNotEqual(p.returncode, 0)
        self.assertNotIn("started", p.stdout)

    def test_start_command_launches_once_when_run_twice(self):
        # A start retried after its first call did run must not start the job again (mkdir {job}/launched).
        captured = {}

        def fake_short(key, command, timeout_s):
            captured.setdefault("start", command)
            return {"status": "completed", "error": None, "exitCode": 1, "stdout": "", "stderr": ""}

        with tempfile.TemporaryDirectory() as td:
            counter = Path(td) / "count"
            with mock.patch.object(B, "_bash_short", fake_short):
                B.bash("agent", f"echo run >> {counter}", 600)
            m = re.search(r"/tmp/cr-job-[0-9a-f-]+", captured["start"])
            start = captured["start"].replace(m.group(0), f"{td}/job")
            for _ in range(2):
                subprocess.run(["bash", "-c", start], check=True, capture_output=True)
            exit_file = Path(td) / "job" / "exit"
            deadline = real_time.time() + 10
            while not exit_file.exists() and real_time.time() < deadline:
                real_time.sleep(0.05)
            real_time.sleep(0.2)
            self.assertEqual(exit_file.read_text().strip(), "0")
            self.assertEqual(counter.read_text(), "run\n")


class TestRetriesInJobResult(unittest.TestCase):
    def test_finish_writes_retries(self):
        with tempfile.TemporaryDirectory() as td, mock.patch.object(R, "OUT", Path(td)), \
                mock.patch("sys.stdout", new_callable=lambda: __import__("io").StringIO()):
            B.WORKFLOW_RETRIES[:] = [{"what": "cat x", "attempt": 1, "error": "WorkflowTimeout: ..."}]
            try:
                R.finish({"task": "t", "mode": "agent", "outcome": "pass"}, None, 0)
                saved = json.loads((Path(td) / "t.agent.json").read_text())
            finally:
                B.WORKFLOW_RETRIES.clear()
            self.assertEqual(saved["retries"][0]["what"], "cat x")

    def test_finish_omits_retries_when_none(self):
        with tempfile.TemporaryDirectory() as td, mock.patch.object(R, "OUT", Path(td)), \
                mock.patch("sys.stdout", new_callable=lambda: __import__("io").StringIO()):
            B.WORKFLOW_RETRIES.clear()
            R.finish({"task": "t", "mode": "agent", "outcome": "pass"}, None, 0)
            self.assertNotIn("retries", json.loads((Path(td) / "t.agent.json").read_text()))


if __name__ == "__main__":
    unittest.main()
