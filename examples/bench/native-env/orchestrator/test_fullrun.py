#!/usr/bin/env python3
"""Dry-run tests for fullrun.py with fake_runner.py (no API calls, no key). Usage: python3 test_fullrun.py"""
import json, os, signal, subprocess, sys, tempfile, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
BRIDGE = HERE.parent   # this checkout's camelrun_native (examples/bench/native-env)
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
    return [sys.executable, str(HERE / "fullrun.py"), "--dry-run", "--root", str(root), "--bridge", str(BRIDGE), "--tick", "0.2", "--status-every", "1", *extra]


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


def max_overlap(root, stage=None):
    cur = best = 0
    for _, k, job in sorted(events(root)):
        if stage and not job.startswith(stage + "/"):
            continue
        cur += 1 if k == "start" else -1
        best = max(best, cur)
    return best


def gaps(root, job):
    """Seconds from each attempt's end to the next attempt's start, for one stage/task."""
    ev = sorted((t, k) for t, k, j in events(root) if j == job)
    ends = [t for t, k in ev if k == "end"]
    st = [t for t, k in ev if k == "start"]
    return [round(st[i + 1] - ends[i], 2) for i in range(len(st) - 1)]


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

# 9. muse stage: per-stage concurrency (default 2, --stage-concurrency up to 3), alone and alongside luna; model/effort/cap
RL = {"code": "model_error", "message": "429: {\"message\":\"Provider returned error\",\"code\":429,\"metadata\":{\"raw\":\"meta/muse-ember-1.1:free is temporarily rate-limited upstream.\"}}",
      "providerError": "rate_limited"}   # shape of ~/camelrun-reports/models/slice/gsea-proteomics.agent.json run.error
tasks6 = ",".join(f"t{i}" for i in range(1, 7))
root, env = setup({f"t{i}": [{"sleep": 1.0}] for i in range(1, 7)})
r = subprocess.run(cmd(root, "--stages", "muse", "--tasks", tasks6, "--concurrency", "6"), env=env, capture_output=True, text=True, timeout=120)
st = json.loads((root / "state.json").read_text())["jobs"]
check("muse alone: --concurrency 6 still runs at most 2 muse trials, and 2 reached", r.returncode == 0 and max_overlap(root) == 2 and len(starts(root)) == 6,
      f"rc {r.returncode} overlap {max_overlap(root)} {r.stderr[-200:]}")
check("muse: model openrouter/meta/muse-ember-1.1:free, effort max, cap $1",
      {(v["model"], v["effort"], v["cap"]) for v in st.values()} == {("openrouter/meta/muse-ember-1.1:free", "max", 1.0)}, str({(v.get("model"), v.get("effort"), v.get("cap")) for v in st.values()}))
check("muse: stage-concurrency shown in progress and status", "stage-concurrency=muse=2" in (root / "progress.md").read_text() and "stage-concurrency=muse=2" in (root / "status.txt").read_text())

root, env = setup({f"t{i}": [{"sleep": 1.0}] for i in range(1, 7)})
r = subprocess.run(cmd(root, "--stages", "muse", "--tasks", tasks6, "--concurrency", "6", "--stage-concurrency", "muse=3", "--efforts", "muse=xhigh"),
                   env=env, capture_output=True, text=True, timeout=120)
st = json.loads((root / "state.json").read_text())["jobs"]
check("muse: --stage-concurrency muse=3 -> 3 at once", max_overlap(root) == 3, f"overlap {max_overlap(root)}")
check("muse: --efforts muse=xhigh reaches the runner's --effort", {v["effort"] for v in st.values()} == {"xhigh"}
      and "--effort xhigh" in (root / "logs/muse/t1.log").read_text())

root, env = setup({f"t{i}": [{"sleep": 1.0}] for i in range(1, 7)})
r = subprocess.run(cmd(root, "--stages", "muse", "--tasks", tasks6, "--concurrency", "2", "--stage-concurrency", "muse=3"), env=env, capture_output=True, text=True, timeout=120)
check("muse: global --concurrency still bounds it (2 < muse=3)", max_overlap(root) == 2, f"overlap {max_overlap(root)}")

for bad, why in (("muse=4", "1..3"), ("muse=0", "1..3"), ("luna=2", "no per-stage limit")):
    root, env = setup()
    r = subprocess.run(cmd(root, "--stages", "muse", "--tasks", "t1", "--stage-concurrency", bad), env=env, capture_output=True, text=True, timeout=30)
    check(f"--stage-concurrency {bad} rejected", r.returncode == 2 and why in r.stderr and starts(root) == {}, r.stderr[-120:])

