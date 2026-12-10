#!/usr/bin/env python3
"""Full Terminal-Bench 4.1 run on camelRun's native bridge: one trial per (stage, task), resumable, spend-guarded.

  setsid nohup python3 fullrun.py --stages luna,sol --root FR > FR/fullrun.out 2>&1 &
  python3 fullrun.py --stop-all --root FR   # SIGTERM every running job: each aborts its run and deletes its agent/repo

FR (output root): --root, else $FULLRUN_ROOT, else -- only when this file sits in the reports layout FR/scripts/fullrun.py -- FR.
The in-repo copy has no default root: pass --root (a real run never guesses where to write). See README.md.
BRIDGE (the camelrun_native checkout that runs each job): --bridge, else $FULLRUN_BRIDGE, else
~/agent-runtime-worktrees/bench-native-env/examples/bench/native-env (the worktree the existing runs use).

Jobs run in their own sessions, so killing or restarting the orchestrator leaves them running; a restart adopts them
(pid + cmdline check) instead of launching them again. Stdlib only.
"""
from __future__ import annotations

import argparse
import fcntl
import json
import os
import signal
import subprocess
import sys
import re
import time
import tomllib
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

HERE = Path(__file__).resolve().parent
# reports layout (FR/scripts/fullrun.py): FR is the default root, as before; anywhere else (the repo copy): no default root
FR: Path | None = Path(os.environ["FULLRUN_ROOT"]).expanduser() if os.environ.get("FULLRUN_ROOT") else (HERE.parent if HERE.name == "scripts" else None)
BRIDGE = Path(os.environ.get("FULLRUN_BRIDGE") or Path.home() / "agent-runtime-worktrees/bench-native-env/examples/bench/native-env").expanduser()
TASKS_DIR = Path.home() / "bench-smoke/tb41/tasks"
CT = ZoneInfo("America/Chicago")

STAGES = {  # stage: (model, effort, per-task spend cap USD), in launch-priority order
    "luna": ("azure/gpt-6-luna", "max", 5.0),
    "sol": ("azure/gpt-6.2-sol", "max", 25.0),
    "astra": ("openai/gpt-6.2-astra", "max", 40.0),
    # free on OpenRouter: costUsd is camelRun's own run cost (slice of 8 tasks: $0.003-$0.13 each); $1 only stops a runaway VM
    "muse": ("openrouter/meta/muse-ember-1.1:free", "max", 1.0),
}
# Per-stage options (absent = the stage behaves exactly as before):
#   concurrency: (default, hard max) running trials of this stage at once, on top of the global --concurrency;
#                --stage-concurrency muse=3 raises it up to the hard max. The free Muse pool rate-limits (429) when pushed.
#   retry_429:   retry a run that ended on a provider 429 / rate_limited error after an exponential backoff (see RL_*).
STAGE_OPTS: dict[str, dict] = {
    "muse": {"concurrency": (2, 3), "retry_429": True},
}
RL_RETRIES, RL_BACKOFF_BASE, RL_BACKOFF_MAX = 3, 60.0, 600.0   # 429 retries: 60s, 120s, 240s (doubling, capped at 10 min)
PARITY16 = ("atrx-vep-crispr cad-model fin-saccr-rwa foodstuff-beta-activity glycan-ms2-elucidation gsea-proteomics "
            "hof-topology-interpenetration layout-config-recreation2 music-harmony photonic-waveguide-routing "
            "pretrain-shard-corruption protein-autointerp-disulfide roy-polymorph-cn satb-audio-transcription "
            "sound-change-cascade telecom-entity-resolution").split()
ROOT7 = "bun-sourcemap-leak cargo-flight-dispatch interleaved-vigenere ks-solver-cpp mvcc-lsm-compaction react-lead-form wal-recovery-ordering".split()
TASKS = PARITY16 + ROOT7
BUCKET = {**{t: "parity16" for t in PARITY16}, **{t: "root7" for t in ROOT7}}
BUCKETS = ("parity16", "root7", "other")
MAX_CPUS = 4   # largest camelRun VM is standard-4 = 4 vCPU


