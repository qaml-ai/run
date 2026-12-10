#!/usr/bin/env python3
"""Classify Terminal-Bench tasks by what camelRun's sandbox can reproduce.

    survey.py <tasks-dir> <out-dir> [--core <repo>/v2]

Writes survey.csv and survey.md. The Dockerfile reading is core's translator (v2/worker/src/lib/sandbox-dockerfile.ts,
run through node); this script adds task.toml, docker-compose and test-script facts, and the A/B/C rules below.

Buckets
  A  maps onto a camelRun sandbox environment: Debian/Ubuntu/python/node base, system packages, pip/npm, files,
     resources within the largest instance (standard-4: 4 vCPU, 12 GiB), no sidecars, no GPU.
  B  needs work that is not a core feature today (named in the reasons): sidecar services, build steps that write
     system directories, an image whose software has no Debian package, data over the workspace's 512 MiB layer, a
     different Python than trixie's, conda.
  C  cannot work today (named): GPU, Docker/VM/device needs, ptrace across containers, another distro (rpm),
     resources over the largest instance, a desktop/VNC sidecar.
"""
from __future__ import annotations

import csv
import json
import re
import subprocess
import sys
import tomllib
from pathlib import Path

import yaml

SB_MAX = {"cpus": 4, "memory_mb": 12 * 1024, "storage_mb": 20 * 1024}  # standard-4
WORKSPACE_LAYER_MB = 512  # the workspace's writable tmpfs (vm-size.ts)
FILES_LIMIT = 768 * 1024  # sandbox.files, base64 bytes (sandbox-env.ts MAX_BUILD_FILES_BYTES)
TRIXIE_PYTHON = "3.13"


def translate(core: Path, dockerfile: Path) -> dict:
    r = subprocess.run(
        ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", str(core / "scripts/dockerfile-to-sandbox.ts"), str(dockerfile)],
        capture_output=True, text=True, check=True,
    )
    return json.loads(r.stdout)


def dir_mb(p: Path) -> float:
    return sum(f.stat().st_size for f in p.rglob("*") if f.is_file()) / 1e6 if p.exists() else 0.0


def compose_facts(path: Path) -> dict:
    out = {"services": [], "sidecars": [], "privileged": False, "caps": [], "devices": False, "netmode": False, "shm": False}
    if not path.exists():
        return out
    doc = yaml.safe_load(path.read_text()) or {}
    svcs = doc.get("services") or {}
    out["services"] = sorted(svcs)
    out["sidecars"] = sorted(s for s in svcs if s != "main")
    for name, s in svcs.items():
        s = s or {}
        out["privileged"] |= bool(s.get("privileged"))
        out["caps"] += list(s.get("cap_add") or [])
        out["devices"] |= bool(s.get("devices"))
        out["netmode"] |= bool(s.get("network_mode"))
        out["shm"] |= bool(s.get("shm_size"))
    return out


def py_version(base_tag: str, image: str) -> str | None:
    m = re.match(r"(\d+\.\d+)", base_tag)
    return m.group(1) if image.endswith("python") and m else None


