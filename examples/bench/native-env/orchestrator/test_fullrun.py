#!/usr/bin/env python3
"""Dry-run tests for fullrun.py with fake_runner.py (no API calls, no key). Usage: python3 test_fullrun.py"""
import json, os, signal, subprocess, sys, tempfile, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
FAILS = []


def check(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail else ""))
    if not cond:
        FAILS.append(name)


def setup(plan=None):
    root = Path(tempfile.mkdtemp(prefix="fr-test-"))
    (root / "plan.json").write_text(json.dumps(plan or {}))
    env = {k: v for k, v in os.environ.items() if k != "CAMELRUN_API_KEY"}
    env.update(FAKE_PLAN=str(root / "plan.json"), FAKE_EVENTS=str(root / "events.log"))
    return root, env


def cmd(root, *extra):
    return [sys.executable, str(HERE / "fullrun.py"), "--dry-run", "--root", str(root), "--tick", "0.2", "--status-every", "1", *extra]


def events(root):
    p = root / "events.log"
    rows = [l.split() for l in p.read_text().splitlines()] if p.exists() else []
    return [(float(t), k, job) for t, k, job, _ in rows]


def starts(root):
    out = {}
    for _, k, job in events(root):
        if k == "start":
            out[job] = out.get(job, 0) + 1
    return out


def max_overlap(root):
    cur = best = 0
    for _, k, _ in sorted(events(root)):
        cur += 1 if k == "start" else -1
        best = max(best, cur)
    return best


tasks8 = ",".join(f"t{i}" for i in range(1, 9))

# 1. concurrency + stage priority + crash/restart without duplicates
root, env = setup({f"t{i}": [{"sleep": 1.5}] for i in range(1, 9)})
p = subprocess.Popen(cmd(root, "--stages", "luna,sol", "--tasks", tasks8, "--concurrency", "3"), env=env, stdout=subprocess.DEVNULL)
time.sleep(2.0)
p.send_signal(signal.SIGKILL); p.wait()
running_at_kill = sum(1 for v in json.loads((root / "state.json").read_text())["jobs"].values() if v["status"] == "running")
r = subprocess.run(cmd(root, "--stages", "luna,sol", "--tasks", tasks8, "--concurrency", "3"), env=env, capture_output=True, text=True, timeout=120)
s = starts(root)
check("crash/restart: orchestrator killed with jobs running", running_at_kill > 0, f"{running_at_kill} running at SIGKILL")
check("crash/restart: every (stage,task) launched exactly once", len(s) == 16 and set(s.values()) == {1}, f"{len(s)} jobs, counts {sorted(set(s.values()))}")
check("crash/restart: restart adopted running jobs", "adopted" in r.stdout and "adopted 0" not in r.stdout, r.stdout.splitlines()[0][-60:] if r.stdout else "")
check("concurrency: max 3 at once, and 3 reached", max_overlap(root) == 3, f"max overlap {max_overlap(root)}")
order = [l.split("launch ")[1].split()[0] for l in (root / "progress.md").read_text().splitlines() if ": launch " in l]
check("priority: all luna launched before any sol (launch order)", order[:8] == [f"luna/t{i}" for i in range(1, 9)] and all(o.startswith("sol/") for o in order[8:]), " ".join(order))
check("status.txt and progress.md written", (root / "status.txt").exists() and (root / "progress.md").read_text().count("launch ") == 16)

# 2. resume: a job JSON or a finished state entry is never relaunched
root, env = setup()
(root / "jobs/luna").mkdir(parents=True)
(root / "jobs/luna/t1.agent.json").write_text(json.dumps({"outcome": "fail", "run": {"id": "r", "costUsd": 0.2}}))
(root / "state.json").write_text(json.dumps({"jobs": {"luna/t2": {"status": "finished", "attempts": 1, "history": [], "outcome": "pass"}}}))
subprocess.run(cmd(root, "--stages", "luna", "--tasks", "t1,t2,t3"), env=env, capture_output=True, timeout=60)
s = starts(root)
check("resume: t1 (job JSON) and t2 (finished in state) skipped, t3 run", s == {"luna/t3": 1}, str(s))

