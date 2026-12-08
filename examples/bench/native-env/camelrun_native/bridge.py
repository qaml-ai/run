"""Terminal-Bench task -> camelRun sandbox environment, run inside the sandbox (no task image, no relayed shell).

What it does for one task directory (Harbor task format):

1. Reads `environment/Dockerfile` (and `tests/Dockerfile`, the verifier's image) with core's translator
   (`v2/worker/src/lib/sandbox-dockerfile.ts`, run through node), and builds one camelRun sandbox environment:
   apt -> `packages.system`, pip/npm -> packages, every other RUN and the build-time COPYs -> ordered `setup` steps,
   Dockerfile ENV -> `env`. Heavy lifting stays in camelRun: the environment builds once, snapshots, and every VM boots
   from the snapshot.
2. Paths outside `/workspace` (`/app`, `/logs`, `/tests`, `/opt/venv`, ...) come from the layout namespace
   (`assets/cr-enter.sh`): `unshare -Urm` + a bind-mounted root, entered by every bash command through `BASH_ENV`.
   Task directories live in the workspace (`.root/<dir>`, committed, kept between VMs); installed software lives in the
   environment snapshot.
3. Seeds the task's COPY'd files into the workspace repository, replays the RUN steps that touch task directories.
4. `oracle`: runs `solution/solve.sh`; `agent`: starts a camelRun run whose only tool is camelRun's own `bash`.
5. Runs `tests/test.sh` in the same sandbox and parses `/logs/verifier/reward.{txt,json}` like Harbor.

Everything goes through today's public API (`PUT /v2/agents`, `/v2/repos`, `/workflows` `wf.bash`, `/runs`).
"""
from __future__ import annotations

import base64
import json
import os
import re
import shlex
import subprocess
import time
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

from .api import ApiError, call

HERE = Path(__file__).resolve().parent
CORE = Path(os.environ.get("CAMELRUN_V2_DIR", HERE.parents[3] / "v2"))
ASSETS = HERE / "assets"
ENVROOT = "/opt/camelrun/env/root"   # backing store of static directories (assets/cr-enter.sh)
# Directories that hold the task's mutable state: workspace-backed (committed, survive VM replacement).
TASK_DIRS = ["/app", "/logs", "/tests", "/solution", "/results", "/output", "/root", "/task"]
SIZES = [("standard-1", 0.5, 4096), ("standard-2", 1, 6144), ("standard-3", 2, 8192), ("standard-4", 4, 12288)]
SYSTEM_TOP = re.compile(r"^/(usr|bin|sbin|lib|lib64|etc|var|proc|sys|dev|run|boot|srv|mnt|media|tmp|home)(/|$)")
AGENT_VENV = "/opt/cr-usr-local"
VERIFIER_VENV = "/opt/cr-verifier-local"
SYSTEM_PATH = ("$PATH", "${PATH}", "/usr/local/bin", "/usr/bin", "/bin", "/usr/local/sbin", "/usr/sbin", "/sbin")
RESERVED = {"HOME", "USER", "LOGNAME", "LANG", "PWD", "SHELL", "VIRTUAL_ENV", "NODE_PATH", "CARGO_HOME", "RUSTUP_HOME", "GOPATH", "GOBIN", "GOTOOLCHAIN", "GEM_HOME", "GEM_PATH"}
UV_INSTALL = re.compile(r"astral\.sh/uv/")


def translate(dockerfile: Path) -> dict:
    r = subprocess.run(
        ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", str(CORE / "scripts/dockerfile-to-sandbox.ts"), str(dockerfile)],
        capture_output=True, text=True, check=True,
    )
    return json.loads(r.stdout)["translation"]


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def pick_size(cpus: float, memory_mb: int) -> tuple[str, str | None]:
    for name, vcpu, mem in SIZES:
        if vcpu >= cpus and mem >= memory_mb:
            return name, None
    return "standard-4", f"task wants {cpus} CPU / {memory_mb} MB; the largest instance is 4 vCPU / 12 GiB"


