"""CLI: python -m camelrun_native.run {plan|oracle|agent} <task-dir> [options]. The key is read from CAMELRUN_API_KEY."""
from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import signal
import sys
import tempfile
import time
import tomllib
from pathlib import Path

from . import bridge
from .api import call

TERMINAL = ("completed", "failed", "cancelled")


class Interrupted(Exception):
    """SIGTERM/SIGINT: raised in the main thread so the run is cancelled and the agent and repo still deleted."""


def _on_signal(signum, _frame):
    signal.signal(signal.SIGTERM, signal.SIG_IGN)   # one cleanup only; a second signal must not cut it short
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    raise Interrupted(f"signal {signal.Signals(signum).name}")

OUT = Path(os.environ.get("NATIVE_OUT", Path.home() / "camelrun-reports/bench-native-env/jobs"))


def slug(name: str) -> str:
    return re.sub(r"[^a-z0-9-]", "-", name.lower())[:40]


def make_agent_key(task: str, mode: str, now: float | None = None) -> str:
    """Collision-free agent key (<= 55 chars, [a-z0-9-]+): includes random entropy so concurrent runs of the
    same task started in the same second never share an agent or VM."""
    ts = int(time.time() if now is None else now) % 100000
    return f"bn-{slug(task)[:32]}-{mode}-{ts}-{secrets.token_hex(3)}"