# 3. retry rule
plan = {"a": [{"outcome": "env_failed", "run": False}, {}],
        "b": [{"outcome": "env_failed", "run": False}, {"outcome": "env_failed", "run": False}],
        "c": [{"outcome": "error", "cost": 0.3}],                   # run existed and spent: never retried
        "d": [{"outcome": "bootstrap_failed", "run": False}, {}],
        "e": [{"crash": True}, {}],                                  # traceback, no JSON: failed before the run
        "f": [{"nojson": True}, {}],                                 # vanished without JSON or traceback (SIGKILL?): not retried
        "g": [{"outcome": "fail", "cost": 1.0}]}
root, env = setup(plan)
subprocess.run(cmd(root, "--stages", "luna", "--tasks", ",".join(plan)), env=env, capture_output=True, timeout=60)
s = {k.split("/")[1]: v for k, v in starts(root).items()}
check("retry: pre-run infra retried once (a,b,d,e), spent/unknown never (c,f,g)", s == {"a": 2, "b": 2, "c": 1, "d": 2, "e": 2, "f": 1, "g": 1}, str(s))
st = json.loads((root / "state.json").read_text())["jobs"]
check("retry: b final env_failed after 2 attempts", st["luna/b"]["outcome"] == "env_failed" and st["luna/b"]["attempts"] == 2)
check("retry: first attempt's JSON kept as attempt1", (root / "jobs/luna/a.agent.attempt1.json").exists() and st["luna/a"]["outcome"] == "pass")

# 4. spend guard: smoke $3 counted; budget 12, luna cap 5, each job $1 -> launches while spent+5 <= 12 -> 5 jobs, one at a time
root, env = setup({f"t{i}": [{"cost": 1.0, "sleep": 0.3}] for i in range(1, 9)})
(root / "jobs/smoke-luna").mkdir(parents=True)
(root / "jobs/smoke-luna/music-harmony.agent.json").write_text(json.dumps({"run": {"costUsd": None, "usage": {"costUsd": 3.0}}}))
r = subprocess.run(cmd(root, "--stages", "luna,sol", "--tasks", tasks8, "--concurrency", "6", "--budget-stop", "12", "--caps", "luna=5,sol=25"),
                   env=env, capture_output=True, text=True, timeout=60)
s = starts(root)
check("spend guard: exactly 5 luna jobs, no sol (cap 25 never fits)", len(s) == 5 and all(k.startswith("luna/") for k in s), str(sorted(s)))
check("spend guard: reserve keeps it to 1 at a time", max_overlap(root) == 1)
check("spend guard: decision logged", "spend guard" in (root / "progress.md").read_text())
root, env = setup()
(root / "jobs/smoke-luna").mkdir(parents=True)
(root / "jobs/smoke-luna/x.agent.json").write_text(json.dumps({"run": {"costUsd": 12.0}}))
r = subprocess.run(cmd(root, "--stages", "luna", "--tasks", tasks8, "--budget-stop", "12"), env=env, capture_output=True, text=True, timeout=60)
check("spend guard: spent >= budget-stop launches nothing", starts(root) == {} and "no more launches" in r.stdout)

# 5. a second orchestrator on the same root refuses to start
root, env = setup({"t1": [{"sleep": 2}]})
p = subprocess.Popen(cmd(root, "--stages", "luna", "--tasks", "t1"), env=env, stdout=subprocess.DEVNULL)
time.sleep(0.7)
r2 = subprocess.run(cmd(root, "--stages", "luna", "--tasks", "t1"), env=env, capture_output=True, text=True, timeout=30)
p.wait(timeout=30)
check("lock: second orchestrator exits 2", r2.returncode == 2 and starts(root) == {"luna/t1": 1})

