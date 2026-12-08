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
import hashlib
import json
import os
import re
import shlex
import subprocess
import time
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

from .api import ApiError, call, put_raw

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
    verifier_tests: list | None = None
    # environment_mode "separate": task directories the verifier's image writes (atrx-vep-crispr: /app, where it unpacks
    # its own /app/data) start fresh for the verifier, as in its own container, with the task's `artifacts` copied in.
    verifier_fresh: list = field(default_factory=list)
    artifacts: list = field(default_factory=list)
    # Packages a Dockerfile installs with apt's default (recommends on); camelRun installs `--no-install-recommends`.
    apt_recommends: list = field(default_factory=list)


VFRESH = ".cr-verifier"            # workspace directory staging the separate verifier's seeds
VFRESH_DIR = "/tmp/cr-verifier"     # VM-local directory backing the separate verifier's fresh task directories


def apt_takes_recommends(dockerfile: str) -> bool:
    """True when an `apt-get install` / `apt install` runs with apt's default, recommends on (as in Docker)."""
    text = dockerfile.replace("\\\n", " ")
    if re.search(r"APT::Install-Recommends\W+(false|0)", text, re.I):
        return False
    for line in text.splitlines():
        for m in re.finditer(r"\bapt(?:-get)? +(?:-\S+ +)*install\b[^&;|]*", line):
            if "--no-install-recommends" not in m.group(0) and "Install-Recommends=" not in m.group(0):
                return True
    return False


def under(path: str, dirs: list[str]) -> bool:
    return any(path == d or path.startswith(d.rstrip("/") + "/") for d in dirs)


def mode_of(p: Path) -> int:
    return 0o755 if os.access(p, os.X_OK) else 0o644


def file_put(path: str, f: Path) -> dict:
    """A repo put whose bytes are read from `f` when it is written (seed_repo), not held in the plan."""
    return {"path": path, "file": str(f), "mode": mode_of(f)}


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
        plan.artifacts = [a if isinstance(a, str) else a.get("source", "") for a in cfg.get("artifacts", [])]
    for df, t in ((task_dir / "environment/Dockerfile", tr), (task_dir / "tests/Dockerfile", vt)):
        if t is not None and t["base"].get("family") in ("debian", "ubuntu") and apt_takes_recommends(df.read_text()):
            plan.apt_recommends += [p for p in t["packages"]["system"] if p not in plan.apt_recommends]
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

    def owner(path: str) -> str:
        return next(d for d in task_dirs if under(path, [d]))

    def fresh(d: str) -> None:
        if d not in ("/tests", "/logs") and d not in plan.verifier_fresh:
            plan.verifier_fresh.append(d)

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
                                plan.verifier_tests.append(file_put(".root" + d, f))
                            continue  # written when the verifier runs
                        if under(d, task_dirs):
                            if is_verifier and plan.verifier_tests is not None:
                                fresh(owner(d))
                            seeded.add(os.path.dirname(d.rstrip("/")) or "/")
                            (plan.verifier_seeds if is_verifier else plan.seeds).append(file_put(".root" + d, f))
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
                touched = [d for d in task_dirs if d not in ("/root", "/tmp") and re.search(rf"(^|\s|=|>){re.escape(d)}(/|\s|$)", cmd)]
                if under(it["cwd"], [d for d in seeded if d not in ("/root", "/tmp", "/")]) or touched:
                    if is_verifier and plan.verifier_tests is not None:
                        for d in touched + ([owner(it["cwd"])] if under(it["cwd"], task_dirs) else []):
                            fresh(d)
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
            elif k in RESERVED or plan.verifier_tests is not None:
                # separate mode: the verifier's image ENV is its own container's (gsea-proteomics: its
                # UV_SYSTEM_PYTHON=1 must not send the agent's `uv pip install` to the system python)
                verifier_env[k] = v
            elif k not in env:
                env[k] = v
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
    for sd in plan.verifier_seeds:
        if under(sd["path"][len(".root"):], plan.verifier_fresh):
            sd["path"] = VFRESH + sd["path"][len(".root"):]
    if plan.verifier_fresh:
        plan.notes.append(f"separate verifier: fresh {', '.join(plan.verifier_fresh)} (artifacts: {', '.join(plan.artifacts) or 'none'})")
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