@dataclass
class Plan:
    task: str
    sandbox: dict
    seeds: list[dict]            # repo puts: {path, base64, mode}
    bootstrap: list[dict]        # runtime steps: {command, cwd}
    workdir: str
    notes: list[str] = field(default_factory=list)
    unsupported: list[str] = field(default_factory=list)
    instance: str = "standard-2"
    instruction: str = ""
    verifier_timeout: int = 600
    agent_timeout: int = 3600
    verifier_env: dict = field(default_factory=dict)
    verifier_path: list = field(default_factory=list)
    # The verifier's image is a separate container in Harbor: its COPYs into task directories and its RUN steps that
    # touch them are applied when the verifier runs (after the agent, after /tests is uploaded), not at bootstrap.
    verifier_seeds: list = field(default_factory=list)
    verifier_bootstrap: list = field(default_factory=list)
    verifier_mounts: str = ""
    # environment_mode "separate": Harbor does not upload tests/; /tests is what the verifier image COPYs there
    # (pretrain-shard-corruption: rewardkit imports every .py in /tests, and tests/generate_hidden_val.py is not one).
    verifier_tests: list | None = None   # shell prefix: binds the verifier's own copy of /opt dirs both images write


def under(path: str, dirs: list[str]) -> bool:
    return any(path == d or path.startswith(d.rstrip("/") + "/") for d in dirs)


def mode_of(p: Path) -> int:
    return 0o755 if os.access(p, os.X_OK) else 0o644


def collect_files(src: Path) -> list[tuple[str, Path]]:
    if src.is_file():
        return [("", src)]
    return [(str(f.relative_to(src)), f) for f in sorted(src.rglob("*")) if f.is_file()]