# 6. --root-users reaches agent create payload; default omits it
root, env = setup({"t1": [{"sleep": 0.1}]})
env.pop("CAMELRUN_ROOT_USERS", None)
subprocess.run(cmd(root, "--stages", "luna", "--tasks", "t1"), env=env, capture_output=True, timeout=30)
j_def = json.loads((root / "jobs/luna/t1.agent.json").read_text())
check("default: no workspace.rootUsers in payload", j_def.get("root_users") is False and "workspace" not in j_def.get("agent_payload", {}), str(j_def.get("agent_payload")))

root, env = setup({"t1": [{"sleep": 0.1}]})
env.pop("CAMELRUN_ROOT_USERS", None)
subprocess.run(cmd(root, "--stages", "luna", "--tasks", "t1", "--root-users"), env=env, capture_output=True, timeout=30)
j_ru = json.loads((root / "jobs/luna/t1.agent.json").read_text())
check("--root-users: workspace.rootUsers=true in payload", j_ru.get("root_users") is True and j_ru.get("agent_payload", {}).get("workspace") == {"rootUsers": True}, str(j_ru.get("agent_payload")))

root, env = setup({"t1": [{"sleep": 0.1}]})
env["CAMELRUN_ROOT_USERS"] = "1"
subprocess.run(cmd(root, "--stages", "luna", "--tasks", "t1"), env=env, capture_output=True, timeout=30)
j_env = json.loads((root / "jobs/luna/t1.agent.json").read_text())
check("CAMELRUN_ROOT_USERS=1: workspace.rootUsers=true in payload", j_env.get("root_users") is True and j_env.get("agent_payload", {}).get("workspace") == {"rootUsers": True}, str(j_env.get("agent_payload")))

# 7. task selection: default 23, comma list as given, --tasks all = runnable dirs only (skips with reasons)
sys.path.insert(0, str(HERE))
import fullrun as F
TD = F.TASKS_DIR
EXPECT_SKIP = {"ctr-optimization", "cumulative-layout-shift", "freight-dispatch-shift", "heat-pump-warranty", "intrastat-meldung",
               "kv-live-surgery", "legacy-utility-triage", "live-database-cutover", "medical-claims-processing", "nextjs-performance",
               "payments-pipeline-fix",                                                     # sidecars (11)
               "distributed-dedup", "formal-crypto", "lake-temp-glm", "shadow-relay", "wdm-design", "jax-speedrun-gpu",
               "math-eval-grader", "fp8-rmsnorm-gemm"}                                     # cpus>4 and/or gpus>0 (+8)
n_dirs = sum(1 for d in TD.iterdir() if (d / "task.toml").is_file())


def lst(*extra):
    env = {k: v for k, v in os.environ.items() if k != "CAMELRUN_API_KEY"}
    return subprocess.run([sys.executable, str(HERE / "fullrun.py"), "--list", *extra], env=env, capture_output=True, text=True, timeout=30)


r = lst()
check("select default: 23 = PARITY16 + ROOT7, in order", r.stdout.strip().splitlines()[-1] == "23 task(s): " + " ".join(F.PARITY16 + F.ROOT7), r.stdout[-80:])
r = lst("--tasks", "t2,t1, music-harmony")
check("select comma list: kept as given, no notes", r.stdout.strip().splitlines() == ["3 task(s): t2 t1 music-harmony"], r.stdout)
r = lst("--tasks", "music-harmony,distributed-dedup,freight-dispatch-shift")
warns = [l for l in r.stdout.splitlines() if l.startswith("warning:")]
check("select comma list: skipped tasks still allowed, with warning+reason",
      r.stdout.strip().endswith("3 task(s): music-harmony distributed-dedup freight-dispatch-shift") and len(warns) == 2
      and "cpus=8 > 4" in warns[0] and "sidecar service(s) event-feed" in warns[1], str(warns))