def wait_env(key: str, timeout: int = 1500, not_env: str | None = None) -> dict:
    """Waits for the agent's environment build; `not_env`: after a rebuild, ignore the previous environment's status."""
    t0 = time.time()
    moved = not_env is None   # a build in progress was seen, or the environment changed
    while time.time() - t0 < timeout:
        st = call("GET", f"/v2/agents/{key}").get("sandboxStatus") or {}
        done = st.get("state") in ("ready", "failed")
        moved = moved or not done or st.get("envKey") != not_env
        if done and moved:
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


BLOB_THRESHOLD = 8 * 1024 * 1024        # files above this go up as blobs (PUT /v2/repos/:id/blobs/:hash)
BLOB_MAX = 500 * 1024 * 1024             # per-file limit of a blob upload
WRITE_JSON_BYTES = 12_000_000            # inline base64 per write (JSON writes are capped at 32 MiB)
WRITE_BLOB_BYTES = 384 * 1024 * 1024     # uploaded bytes named per write (a live write takes at most 512 MiB)


SEED_RETRIES: list[str] = []   # blob_fetch_failed answers retried (reported in the job result)


def object_hash(file: str, size: int) -> str:
    """The repo's object hash: sha256 of "blob <size>\\0" + bytes (Git's blob hash on SHA-256)."""
    h = hashlib.sha256(f"blob {size}\0".encode())
    with open(file, "rb") as fh:
        while chunk := fh.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def upload_blob(repo_id: str, file: str, size: int) -> str:
    if size > BLOB_MAX:
        raise RuntimeError(f"{file} is {size} bytes; a repo file is at most {BLOB_MAX} bytes")
    digest = object_hash(file, size)
    for attempt in range(3):
        try:
            put_raw(f"/v2/repos/{repo_id}/blobs/{digest}", file, size)
            return digest
        except (ApiError, OSError) as e:
            if isinstance(e, ApiError) and e.status < 500 or attempt == 2:
                raise
            time.sleep(5 * (attempt + 1))
    raise AssertionError("unreachable")


def seed_repo(repo_id: str, puts: list[dict], holder: str | None = None) -> None:
    """Writes puts ({path, base64|file, mode}) in batches. A `file` put above BLOB_THRESHOLD is uploaded raw, streamed
    and hash-verified, and the write names it by hash; smaller files ride the JSON write inline."""
    batch: list[dict] = []
    inline = blobs = 0

    def flush() -> None:
        nonlocal batch, inline, blobs
        if batch:
            body = {"puts": batch, "message": "seed task files", **({"holder": holder} if holder else {})}
            for attempt in range(3):
                try:
                    call("POST", f"/v2/repos/{repo_id}/write", body)
                    break
                except ApiError as e:
                    # Seen once on prod (atrx-vep-crispr, 2026-12-08): a live write's blob reached camelfsd with the
                    # right length and the wrong bytes (502 blob_fetch_failed); the same write is idempotent.
                    if e.status != 502 or "blob_fetch_failed" not in e.body or attempt == 2:
                        raise
                    SEED_RETRIES.append(e.body[:300])
                    time.sleep(5)
        batch, inline, blobs = [], 0, 0

    for p in puts:
        if "file" in p:
            size = os.path.getsize(p["file"])
            if size > BLOB_THRESHOLD:
                if blobs + size > WRITE_BLOB_BYTES:
                    flush()
                put = {"path": p["path"], "blob": upload_blob(repo_id, p["file"], size), "mode": p["mode"]}
                blobs += size
                batch.append(put)
                continue
            p = {"path": p["path"], "base64": b64(Path(p["file"]).read_bytes()), "mode": p["mode"]}
        if inline + len(p["base64"]) > WRITE_JSON_BYTES:
            flush()
        batch.append(p)
        inline += len(p["base64"])
    flush()