# Every Cloudflare sandbox VM runs its commands as root of its own user namespace (CAMELFS_SECURITY.md "Root users");
# `workspace.rootUsers` is deprecated and ignored. The bridge always plans for that mode; --root-users and
# CAMELRUN_ROOT_USERS are accepted (older orchestrators pass them) and change nothing.
ROOT_USERS = True
BOOTSTRAP_TIMEOUT = 3600   # s per runtime step (bridge.bash runs it detached and polls)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["plan", "oracle", "agent"])
    ap.add_argument("task", type=Path)
    ap.add_argument("--model", default="azure/gpt-6-luna")
    ap.add_argument("--effort")
    ap.add_argument("--spend", type=float, default=1.0, help="run spend limit, USD (agent mode)")
    ap.add_argument("--max-steps", type=int, default=150)
    ap.add_argument("--wall-timeout", type=float, help="agent mode: seconds from run start before the run is cancelled (default: task.toml [agent].timeout_sec)")
    ap.add_argument("--custom-size", action="store_true", help="allow higher VM charges to meet task CPU, memory and disk requests")
    ap.add_argument("--keep", action="store_true", help="keep the agent and repo")
    ap.add_argument("--hoist-oracle-apt", action="store_true", help="oracle mode: install the apt packages solve.sh installs into the environment")
    ap.add_argument("--root-users", action="store_true", help="deprecated, no effect: every sandbox VM runs as root of its user namespace")
    a = ap.parse_args()
    a.root_users = ROOT_USERS

    task_dir = a.task.resolve()
    if a.wall_timeout is None:
        a.wall_timeout = float(tomllib.loads((task_dir / "task.toml").read_text()).get("agent", {}).get("timeout_sec", 28800))
    plan = bridge.plan_task(task_dir, hoist_oracle_apt=a.hoist_oracle_apt or a.mode == "oracle", root_users=a.root_users,
                            custom_size=a.custom_size)
    OUT.mkdir(parents=True, exist_ok=True)
    result: dict = {"task": plan.task, "mode": a.mode, "root_users": a.root_users, "instance": plan.instance, "notes": plan.notes, "unsupported": plan.unsupported,
                    "sandbox_summary": {"packages": plan.sandbox["packages"], "setup_steps": len(plan.sandbox["setup"]), "env_keys": sorted(plan.sandbox["env"])},
                    "layout": plan.sandbox["layout"], "bootstrap_steps": len(plan.bootstrap), "seed_files": len(plan.seeds),
                    "verifier_bootstrap_steps": len(plan.verifier_bootstrap), "verifier_seed_files": len(plan.verifier_seeds)}
    if a.mode == "plan":
        out = {**result, "sandbox": {**plan.sandbox, "files": [f["path"] for f in plan.sandbox["files"]]}, "bootstrap": plan.bootstrap,
               "verifier_script": bridge.verifier_script(plan, bundle=False, root_users=a.root_users)}
        print(json.dumps(out, indent=2))
        return 0

    key = make_agent_key(plan.task, a.mode)
    result["agent_key"] = key
    t0 = time.time()
    run: dict = {}
    t_s = t0

    def get_run() -> dict:
        nonlocal run
        for i in range(6):   # a transient 5xx must not end a paid run's bookkeeping
            try:
                run = call("GET", f"/v2/agents/{key}/runs/{run['id']}", timeout=120)
                return run
            except Interrupted:
                raise
            except Exception as e:  # noqa: BLE001
                print("poll:", e, file=sys.stderr)
                time.sleep(10 * (i + 1))
        return run

    def stop_run(wait_s: float) -> None:
        """Aborts the run (POST /v2/agents/:key/abort) and waits for it to be terminal; its verify step may still run."""
        if not run.get("id") or run.get("status") in TERMINAL:
            return
        try:
            result["abort"] = call("POST", f"/v2/agents/{key}/abort", {}, timeout=120)
        except Exception as e:  # noqa: BLE001
            result["abort"] = {"error": f"{type(e).__name__}: {e}"[:500]}
        end = time.time() + wait_s
        while time.time() < end and run.get("status") not in TERMINAL:
            time.sleep(5)
            get_run()
    repo = call("POST", "/v2/repos", {"name": key})
    repo_id = repo["repoId"]
    signal.signal(signal.SIGTERM, _on_signal)   # from here on a signal cancels the run and deletes the agent and repo
    signal.signal(signal.SIGINT, _on_signal)
    try:
        instructions = f"You are working in a Linux sandbox. The task's working directory is {plan.workdir}. Use the bash tool."
        cached = bridge.apply_cached_recommends(plan)
        agent = bridge.put_agent(key, plan, a.model, a.effort, instructions, repo_id, ["bash"], root_users=a.root_users)
        holder = agent["id"]
        st = bridge.wait_env(key)
        result["env"] = {k: st.get(k) for k in ("state", "buildMs", "snapshotBytes", "envKey")}
        if st.get("state") != "ready":
            result["env"]["error"] = st.get("error")
            result["outcome"] = "env_failed"
            return finish(result, plan, 1)

        def rebuild(system: list[str]) -> dict:
            prev = (call("GET", f"/v2/agents/{key}").get("sandboxStatus") or {}).get("envKey")
            saved = plan.sandbox["packages"]["system"]
            plan.sandbox["packages"]["system"] = system
            try:
                bridge.put_agent(key, plan, a.model, a.effort, instructions, repo_id, ["bash"], root_users=a.root_users)
            finally:
                plan.sandbox["packages"]["system"] = saved
            return bridge.wait_env(key, not_env=prev)

        t_r = time.time()
        added = bridge.resolve_recommends(key, plan, rebuild)
        result["apt_recommends"] = {"cached": cached, "added": added, "s": round(time.time() - t_r, 1)}
        if added:
            st = call("GET", f"/v2/agents/{key}").get("sandboxStatus") or {}
            result["env"]["rebuilt"] = {k: st.get(k) for k in ("state", "buildMs", "snapshotBytes", "envKey")}
        t_env = time.time()
        bridge.seed_repo(repo_id, plan.seeds, holder)
        steps = []
        for s in plan.bootstrap:
            # runtime steps include what the build cannot do as uid 1000 (coq-block-bound: an 18-minute opam build)
            r = bridge.bash(key, f"cd {s['cwd']} && {s['command']}", BOOTSTRAP_TIMEOUT)
            # a long command runs detached and its stderr is folded into stdout: keep the tail of both
            steps.append({"cmd": s["command"][:200], "exit": r["exitCode"], "out": ((r["stdout"] or "") + (r["stderr"] or ""))[-1500:], "error": r.get("error")})
            if r["exitCode"] != 0:
                result["bootstrap"] = steps
                result["outcome"] = "bootstrap_failed"
                return finish(result, plan, 1)
        result["bootstrap"] = steps
        t_boot = time.time()
        vfiles = bridge.verifier_files(plan, task_dir)
        if a.mode == "oracle":
            # No model run, so no run-level verify: solve.sh and the verifier go through workflow wf.bash, on the
            # same layout the agent's bash would see.
            bridge.seed_repo(repo_id, [bridge.file_put("/solution/" + rel, f) for rel, f in bridge.collect_files(task_dir / "solution")], holder)
            t_s = time.time()
            r = bridge.bash(key, f"cd {plan.workdir} && bash /solution/solve.sh", 1170)
            result["solve"] = {"exit": r["exitCode"], "s": round(time.time() - t_s, 1), "tail": (r["stdout"] + r["stderr"])[-1500:]}
            t_v = time.time()
            bridge.seed_repo(repo_id, vfiles, holder)
            v = bridge.bash(key, bridge.verifier_script(plan, bundle=False, root_users=a.root_users), plan.verifier_timeout + 1170)
            result["verifier"] = {"exit": v["exitCode"], "tail": (v["stdout"] + v["stderr"])[-1800:], "error": v["error"], "s": round(time.time() - t_v, 1)}
        else:
            # The verifier is the run's own verify step. Its files go in before the run as one encrypted bundle the
            # agent cannot read (Harbor uploads tests/ only after the agent); the verify step alone gets the key.
            with tempfile.TemporaryDirectory() as td:
                enc, bundle_key = bridge.seal_bundle(vfiles, Path(td))
                bridge.seed_repo(repo_id, [{"path": bridge.BUNDLE, "file": str(enc), "mode": 0o600}], holder)
            script = bridge.verifier_script(plan, bundle=True, root_users=a.root_users)
            verify = {"command": script, "timeoutSeconds": min(1170, plan.verifier_timeout + 300), "env": {"CR_BUNDLE_KEY": bundle_key}}
            t_s = time.time()
            # wait=false: the run id comes back at once, so a timeout or a signal can always cancel it
            run = call("POST", f"/v2/agents/{key}/runs", {"prompt": plan.instruction, "spendLimitUsd": a.spend, "maxSteps": a.max_steps,
                                                         "whileRunning": "queue", "wait": False, "verify": verify}, timeout=300)
            result["run"] = {"id": run.get("id"), "status": run.get("status")}
            deadline = t_s + a.wall_timeout
            while run.get("status") not in TERMINAL and time.time() < deadline:
                time.sleep(min(15, max(1, deadline - time.time())))
                get_run()
            if run.get("status") not in TERMINAL:
                result["wall_timeout"] = True
                stop_run(plan.verifier_timeout + 900)
            record_run(result, key, run, t_s, a.wall_timeout)
            vr = run.get("verification") or {}
            result["verifier"] = {"status": vr.get("status"), "exit": vr.get("exitCode"), "durationMs": vr.get("durationMs"), "error": vr.get("error"),
                                  "tail": ((vr.get("stdout") or "") + (vr.get("stderr") or ""))[-1800:]}
        result["verifier"]["reward"] = bridge.read_reward(repo_id)
        if result["verifier"]["reward"].get("reward") != 1.0:
            result["verifier"]["failed_checks"] = bridge.read_failed_checks(repo_id)
        # like Harbor, still graded after an agent timeout; `wall_timeout: true` stays as a separate flag
        result["outcome"] = "pass" if result["verifier"]["reward"].get("reward") == 1.0 else "fail"
        result["timing_s"] = {"translate": plan.translate_s, "env_build": round(t_env - t0, 1), "bootstrap": round(t_boot - t_env, 1), "total": round(time.time() - t0, 1)}
        return finish(result, plan, 0)
    except Exception as e:  # noqa: BLE001  -- recorded, not lost (atrx-vep-crispr: a 502 mid-verifier)
        result["outcome"] = "interrupted" if isinstance(e, Interrupted) else "error"
        result["error"] = f"{type(e).__name__}: {e}"[:2000]
        result["run_started"] = bool(run.get("id"))
        if run.get("id"):
            try:
                stop_run(60 if isinstance(e, Interrupted) else 600)
            except Exception as e2:  # noqa: BLE001
                result["abort_error"] = f"{type(e2).__name__}: {e2}"[:500]
            record_run(result, key, run, t_s, a.wall_timeout)
        result.setdefault("timing_s", {})["total"] = round(time.time() - t0, 1)
        finish(result, plan, 1)
        if isinstance(e, Interrupted):
            return 130
        raise
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)   # a signal now must not cut the deletes short
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        if not a.keep:
            try:
                call("DELETE", f"/v2/agents/{key}")
            except Exception as e:  # noqa: BLE001
                print("cleanup:", e, file=sys.stderr)
            try:
                call("DELETE", f"/v2/repos/{repo_id}")
            except Exception:
                pass


