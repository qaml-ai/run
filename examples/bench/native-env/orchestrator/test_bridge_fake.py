"""Fake-API test of run.py agent mode: wall timeout and SIGTERM both abort the run and delete agent + repo.
No network: camelrun_native.run.call and the bridge helpers are replaced. Usage: python3 test_bridge_fake.py"""
import json, os, signal, sys, tempfile, threading, types
from pathlib import Path

BRIDGE = Path.home() / "agent-runtime-worktrees/bench-native-env/examples/bench/native-env"
sys.path.insert(0, str(BRIDGE))
out = Path(tempfile.mkdtemp())
os.environ["NATIVE_OUT"] = str(out)
os.environ.pop("CAMELRUN_API_KEY", None)   # prove nothing can reach the real API
from camelrun_native import run as R, bridge as B

calls = []
bodies = []
state = {"status": "running"}

def fake_call(method, path, body=None, timeout=900):
    calls.append((method, path))
    bodies.append((method, path, body))
    if path == "/v2/repos": return {"repoId": "repo_x"}
    if method == "PUT" and path.startswith("/v2/agents/"): return {"id": "agt_x"}
    if path.endswith("/abort"): state["status"] = "cancelled"; return {"aborted": True}
    if method == "POST" and path.endswith("/runs"): return {"id": "run_x", "status": "queued"}
    if "/runs/run_x" in path:
        return {"id": "run_x", "status": state["status"], "toolCalls": [{}, {}, {}],
                "usage": {"costUsd": 0.5, "inputTokens": 100, "cacheReadTokens": 80, "outputTokens": 7},
                "verification": {"status": "passed", "exitCode": 0}}
    if "/events" in path: return {"events": [] if "after=1" in path else [{"type": "tool_call_start"}], "nextAfter": 1}
    if method == "DELETE": return {}
    raise AssertionError(path)

R.call = fake_call
B.call = fake_call
plan = types.SimpleNamespace(task="fake-task", instance="standard-1", notes=[], unsupported=[], sandbox={"packages": {"system": []}, "setup": [], "env": {}, "layout": {}, "files": []},
                             bootstrap=[], seeds=[], verifier_bootstrap=[], verifier_seeds=[], verifier_fresh=[], shadowed=[], artifacts=[], verifier_prefix="", workdir="/app", instruction="do it", verifier_timeout=1, translate_s=0)
B.plan_task = lambda *a, **k: plan
B.apply_cached_recommends = lambda p: []
B.wait_env = lambda *a, **k: {"state": "ready"}
B.resolve_recommends = lambda *a, **k: []
B.seed_repo = lambda *a, **k: None
B.verifier_files = lambda *a, **k: []
B.seal_bundle = lambda files, td: (td / "x.enc", "k")
B.read_reward = lambda repo: {"reward": None}
task = Path(tempfile.mkdtemp()); (task / "task.toml").write_text("[agent]\ntimeout_sec = 2.0\n")

def go(argv):
    calls.clear(); bodies.clear(); state["status"] = "running"
    sys.argv = ["run", "agent", str(task), "--spend", "1"] + argv
    rc = R.main()
    return rc, json.loads((out / "fake-task.agent.json").read_text())

def check(name, cond):
    print(("PASS " if cond else "FAIL ") + name)
    if not cond: sys.exit(1)

# 1. wall timeout from task.toml (2 s) + default non-root payload
rc, j = go([])
put_body = next(b for m, p, b in bodies if m == "PUT" and p.startswith("/v2/agents/"))
run_body = next(b for m, p, b in bodies if m == "POST" and p.endswith("/runs"))
check("default: no workspace.rootUsers in PUT /v2/agents", "workspace" not in put_body and j["root_users"] is False)
check("default: verifier_script keeps unshare -Urm + /run tmpfs", "unshare -Urm" in run_body["verify"]["command"] and "tmpfs /run" in run_body["verify"]["command"])
check("wall timeout: default from task.toml = 2.0", j["run"]["wallTimeoutS"] == 2.0)
check("wall timeout: abort posted", ("POST", "/v2/agents/" + j["agent_key"] + "/abort") in calls)
check("wall timeout: recorded, outcome stays reward-based (no reward -> fail)", j.get("wall_timeout") is True and j["outcome"] == "fail" and j["run"]["status"] == "cancelled")
check("wall timeout: agent and repo deleted", ("DELETE", "/v2/agents/" + j["agent_key"]) in calls and ("DELETE", "/v2/repos/repo_x") in calls)
B.read_reward = lambda repo: {"reward": 1.0}
rc, j = go([])
check("wall timeout: reward 1.0 -> outcome pass, flag kept", j.get("wall_timeout") is True and j["outcome"] == "pass")
B.read_reward = lambda repo: {"reward": None}
check("record: tokens/toolCalls/eventCounts", j["run"]["tokens"]["cached"] == 80 and j["run"]["toolCalls"] == 3 and j["run"]["eventCounts"] == {"tool_call_start": 1})

# 1b. --root-users flag and CAMELRUN_ROOT_USERS=1 env var
rc, j = go(["--root-users"])
put_body = next(b for m, p, b in bodies if m == "PUT" and p.startswith("/v2/agents/"))
run_body = next(b for m, p, b in bodies if m == "POST" and p.endswith("/runs"))
check("--root-users: workspace={rootUsers: true} in PUT /v2/agents", put_body.get("workspace") == {"rootUsers": True} and j["root_users"] is True)
check("--root-users: verifier_script omits unshare -Urm and /run tmpfs", "unshare -Urm" not in run_body["verify"]["command"] and "tmpfs /run" not in run_body["verify"]["command"])

os.environ["CAMELRUN_ROOT_USERS"] = "1"
try:
    rc, j = go([])
    put_body = next(b for m, p, b in bodies if m == "PUT" and p.startswith("/v2/agents/"))
    check("CAMELRUN_ROOT_USERS=1: workspace={rootUsers: true} in PUT /v2/agents", put_body.get("workspace") == {"rootUsers": True} and j["root_users"] is True)
finally:
    os.environ.pop("CAMELRUN_ROOT_USERS", None)

# 2. SIGTERM mid-run (wall timeout 600 s)
threading.Timer(1.0, lambda: os.kill(os.getpid(), signal.SIGTERM)).start()
rc, j = go(["--wall-timeout", "600"])
check("SIGTERM: rc 130, outcome interrupted", rc == 130 and j["outcome"] == "interrupted" and j["run_started"] is True)
check("SIGTERM: abort posted", any(p.endswith("/abort") for _, p in calls))
check("SIGTERM: agent and repo deleted", ("DELETE", "/v2/agents/" + j["agent_key"]) in calls and ("DELETE", "/v2/repos/repo_x") in calls)
check("SIGTERM: run cost recorded", j["run"]["costUsd"] == 0.5)

# 3. same-second agent_key uniqueness + length bound
k1 = R.make_agent_key("interleaved-vigenere", "agent", now=1765334028.0)
k2 = R.make_agent_key("interleaved-vigenere", "agent", now=1765334028.0)
check("agent_key: two keys in same second differ and <= 64 chars", k1 != k2 and len(k1) <= 64 and len(k2) <= 64)
print("all bridge fake tests passed")