def bucket(task: str) -> str:
    return BUCKET.get(task, "other")


def compose_services(path: Path) -> list[str]:
    """Service names under the top-level `services:` key of a compose file (light parse: the first indented key level)."""
    out, in_services, indent = [], False, None
    for line in path.read_text(errors="replace").splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        lead = len(line) - len(line.lstrip())
        if lead == 0:
            in_services = line.split("#", 1)[0].strip() == "services:"
            indent = None
            continue
        if not in_services:
            continue
        indent = lead if indent is None else indent
        m = re.match(r"\s*['\"]?([A-Za-z0-9_.-]+)['\"]?\s*:", line)
        if lead == indent and m:
            out.append(m.group(1))
    return out


def skip_reasons(task_dir: Path) -> list[str]:
    """Why a task cannot run on camelRun: sidecar services, more than MAX_CPUS vCPU, or GPUs. [] if it can."""
    reasons = []
    for name in ("docker-compose.yaml", "docker-compose.yml"):
        f = task_dir / "environment" / name
        if f.exists():
            side = [s for s in compose_services(f) if s != "main"]
            if side:
                reasons.append(f"sidecar service(s) {','.join(side)}")
    try:
        envc = tomllib.loads((task_dir / "task.toml").read_text()).get("environment") or {}
    except (OSError, tomllib.TOMLDecodeError) as e:
        return reasons + [f"task.toml unreadable: {e}"]
    cpus, gpus = float(envc.get("cpus") or 0), float(envc.get("gpus") or 0)
    if cpus > MAX_CPUS:
        reasons.append(f"cpus={envc['cpus']} > {MAX_CPUS}")
    if gpus > 0:
        reasons.append(f"gpus={envc['gpus']} > 0")
    return reasons


def select_tasks(spec: str | None, tasks_dir: Path = TASKS_DIR) -> tuple[list[str], list[str]]:
    """(tasks, notes). spec None -> the 23 (PARITY16 + ROOT7); "all" -> every task dir minus unrunnable ones (notes say why);
    otherwise a comma list, kept as given (notes warn about tasks that would be skipped by "all")."""
    if not spec:
        return list(TASKS), []
    if spec.strip() == "all":
        dirs = sorted(d.name for d in tasks_dir.iterdir() if (d / "task.toml").is_file())
        selected, notes = [], []
        for t in dirs:
            r = skip_reasons(tasks_dir / t)
            if r:
                notes.append(f"skip {t}: {'; '.join(r)}")
            else:
                selected.append(t)
        notes.insert(0, f"--tasks all: {len(dirs)} task dirs in {tasks_dir}, {len(selected)} selected, {len(dirs) - len(selected)} skipped")
        return selected, notes
    tasks = [t.strip() for t in spec.split(",") if t.strip()]
    notes = [f"warning: {t} is not runnable on camelRun ({'; '.join(r)}); running it anyway because it was named explicitly"
             for t in tasks if (tasks_dir / t / "task.toml").is_file() and (r := skip_reasons(tasks_dir / t))]
    return tasks, notes
PRE_RUN_INFRA = ("env_failed", "bootstrap_failed")   # retried once: no model run happened


def rate_limited(j: dict) -> str | None:
    """A short reason if the job's run ended on a provider 429 / rate_limited model error (and did not pass), else None.
    Shape seen on Muse: run.status "failed", run.error {"code": "model_error", "message": "429: {...rate-limited upstream...}",
    "providerError": "rate_limited"}; the verifier still ran on the partial work, so outcome is "fail"."""
    if j.get("outcome") == "pass":
        return None
    run = j.get("run") or {}
    if run.get("status") == "completed":
        return None
    err = run.get("error")
    if isinstance(err, str):
        err = {"message": err}
    if not isinstance(err, dict):
        return None
    msg = str(err.get("message") or "")
    if err.get("providerError") == "rate_limited" or err.get("code") in ("rate_limited", "rate_limit") or re.match(r"\s*429\b", msg):
        return f"{err.get('code') or '?'}/{err.get('providerError') or '?'}: {msg[:80]}"
    return None