def classify(row: dict) -> tuple[str, list[str]]:
    c: list[str] = []  # C reasons
    b: list[str] = []  # B reasons
    n: list[str] = []  # notes (do not change the bucket)
    if row["gpus"]:
        c.append(f"GPU ({row['gpus']}): no GPU instance type")
    if row["family"] == "fedora":
        c.append("Fedora base: rpm packages (dnf as root), the sandbox is Debian")
    if row["family"] in ("cuda", "gpu-ml"):
        (c if row["gpus"] else b).append(f"{row['base']}: CUDA/ML base image, its libraries have no Debian package")
    if row["family"] == "alpine":
        b.append("Alpine base: musl, apk")
    if row["family"] == "other":
        b.append(f"base image {row['base']} is not a plain distro/language image")
    if row["cpus"] > SB_MAX["cpus"]:
        c.append(f"{row['cpus']} CPUs > 4 (standard-4)")
    if row["memory_mb"] > SB_MAX["memory_mb"]:
        c.append(f"{row['memory_mb']} MB memory > 12 GiB (standard-4)")
    if row["storage_mb"] > SB_MAX["storage_mb"]:
        c.append(f"{row['storage_mb']} MB disk > 20 GB (standard-4)")
    if row["privileged"] or row["devices"]:
        c.append("privileged/devices in compose")
    if "SYS_PTRACE" in row["caps"]:
        c.append("CAP_SYS_PTRACE: the sandbox has no capabilities (no_new_privs); attaching to a process it did not start is refused")
    if row["sidecars"]:
        kind = "VNC/desktop" if re.search(r"workstation|vnc|desktop|xvfb", " ".join(row["sidecars"]), re.I) else "sidecar"
        (c if kind == "VNC/desktop" else b).append(f"{kind} service(s) {','.join(row['sidecars'])}: the sandbox is one VM; a sidecar must run as a background process in it (dies when the VM idles for 60 s)")
    if row["mm_conda"]:
        b.append("conda/micromamba base: packages come from conda channels (installable as a user prefix, not a Debian package)")
    if row["unsupported"]:
        b.append("Dockerfile: " + "; ".join(row["unsupported"]))
    if row["system_writes"]:
        b.append("RUN steps write system directories (/usr/local, /etc, site-packages) as root; the build runs as uid 1000: " + "; ".join(row["system_writes"][:3]))
    if row["build_from_source"]:
        b.append("builds from source: " + ",".join(row["build_from_source"]) + " (installs to /usr/local need root; build into /opt/camelrun/env instead)")
    if row["copy_mb"] * 1.34 * 1e6 > FILES_LIMIT:
        n.append(f"{row['copy_mb']:.1f} MB of COPY'd files (> sandbox.files 768 KiB): written into the repository (workspace lower layer, not the 512 MiB writable layer)")
    if row["copy_mb"] > 150:
        b.append(f"{row['copy_mb']:.0f} MB of COPY'd data: needs a repo upload path measured for size")
    if "playwright" in row["base"]:
        b.append("Playwright base image: browsers preinstalled in the image (playwright install as a user is possible, not measured)")
    if row["py_mismatch"]:
        n.append(f"Python {row['py_mismatch']} vs trixie's {TRIXIE_PYTHON} (uv python install, user space)")
    if row["family"] == "ubuntu":
        n.append("Ubuntu " + row["base"].split(":")[-1] + " vs Debian trixie: package names/versions can differ")
    if row["rk_worker"]:
        b.append("verifier uses rewardkit's Worker: needs real root and a user namespace with uids >= 10000 (the sandbox has one uid, no setuid/newuidmap); fixable only in core (a subuid range)")
    if row["py_redirect"]:
        n.append("Python deps installed at /usr/local or /opt/<venv> by uv/pip: redirected into the environment prefix (/opt/camelrun/env)")
    if row["internet_off"]:
        n.append("allow_internet=false: needs a deny-all network policy (supported)")
    if row["verifier_net"]:
        n.append("verifier fetches from the network at test time: " + ",".join(row["verifier_net"]))
    if row["sol_apt"]:
        n.append("oracle installs apt packages at solve time: hoisted into the environment for oracle runs")
    reasons = c or b
    bucket = "C" if c else ("B" if b else "A")
    return bucket, (c + b + n)