def upload_dir(key_repo: str, local: Path, dest: str, holder: str | None = None) -> None:
    seed_repo(key_repo, [file_put(".root" + dest + "/" + rel, f) for rel, f in collect_files(local)], holder)


RECOMMENDS_CACHE = Path(os.environ.get("NATIVE_CACHE", Path.home() / ".cache/camelrun-native")) / "apt-recommends.json"


def _recommends_key(plan: Plan) -> str:
    return hashlib.sha256(json.dumps(sorted(plan.apt_recommends)).encode()).hexdigest()[:24]


def apply_cached_recommends(plan: Plan) -> list[str]:
    """Adds the recommends a previous run resolved for the same apt package set, so the environment builds once."""
    if not plan.apt_recommends or not RECOMMENDS_CACHE.exists():
        return []
    extra = json.loads(RECOMMENDS_CACHE.read_text()).get(_recommends_key(plan), [])
    system = plan.sandbox["packages"].setdefault("system", [])
    system += [p for p in extra if p not in system]
    return extra


APT_NOT_FOUND = re.compile(r"Unable to locate package ([^\s;]+)|Package '([^']+)' has no installation candidate|Couldn't find any package by \S+ '?([^'\s;]+)")


def resolve_recommends(key: str, plan: Plan, rebuild, rounds: int = 3, retries: int = 12) -> list[str]:
    """Docker's `apt-get install` takes Recommends; camelRun's build does not. Reads the unmet Recommends of what the
    build installed (assets/recommends.pl, in the sandbox), adds them to `packages.system` and rebuilds, until none is
    missing. apt skips a Recommends it cannot install (atrx-vep-crispr: bioperl's `blast2`, not in trixie) and takes
    the next alternative; the build refuses it (`environment_package_not_found`), so the bridge does the same: falls
    back to the next alternative or drops it, and rebuilds. The result (added and skipped packages) is cached by package
    set. Returns the packages added."""
    if not plan.apt_recommends:
        return []
    added: list[str] = []
    cache = json.loads(RECOMMENDS_CACHE.read_text()) if RECOMMENDS_CACHE.exists() else {}
    k = _recommends_key(plan)
    skipped: set[str] = set(cache.get(k + ":skip", []))
    known_skips = set(skipped)
    system = plan.sandbox["packages"].setdefault("system", [])
    script = b64((ASSETS / "recommends.pl").read_bytes())
    for _ in range(rounds):
        r = bash(key, f"echo {script} | base64 -d > /tmp/cr-recommends.pl && perl /tmp/cr-recommends.pl {' '.join(shlex.quote(p) for p in system)}", 80)
        if r["exitCode"] != 0:
            raise RuntimeError(f"recommends resolver failed: {r['error'] or r['stderr'][-500:]}")
        groups = [[a for a in line.split("|") if a not in skipped] for line in r["stdout"].split()]
        picks = {g[0]: g[1:] for g in groups if g and g[0] not in system}
        if not picks:
            break
        for _attempt in range(retries):
            st = rebuild(system + [p for p in picks if p not in system])
            if st.get("state") == "ready":
                break
            err = st.get("error") or {}
            gone = {next(x for x in m.groups() if x) for m in APT_NOT_FOUND.finditer(err.get("message", ""))} & set(picks)
            if err.get("code") != "environment_package_not_found" or not gone:
                raise RuntimeError(f"rebuild with recommends {sorted(picks)} failed: {err}")
            for g in gone:
                skipped.add(g)
                rest = [a for a in picks.pop(g) if a not in skipped]
                if rest and rest[0] not in system and rest[0] not in picks:
                    picks[rest[0]] = rest[1:]
            plan.notes.append(f"apt recommends not installable, skipped as apt does: {', '.join(sorted(gone))}")
        else:
            raise RuntimeError(f"recommends: still failing after {retries} rebuilds")
        new = [p for p in picks if p not in system]
        system += new
        added += new
    if added or skipped != known_skips:
        RECOMMENDS_CACHE.parent.mkdir(parents=True, exist_ok=True)
        cache[k] = cache.get(k, []) + [p for p in added if p not in cache.get(k, [])]
        cache[k + ":skip"] = sorted(skipped)
        RECOMMENDS_CACHE.write_text(json.dumps(cache, indent=1))
    return added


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
    mounts = plan.verifier_mounts
    if plan.verifier_fresh:
        # The separate verifier's own container: the task directories its image writes start empty, then get its
        # seeds (staged in the workspace) and the task's artifacts (copied from the agent's view, before the fresh
        # directories are bound over it). They live in /tmp, on the VM's disk: a second copy of a large task tree does
        # not fit the workspace's 512 MiB writable layer (atrx-vep-crispr: two extracted VEP trees), and the
        # verifier's container is thrown away in Harbor too.
        prep = [f"rm -rf {VFRESH_DIR}"] + [f"mkdir -p {VFRESH_DIR}{d}" for d in plan.verifier_fresh]
        prep.append(f"if [ -d /workspace/{VFRESH} ]; then cp -a /workspace/{VFRESH}/. {VFRESH_DIR}/; fi")
        for a in plan.artifacts:
            if a and under(a, plan.verifier_fresh):
                q = shlex.quote(a)
                prep.append(f"if [ -e {q} ]; then mkdir -p {VFRESH_DIR}{shlex.quote(os.path.dirname(a))} && cp -a {q} {VFRESH_DIR}{q}; fi")
        r = bash(key, " && ".join(prep), 80)
        if r["exitCode"] != 0:
            return {"status": "failed", "error": {"code": "verifier_prepare_failed", "message": (r["stdout"] + r["stderr"])[-800:] or str(r["error"])}, "exitCode": r["exitCode"], "stdout": "", "stderr": "", "reward": {"reward": None, "raw": None}, "bootstrap": []}
        binds = " && ".join(f"mount --bind {VFRESH_DIR}{d} {d}" for d in plan.verifier_fresh)
        mounts += f"{{ {binds}; }} || exit 97; "
    steps = []
    for s in plan.verifier_bootstrap:
        r = bash(key, f"{mounts}cd {s['cwd']} && {s['command']}", 1170)
        steps.append({"cmd": s["command"][:200], "exit": r["exitCode"], "out": (r["stdout"] + r["stderr"])[-800:]})
        if r["exitCode"] != 0:
            return {"status": "failed", "error": {"code": "verifier_bootstrap_failed", "message": steps[-1]["out"]}, "exitCode": r["exitCode"], "stdout": "", "stderr": "", "reward": {"reward": None, "raw": None}, "bootstrap": steps}
    vexp = mounts + "".join(f"export {k}={shlex.quote(v)}; " for k, v in plan.verifier_env.items())
    vpath = f"export PATH={':'.join(plan.verifier_path)}:$PATH; " if plan.verifier_path else ""
    cmd = (f"{vexp}{vpath}mkdir -p /logs/verifier && cd {plan.workdir} && (bash /tests/test.sh > /logs/verifier/test-stdout.txt 2>&1; echo $? > /logs/verifier/exit-code); "
           "echo '##REWARD_TXT##'; cat /logs/verifier/reward.txt 2>/dev/null; echo; echo '##REWARD_JSON##'; cat /logs/verifier/reward.json 2>/dev/null; echo; echo '##END##'; "
           "echo \"verifier exit: $(cat /logs/verifier/exit-code)\"; tail -n 30 /logs/verifier/test-stdout.txt")
    out = bash(key, cmd, plan.verifier_timeout)
    out["reward"] = parse_reward(out["stdout"])
    out["bootstrap"] = steps
    return out