tasks4 = ",".join(f"t{i}" for i in range(1, 5))
root, env = setup({f"t{i}": [{"sleep": 1.2}] for i in range(1, 5)})
r = subprocess.run(cmd(root, "--stages", "muse,luna", "--tasks", tasks4, "--concurrency", "5"), env=env, capture_output=True, text=True, timeout=120)
order = [l.split("launch ")[1].split()[0] for l in (root / "progress.md").read_text().splitlines() if ": launch " in l]
check("muse+luna: muse never above 2, luna unaffected (all 4 at once), total <= 5",
      max_overlap(root, "muse") == 2 and max_overlap(root, "luna") == 4 and max_overlap(root) <= 5 and len(starts(root)) == 8,
      f"muse {max_overlap(root, 'muse')} luna {max_overlap(root, 'luna')} total {max_overlap(root)}")
check("muse+luna: stage priority keeps luna first; a full muse stage does not block luna", order[:4] == [f"luna/t{i}" for i in range(1, 5)] and order[4:6] == ["muse/t1", "muse/t2"], " ".join(order))

# 10. provider 429 retry with exponential backoff (muse only): base 1s, cap 2s -> gaps 1, 2, 2
plan = {"muse/a": [{"outcome": "fail", "cost": 0.03, "run_error": RL}, {"outcome": "fail", "cost": 0.02, "run_error": RL}, {"outcome": "pass", "cost": 0.01}],
        "muse/b": [{"outcome": "fail", "cost": 0.05, "run_error": RL}] * 4,                                    # exhausts 3 retries
        "muse/c": [{"outcome": "fail", "cost": 0.04, "run_error": {"code": "model_error", "message": "500: upstream boom"}}],  # not a 429
        "muse/d": [{"outcome": "pass", "cost": 0.06, "run_error": RL}],                                         # passed anyway: kept
        "muse/e": [{"outcome": "fail", "cost": 0.07, "run_error": {"code": "model_error", "message": "x", "providerError": "rate_limited"}}, {}],
        "luna/a": [{"outcome": "fail", "cost": 0.08, "run_error": RL}, {}]}                                     # luna: never 429-retried
root, env = setup(plan)
r = subprocess.run(cmd(root, "--stages", "luna,muse", "--tasks", "a,b,c,d,e", "--stage-concurrency", "muse=3", "--rl-backoff-base", "1", "--rl-backoff-max", "2"),
                   env=env, capture_output=True, text=True, timeout=180)
s = starts(root)
st = json.loads((root / "state.json").read_text())["jobs"]
prog = (root / "progress.md").read_text()
check("429: muse a/b/e retried (b 3 times), c/d and luna/* not", s == {"muse/a": 3, "muse/b": 4, "muse/c": 1, "muse/d": 1, "muse/e": 2,
      "luna/a": 1, "luna/b": 1, "luna/c": 1, "luna/d": 1, "luna/e": 1}, str(s))
ga, gb = gaps(root, "muse/a"), gaps(root, "muse/b")
check("429: backoff respected (a: >=1s then >=2s; b capped at 2s)", len(ga) == 2 and ga[0] >= 1.0 and ga[1] >= 2.0 and len(gb) == 3
      and gb[0] >= 1.0 and gb[1] >= 2.0 and 2.0 <= gb[2] < 3.5, f"a {ga} b {gb}")
check("429: final states (a pass after 2 retries, b fail after 3, luna/a fail)", st["muse/a"]["outcome"] == "pass" and st["muse/a"]["rl_retries"] == 2
      and st["muse/b"]["outcome"] == "fail" and st["muse/b"]["rl_retries"] == 3 and st["muse/b"]["attempts"] == 4
      and st["luna/a"]["outcome"] == "fail" and "rl_retries" not in st["luna/a"], str({k: (v.get("outcome"), v.get("rl_retries")) for k, v in st.items()}))
check("429: earlier attempts kept as attemptN JSONs", all((root / f"jobs/muse/{f}").exists() for f in
      ("a.agent.attempt1.json", "a.agent.attempt2.json", "b.agent.attempt1.json", "b.agent.attempt2.json", "b.agent.attempt3.json", "e.agent.attempt1.json"))
      and not (root / "jobs/muse/b.agent.attempt4.json").exists() and not list((root / "jobs/luna").glob("*attempt*")))