def main() -> None:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    tasks_dir, out_dir = Path(args[0]), Path(args[1])
    core = Path(sys.argv[sys.argv.index("--core") + 1]) if "--core" in sys.argv else Path(__file__).resolve().parents[4] / "v2"
    out_dir.mkdir(parents=True, exist_ok=True)
    rows = []
    for t in sorted(p for p in tasks_dir.iterdir() if (p / "task.toml").exists()):
        cfg = tomllib.loads((t / "task.toml").read_text())
        env = cfg.get("environment", {})
        tr = translate(core, t / "environment/Dockerfile")["translation"]
        vt = translate(core, t / "tests/Dockerfile")["translation"] if (t / "tests/Dockerfile").exists() else None
        cf = compose_facts(t / "environment/docker-compose.yaml")
        base = tr["base"]
        test_sh = (t / "tests/test.sh").read_text() if (t / "tests/test.sh").exists() else ""
        sol_sh = (t / "solution/solve.sh").read_text() if (t / "solution/solve.sh").exists() else ""
        net_pat = re.compile(r"\b(pip3? install|uv (pip|sync|run)|curl|wget|apt(-get)? install|npm (i|install|ci)|git clone|conda install)\b")
        vnet = sorted({m.group(1).split()[0] for m in net_pat.finditer(test_sh)})
        sys_pat = r"(/usr/local|/etc/|site-packages|/usr/lib|/opt/|ldconfig|update-alternatives|useradd|adduser|groupadd|chown|ln -s)"
        # A Python environment installed at /usr/local or /opt/<name> by uv/pip maps to the environment prefix
        # (/opt/camelrun/env, on PATH): a note, not a blocker. Anything else that writes system paths is a blocker.
        def redirectable(cmd: str) -> bool:
            rest = re.sub(r"(UV_PROJECT_ENVIRONMENT=\S+|uv venv \S+( --python \S+)?|/tmp/uv \S+( \S+)*|uv (sync|pip)[^;&]*|cd \S+|rm -rf \S+( \S+)*|python3? -m venv \S+|\S*/bin/pip install[^;&]*|&&|;|--\S+)", " ", cmd)
            return not re.search(sys_pat, rest)
        system_writes = [s["command"][:70] for s in tr["setup"] if re.search(sys_pat, s["command"]) and not redirectable(s["command"])]
        py_redirect = any(re.search(sys_pat, s["command"]) and redirectable(s["command"]) for s in tr["setup"])
        bfs = sorted({w for s in tr["setup"] for w in re.findall(r"\b(make|cmake|cargo build|go build|gcc|g\+\+|configure|meson|ninja|maturin|lake build|opam)\b", s["command"])})
        copy_mb = 0.0
        for cp in tr["copies"]:
            for s in cp["srcs"]:
                p = t / "environment" / s
                copy_mb += (p.stat().st_size / 1e6) if p.is_file() else dir_mb(p) if p.exists() else 0
        row = {
            "task": t.name, "category": cfg["metadata"].get("category", ""), "base": base["image"] + ":" + base["tag"], "family": base["family"],
            "verifier_base": (vt["base"]["image"] + ":" + vt["base"]["tag"]) if vt else "",
            "cpus": env.get("cpus", 1), "memory_mb": env.get("memory_mb", 2048), "storage_mb": env.get("storage_mb", 10240), "gpus": env.get("gpus", 0),
            "apt": len(tr["packages"]["system"]), "pip": len(tr["packages"]["pip"]), "npm": len(tr["packages"]["npm"]),
            "run_steps": len(tr["setup"]), "copies": len(tr["copies"]), "copy_mb": round(copy_mb, 2), "workdir": tr["workdir"],
            "sidecars": cf["sidecars"], "privileged": cf["privileged"], "caps": cf["caps"], "devices": cf["devices"],
            "internet_off": env.get("allow_internet") is False, "verifier_net": vnet, "sol_apt": bool(re.search(r"apt(-get)? install", sol_sh)),
            "healthcheck": "healthcheck" in env, "agent_user": env.get("user", ""), "unsupported": [f"L{u['line']} {u['instruction']}: {u['reason']}" for u in tr["unsupported"]],
            "system_writes": system_writes, "build_from_source": bfs, "mm_conda": base["family"] == "conda", "rk_worker": any(re.search(r"\bWorker\b", f.read_text(errors="ignore")) for f in (t / "tests").glob("*.py")), "py_redirect": py_redirect,
            "py_mismatch": (lambda v: v if v and v != TRIXIE_PYTHON else None)(py_version(base["tag"], base["image"])),
            "agent_timeout_s": cfg.get("agent", {}).get("timeout_sec", ""), "verifier_timeout_s": cfg.get("verifier", {}).get("timeout_sec", ""),
        }
        row["bucket"], row["reasons"] = classify(row)
        rows.append(row)

    flat = []
    for r in rows:
        f = dict(r)
        for k in ("sidecars", "caps", "verifier_net", "unsupported", "system_writes", "build_from_source", "reasons"):
            f[k] = "; ".join(f[k]) if isinstance(f[k], list) else f[k]
        flat.append(f)
    cols = list(flat[0])
    with open(out_dir / "survey.csv", "w", newline="") as fh:
        w = csv.DictWriter(fh, cols)
        w.writeheader()
        w.writerows(flat)
    counts = {k: sum(1 for r in rows if r["bucket"] == k) for k in "ABC"}
    lines = [f"# Terminal-Bench 4.1: what maps onto a camelRun sandbox ({len(rows)} tasks)", "", f"**A {counts['A']}** (maps cleanly) · **B {counts['B']}** (needs work) · **C {counts['C']}** (cannot today)", "",
             "| task | bucket | base | cpu/mem GB/disk GB | reasons |", "|---|---|---|---|---|"]
    for r in sorted(rows, key=lambda r: (r["bucket"], r["task"])):
        why = "; ".join(r["reasons"]).replace("|", "/")
        lines.append(f"| {r['task']} | {r['bucket']} | {r['base']} | {r['cpus']}/{r['memory_mb']/1024:g}/{r['storage_mb']/1024:g} | {why[:600]} |")
    (out_dir / "survey.md").write_text("\n".join(lines) + "\n")
    print(counts)


if __name__ == "__main__":
    main()