def plan_task(task_dir: Path, hoist_oracle_apt: bool = False) -> Plan:
    cfg = tomllib.loads((task_dir / "task.toml").read_text())
    envc = cfg.get("environment", {})
    tr = translate(task_dir / "environment/Dockerfile")
    vt = translate(task_dir / "tests/Dockerfile") if (task_dir / "tests/Dockerfile").exists() else None
    workdir = tr["workdir"] if tr["workdir"] != "/" else "/app"
    plan = Plan(task=task_dir.name, sandbox={}, seeds=[], bootstrap=[], workdir=workdir)
    plan.instruction = (task_dir / "instruction.md").read_text()
    plan.verifier_timeout = int(cfg.get("verifier", {}).get("timeout_sec", 600))
    plan.agent_timeout = int(cfg.get("agent", {}).get("timeout_sec", 3600))
    if vt is not None and cfg.get("verifier", {}).get("environment_mode") == "separate":
        plan.verifier_tests = []
    plan.instance, warn = pick_size(envc.get("cpus", 1), envc.get("memory_mb", 2048))
    if warn:
        plan.notes.append(warn)
    plan.unsupported += [f"env L{u['line']} {u['instruction']}: {u['reason']}" for u in tr["unsupported"]]
    if vt:
        plan.unsupported += [f"tests L{u['line']} {u['instruction']}: {u['reason']}" for u in vt["unsupported"]]

    task_dirs = sorted(set(TASK_DIRS + [workdir]) | {d for d in tr["dirs"] if not d.startswith("/opt/")} - {"/tmp"})
    # A directory inside another task directory is already workspace-backed: binding it separately makes it a mount
    # point, and `rm -rf` of it then fails with EBUSY (pretrain-shard-corruption: `rm -rf /app/data/raw`).
    task_dirs = [d for d in task_dirs if not under(d, [x for x in task_dirs if x != d])]
    static_dirs: list[str] = []
    path_prefix: list[str] = []
    system = list(tr["packages"]["system"])
    pip = list(tr["packages"]["pip"])
    npm = list(tr["packages"]["npm"])
    env = dict(tr["env"])
    files: list[dict] = [
        {"path": "cr/cr-enter.sh", "data": b64((ASSETS / "cr-enter.sh").read_bytes())},
        {"path": "cr/hook.sh", "data": b64((ASSETS / "hook.sh").read_bytes())},
    ]
    setup: list[dict] = []
    py_ctx: dict[bool, bool] = {}   # is_verifier -> that Dockerfile's global python is a venv created here
    seeded: set[str] = set()   # task directories a COPY has put files in so far
    image_static: dict[bool, set] = {False: set(), True: set()}   # /opt dirs each image writes

    def add_static(d: str, is_verifier: bool) -> None:
        image_static[is_verifier].add(d)
        if d not in static_dirs:
            static_dirs.append(d)

    def redirect(cmd: str, venv: str) -> str:
        # Python environments at /usr/local (system) or /opt/<venv>: /usr/local is not writable, so it becomes a static
        # directory of the environment, put first on PATH.
        cmd = re.sub(r"(?<![\w/.-])/tmp/uv(?=\s|$)", "uv", cmd)  # `COPY --from=uv /uv /tmp/uv`: the image has uv
        if re.search(r"UV_PROJECT_ENVIRONMENT=/usr(/local)?(?=\s|$)", cmd):
            cmd = re.sub(r"UV_PROJECT_ENVIRONMENT=/usr(/local)?(?=\s|$)", f"UV_PROJECT_ENVIRONMENT={venv}", cmd)
        return cmd

    def step_exports(stepenv: dict, venv: str | None = None) -> str:
        out = f"export PATH={venv}/bin:$PATH; " if venv else ""
        for k, v in stepenv.items():
            if k == "PATH":
                parts = [x for x in v.split(":") if x and x not in SYSTEM_PATH]
                if parts:
                    out += f"export PATH={shlex.quote(':'.join(parts))}:$PATH; "
            else:
                out += f"export {k}={shlex.quote(v)}; "
        return out

    def pyv_for(is_verifier: bool) -> str | None:
        if not py_ctx.get(is_verifier):
            return None
        return VERIFIER_VENV if is_verifier else AGENT_VENV

    def handle(tr_: dict, label: str, is_verifier: bool) -> None:
        items = [("copy", c["line"], c) for c in tr_["copies"]] + [("run", s["line"], s) for s in tr_["setup"]]
        for kind, _line, it in sorted(items, key=lambda x: x[1]):
            if kind == "copy":
                dest = it["destAbs"]
                for s in it["srcs"]:
                    src = task_dir / ("tests" if is_verifier else "environment") / s
                    if not src.exists():
                        plan.unsupported.append(f"{label} L{it['line']} COPY {s}: not in the task directory")
                        continue
                    for rel, f in collect_files(src):
                        d = dest if not rel else (dest.rstrip("/") + "/" + rel)
                        if it["dest"].endswith("/") and not rel:
                            d = dest.rstrip("/") + "/" + f.name
                        if is_verifier and under(d, ["/tests"]):
                            if plan.verifier_tests is not None:
                                plan.verifier_tests.append({"path": ".root" + d, "base64": b64(f.read_bytes()), "mode": mode_of(f)})
                            continue  # written when the verifier runs
                        if under(d, task_dirs):
                            seeded.add(os.path.dirname(d.rstrip("/")) or "/")
                            (plan.verifier_seeds if is_verifier else plan.seeds).append({"path": ".root" + d, "base64": b64(f.read_bytes()), "mode": mode_of(f)})
                        elif d.startswith("/tmp/") or d.startswith("/opt/"):
                            if d.startswith("/opt/"):
                                add_static("/".join(d.split("/")[:3]), is_verifier)
                            tmp = f"ctx/{len(files)}"
                            files.append({"path": tmp, "data": b64(f.read_bytes())})
                            setup.append({"command": f"mkdir -p {os.path.dirname(d)} && cp /workspace/{tmp} {d} && chmod {mode_of(f):o} {d}", "_v": is_verifier})
                        else:
                            plan.unsupported.append(f"{label} L{it['line']} COPY to {d}: system path, no root to write it")
            else:
                cmd = it["command"]
                skipped = re.match(r"^(update-ca-certificates|ldconfig|update-alternatives|apt-get clean|dpkg-reconfigure|locale-gen|useradd|adduser|groupadd|usermod|chown|a2enmod|systemctl)\b", cmd)
                if skipped:
                    plan.notes.append(f"{label} L{it['line']} `{cmd[:60]}` skipped: needs root, nothing to configure in a sandbox that runs as one user")
                    continue
                if UV_INSTALL.search(cmd) or re.match(r"^(cp|ln -s|install|mv) \S*/uvx?\b.*(/usr/local/bin|/\.local/bin)", cmd):
                    plan.notes.append(f"{label} L{it['line']}: uv installer skipped (the sandbox image has uv)")
                    continue
                cmd = redirect(cmd, VERIFIER_VENV if is_verifier else AGENT_VENV)
                for m in re.finditer(r"(?<![\w/.-])(/opt/[A-Za-z0-9_.-]+)", cmd + " " + " ".join(it["env"].values())):
                    if m.group(1) != "/opt/camelrun":
                        add_static(m.group(1), is_verifier)
                if under(it["cwd"], [d for d in seeded if d not in ("/root", "/tmp", "/")]) or any(re.search(rf"(^|\s|=|>){re.escape(d)}(/|\s|$)", cmd) for d in task_dirs if d not in ("/root", "/tmp")):
                    (plan.verifier_bootstrap if is_verifier else plan.bootstrap).append({"command": f'export PATH="$CR_BASE_PATH"; unset VIRTUAL_ENV; {step_exports(it["env"], pyv_for(is_verifier))}{cmd}', "cwd": it["cwd"]})
                else:
                    setup.append({"command": step_exports(it["env"], pyv_for(is_verifier)) + cmd, "cwd": None, "_v": is_verifier})

    # The image's global python (`python`, `pip`, `uv pip install --system`): a venv in a static directory, first on
    # PATH, on the Python version the base image has (uv downloads that Python into a static directory too). The agent's
    # image and the verifier's image each get their own, as in Harbor, where they are separate containers.
    def ensure_py(tr_: dict, venv: str) -> bool:
        m = re.match(r"(\d+\.\d+)", tr_["base"]["tag"])
        is_py = tr_["base"]["image"].endswith("python") and m
        if not (is_py or any(re.search(r"UV_PROJECT_ENVIRONMENT=/usr(/local)?(\s|$)", x["command"]) for x in tr_["setup"])):
            return False
        static_dirs.extend(d for d in (venv, "/opt/cr-uv-python") if d not in static_dirs)
        cmd = f"uv venv --seed --python {m.group(1) if is_py else '3.13'} {venv}"
        if is_py and tuple(map(int, m.group(1).split("."))) < (3, 12):
            # The official python:<3.12 images ship setuptools and wheel next to pip (3.12+ ship pip only); uv's seed
            # gives the latest setuptools, which no longer has pkg_resources (pretrain-shard-corruption: litdata
            # imports it). 79.0.1 is what python:3.11-slim@sha256:da047cb8... has (`pip list` in the image).
            cmd += f" && uv pip install -q --python {venv}/bin/python setuptools==79.0.1 wheel"
        setup.append({"command": cmd, "cwd": None, "_v": venv == VERIFIER_VENV})
        return True

    env.update({"UV_PYTHON_INSTALL_DIR": "/opt/cr-uv-python", "UV_CACHE_DIR": "/tmp/cr-uv-cache", "PIP_CACHE_DIR": "/tmp/cr-pip-cache", "PIP_BREAK_SYSTEM_PACKAGES": "1", "UV_BREAK_SYSTEM_PACKAGES": "1", "UV_VENV_CLEAR": "1", "TAR_OPTIONS": "--no-same-owner"})
    agent_py = ensure_py(tr, AGENT_VENV)
    py_ctx[False] = agent_py
    handle(tr, "env", False)
    if agent_py:
        setup.append({"command": f"uv pip install --python {AGENT_VENV}/bin/python pip -q", "cwd": None})  # `uv sync` removes the seeded pip
    verifier_env: dict[str, str] = {}
    verifier_path: list[str] = []
    if vt:
        system += [p for p in vt["packages"]["system"] if p not in system]
        pip += [p for p in vt["packages"]["pip"] if p not in pip]
        verifier_py = ensure_py(vt, VERIFIER_VENV)
        py_ctx[True] = verifier_py
        handle(vt, "tests", True)
        if verifier_py:
            setup.append({"command": f"uv pip install --python {VERIFIER_VENV}/bin/python pip -q", "cwd": None, "_v": True})
        for k, v in vt["env"].items():
            if k == "PATH":
                verifier_path += [x for x in v.split(":") if x and x not in verifier_path and x not in SYSTEM_PATH]
            elif k not in env and k not in RESERVED:
                env[k] = v
            elif k in RESERVED:
                verifier_env[k] = v
        # The base image's global python (/usr/local/bin) comes after the image's own ENV PATH entries, as in Docker
        # (roy-polymorph-cn: `ENV PATH=/opt/venv/bin:$PATH` must win over the python:3.12 base's python).
        if verifier_py:
            verifier_path.append(f"{VERIFIER_VENV}/bin")
    agent_exports: dict[str, str] = {}
    for k in list(env):
        if k == "PATH":
            path_prefix += [x for x in env.pop(k).split(":") if x and x not in path_prefix and x not in SYSTEM_PATH]
        elif k in RESERVED:
            agent_exports[k] = env.pop(k)
    if agent_py:
        path_prefix.append(f"{AGENT_VENV}/bin")  # after the image's ENV PATH, like /usr/local/bin in Docker
    plan.verifier_env = verifier_env
    plan.verifier_path = verifier_path

    if hoist_oracle_apt:
        sol = (task_dir / "solution/solve.sh").read_text() if (task_dir / "solution/solve.sh").exists() else ""
        for m in re.finditer(r"apt-get install(?: -\S+)* ([^\n&|;]+)", sol.replace("\\\n", " ")):
            for p in m.group(1).replace("\\", " ").split():
                if not p.startswith("-") and p not in system:
                    system.append(p)
                    plan.notes.append(f"oracle apt package {p} hoisted into the environment")

    def unmount_safe(cmd: str) -> str:
        # A static directory is a mount point: `rm -rf` of it itself fails ("busy"), so empty it instead.
        def fix(m: re.Match) -> str:
            args = m.group(1).split()
            keep = [x for x in args if x.rstrip("/") not in static_dirs]
            emptied = [x.rstrip("/") for x in args if x.rstrip("/") in static_dirs]
            out = [f"rm -rf {' '.join(keep)}"] if keep else []
            out += [f"find {d} -mindepth 1 -delete" for d in emptied]
            return "; ".join(out) or "true"
        return re.sub(r"rm -rf ((?:[^\s;&|]+ ?)+)", fix, cmd)

    # /opt directories both images write (roy-polymorph-cn: both build /opt/venv, on different Pythons) are separate
    # containers in Harbor: the verifier's commands see their own copy, bound over the agent's in their namespace.
    shared = sorted(image_static[True] & image_static[False])
    if shared:
        binds = " && ".join(f"mkdir -p {ENVROOT}/.verifier{d} && mount --bind {ENVROOT}/.verifier{d} {d}" for d in shared)
        plan.verifier_mounts = f"{{ {binds}; }} || exit 97; "
        plan.notes.append(f"verifier image has its own copy of {', '.join(shared)}")
    for st in setup:
        st["command"] = unmount_safe(st["command"])
        if st.pop("_v", False):
            st["command"] = plan.verifier_mounts + st["command"]
    for st in plan.bootstrap + plan.verifier_bootstrap:
        st["command"] = unmount_safe(st["command"])
    files.append({"path": "cr/agent.sh", "data": b64("".join(f"export {k}={shlex.quote(v)}\n" for k, v in agent_exports.items()).encode())})
    setup.insert(0, {"command": "mkdir -p /opt/camelrun/env/bin && printf '#!/bin/sh\\nexec uv tool uvx \"$@\"\\n' > /opt/camelrun/env/bin/uvx && chmod +x /opt/camelrun/env/bin/uvx", "cwd": None})  # `COPY --from=uv /uv /uvx`: the image has uv only
    assets = ("install -D -m644 cr/agent.sh /opt/camelrun/env/cr/agent.sh && install -D -m755 cr/cr-enter.sh /opt/camelrun/env/cr/cr-enter.sh && install -D -m644 cr/hook.sh /opt/camelrun/env/cr/hook.sh")
    env.update({"BASH_ENV": "/opt/camelrun/env/cr/hook.sh", "CR_LAYOUT": " ".join(task_dirs), "CR_STATIC": " ".join(static_dirs), "CR_PATH": ":".join(path_prefix)})
    packages = {k: v for k, v in {"system": system, "pip": pip, "npm": npm}.items() if v}
    plan.sandbox = {"packages": packages, "setup": [{"command": assets}] + setup + [{"command": "touch /opt/camelrun/env/cr/ready", "cwd": None}], "env": env, "files": files, "instanceType": plan.instance}
    for s in plan.sandbox["setup"]:
        if s.get("cwd") is None:
            s.pop("cwd", None)
    return plan