sel, notes = F.select_tasks("all")
skips = {l.split()[1].rstrip(":"): l for l in notes if l.startswith("skip ")}
check("select all: 66 task dirs", n_dirs == 66, str(n_dirs))
check("select all: 19 skipped = the 11 sidecar + 8 cpu/gpu tasks", set(skips) == EXPECT_SKIP, str(sorted(set(skips) ^ EXPECT_SKIP)))
check("select all: 47 selected, disjoint from skips, includes all 23", len(sel) == 47 == n_dirs - len(skips) and not set(sel) & set(skips) and set(F.TASKS) <= set(sel), str(len(sel)))
check("select all: reasons", skips["freight-dispatch-shift"] == "skip freight-dispatch-shift: sidecar service(s) event-feed"
      and skips["distributed-dedup"] == "skip distributed-dedup: cpus=8 > 4" and skips["fp8-rmsnorm-gemm"] == "skip fp8-rmsnorm-gemm: gpus=1 > 0"
      and "sidecar" in skips["live-database-cutover"] and "cpus=16" in skips["live-database-cutover"], skips.get("live-database-cutover", ""))
check("select all: payments-pipeline-fix skipped for its sidecars (environment cpus=4; verifier cpus ignored)", "cpus" not in skips["payments-pipeline-fix"])
r = lst("--tasks", "all")
check("select all --list: summary + 19 skip lines on stdout", f"{n_dirs} task dirs" in r.stdout and "47 selected, 19 skipped" in r.stdout
      and sum(l.startswith("skip ") for l in r.stdout.splitlines()) == 19 and "47 task(s):" in r.stdout)

# compose light parse on synthetic files
tmp = Path(tempfile.mkdtemp())
(tmp / "a.yaml").write_text("# c\nservices:\n  main:\n    build: .\n    depends_on:\n      db:\n        x: 1\n\n  # sidecar\n  'db':\n    image: x\nvolumes:\n  v1:\n")
(tmp / "b.yml").write_text("services:\n    main:\n        image: x\n")
check("compose parse: services only at first indent level", F.compose_services(tmp / "a.yaml") == ["main", "db"] and F.compose_services(tmp / "b.yml") == ["main"],
      f"{F.compose_services(tmp / 'a.yaml')} {F.compose_services(tmp / 'b.yml')}")

# 8. dry run of --tasks all: launches exactly the 47, logs skips to stdout and progress.md; buckets incl. "other" in status + report
root, env = setup({t: [{"sleep": 0.05}] for t in sel})
r = subprocess.run(cmd(root, "--stages", "luna", "--tasks", "all", "--concurrency", "12", "--tick", "0.1"), env=env, capture_output=True, text=True, timeout=300)
s = starts(root)
prog = (root / "progress.md").read_text()
check("dry run all: exit 0, 47 luna jobs each once", r.returncode == 0 and set(s) == {f"luna/{t}" for t in sel} and set(s.values()) == {1}, f"rc {r.returncode} {len(s)} {r.stderr[-200:]}")
check("dry run all: 19 skip lines on stdout and in progress.md", sum("] skip " in l for l in r.stdout.splitlines()) == 19 and prog.count(": skip ") == 19
      and "47 selected, 19 skipped" in prog)
check("dry run all: status counts of 47", "(of 47)" in (root / "status.txt").read_text())
rr = subprocess.run([sys.executable, str(HERE / "report.py"), "--root", str(root), "--no-chart"], capture_output=True, text=True, timeout=60)
rows = (root / "results.csv").read_text().splitlines()[1:] if (root / "results.csv").exists() else []
check("report: no crash, 47 rows, other bucket 24/24 pass", rr.returncode == 0 and len(rows) == 47 and "| 16/16 | 7/7 | 24/24 |" in rr.stdout, (rr.stdout + rr.stderr)[-300:])

print("\nALL PASSED" if not FAILS else f"\n{len(FAILS)} FAILED: {FAILS}")
sys.exit(1 if FAILS else 0)