def now_ct() -> str:
    return datetime.now(CT).strftime("%Y-%m-%d %H:%M:%S %Z")


def job_cost(j: dict) -> float:
    run = j.get("run") or {}
    c = run.get("costUsd")
    if c is None:
        c = (run.get("usage") or {}).get("costUsd")
    return float(c or 0)


class Orchestrator:
    def __init__(self, a: argparse.Namespace):
        self.a = a
        self.root: Path = a.root
        self.jobs_dir = self.root / "jobs"
        self.state_path = self.root / "state.json"
        self.state = json.loads(self.state_path.read_text()) if self.state_path.exists() else {"jobs": {}}
        self.procs: dict[str, subprocess.Popen] = {}   # children of this process (reaped with poll)
        self.last_decision = ""
        self.last_status = 0.0
        self.stopping = False

    # -- persistence -------------------------------------------------------------------------------------------
    def save(self) -> None:
        tmp = self.state_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self.state, indent=1, sort_keys=True))
        os.replace(tmp, self.state_path)

    def progress(self, line: str) -> None:
        with open(self.root / "progress.md", "a") as f:
            f.write(f"- {now_ct()}: {line}\n")
        print(f"[{now_ct()}] {line}", flush=True)

    def job_json(self, stage: str, task: str) -> Path:
        return self.jobs_dir / stage / f"{task}.agent.json"

    def spent(self) -> float:
        total = 0.0
        for p in self.jobs_dir.rglob("*.json"):
            try:
                total += job_cost(json.loads(p.read_text()))
            except (OSError, ValueError):
                pass
        return round(total, 4)

    def running(self) -> dict[str, dict]:
        return {k: v for k, v in self.state["jobs"].items() if v.get("status") == "running"}

    def reserved(self) -> float:
        return sum(v["cap"] for v in self.running().values())

    # -- process liveness ----------------------------------------------------------------------------------------
    def alive(self, key: str, rec: dict) -> bool:
        p = self.procs.get(key)
        if p is not None:
            return p.poll() is None
        pid = rec.get("pid")
        if not pid:
            return False
        try:
            cmd = Path(f"/proc/{pid}/cmdline").read_bytes().replace(b"\0", b" ").decode(errors="replace")
            stat = Path(f"/proc/{pid}/stat").read_text()
        except OSError:
            return False
        if stat.rsplit(")", 1)[1].split()[0] == "Z":
            return False
        _, task = key.split("/", 1)   # guards against pid reuse
        return task in cmd and ("camelrun_native.run" in cmd or "fake_runner" in cmd)

    # -- job lifecycle -------------------------------------------------------------------------------------------
    def launch(self, stage: str, task: str) -> None:
        key = f"{stage}/{task}"
        model, effort, cap = self.stage_cfg(stage)
        rec = self.state["jobs"].setdefault(key, {"attempts": 0, "history": []})
        rec["attempts"] += 1
        (self.jobs_dir / stage).mkdir(parents=True, exist_ok=True)
        logp = self.root / "logs" / stage / f"{task}.log"
        logp.parent.mkdir(parents=True, exist_ok=True)
        env = dict(os.environ, NATIVE_OUT=str(self.jobs_dir / stage), PYTHONUNBUFFERED="1", FULLRUN_BRIDGE=str(self.a.bridge))
        args = ["agent", str(TASKS_DIR / task), "--model", model, "--effort", effort, "--spend", str(cap), "--max-steps", str(self.a.max_steps)]
        if self.a.root_users:
            env["CAMELRUN_ROOT_USERS"] = "1"
            args.append("--root-users")
        if self.a.dry_run:
            env.pop("CAMELRUN_API_KEY", None)
            cmd, cwd = [sys.executable, str(Path(__file__).with_name("fake_runner.py"))] + args, str(self.root)
        else:
            cmd, cwd = [sys.executable, "-m", "camelrun_native.run"] + args, str(self.a.bridge)
        with open(logp, "a") as log:
            log.write(f"\n=== {now_ct()} attempt {rec['attempts']}: {' '.join(cmd[1:])}\n")
            log.flush()
            p = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
        self.procs[key] = p
        rec.update(status="running", pid=p.pid, started=time.time(), cap=cap, model=model, effort=effort)
        rec.pop("not_before", None)
        self.save()
        self.progress(f"launch {key} (attempt {rec['attempts']}, cap ${cap:g}, pid {p.pid}); spent ${self.spent():.2f}, reserved ${self.reserved():.2f}")

    def reconcile(self) -> None:
        for key, rec in list(self.running().items()):
            if self.alive(key, rec):
                continue
            self.procs.pop(key, None)
            stage, task = key.split("/", 1)
            jp = self.job_json(stage, task)
            outcome, cost, started_run, rl = "no_result", 0.0, None, None
            if jp.exists():
                j = json.loads(jp.read_text())
                outcome, cost = j.get("outcome", "?"), job_cost(j)
                rl = rate_limited(j) if STAGE_OPTS.get(stage, {}).get("retry_429") else None
                started_run = bool((j.get("run") or {}).get("id")) or bool(j.get("run_started"))
            else:
                # run.py writes its JSON whenever a run exists; no JSON + a traceback = it failed before the run
                log = (self.root / "logs" / stage / f"{task}.log").read_text(errors="replace")
                tail = log.rsplit("=== ", 1)[-1]
                if "Traceback" in tail:
                    outcome, started_run = "exception_pre_run", False
            retryable = started_run is False and (outcome in PRE_RUN_INFRA or outcome in ("error", "exception_pre_run")) and cost == 0
            entry = {"attempt": rec["attempts"], "outcome": outcome, "cost": cost, "s": round(time.time() - rec["started"])}
            if rl:
                entry["rate_limited"] = rl
            rec["history"].append(entry)
            rl_done = rec.get("rl_retries", 0)   # 429 retries do not use up the one pre-run infra retry (always 0 on luna/sol)
            if rl and rl_done < self.a.rl_retries and not self.stopping:
                # the failed attempt's JSON is kept as attemptN (its cost is real and counted once by spent(); never reserved again)
                jp.rename(jp.with_name(f"{task}.agent.attempt{rec['attempts']}.json"))
                delay = min(self.a.rl_backoff_base * 2 ** rl_done, self.a.rl_backoff_max)
                rec.update(status="backoff", pid=None, rl_retries=rl_done + 1, not_before=time.time() + delay)
                when = datetime.fromtimestamp(rec["not_before"], CT).strftime("%H:%M:%S %Z")
                note = f"provider 429 ({rl}); retry {rl_done + 1}/{self.a.rl_retries} after {delay:g}s backoff, not before {when}"
            elif retryable and rec["attempts"] - rl_done < 2 and not self.stopping:
                if jp.exists():
                    jp.rename(jp.with_name(f"{task}.agent.attempt{rec['attempts']}.json"))
                rec.update(status="retry", pid=None)
                note = "will retry once (pre-run infra)"
            else:
                rec.update(status="finished", pid=None, outcome=outcome, cost=cost)
                note = "final" + (f" (provider 429 after {rl_done} backoff retries: {rl})" if rl else "")
            self.save()
            self.progress(f"finish {key}: {outcome}, cost ${cost:.4f}, cumulative ${self.spent():.2f} ({note})")

    def stage_cfg(self, stage: str) -> tuple[str, str, float]:
        model, effort, cap = STAGES[stage]
        return model, self.a.efforts.get(stage, effort), self.a.caps.get(stage, cap)

    def stage_limit(self, stage: str) -> int | None:
        """Max running trials of this stage (None = only the global --concurrency applies, as for luna/sol)."""
        if stage in self.a.stage_concurrency:
            return self.a.stage_concurrency[stage]
        c = STAGE_OPTS.get(stage, {}).get("concurrency")
        return c[0] if c else None

    def stage_running(self, stage: str) -> int:
        return sum(1 for k in self.running() if k.split("/", 1)[0] == stage)

    def candidates(self) -> list[tuple[str, str]]:
        out = []
        for stage in self.a.stages:
            for task in self.a.tasks:
                rec = self.state["jobs"].get(f"{stage}/{task}")
                if rec and rec.get("status") in ("running", "finished"):
                    continue
                if self.job_json(stage, task).exists():   # a job JSON from any earlier run is final
                    if not rec or rec.get("status") != "finished":
                        self.state["jobs"][f"{stage}/{task}"] = {**(rec or {"attempts": 1, "history": []}), "status": "finished", "outcome": "preexisting_json"}
                        self.save()
                    continue
                out.append((stage, task))
        return out

    def decide(self, msg: str) -> None:
        if msg != self.last_decision:
            self.last_decision = msg
            self.progress(msg)

    def schedule(self) -> bool:
        """Launches what fits. Returns False when nothing more will ever launch."""
        cands = self.candidates()
        if self.stopping or not cands:
            return False
        spent = self.spent()
        if spent >= self.a.budget_stop:
            self.decide(f"spend guard: spent ${spent:.2f} >= budget-stop ${self.a.budget_stop:g}; no more launches ({len(cands)} not started)")
            return False
        blocked, waiting = [], []
        for stage, task in cands:
            if len(self.running()) >= self.a.concurrency:
                break
            rec = self.state["jobs"].get(f"{stage}/{task}") or {}
            if rec.get("status") == "backoff" and time.time() < rec.get("not_before", 0):
                waiting.append(f"{stage}/{task}")   # 429 backoff: never launched before its time
                continue
            lim = self.stage_limit(stage)
            if lim is not None and self.stage_running(stage) >= lim:
                continue   # this stage is full; later candidates of other stages may still launch
            cap = self.stage_cfg(stage)[2]
            reserved = self.reserved()
            if spent + reserved + cap > self.a.budget_stop:
                blocked.append(f"{stage}/{task}")
                continue
            self.launch(stage, task)
        if blocked:
            self.decide(f"spend guard: holding {len(blocked)} job(s) (first {blocked[0]}): spent ${spent:.2f} + reserved ${self.reserved():.2f} + cap > ${self.a.budget_stop:g}")
            if not self.running() and not waiting:   # nothing will free up reserve or change spend: they can never start
                self.decide(f"spend guard: {len(blocked)} job(s) cannot fit the budget; stopping")
                return False
        return True

    def write_status(self) -> None:
        lims = {s: self.stage_limit(s) for s in self.a.stages if self.stage_limit(s) is not None}
        lines = [f"updated {now_ct()}  stages={','.join(self.a.stages)}  concurrency={self.a.concurrency}  budget-stop=${self.a.budget_stop:g}  root_users={self.a.root_users}"
                 + ("  stage-concurrency=" + ",".join(f"{k}={v}" for k, v in lims.items()) if lims else ""),
                 f"spent ${self.spent():.2f}  reserved ${self.reserved():.2f}", "", "running:"]
        for key, rec in sorted(self.running().items()):
            lines.append(f"  {key:45s} pid {rec['pid']:<8} age {int(time.time() - rec['started']) // 60:>4} min  cap ${rec['cap']:g}  attempt {rec['attempts']}")
        backoff = {k: v for k, v in self.state["jobs"].items() if v.get("status") == "backoff"}
        if backoff:
            lines += ["", "429 backoff:"] + [f"  {k:45s} retry {v.get('rl_retries')}/{self.a.rl_retries} in {max(0, int(v['not_before'] - time.time()))}s"
                                             for k, v in sorted(backoff.items())]
        counts: dict[str, dict[str, int]] = {}
        for key, rec in self.state["jobs"].items():
            stage = key.split("/", 1)[0]
            o = rec.get("outcome") if rec.get("status") == "finished" else rec.get("status")
            counts.setdefault(stage, {})[o] = counts.setdefault(stage, {}).get(o, 0) + 1
        lines += ["", "counts:"] + [f"  {s}: " + ", ".join(f"{k}={v}" for k, v in sorted(c.items())) + f"  (of {len(self.a.tasks)})" for s, c in counts.items()]
        tmp = self.root / "status.txt.tmp"
        tmp.write_text("\n".join(lines) + "\n")
        os.replace(tmp, self.root / "status.txt")
        self.last_status = time.time()

    def loop(self) -> int:
        lims = ",".join(f"{s}={self.stage_limit(s)}" for s in self.a.stages if self.stage_limit(s) is not None)
        self.progress(f"orchestrator start pid {os.getpid()} stages={','.join(self.a.stages)} concurrency={self.a.concurrency} "
                      + (f"stage-concurrency={lims} " if lims else "") + f"bridge={self.a.bridge} "
                      f"budget-stop=${self.a.budget_stop:g} root_users={self.a.root_users} dry_run={self.a.dry_run}; adopted {len(self.running())} running job(s)")
        while True:
            self.reconcile()
            more = self.schedule()
            if time.time() - self.last_status >= self.a.status_every:
                self.write_status()
            if not self.running() and not more:
                break
            time.sleep(self.a.tick)
        self.write_status()
        self.progress(f"orchestrator done; spent ${self.spent():.2f}")
        return 0