# --- camelRun API -----------------------------------------------------------------------------------------------

def put_agent(key: str, plan: Plan, model: str, effort: str | None, instructions: str, repo_id: str | None, builtins: list[str], spend: float | None = None) -> dict:
    body = {"model": model, "builtins": builtins, "instructions": instructions, "sandbox": plan.sandbox, "language": None}
    if repo_id:
        body["repoId"] = repo_id
    if effort:
        body["thinkingLevel"] = effort
    return call("PUT", f"/v2/agents/{key}", body)


def wait_env(key: str, timeout: int = 1500) -> dict:
    t0 = time.time()
    while time.time() - t0 < timeout:
        st = call("GET", f"/v2/agents/{key}").get("sandboxStatus") or {}
        if st.get("state") in ("ready", "failed"):
            return st
        time.sleep(5)
    raise TimeoutError("environment build did not finish")


def workflow(key: str, code: str, timeout: int = 1500) -> dict:
    r = call("POST", f"/v2/agents/{key}/workflows", {"code": code, "wait": False})
    wid = r["workflowId"]
    t0 = time.time()
    while time.time() - t0 < timeout:
        if r.get("status") != "running":
            return r
        time.sleep(2)
        try:
            r = call("GET", f"/v2/agents/{key}/workflows/{wid}")
        except ApiError as e:
            if e.status >= 500:
                continue
            raise
    raise TimeoutError("workflow did not finish")


