#!/usr/bin/env python3
"""Stands in for `python -m camelrun_native.run agent` in fullrun.py --dry-run. No network.
FAKE_PLAN (JSON file): {"<task>": [attempt1, attempt2, ...]}, each {"outcome", "cost", "sleep", "run": bool, "nojson": bool, "crash": bool,
"run_status": str, "run_error": dict}  (run_error e.g. the Muse 429: {"code": "model_error", "message": "429: ...", "providerError": "rate_limited"}).
Plans are keyed by task, or by "<stage>/<task>" to differ per stage. FULLRUN_BRIDGE (set by fullrun.py) picks the camelrun_native checkout.
FAKE_EVENTS: append-only log of start/end lines (for concurrency checks)."""
import json, os, sys, time, types
from pathlib import Path

BRIDGE = Path(os.environ.get("FULLRUN_BRIDGE") or Path.home() / "agent-runtime-worktrees/bench-native-env/examples/bench/native-env")
if str(BRIDGE) not in sys.path:
    sys.path.insert(0, str(BRIDGE))
from camelrun_native import bridge as B, run as R

args = sys.argv[1:]
task = Path(args[1]).name
model = args[args.index("--model") + 1] if "--model" in args else "azure/gpt-6-luna"
effort = args[args.index("--effort") + 1] if "--effort" in args else None
spend = float(args[args.index("--spend") + 1])
# older bridges: flag or CAMELRUN_ROOT_USERS; current bridge: always root users (run.ROOT_USERS), mirror whichever is present
root_users = (("--root-users" in args) or R.env_root_users()) if hasattr(R, "env_root_users") else R.ROOT_USERS
assert "CAMELRUN_API_KEY" not in os.environ, "dry run must not see the API key"
out = Path(os.environ["NATIVE_OUT"]); stage = out.name
events = Path(os.environ.get("FAKE_EVENTS", out / "fake-events.log"))
plan = json.loads(Path(os.environ["FAKE_PLAN"]).read_text()) if os.environ.get("FAKE_PLAN") else {}
prior = sum(1 for l in events.read_text().splitlines() if l.split()[1:3] == ["start", f"{stage}/{task}"]) if events.exists() else 0
specs = plan.get(f"{stage}/{task}", plan.get(task, [{}]))
spec = {"outcome": "pass", "cost": 0.1, "sleep": 0.5, "run": True, **specs[min(prior, len(specs) - 1)]}
stub_plan = types.SimpleNamespace(sandbox={"instanceType": "standard-2"})
payload = B.agent_payload(stub_plan, model, effort, f"dry-run {task}", "repo_fake", ["bash"], root_users=root_users)

def ev(kind):
    with open(events, "a") as f:
        f.write(f"{time.time():.3f} {kind} {stage}/{task} {os.getpid()}\n")

ev("start")
time.sleep(spec["sleep"])
if spec.get("crash"):
    ev("end"); raise RuntimeError("fake pre-run crash")
if not spec.get("nojson"):
    j = {"task": task, "mode": "agent", "root_users": root_users, "agent_payload": payload, "outcome": spec["outcome"], "spend_cap": spend}
    if spec["run"]:
        j["run"] = {"id": "run_fake", "status": spec.get("run_status", "failed" if spec.get("run_error") else "completed"), "costUsd": spec["cost"]}
        if spec.get("run_error"):
            j["run"]["error"] = spec["run_error"]
    (out / f"{task}.agent.json").write_text(json.dumps(j))
ev("end")
