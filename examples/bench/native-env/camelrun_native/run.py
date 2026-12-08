"""CLI: python -m camelrun_native.run {plan|oracle|agent} <task-dir> [options]. The key is read from CAMELRUN_API_KEY."""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from pathlib import Path

from . import bridge
from .api import call

OUT = Path(os.environ.get("NATIVE_OUT", Path.home() / "camelrun-reports/bench-native-env/jobs"))


def slug(name: str) -> str:
    return re.sub(r"[^a-z0-9-]", "-", name.lower())[:40]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["plan", "oracle", "agent"])
    ap.add_argument("task", type=Path)
    ap.add_argument("--model", default="azure/gpt-6-luna")
    ap.add_argument("--effort")
    ap.add_argument("--spend", type=float, default=1.0, help="run spend limit, USD (agent mode)")
    ap.add_argument("--max-steps", type=int, default=150)
    ap.add_argument("--keep", action="store_true", help="keep the agent and repo")
    ap.add_argument("--hoist-oracle-apt", action="store_true", help="oracle mode: install the apt packages solve.sh installs into the environment")
    a = ap.parse_args()

    task_dir = a.task.resolve()
    plan = bridge.plan_task(task_dir, hoist_oracle_apt=a.hoist_oracle_apt or a.mode == "oracle")
    OUT.mkdir(parents=True, exist_ok=True)
    result: dict = {"task": plan.task, "mode": a.mode, "instance": plan.instance, "notes": plan.notes, "unsupported": plan.unsupported,
                    "sandbox_summary": {"packages": plan.sandbox["packages"], "setup_steps": len(plan.sandbox["setup"]), "env_keys": sorted(plan.sandbox["env"])},
                    "bootstrap_steps": len(plan.bootstrap), "seed_files": len(plan.seeds),
                    "verifier_bootstrap_steps": len(plan.verifier_bootstrap), "verifier_seed_files": len(plan.verifier_seeds)}
    if a.mode == "plan":
        print(json.dumps({**result, "sandbox": {**plan.sandbox, "files": [f["path"] for f in plan.sandbox["files"]]}, "bootstrap": plan.bootstrap, "verifier_bootstrap": plan.verifier_bootstrap, "verifier_mounts": plan.verifier_mounts}, indent=2))
        return 0

    key = f"bn-{slug(plan.task)}-{a.mode}-{int(time.time()) % 100000}"
    t0 = time.time()
    repo = call("POST", "/v2/repos", {"name": key})
    repo_id = repo["repoId"]
    try:
        instructions = f"You are working in a Linux sandbox. The task's working directory is {plan.workdir}. Use the bash tool."
        cached = bridge.apply_cached_recommends(plan)
        agent = bridge.put_agent(key, plan, a.model, a.effort, instructions, repo_id, ["bash"])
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
                bridge.put_agent(key, plan, a.model, a.effort, instructions, repo_id, ["bash"])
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
            r = bridge.bash(key, f"cd {s['cwd']} && {s['command']}", 1170)
            # a long command runs detached and its stderr is folded into stdout: keep the tail of both
            steps.append({"cmd": s["command"][:200], "exit": r["exitCode"], "out": ((r["stdout"] or "") + (r["stderr"] or ""))[-1500:], "error": r.get("error")})
            if r["exitCode"] != 0:
                result["bootstrap"] = steps
                result["outcome"] = "bootstrap_failed"
                return finish(result, plan, 1)
        result["bootstrap"] = steps
        if a.mode == "oracle":
            bridge.upload_dir(repo_id, task_dir / "solution", "/solution", holder)
            t_s = time.time()
            r = bridge.bash(key, f"cd {plan.workdir} && bash /solution/solve.sh", 1170)
            result["solve"] = {"exit": r["exitCode"], "s": round(time.time() - t_s, 1), "tail": (r["stdout"] + r["stderr"])[-1500:]}
        else:
            t_s = time.time()
            run = call("POST", f"/v2/agents/{key}/runs", {"prompt": plan.instruction, "spendLimitUsd": a.spend, "maxSteps": a.max_steps, "whileRunning": "queue", "wait": True}, timeout=3600)
            result["run"] = {k: run.get(k) for k in ("id", "status", "costUsd", "usage", "turns", "text")}
            result["run"]["s"] = round(time.time() - t_s, 1)
        v = bridge.run_verifier(key, repo_id, task_dir, plan, holder)
        result["verifier"] = {"head": v["stdout"][:600], "reward": v["reward"], "exit": v["exitCode"], "tail": (v["stdout"])[-1800:], "error": v["error"], "bootstrap": v.get("bootstrap")}
        result["outcome"] = "pass" if v["reward"].get("reward") == 1.0 else "fail"
        result["timing_s"] = {"env_build": round(t_env - t0, 1), "total": round(time.time() - t0, 1)}
        return finish(result, plan, 0)
    except Exception as e:  # noqa: BLE001  -- recorded, not lost (atrx-vep-crispr: a 502 mid-verifier)
        result["outcome"] = "error"
        result["error"] = f"{type(e).__name__}: {e}"[:2000]
        result["timing_s"] = {"total": round(time.time() - t0, 1)}
        finish(result, plan, 1)
        raise
    finally:
        if not a.keep:
            try:
                call("DELETE", f"/v2/agents/{key}")
            except Exception as e:  # noqa: BLE001
                print("cleanup:", e, file=sys.stderr)
            try:
                call("DELETE", f"/v2/repos/{repo_id}")
            except Exception:
                pass


def finish(result: dict, plan, code: int) -> int:
    if bridge.SEED_RETRIES:
        result["seed_retries"] = bridge.SEED_RETRIES
    path = OUT / f"{result['task']}.{result['mode']}.json"
    path.write_text(json.dumps(result, indent=2))
    print(json.dumps({k: result.get(k) for k in ("task", "mode", "outcome", "timing_s")}), "->", path)
    return code


if __name__ == "__main__":
    sys.exit(main())