def _bash_short(key: str, command: str, timeout_s: int) -> dict:
    r = workflow(key, f"const r = await wf.bash({json.dumps(command)}, {json.dumps({'timeoutSeconds': timeout_s})}); return r;", timeout_s + 60)
    res = r.get("result") or {}
    return {"status": r.get("status"), "error": r.get("error"), "exitCode": res.get("exitCode"), "stdout": res.get("stdout", ""), "stderr": res.get("stderr", "")}


def bash(key: str, command: str, timeout_s: int = 1170) -> dict:
    """Runs a command in the agent's sandbox. A workflow step is cut at 120 s by the platform whatever `timeoutSeconds`
    says (measured), so anything longer runs detached in the VM and is polled with short calls (which also keep the VM
    from idling out)."""
    if timeout_s <= 90:
        return _bash_short(key, command, timeout_s)
    job = f"/tmp/cr-job-{int(time.time() * 1000) % 10**9}"
    start = (f"mkdir -p {job} && echo {b64(command.encode())} | base64 -d > {job}/cmd.sh && "
             f"(setsid nohup bash -c 'bash {job}/cmd.sh > {job}/out 2>&1; echo $? > {job}/exit' > /dev/null 2>&1 < /dev/null &) ; echo started")
    r = _bash_short(key, start, 60)
    if r["exitCode"] != 0:
        return r
    t0 = time.time()
    while time.time() - t0 < timeout_s:
        time.sleep(8)
        p = _bash_short(key, f"cat {job}/exit 2>/dev/null && echo @@ && cat {job}/out", 60)
        if p["exitCode"] == 0 and p["stdout"].strip():
            code, _, out = p["stdout"].partition("@@\n")
            return {"status": "completed", "error": None, "exitCode": int(code.strip() or 1), "stdout": out, "stderr": ""}
        if p["status"] == "failed" and not p["stdout"]:
            continue
    _bash_short(key, f"pkill -f {job}/cmd.sh || true", 30)
    return {"status": "failed", "error": {"code": "timeout", "message": f"command exceeded {timeout_s}s"}, "exitCode": None, "stdout": "", "stderr": ""}