check("429: history marks rate-limited attempts", [bool(h.get("rate_limited")) for h in st["muse/b"]["history"]] == [True] * 4
      and [bool(h.get("rate_limited")) for h in st["muse/a"]["history"]] == [True, True, False])
check("429: progress logs the backoff and the final", "retry 1/3 after 1s backoff" in prog and "retry 3/3 after 2s backoff" in prog
      and "final (provider 429 after 3 backoff retries" in prog)
expect = round(0.03 + 0.02 + 0.01 + 4 * 0.05 + 0.04 + 0.06 + 0.07 + 0.1 + 5 * 0.1 - 0.1 + 0.08, 4)   # luna a: 0.08, luna b-e: 0.1 each
done = [l for l in prog.splitlines() if "orchestrator done; spent $" in l]
check("429: every attempt's cost counted exactly once", done and done[-1].endswith(f"spent ${expect:.2f}"), f"{done[-1:]} expected ${expect:.2f}")

# 10b. spend guard applies to a 429 retry: spent 0.6 + reserve cap 1 > budget 1.5 -> held, then stop
root, env = setup({"muse/a": [{"outcome": "fail", "cost": 0.6, "run_error": RL}, {}]})
r = subprocess.run(cmd(root, "--stages", "muse", "--tasks", "a", "--budget-stop", "1.5", "--rl-backoff-base", "0.5"), env=env, capture_output=True, text=True, timeout=60)
check("429: retry held by the spend guard, orchestrator stops", r.returncode == 0 and starts(root) == {"muse/a": 1} and "cannot fit the budget" in r.stdout, r.stdout[-200:])

# 10c. orchestrator restarted during a backoff does not launch the retry early
root, env = setup({"muse/a": [{"outcome": "fail", "cost": 0.01, "run_error": RL, "sleep": 0.2}, {"sleep": 0.2}]})
p = subprocess.Popen(cmd(root, "--stages", "muse", "--tasks", "a", "--rl-backoff-base", "3"), env=env, stdout=subprocess.DEVNULL)
time.sleep(1.5)
p.send_signal(signal.SIGTERM); p.wait(timeout=30)
mid = json.loads((root / "state.json").read_text())["jobs"]["muse/a"]
r = subprocess.run(cmd(root, "--stages", "muse", "--tasks", "a", "--rl-backoff-base", "3"), env=env, capture_output=True, text=True, timeout=60)
g = gaps(root, "muse/a")
check("429: backoff survives an orchestrator restart", mid.get("status") == "backoff" and starts(root) == {"muse/a": 2} and g and g[0] >= 3.0, f"{mid.get('status')} gaps {g}")

# 11. root/bridge configuration: the repo copy has no default root; FULLRUN_ROOT / FULLRUN_BRIDGE env work
env = {k: v for k, v in os.environ.items() if k not in ("CAMELRUN_API_KEY", "FULLRUN_ROOT", "FULLRUN_BRIDGE")}
r = subprocess.run([sys.executable, str(HERE / "fullrun.py"), "--dry-run", "--stages", "muse", "--tasks", "t1"], env=env, capture_output=True, text=True, timeout=30)
check("root: no --root and no FULLRUN_ROOT -> error, nothing written", r.returncode == 2 and "--root is required" in r.stderr, r.stderr[-150:])
r = subprocess.run([sys.executable, str(HERE / "fullrun.py"), "--dry-run", "--root", "/tmp/x", "--bridge", "/nonexistent", "--tasks", "t1"], env=env, capture_output=True, text=True, timeout=30)
check("bridge: missing camelrun_native -> error", r.returncode == 2 and "no camelrun_native/run.py" in r.stderr, r.stderr[-150:])
root, env2 = setup({"t1": [{"sleep": 0.1}]})
env2.update(FULLRUN_ROOT=str(root), FULLRUN_BRIDGE=str(BRIDGE))
r = subprocess.run([sys.executable, str(HERE / "fullrun.py"), "--dry-run", "--stages", "muse", "--tasks", "t1", "--tick", "0.2"], env=env2, capture_output=True, text=True, timeout=60)
check("root/bridge from env: dry run lands in $FULLRUN_ROOT/dryrun", r.returncode == 0 and (root / "dryrun/jobs/muse/t1.agent.json").exists()
      and f"bridge={BRIDGE}" in r.stdout, (r.stdout + r.stderr)[-200:])

print("\nALL PASSED" if not FAILS else f"\n{len(FAILS)} FAILED: {FAILS}")
sys.exit(1 if FAILS else 0)