def record_run(result: dict, key: str, run: dict, t_s: float, wall_timeout: float) -> None:
    usage = run.get("usage") or {}
    result["run"] = {k: run.get(k) for k in ("id", "status", "usage", "turns", "text", "error", "code")}
    result["run"]["costUsd"] = usage.get("costUsd")
    result["run"]["tokens"] = {"input": usage.get("inputTokens"), "cached": usage.get("cacheReadTokens"),
                               "cacheWrite": usage.get("cacheWriteTokens"), "output": usage.get("outputTokens")}
    tc = run.get("toolCalls")
    result["run"]["toolCalls"] = len(tc) if isinstance(tc, list) else None
    result["run"]["s"] = round(time.time() - t_s, 1)
    result["run"]["wallTimeoutS"] = wall_timeout
    result["run"]["eventCounts"] = event_counts(key, run["id"])


def event_counts(key: str, run_id: str) -> dict | None:
    """Counts the run's events by type (turns are not on the run record). Best effort: None if the feed fails."""
    counts: dict[str, int] = {}
    after = 0
    try:
        for _ in range(500):
            page = call("GET", f"/v2/agents/{key}/events?after={after}&runId={run_id}&limit=1000", timeout=120)
            evs = page.get("events") or []
            for e in evs:
                counts[e.get("type", "?")] = counts.get(e.get("type", "?"), 0) + 1
            if not evs or page.get("nextAfter") in (None, after):
                break
            after = page["nextAfter"]
    except Exception as e:  # noqa: BLE001
        print("events:", e, file=sys.stderr)
        return None
    return counts


def finish(result: dict, plan, code: int) -> int:
    if bridge.SEED_RETRIES:
        result["seed_retries"] = bridge.SEED_RETRIES
    if bridge.WORKFLOW_RETRIES:
        result["retries"] = bridge.WORKFLOW_RETRIES
    path = OUT / f"{result['task']}.{result['mode']}.json"
    path.write_text(json.dumps(result, indent=2))
    print(json.dumps({k: result.get(k) for k in ("task", "mode", "outcome", "timing_s")}), "->", path)
    return code


if __name__ == "__main__":
    sys.exit(main())