def seed_repo(repo_id: str, puts: list[dict], holder: str | None = None, batch_bytes: int = 6_000_000) -> None:
    batch: list[dict] = []
    size = 0
    for p in puts + [None]:
        if p is None or size + len(p["base64"]) > batch_bytes:
            if batch:
                call("POST", f"/v2/repos/{repo_id}/write", {"puts": batch, "message": "seed task files", **({"holder": holder} if holder else {})})
            batch, size = [], 0
        if p is not None:
            batch.append(p)
            size += len(p["base64"])


def upload_dir(key_repo: str, local: Path, dest: str, holder: str | None = None) -> None:
    puts = [{"path": ".root" + dest + "/" + rel, "base64": b64(f.read_bytes()), "mode": mode_of(f)} for rel, f in collect_files(local)]
    seed_repo(key_repo, puts, holder)


def parse_reward(out: str) -> dict:
    """The verifier's result like Harbor reads it: /logs/verifier/reward.txt (a float) or reward.json."""
    res: dict = {"reward": None, "raw": None}
    m = re.search(r"##REWARD_TXT##\n(.*?)\n##REWARD_JSON##\n(.*?)\n##END##", out, re.S)
    if not m:
        return res
    txt, js = m.group(1).strip(), m.group(2).strip()
    if txt:
        try:
            res["reward"] = float(txt.split()[0])
        except ValueError:
            res["raw"] = txt
    elif js:
        try:
            doc = json.loads(js)
            res["raw"] = doc
            res["reward"] = float(doc["reward"]) if isinstance(doc, dict) and "reward" in doc else (float(next(iter(doc.values()))) if isinstance(doc, dict) and doc else None)
        except Exception:
            res["raw"] = js
    return res