def stop_all(root: Path) -> int:
    st = json.loads((root / "state.json").read_text())
    for key, rec in st["jobs"].items():
        if rec.get("status") == "running" and rec.get("pid"):
            try:
                os.kill(rec["pid"], signal.SIGTERM)
                print("SIGTERM", key, rec["pid"])
            except ProcessLookupError:
                pass
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--stages", default="luna,sol")
    ap.add_argument("--concurrency", type=int, default=6)
    ap.add_argument("--budget-stop", type=float, default=475.0)
    ap.add_argument("--max-steps", type=int, default=1000)
    ap.add_argument("--tasks", help="comma list, or 'all' = every runnable task dir (no sidecars, cpus<=4, no GPU); default: the 23 (PARITY16+ROOT7)")
    ap.add_argument("--list", action="store_true", help="print the selected tasks and skip notes, then exit (launches nothing)")
    ap.add_argument("--caps", default="", help="override caps, e.g. luna=5,sol=25 (tests)")
    ap.add_argument("--efforts", default="", help="override efforts (thinkingLevel), e.g. muse=xhigh")
    ap.add_argument("--stage-concurrency", default="", help="per-stage running limits within --concurrency, e.g. muse=3 "
                    "(only for stages with a limit in STAGE_OPTS; muse: default 2, max 3)")
    ap.add_argument("--rl-retries", type=int, default=RL_RETRIES, help="provider-429 retries per job on retry_429 stages (muse)")
    ap.add_argument("--rl-backoff-base", type=float, default=RL_BACKOFF_BASE, help="first 429 backoff, seconds; doubles per retry")
    ap.add_argument("--rl-backoff-max", type=float, default=RL_BACKOFF_MAX, help="429 backoff cap, seconds")
    ap.add_argument("--bridge", type=Path, default=BRIDGE, help=f"camelrun_native checkout that runs each job (or $FULLRUN_BRIDGE; default {BRIDGE})")
    ap.add_argument("--dry-run", action="store_true", help="fake runner, no API calls; root defaults to FR/dryrun")
    ap.add_argument("--root-users", action="store_true", default=os.environ.get("CAMELRUN_ROOT_USERS", "").strip().lower() in ("1", "true", "yes", "on"),
                    help="create task agents with workspace.rootUsers=true (or set CAMELRUN_ROOT_USERS=1)")
    ap.add_argument("--root", type=Path, help="output root (or $FULLRUN_ROOT; default FR in the reports layout, FR/dryrun with --dry-run; "
                    "the repo copy has no default)")
    ap.add_argument("--tick", type=float, default=5.0)
    ap.add_argument("--status-every", type=float, default=60.0)
    ap.add_argument("--stop-all", action="store_true", help="SIGTERM all running jobs (each cancels its run and cleans up)")
    a = ap.parse_args()
    if a.root is None and FR is None and not a.list:
        ap.error("--root is required (or set FULLRUN_ROOT): this copy is not in the FR/scripts/ reports layout, so it has no default output root")
    a.root = (a.root or (FR / "dryrun" if a.dry_run else FR)).expanduser().resolve() if (a.root or FR) else None
    a.bridge = a.bridge.expanduser().resolve()
    if a.stop_all:
        return stop_all(a.root)
    a.stages = [s.strip() for s in a.stages.split(",") if s.strip()]
    bad = [s for s in a.stages if s not in STAGES]
    if bad:
        ap.error(f"unknown stage(s): {bad}")
    a.stages.sort(key=list(STAGES).index)
    a.tasks, task_notes = select_tasks(a.tasks)
    if a.list:
        for n in task_notes:
            print(n)
        print(f"{len(a.tasks)} task(s): " + " ".join(a.tasks))
        return 0
    a.caps = {k: float(v) for k, v in (kv.split("=") for kv in a.caps.split(",") if kv)}
    a.efforts = {k.strip(): v.strip() for k, v in (kv.split("=") for kv in a.efforts.split(",") if kv)}
    a.stage_concurrency = {k.strip(): int(v) for k, v in (kv.split("=") for kv in a.stage_concurrency.split(",") if kv)}
    for k, v in a.stage_concurrency.items():
        c = STAGE_OPTS.get(k, {}).get("concurrency")
        if not c:
            ap.error(f"--stage-concurrency: stage {k!r} has no per-stage limit (only {[s for s, o in STAGE_OPTS.items() if o.get('concurrency')]})")
        if not 1 <= v <= c[1]:
            ap.error(f"--stage-concurrency {k}={v}: must be 1..{c[1]}")
    if a.rl_retries < 0 or a.rl_backoff_base < 0 or a.rl_backoff_max < a.rl_backoff_base:
        ap.error("--rl-retries >= 0 and 0 <= --rl-backoff-base <= --rl-backoff-max")
    if not (a.bridge / "camelrun_native" / "run.py").is_file():
        ap.error(f"bridge {a.bridge} has no camelrun_native/run.py (pass --bridge or set FULLRUN_BRIDGE)")
    if not a.dry_run:
        if not os.environ.get("CAMELRUN_API_KEY"):
            ap.error("CAMELRUN_API_KEY is not set")
        missing = [t for t in a.tasks if not (TASKS_DIR / t / "task.toml").exists()]
        if missing:
            ap.error(f"task dirs missing: {missing}")
    a.root.mkdir(parents=True, exist_ok=True)
    lock = open(a.root / "fullrun.lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("another fullrun.py holds", a.root / "fullrun.lock", file=sys.stderr)
        return 2
    orch = Orchestrator(a)
    for n in task_notes:   # stdout + progress.md
        orch.progress(n)

    def on_term(signum, _f):   # stop launching and exit; jobs keep running in their own sessions
        orch.progress(f"orchestrator got {signal.Signals(signum).name}; exiting, {len(orch.running())} job(s) keep running (restart to adopt)")
        orch.write_status()
        sys.exit(0)

    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    return orch.loop()


if __name__ == "__main__":
    sys.exit(main())