def run_verifier(key: str, repo_id: str, task_dir: Path, plan: Plan, holder: str | None = None) -> dict:
    if plan.verifier_tests is None:
        upload_dir(repo_id, task_dir / "tests", "/tests", holder)
    else:
        seed_repo(repo_id, plan.verifier_tests, holder)
    seed_repo(repo_id, plan.verifier_seeds, holder)
    steps = []
    for s in plan.verifier_bootstrap:
        r = bash(key, f"{plan.verifier_mounts}cd {s['cwd']} && {s['command']}", 1170)
        steps.append({"cmd": s["command"][:200], "exit": r["exitCode"], "out": (r["stdout"] + r["stderr"])[-800:]})
        if r["exitCode"] != 0:
            return {"status": "failed", "error": {"code": "verifier_bootstrap_failed", "message": steps[-1]["out"]}, "exitCode": r["exitCode"], "stdout": "", "stderr": "", "reward": {"reward": None, "raw": None}, "bootstrap": steps}
    vexp = plan.verifier_mounts + "".join(f"export {k}={shlex.quote(v)}; " for k, v in plan.verifier_env.items())
    vpath = f"export PATH={':'.join(plan.verifier_path)}:$PATH; " if plan.verifier_path else ""
    cmd = (f"{vexp}{vpath}mkdir -p /logs/verifier && cd {plan.workdir} && (bash /tests/test.sh > /logs/verifier/test-stdout.txt 2>&1; echo $? > /logs/verifier/exit-code); "
           "echo '##REWARD_TXT##'; cat /logs/verifier/reward.txt 2>/dev/null; echo; echo '##REWARD_JSON##'; cat /logs/verifier/reward.json 2>/dev/null; echo; echo '##END##'; "
           "echo \"verifier exit: $(cat /logs/verifier/exit-code)\"; tail -n 30 /logs/verifier/test-stdout.txt")
    out = bash(key, cmd, plan.verifier_timeout)
    out["reward"] = parse_reward(out["stdout"])
    out["bootstrap"] = steps
    return out
