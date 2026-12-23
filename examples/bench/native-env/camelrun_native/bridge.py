"""Terminal-Bench task -> camelRun sandbox environment, run inside the sandbox (no task image, no relayed shell).

For one task directory (Harbor task format):

1. Translates `environment/Dockerfile` (and `tests/Dockerfile`, the verifier's image) with `POST /v2/sandbox/dockerfile`
   and builds one camelRun environment from both: apt -> `packages.system`, pip/npm -> packages, the other RUN steps
   -> ordered `setup`, ENV -> `env`. The environment builds once and every VM boots from its snapshot.
2. Paths outside `/workspace` come from `sandbox.layout`: task directories (`/app`, `/logs`, `/tests`, `/solution`, the
   Dockerfile's WORKDIR and COPY destinations) are workspace-backed (committed, kept between VMs); installed software
   under `/opt` (`/opt/venv`, the stand-in venvs below) is env-backed (in the snapshot).
3. Seeds the task's COPY'd files into the workspace repository and replays the RUN steps that work on them.
4. `oracle`: runs `solution/solve.sh` (workflow `wf.bash`); `agent`: a camelRun run whose only tool is `bash`, with the
   verifier as the run's `verify` step.
5. The verifier (`verifier_script`) runs `tests/test.sh` like Harbor and leaves `/logs/verifier/reward.{txt,json}`.

What stays here is benchmark-specific: Harbor task parsing, the separate-mode verifier's own "container", the apt
Recommends resolver, the python:<version> stand-in venvs, and a BASH_ENV file for the Dockerfile's `ENV PATH` (which
the sandbox API does not take).
"""
from __future__ import annotations

import base64
import fnmatch
import hashlib
import http.client
import json
import os
import random
import re
import shlex
import subprocess
import sys
import tarfile
import time
import tomllib
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from .api import ApiError, call, put_raw

HERE = Path(__file__).resolve().parent
ASSETS = HERE / "assets"
# Task directories Harbor's tasks use; the ones a task mentions become workspace-backed layout paths.
TASK_DIRS = ["/app", "/logs", "/tests", "/solution", "/results", "/output", "/task"]
ALWAYS = {"/app", "/logs", "/tests", "/solution"}
# Top-level directories sandbox.layout refuses (API_V2.md sandbox.layout), and /opt (only its subdirectories map).
NO_LAYOUT = re.compile(r"^/(bin|boot|dev|etc|home|lib\w*|proc|root|run|sbin|sys|tmp|usr|var|workspace|mnt|nix|snap|opt|srv|media)$")
SIZES = [("standard-1", 0.5, 4096, 8000), ("standard-2", 1, 6144, 12000),
         ("standard-3", 2, 8192, 16000), ("standard-4", 4, 12288, 20000)]
AGENT_VENV_ROOT = "/opt/cr-usr-local"
AGENT_VENV = f"{AGENT_VENV_ROOT}/venv"         # the agent image's global python (python:<v> base): a venv on that version
VERIFIER_VENV_ROOT = "/opt/cr-verifier-local"
VERIFIER_VENV = f"{VERIFIER_VENV_ROOT}/venv"   # the verifier image's (subdir of layout root so uv can remove/recreate it)
UV_PYTHONS = "/opt/cr-uv-python"
SHADOW = "/opt/cr-verifier-shadow"         # the verifier image's own copy of /opt directories both images write
ENV_SH = "/opt/camelrun/env/cr/env.sh"
CTX = ".dockerfile-context"
SYSTEM_PATH = ("$PATH", "${PATH}", "/usr/local/bin", "/usr/bin", "/bin", "/usr/local/sbin", "/usr/sbin", "/sbin")
RESERVED = {"HOME", "USER", "LOGNAME", "LANG", "PWD", "SHELL", "VIRTUAL_ENV", "NODE_PATH", "CARGO_HOME", "RUSTUP_HOME", "GOPATH", "GOBIN", "GOTOOLCHAIN", "GEM_HOME", "GEM_PATH"}
# ENV variables (and inline VAR=/path prefixes) naming directories tools create under root-owned prefixes.
ENV_DIR_VARS = {"UV_PYTHON_INSTALL_DIR", "UV_PROJECT_ENVIRONMENT", "VIRTUAL_ENV", "UV_TOOL_DIR", "UV_TOOL_BIN_DIR"}
NEEDS_ROOT = re.compile(r"^(update-ca-certificates|ldconfig|update-alternatives|apt-get clean|dpkg-reconfigure|locale-gen|useradd|adduser|groupadd|usermod|chown|a2enmod|systemctl)\b")
UV_INSTALL = re.compile(r"astral\.sh/uv/|^(cp|ln -s|install|mv) \S*/uvx?\b.*(/usr/local/bin|/\.local/bin)")
EXPORTS = re.compile(r"^(?:export \w+='(?:[^']|'\\'')*'; )*")
# python3 of the Debian/Ubuntu base images the tasks use (the sandbox's is Debian 13's 3.13)
BASE_PYTHON = {"ubuntu:24.04": "3.12", "ubuntu:22.04": "3.10", "debian:bookworm": "3.11", "debian:bookworm-slim": "3.11", "debian:bullseye": "3.9"}
# Images whose python is the same on every tag: vLLM's images have a venv at /opt/venv (their ENV VIRTUAL_ENV, first on
# ENV PATH) made with `uv venv --python ${PYTHON_VERSION}`, PYTHON_VERSION=3.12 (vllm-openai-cpu:v0.21.0's history)
BASE_IMAGE_PYTHON = {"vllm/vllm-openai": "3.12", "vllm/vllm-openai-cpu": "3.12"}
VLLM_VENV = "/opt/venv"   # vllm/vllm-openai-cpu's ENV VIRTUAL_ENV, first on its ENV PATH
TORCH_CPU_INDEX = "https://download.pytorch.org/whl/cpu"   # the image's PIP_EXTRA_INDEX_URL / UV_EXTRA_INDEX_URL
# Ubuntu's fontconfig-config turns subpixel rendering on (conf.d/10-sub-pixel-rgb.conf), Debian's leaves it off
# (10-sub-pixel-none.conf); Chromium renders text by it (layout-config-recreation: the oracle's render matches the target
# at 99.91% with Ubuntu's /etc/fonts, 95.32% with Debian's, on the same CPU and Chromium build)
UBUNTU_FONTCONFIG = ("if [ -d /etc/fonts/conf.d ] && [ -e /usr/share/fontconfig/conf.avail/10-sub-pixel-rgb.conf ]; then "
                     "rm -f /etc/fonts/conf.d/10-sub-pixel-*.conf && "
                     "ln -s /usr/share/fontconfig/conf.avail/10-sub-pixel-rgb.conf /etc/fonts/conf.d/10-sub-pixel-rgb.conf; fi")
UBUNTU_PYTHON = {"noble": "3.12", "jammy": "3.10", "focal": "3.8"}   # by release codename (playwright/python tags)
BASE_PATH = 'export PATH="${CR_BASE_PATH:-$PATH}"; unset VIRTUAL_ENV; '
UV_CACHE = "/tmp/cr-uv-cache"        # the bridge's UV_CACHE_DIR and PIP_CACHE_DIR (not the image's)
PIP_CACHE = "/tmp/cr-pip-cache"
DROP_CACHES = f"rm -rf {UV_CACHE} {PIP_CACHE}"
# test.sh's own uv/pip use the default cache (~/.cache), as in the verifier's container, unless its image sets one
UNSET_CACHES = (f'if [ "${{UV_CACHE_DIR:-}}" = {UV_CACHE} ]; then unset UV_CACHE_DIR; fi; '
                f'if [ "${{PIP_CACHE_DIR:-}}" = {PIP_CACHE} ]; then unset PIP_CACHE_DIR; fi; ')
VFRESH = ".cr-verifier"            # workspace directory staging the separate verifier's seeds
VARTIFACTS = "/tmp/cr-verifier-artifacts"   # the separate verifier's artifacts, staged until its runtime steps ran
VFRESH_DIR = "/tmp/cr-verifier"     # VM-local directory backing the separate verifier's fresh task directories
BUNDLE = ".cr-verifier-bundle.enc"  # model runs: the verifier's files, encrypted until the verify step
PLAYWRIGHT_BROWSERS = "/opt/ms-playwright"   # the playwright/python image's /ms-playwright
# Chromium's libraries (`playwright install-deps chromium`), Debian trixie names
PLAYWRIGHT_DEPS = ["libnss3", "libnspr4", "libatk1.0-0t64", "libatk-bridge2.0-0t64", "libcups2t64", "libdrm2", "libxkbcommon0",
                   "libxcomposite1", "libxdamage1", "libxfixes3", "libxrandr2", "libgbm1", "libpango-1.0-0", "libcairo2",
                   "libasound2t64", "libatspi2.0-0t64", "libxshmfence1",
                   # and its fonts (rendering tasks compare pixels: layout-config-recreation)
                   "fonts-liberation", "fonts-noto-color-emoji", "fonts-ipafont-gothic", "fonts-wqy-zenhei", "fonts-tlwg-loma-otf",
                   "fonts-freefont-ttf", "fonts-unifont", "xfonts-cyrillic", "xfonts-scalable"]
# fedora package -> Debian trixie package ("" = the sandbox image has it)
FEDORA_DEBIAN = {"gcc-c++": "g++", "procps-ng": "procps", "nextpnr": "nextpnr-ecp5", "python3": "", "python3-devel": "python3-dev",
                 "openssl-devel": "libssl-dev", "zlib-devel": "zlib1g-dev", "which": "debianutils", "xz": "xz-utils"}
# fedora packages whose Debian build differs in behaviour (retro-console-soc: trixie's verilator 5.032 dies with an
# internal error in V3Delayed on a design Fedora 42's 5.046 compiles): Fedora's own RPMs, extracted into FEDORA_ROOT
# at build and linked into /usr/bin at runtime (tasks call /usr/bin/verilator). name -> (RPMs, Debian runtime libraries)
FEDORA_RPMS = {"verilator": (["verilator", "verilator-devel"], ["libtcmalloc-minimal4t64", "perl", "make", "g++", "zlib1g-dev"])}
FEDORA_ROOT = "/opt/cr-fedora"
FEDORA_MIRRORS = ["https://dl.fedoraproject.org/pub/fedora/linux/updates/{r}/Everything/x86_64/Packages",
                  "https://dl.fedoraproject.org/pub/archive/fedora/linux/updates/{r}/Everything/x86_64/Packages",
                  "https://dl.fedoraproject.org/pub/fedora/linux/releases/{r}/Everything/x86_64/os/Packages",
                  "https://dl.fedoraproject.org/pub/archive/fedora/linux/releases/{r}/Everything/x86_64/os/Packages"]
MAMBA_PREFIX = "/opt/conda"           # mambaorg/micromamba's MAMBA_ROOT_PREFIX
MICROMAMBA_URL = "https://github.com/mamba-org/micromamba-releases/releases/download/1.5.10-0/micromamba-linux-64"
# Installers into root's home at build (rustup -> /root/.cargo, elan -> /root/.elan; ENV PATH names them): the build
# runs as uid 1000 with its own HOME, so build steps get HOME=ROOT_HOME (an env layout path) and the VM's root links
# what they made into /root. uv's /root/.local/bin is the sandbox's own uv, and caches do not count.
ROOT_HOME = "/opt/cr-root-home"
ROOT_HOME_ENTRY = re.compile(r"^/root/\.(?!cache\b)(?!local/bin$)[^/]+")
ROOT_HOME_LINKS = (f'for _d in {ROOT_HOME}/.[!.]* {ROOT_HOME}/*; do [ -e "$_d" ] || continue; _t=/root/$(basename "$_d"); '
                   '[ -e "$_t" ] || [ -L "$_t" ] || ln -s "$_d" "$_t"; done')
ENV_SENSITIVE = re.compile(r"(?<![\w-])(python[\d.]*|pip\d?|uv|npm|node)(?![\w-])")   # a step whose result depends on the image's python/node
SYS_STAGE = ".cr-sys"               # workspace directory staging COPYs into system trees (/root/data), copied as root
SYS_TREE = r"/(?:usr|etc|root|home|var|bin|sbin|lib|lib32|lib64|libx32|srv|mnt|media|boot)(?:/[^\s;&|'\"`)]*)?"
SYS_TREE_RE = re.compile(SYS_TREE)
# Translator reports about steps the bridge runs as root after the build, and COPYs it stages (see plan_task).
HANDLED_UNMAPPED = re.compile(r"runs (useradd|adduser|groupadd|usermod|chown), which needs root|(COPY|ADD) to " + SYS_TREE + r": not a sandbox layout path")


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def under(path: str, dirs) -> bool:
    return any(path == d or path.startswith(d.rstrip("/") + "/") for d in dirs)


def mode_of(p: Path) -> int:
    return 0o755 if os.access(p, os.X_OK) else 0o644


def file_put(path: str, f: Path) -> dict:
    """A repo put whose bytes are read from `f` when it is written (seed_repo). `path` is absolute in the sandbox; a
    workspace-backed layout path /D is the workspace directory D."""
    return {"path": path.lstrip("/"), "file": str(f), "mode": mode_of(f)}


def collect_files(src: Path) -> list[tuple[str, Path]]:
    if src.is_file():
        return [("", src)]
    return [(str(f.relative_to(src)), f) for f in sorted(src.rglob("*")) if f.is_file()]


def pick_size(cpus: float, memory_mb: int, storage_mb: int = 0, *, custom: bool = False) -> tuple[str | dict, str | None]:
    # Preserve the benchmark's existing CPU/RAM-based price unless explicitly allowed to provision more.
    name, vcpu, mem, disk = next((s for s in SIZES if s[1] >= cpus and s[2] >= memory_mb), SIZES[-1])
    if cpus <= vcpu and memory_mb <= mem and storage_mb <= disk:
        return name, None
    if cpus > 8 or memory_mb > 24576 or storage_mb > 40000:
        reason = "task exceeds the custom maximum of 8 vCPU / 24 GiB / 40 GB"
        if custom:
            raise ValueError(reason)
        return name, reason
    if not custom:
        return name, f"task exceeds {name}; pass --custom-size to request more resources at additional cost"
    return {"vcpu": max(cpus, vcpu), "memoryMib": max(memory_mb, mem), "diskMb": max(storage_mb, disk)}, None


def _shell_words(s: str) -> list[str]:
    return [m.group(1) if m.group(1) is not None else (m.group(2) if m.group(2) is not None else m.group(3))
            for m in re.finditer(r'"((?:[^"\\]|\\.)*)"|\'([^\']*)\'|(\S+)', s)]


def _env_pairs(args: str) -> list[tuple[str, str]]:
    body = args if "=" in args else re.sub(r"^(\S+)\s+", r"\1=", args)
    out: list[tuple[str, str]] = []
    for m in re.finditer(r'([A-Za-z_][A-Za-z0-9_]*)(?:=|\s+)("(?:[^"\\]|\\.)*"|\'[^\']*\'|\S*)', body):
        v = m.group(2)
        if (v.startswith('"') and v.endswith('"')) or (v.startswith("'") and v.endswith("'")):
            v = v[1:-1]
        out.append((m.group(1), v))
    return out


def _expand_df_vars(val: str, known: dict[str, str]) -> str:
    def sub(m: re.Match) -> str:
        name = m.group(1) or m.group(3)
        if name in known:
            return known[name]
        return m.group(2) if m.group(2) is not None else ""
    return re.sub(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)", sub, val)


def _df_quote(token: str) -> str:
    if not token or re.search(r'[\s"\']', token):
        return '"' + token.replace("\\", "\\\\").replace('"', '\\"') + '"'
    return token


def _match_glob_parts(pat: list[str], parts: list[str]) -> bool:
    if not pat and not parts:
        return True
    if not pat:
        return False
    if pat[0] == "**":
        return _match_glob_parts(pat[1:], parts) or (bool(parts) and _match_glob_parts(pat, parts[1:]))
    if not parts:
        return False
    return fnmatch.fnmatchcase(parts[0], pat[0]) and _match_glob_parts(pat[1:], parts[1:])


def _match_context_glob(pattern: str, ctx_dirs: list[str], ctx_all: list[str]) -> list[str]:
    dirs_only = pattern.endswith("/")
    norm = re.sub(r"^\./+", "", pattern.lstrip("/")).rstrip("/")
    pat_parts = [p for p in norm.split("/") if p and p != "."]
    if not pat_parts:
        return []
    pool = ctx_dirs if dirs_only else ctx_all
    hits = [c for c in pool if _match_glob_parts(pat_parts, c.split("/"))]
    if "**" in pat_parts and len(hits) > 1:
        dir_set = set(ctx_dirs)
        matched_dirs = [h for h in hits if h in dir_set]
        if matched_dirs:
            hits = [h for h in hits if not any(h.startswith(d + "/") for d in matched_dirs)]
    return hits


def expand_copy_globs(dockerfile: str, context: list[str], label: str) -> tuple[str, list[str]]:
    """Expands wildcard COPY/ADD sources against the build context (Docker filepath.Match semantics) before calling
    POST /v2/sandbox/dockerfile, preserving line numbers. Reports an error only if a wildcard COPY matches nothing."""
    lines = dockerfile.replace("\r\n", "\n").split("\n")
    out_lines = list(lines)
    errors: list[str] = []
    known: dict[str, str] = {}
    ctx_dirs: list[str] | None = None
    ctx_all: list[str] | None = None
    stages = 0
    i = 0
    while i < len(lines):
        first = lines[i]
        start = i
        if re.match(r"^\s*(#.*)?$", first):
            i += 1
            continue
        buf = first
        i += 1
        while re.search(r"\\\s*$", buf) and i < len(lines):
            buf = re.sub(r"\\\s*$", "", buf)
            nxt = lines[i]
            i += 1
            if re.match(r"^\s*#", nxt):
                buf += "\\\n"
                continue
            buf += nxt
        for hm in re.finditer(r'<<-?\s*(["\']?)([A-Za-z_][A-Za-z0-9_]*)\1', buf):
            tag = hm.group(2)
            while i < len(lines):
                ln = lines[i]
                buf += "\n" + ln
                i += 1
                if ln.strip() == tag:
                    break
        end = i
        m = re.match(r"^\s*([A-Za-z]+)\s*([\s\S]*)$", buf)
        if not m:
            continue
        op, args = m.group(1).upper(), m.group(2).strip()
        if op == "FROM":
            stages += 1
            if stages > 1:
                break
            continue
        if op == "ARG":
            am = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$", args)
            if am and am.group(2) is not None:
                v = am.group(2).strip()
                if (v.startswith('"') and v.endswith('"')) or (v.startswith("'") and v.endswith("'")):
                    v = v[1:-1]
                known[am.group(1)] = _expand_df_vars(v, known)
            continue
        if op == "ENV":
            for k, v in _env_pairs(args):
                known[k] = _expand_df_vars(v, known)
            continue
        if op not in ("COPY", "ADD"):
            continue
        w = _shell_words(args)
        flags = [x for x in w if x.startswith("--")]
        rest = [x for x in w if not x.startswith("--")]
        if any(f.startswith("--from") for f in flags) or len(rest) < 2 or rest[0].startswith("[") or any(re.match(r"^https?://", r) for r in rest):
            continue
        raw_srcs, dest = rest[:-1], rest[-1]
        exp_srcs = [_expand_df_vars(r, known) for r in raw_srcs]
        if not any(re.search(r"[*?\[]", r) for r in exp_srcs):
            continue
        if ctx_all is None:
            norm_files = sorted({re.sub(r"^\./+", "", c.replace("\\", "/").lstrip("/")) for c in context if c})
            dirs_set: set[str] = set()
            for f in norm_files:
                parts = f.split("/")
                for k in range(1, len(parts)):
                    dirs_set.add("/".join(parts[:k]))
            ctx_dirs = sorted(dirs_set)
            ctx_all = sorted(set(norm_files) | dirs_set)
        expanded: list[str] = []
        for raw, exp in zip(raw_srcs, exp_srcs):
            if re.search(r"[*?\[]", exp):
                expanded.extend(_match_context_glob(exp, ctx_dirs, ctx_all))
            else:
                expanded.append(raw)
        expanded = list(dict.fromkeys(expanded))
        if not expanded:
            errors.append(f"{label} L{start + 1} {op}: wildcard source matched no files in build context ({', '.join(raw_srcs)})")
            out_lines[start:end] = ["# (unmatched COPY glob)"] * (end - start)
        else:
            rebuilt = " ".join([op, *flags, *(_df_quote(x) for x in expanded), _df_quote(dest)])
            out_lines[start] = rebuilt
            for k in range(start + 1, end):
                out_lines[k] = ""
    return "\n".join(out_lines), errors


def _instructions(dockerfile: str) -> list[tuple[int, int, str, str]]:
    """(first line index, end line index (exclusive), OP, args) per instruction, continuation lines joined."""
    lines = dockerfile.replace("\r\n", "\n").split("\n")
    out = []
    i = 0
    while i < len(lines):
        start = i
        if re.match(r"^\s*(#.*)?$", lines[i]):
            i += 1
            continue
        buf = lines[i]
        i += 1
        while re.search(r"\\\s*$", buf) and i < len(lines):
            buf = re.sub(r"\\\s*$", " ", buf)
            if not re.match(r"^\s*#", lines[i]):
                buf += lines[i]
            i += 1
        m = re.match(r"^\s*([A-Za-z]+)\s*([\s\S]*)$", buf)
        if m:
            out.append((start, i, m.group(1).upper(), m.group(2).strip()))
    return out


def flatten_stages(dockerfile: str) -> tuple[str, list[str]]:
    """A multi-stage Dockerfile whose stages share one base image and whose `COPY --from=<earlier stage>` copies take
    what that stage made (data-anonymization: an input-builder stage generates /app/input; mp-checkpoint-consolidation,
    risk-scorer-replay) -> one stage, line numbers kept: the later FROMs and the COPY --from=<stage> of a path to the
    same path become comments, other COPY --from=<stage> a `cp -a`. The translator models the first stage only.
    In one filesystem the earlier stage's other files stay visible, which Docker would drop (noted). Different base
    images, or a COPY --from an image, leave the Dockerfile as it is."""
    ins = _instructions(dockerfile)
    froms = [x for x in ins if x[2] == "FROM"]
    if len(froms) < 2:
        return dockerfile, []
    names: list[str] = []
    bases = set()
    for _, _, _, args in froms:
        w = args.split()
        w = [x for x in w if not x.startswith("--")]
        bases.add(re.sub(r"@sha256:[0-9a-f]+$", "", w[0]))
        names.append(w[2].lower() if len(w) >= 3 and w[1].lower() == "as" else "")
    if len(bases) != 1:
        return dockerfile, []
    lines = dockerfile.replace("\r\n", "\n").split("\n")
    stage = -1
    for start, end, op, args in ins:
        if op == "FROM":
            stage += 1
            if stage:
                lines[start:end] = ["WORKDIR /"] + [""] * (end - start - 1)   # a new stage starts in /
            continue
        if op not in ("COPY", "ADD"):
            continue
        m = re.match(r"--from=(\S+)\s+(.*)$", args)
        if not m:
            continue
        ref = m.group(1).lower()
        idx = names.index(ref) if ref in names else (int(ref) if ref.isdigit() else None)
        if idx is None or idx >= stage:
            continue   # an image (`--from=ghcr.io/astral-sh/uv`): the translator reports it
        w = [x for x in shlex.split(m.group(2)) if not x.startswith("--")]
        srcs, dest = w[:-1], w[-1]
        rest = [x for x in srcs if x.rstrip("/") != dest.rstrip("/")]
        if not rest:
            new = f"# (COPY --from={m.group(1)} {' '.join(srcs)}: already in place)"
        else:
            target = dest if dest.endswith("/") or len(rest) > 1 else os.path.dirname(dest.rstrip("/")) or "/"
            new = f"RUN mkdir -p {shlex.quote(target)} && cp -a {' '.join(shlex.quote(x) for x in rest)} {shlex.quote(dest)}"
        lines[start:end] = [new] + [""] * (end - start - 1)
    return "\n".join(lines), [f"{len(froms)} build stages on {bases.pop()} merged into one (COPY --from=<stage> becomes a copy in place)"]


def context_names(dockerfile: str, context: list[str], limit: int = 100) -> list[str]:
    """`buildContext` holds at most 100 files (rs-archive-clone: tests/ has 196). The names are only for the
    translator's COPY resolution (the bridge ships the bytes itself), so above the limit: every file a COPY/ADD names,
    and one file per directory a COPY/ADD names (`.` included), which is enough for it to emit the `cp -a`."""
    if len(context) <= limit:
        return context
    keep: list[str] = []
    for _, _, op, args in _instructions(dockerfile):
        if op not in ("COPY", "ADD") or "--from" in args:
            continue
        w = [x for x in _shell_words(args) if not x.startswith("--")]
        for src in w[:-1]:
            src = re.sub(r"^\./+", "", src.lstrip("/")).rstrip("/")
            if src in ("", "."):
                hits = sorted({c.split("/")[0] for c in context})
                keep += [next(c for c in context if c == h or c.startswith(h + "/")) for h in hits]
            elif src in context:
                keep.append(src)
            else:
                keep += [c for c in context if c.startswith(src + "/")][:1]
    keep = list(dict.fromkeys(keep))
    if len(keep) > limit:
        raise RuntimeError(f"build context: {len(keep)} names after reduction; buildContext holds at most {limit}")
    return keep


def system_writes(cmd: str) -> list[str]:
    """System-tree paths (/usr/local/bin/x, /etc/bash.bashrc, /root/...) a RUN step writes: redirections and `tee`,
    `-o`/`-C`/`--prefix` targets, the destination of `ln`/`cp`/`mv`/`install`, and what `mkdir`/`touch`/`chmod`/
    `chown`/`sed -i` name. Cleanups (`rm -rf /root/.cache/uv`) do not count: they have nothing to do at build."""
    out = [m.group(1) for m in re.finditer(rf"""(?:\d?>>?|\btee(?:\s+-a)?|\s-o|\s-C|--prefix[= ])\s*['"]?({SYS_TREE})""", cmd)]
    # `uv pip install --target "$site"` (retro-console-soc: the system python's site directory)
    # a file made right under /opt (`gcc ... -o /opt/verifier-legacy-score`, `> /opt/x`): /opt is the VM root's, and a
    # layout path there would be a directory (risk-scorer-replay: "ld: cannot open output file ...: Is a directory")
    out += [m.group(1) for m in re.finditer(r"""(?:\d?>>?|\btee(?:\s+-a)?|\s-o)\s*['"]?(/opt/[A-Za-z0-9_.+-]+)(?=$|[\s;&|'"`)])""", cmd)]
    out += ["$" + m.group(1) for m in re.finditer(r"""\bpip\s+install\b[^;&|]*--target[= ]\s*['"]?\$\{?(\w+)""", cmd)]
    out += [m.group(1) for m in re.finditer(rf"""\bopen\(\s*\\?['"]({SYS_TREE})\\?['"]\s*,\s*\\?['"][wax]""", cmd)]   # python -c "open('/etc/x', 'w')"
    for seg in re.split(r"&&|\|\||;|\||\n|\$\(|`", cmd):
        w = _shell_words(seg.strip())
        while w and (re.match(r"^[A-Za-z_]\w*=", w[0]) or w[0] in ("sudo", "env", "then", "do", "else", "{", "(", "!", "exec")):
            w = w[1:]
        if not w:
            continue
        name, args = os.path.basename(w[0]), [x for x in w[1:] if not x.startswith("-")]
        if name in ("ln", "cp", "mv", "install") and args:
            cands = args[-1:]
            if name == "ln" and re.fullmatch(r"/opt/[^/]+", args[-1]) and len(args) >= 2:
                out.append(args[-1])   # a link right under /opt: /opt is the VM root's (env layout paths are its subdirectories)
        elif name in ("mkdir", "touch", "chmod", "chown", "chgrp"):
            cands = args
        elif name == "sed" and any(x.startswith("-i") for x in w[1:]):
            cands = args[1:]
        else:
            continue
        out += [c for c in cands if SYS_TREE_RE.fullmatch(c)]
    return list(dict.fromkeys(out))


def base_home_mode(base: dict) -> str | None:
    """The mode `useradd -m` gives a home in the base image, where it is not the sandbox's (Debian trixie: HOME_MODE
    0700). Debian <= 12 set no HOME_MODE (UMASK 022: 0755; coq-block-bound runs /home/coq/.opam/.../coqc as another
    uid), Ubuntu sets 0750 since 21.04 (each image's /etc/login.defs); 20.04 and older have UMASK 022 (0755)."""
    tag = (base.get("tag") or "").lower()
    if base.get("family") == "ubuntu":
        # a numeric tag is Ubuntu's release only on ubuntu itself (node:20.11-noble is noble, not 20.11)
        ver = re.match(r"(\d+)\.(\d+)", tag) if re.sub(r"^(docker\.io/)?(library/)?", "", base.get("image") or "") == "ubuntu" else None
        old = re.search(r"(^|[-.])(focal|bionic|xenial|trusty)($|[-.])", tag) or (ver and (int(ver[1]), int(ver[2])) < (21, 4))
        return "0755" if old else "0750"
    old_debian = r"bookworm|bullseye|buster|stretch" + (r"|12|11|10|9" if re.sub(r"^(docker\.io/)?(library/)?", "", base.get("image") or "") == "debian" else "")
    if base.get("family") == "debian" and re.search(rf"(^|[-.])({old_debian})($|[-.])", tag):
        return "0755"
    return None


def idempotent_users(cmd: str, home_mode: str | None = None) -> str:
    """`useradd ... NAME` / `groupadd ... NAME` -> skipped when NAME exists: the agent's and the verifier's images both
    add the user (coq-block-bound), and here they share one /etc/passwd."""
    def fix(m: re.Match) -> str:
        tool, args = m.group(1), m.group(2).strip()
        name = _shell_words(args)[-1] if args else ""
        check = "getent group" if tool == "groupadd" else "id -u"
        # the other image's user may hold the same id (rs-archive-clone: agent and verifier-runner, both uid 10001)
        anyid = re.sub(r"\s(?:--uid|-u|--gid|-g)[ =]\d+", "", " " + args).strip()
        if tool == "useradd" and home_mode and re.search(r"(^|\s)(-[A-Za-ln-z]*m[A-Za-ln-z]*|--create-home)(\s|$)", args):
            args, anyid = f"-K HOME_MODE={home_mode} {args}", f"-K HOME_MODE={home_mode} {anyid}"
        fallback = f" || {tool} {anyid}" if anyid != args else ""
        return f"{{ {check} {shlex.quote(name)} >/dev/null 2>&1 || {tool} {args}{fallback}; }}"
    return re.sub(r"\b(useradd|groupadd|adduser)((?:\s+[^\s;&|]+)+?)(?=\s*(?:&&|\|\||;|\||$))", fix, cmd)


def venv_on(cmd: str, version: str) -> str:
    """`python3 -m venv DIR` -> `uv venv --seed --python <version> DIR`: the base image's python3 (biped-contact-
    dynamics: ubuntu:24.04's 3.12), not the sandbox's 3.13. On the wrong version `uv sync` recreates the venv, and a
    layout path (/opt/biped-env) cannot be removed ("failed to remove directory ... Permission denied")."""
    def fix(m: re.Match) -> str:
        flags = m.group(1).split()
        keep = [f for f in flags if f in ("--system-site-packages", "--prompt")]
        seed = [] if "--without-pip" in flags else ["--seed"]
        return " ".join(["uv venv", *seed, "--python", version, *keep, m.group(2)])
    return re.sub(r"(?<![\w/.-])(?:/usr/bin/)?python3?(?:\.\d+)? -m venv((?:\s+--[\w-]+)*)\s+([^\s;&|]+)", fix, cmd)


def uv_copy_dests(dockerfile: str) -> dict[str, str]:
    """`COPY --from=ghcr.io/astral-sh/uv... /uv [/uvx] DEST` -> {path in the image: "uv" | "uvx"}."""
    out: dict[str, str] = {}
    for _, _, op, args in _instructions(dockerfile):
        m = re.match(r"--from=\S*astral-sh/uv\S*\s+(.+)$", args) if op == "COPY" else None
        if not m:
            continue
        w = m.group(1).split()
        srcs, dest = w[:-1], w[-1]
        for src in srcs:
            name = os.path.basename(src)
            if name in ("uv", "uvx"):
                out[dest + name if dest.endswith("/") else dest] = name
    return out


def uv_copies_to_uv(cmd: str, dests: dict[str, str]) -> str:
    """The image's copied uv binaries (/tmp/uv, /tmp/controller-uv, /opt/worker-uv) are the sandbox's `uv`/`uvx`: as
    a command they become `uv`, and an `rm` of them (`rm -r /tmp/uv /tmp/deps`) leaves them out."""
    dests = {**{"/tmp/uv": "uv"}, **dests}
    for path, name in dests.items():
        q = re.escape(path)
        cmd = re.sub(rf"(\brm\s+(?:-\w+\s+)*)((?:[^;&|\s]+\s+)*?){q}(?=\s|$|;|&|\|)\s*", r"\1\2", cmd)
        cmd = re.sub(rf"(?<![\w/.-]){q}(?=\s|$)", name, cmd)
    return re.sub(r"\brm(?:\s+-\w+)*\s*(?=$|&&|;|\|)", "true ", cmd)   # nothing left to remove


FILES_B64_MAX = 786432   # `sandbox.files`: at most 768 KiB of base64
BIG_COPY = 128 * 1024    # COPY sources this large go through the workspace when no build step reads them


def bundle_files(files: list[dict]) -> tuple[list[dict], str | None]:
    """`sandbox.files` over its limit (freecad-*: two conda lock files per image): the COPY sources (cr/ctx/N) go as
    one gzip tar, unpacked by a first setup step in the build's scratch directory. None: nothing to unpack."""
    if sum(len(f["data"]) for f in files) <= FILES_B64_MAX:
        return files, None
    import gzip
    import io
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tf:
        for f in files:
            if f["path"].startswith("cr/ctx/"):
                data = base64.b64decode(f["data"])
                ti = tarfile.TarInfo(f["path"])
                ti.size, ti.mode = len(data), 0o644
                tf.addfile(ti, io.BytesIO(data))
    packed = [f for f in files if not f["path"].startswith("cr/ctx/")]
    packed.append({"path": "cr/ctx.tgz", "data": b64(gzip.compress(buf.getvalue(), mtime=0))})
    if sum(len(f["data"]) for f in packed) > FILES_B64_MAX:
        raise RuntimeError("sandbox.files: the COPY sources exceed 768 KiB of base64 even compressed")
    return packed, "tar -xzf cr/ctx.tgz"


def root_home_prefix(entries: list[str]) -> str:
    """Exports for a build step of an image that installs into root's home: HOME and the ENV PATH entries there."""
    path = ":".join(e.replace("/root/", f"{ROOT_HOME}/", 1) for e in entries)
    return f"export HOME={ROOT_HOME} PATH={shlex.quote(path)}:\"$PATH\"; "


def shallow_pinned_clone(cmd: str) -> str:
    """`git clone URL DIR && git -C DIR checkout [--detach] <sha>` -> a fetch of that one commit (sglang-qwen-burst:
    sglang's whole history does not fit the workspace's 512 MiB writable layer, and the task needs the tree only)."""
    def fix(m: re.Match) -> str:
        url, d, sha = m.group(1), m.group(2), m.group(4)
        return (f"git init -q {d} && git -C {d} remote add origin {url} && git -C {d} fetch -q --depth 1 origin {sha} "
                f"&& git -C {d} checkout -q --detach FETCH_HEAD")
    return re.sub(r"\bgit clone (?:-q )?(\S+) (\S+) && git -C (\2) checkout (?:--detach )?([0-9a-f]{40})\b", fix, cmd)


def fedora_release(base: dict) -> str | None:
    """The release of a fedora:<n> base image, the one FEDORA_RPMS come from; None for fedora:latest/rawhide or the
    RHEL family the translator also calls "fedora" (centos, rockylinux, almalinux, amazonlinux): their RPMs are not in
    Fedora's repositories, so those keep the Debian packages."""
    img = re.sub(r"^(?:[^/]+\.[^/]+/)?(?:library/)?", "", base.get("image") or "")
    tag = base.get("tag") or ""
    return tag if base.get("family") == "fedora" and img == "fedora" and re.fullmatch(r"\d{2,3}", tag) else None


def fedora_rpm_install(release: str, rpms: list[str]) -> str:
    """A build step: the newest x86_64/noarch build of each RPM in Fedora <release>'s updates (else its release
    repository; an end-of-life release is in the archive), as `dnf install` there gets it, unpacked into FEDORA_ROOT."""
    if not re.fullmatch(r"\d+", release):
        raise ValueError(f"fedora release {release!r} is not a number")
    mirrors = " ".join(shlex.quote(m.format(r=release)) for m in FEDORA_MIRRORS)
    curl = "curl --proto =https --proto-redir =https -fsSL --retry 3"
    out = [f"set -e; mkdir -p {FEDORA_ROOT}"]
    for n in rpms:
        pat = shlex.quote(rf'href="{re.escape(n)}-[0-9][^"]*\.fc{release}\.(x86_64|noarch)\.rpm"')
        out.append(
            f"got=; for m in {mirrors}; do "
            f"l=$({curl} \"$m/{n[0]}/\" | grep -oE {pat} | sed 's/^href=\"//; s/\"$//' | sort -V | tail -n1) || true; "
            f"[ -n \"$l\" ] || continue; {curl} -o \"/tmp/cr-$l\" \"$m/{n[0]}/$l\"; "
            f"bsdtar -xf \"/tmp/cr-$l\" -C {FEDORA_ROOT}; rm -f \"/tmp/cr-$l\"; echo \"fedora {release}: $l\"; got=1; break; done; "
            f"[ -n \"$got\" ] || {{ echo \"fedora {release}: RPM {n} is in none of its repositories\" >&2; exit 1; }}")
    return "; ".join(out)


def fedora_rpm_links() -> str:
    """The runtime (root) step putting FEDORA_ROOT's files at their Fedora paths: its programs in /usr/bin (the tests
    call /usr/bin/verilator), its /usr/share directories (/usr/share/verilator/include) where Debian has none, and its
    pkg-config files. Idempotent; nothing to do for an empty FEDORA_ROOT."""
    r = FEDORA_ROOT
    return (f'for f in {r}/usr/bin/*; do [ -e "$f" ] || continue; ln -sfn "$f" /usr/bin/; done; '
            f'for d in {r}/usr/share/*; do [ -e "$d" ] || continue; n=${{d##*/}}; case "$n" in doc|man|licenses|pkgconfig) continue;; esac; '
            f'[ -e "/usr/share/$n" ] || [ -L "/usr/share/$n" ] || ln -sn "$d" "/usr/share/$n"; done; '
            f'for f in {r}/usr/share/pkgconfig/*.pc; do [ -e "$f" ] || continue; mkdir -p /usr/share/pkgconfig && ln -sfn "$f" /usr/share/pkgconfig/; done')


def playwright_python(base: dict) -> str | None:
    """mcr.microsoft.com/playwright/python:v1.52.0-noble: its python3 is the Ubuntu release's (noble: 3.12)."""
    if not re.search(r"(^|/)playwright/python$", base.get("image") or ""):
        return None
    m = re.search(r"-(\w+)$", base.get("tag") or "")
    return UBUNTU_PYTHON.get(m.group(1)) if m else None


def base_python(base: dict) -> str | None:
    img = re.sub(r"^(?:docker\.io/)?(?:library/)?", "", base.get("image") or "")
    return BASE_PYTHON.get(f"{img}:{base.get('tag')}") or BASE_IMAGE_PYTHON.get(img)


def vllm_cpu_version(base: dict) -> str | None:
    """vllm/vllm-openai-cpu:v0.21.0 -> "0.21.0" (None: another image, or a tag without a release version)."""
    if re.sub(r"^(?:docker\.io/)?", "", base.get("image") or "") != "vllm/vllm-openai-cpu":
        return None
    m = re.fullmatch(r"v?(\d+\.\d+\.\d+)", re.sub(r"@.*$", "", base.get("tag") or ""))
    return m.group(1) if m else None


# vLLM's x86_64 CPU wheel per release, pinned with the SHA-256 GitHub reports for the release asset (`digest`), so a
# moved tag or a replaced asset fails the build instead of installing something else.
VLLM_CPU_WHEELS = {
    "0.21.0": ("https://github.com/vllm-project/vllm/releases/download/v0.21.0/vllm-0.21.0%2Bcpu-cp38-abi3-manylinux_2_34_x86_64.whl",
               "f7473fcd27cc13796e0f13ac79ee55185c283d8821d747d6c9515bef4e10be64"),
}


def vllm_cpu_wheel(version: str) -> tuple[str, str]:
    """(URL, SHA-256) of the x86_64 CPU wheel vLLM publishes with release v<version>: VLLM_CPU_WHEELS, else the
    release's assets (GITHUB_TOKEN/GH_TOKEN if set): exactly one `vllm-<version>+cpu-*_x86_64.whl` under the release's
    download URL, with a sha256 digest. Anything else fails the plan."""
    if version in VLLM_CPU_WHEELS:
        return VLLM_CPU_WHEELS[version]
    import urllib.request
    url = f"https://api.github.com/repos/vllm-project/vllm/releases/tags/v{version}"
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "camelrun-native-env"}
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=60) as r:
            assets = json.load(r).get("assets", [])
        hits = [a for a in assets if re.fullmatch(rf"vllm-{re.escape(version)}\+cpu-[\w.-]+_x86_64\.whl", a.get("name", ""))]
    except (OSError, ValueError, AttributeError, TypeError) as e:
        raise RuntimeError(f"vllm/vllm-openai-cpu:v{version}: cannot list the release's wheels ({url}): {e}") from None
    if len(hits) != 1:
        raise RuntimeError(f"vllm/vllm-openai-cpu:v{version}: expected one x86_64 CPU wheel in {url}, found {len(hits)}")
    wheel, digest = hits[0].get("browser_download_url") or "", hits[0].get("digest") or ""
    prefix = f"https://github.com/vllm-project/vllm/releases/download/v{version}/"
    if not wheel.startswith(prefix) or "/" in wheel[len(prefix):]:
        raise RuntimeError(f"vllm/vllm-openai-cpu:v{version}: wheel URL {wheel!r} is not under {prefix}")
    m = re.fullmatch(r"sha256:([0-9a-f]{64})", digest)
    if not m:
        raise RuntimeError(f"vllm/vllm-openai-cpu:v{version}: release asset {hits[0].get('name')} has no sha256 digest ({digest!r})")
    return wheel, m.group(1)


def vllm_cpu_install(wheel: str, sha256: str, reqs: list[str] = ()) -> str:
    """The image's /opt/venv: `uv venv --python 3.12 --seed /opt/venv`, then vLLM's CPU build (downloaded, checked
    against its SHA-256) with torch from the PyTorch CPU index (the image builds the same vLLM from source against
    requirements/cpu.txt), and the image's hoisted `pip install` requirements, which its pip puts in /opt/venv."""
    name = wheel.rsplit("/", 1)[-1].replace("%2B", "+")
    local = f"/tmp/cr-wheels/{name}"
    pkgs = " ".join(shlex.quote(x) for x in [local, *reqs])
    return (f"mkdir -p /tmp/cr-wheels && curl --proto =https --proto-redir =https -fsSL --retry 3 -o {shlex.quote(local)} {shlex.quote(wheel)} && "
            f"printf '%s  %s\\n' {sha256} {shlex.quote(local)} | sha256sum -c - && "
            f"uv venv --seed --python 3.12 {VLLM_VENV} && uv pip install -q --python {VLLM_VENV}/bin/python "
            f"--extra-index-url {TORCH_CPU_INDEX} --index-strategy unsafe-best-match {pkgs} && rm -rf /tmp/cr-wheels")


def python_satisfies(version: str, requires: str) -> bool | None:
    """Does Python `version` satisfy a `requires-python` specifier (">=3.12,<3.13", "~=3.11", "==3.12.*")? A minor
    version (3.12) stands for the newest 3.12.x, which is what `uv --python 3.12` picks (>=3.12.3 yes, <=3.12.0 no).
    None: a clause it cannot read."""
    def key(x: str) -> tuple[int, ...]:
        t = tuple(int(n) for n in x.split("."))
        return t + (0,) * (3 - len(t))
    clauses = []
    for clause in filter(None, (c.strip() for c in requires.split(","))):
        m = re.fullmatch(r"(~=|===?|!=|<=|>=|<|>)\s*(\d+(?:\.\d+){0,2})(\.\*)?", clause)
        if not m:
            return None
        clauses.append(m.groups())

    def ok(have: tuple[int, ...]) -> bool:
        for op, ver, star in clauses:
            want = key(ver)
            if star or op == "~=":
                n = len(ver.split(".")) - (op == "~=")
                prefix = have[:n] == want[:n]
                good = (prefix and have >= want) if op == "~=" else (not prefix if op == "!=" else prefix)
            else:
                good = {"==": have == want, "===": have == want, "!=": have != want, "<=": have <= want, ">=": have >= want,
                        "<": have < want, ">": have > want}[op]
            if not good:
                return False
        return True
    parts = version.split(".")
    if len(parts) >= 3:
        return ok(key(version))
    return ok((int(parts[0]), int(parts[1]), 99))   # uv's `--python 3.12` takes the newest 3.12.x it finds


# `uv venv` options that take a value (the target is the first other word)
UV_VENV_VALUE_OPTS = {"--prompt", "--python", "-p", "--index", "--index-url", "--default-index", "--extra-index-url", "-i",
                      "--find-links", "-f", "--index-strategy", "--keyring-provider", "--link-mode", "--exclude-newer",
                      "--cache-dir", "--directory", "--project", "--config-file", "--color", "--python-preference"}


def pin_uv_python(cmd: str, version: str, roots: set[str], env: dict, project_file, cwd: str | None = None) -> str:
    """`uv sync` / `uv venv` that make an environment at an env layout path (/opt/venv) with no interpreter named ->
    `--python <the base image's python>`. In the image's build uv finds that python first; here it finds the sandbox's
    3.13, and a venv on the wrong version is recreated by a later `uv sync` whose project excludes it, which a layout
    path (a mount point) cannot be (vllm-deepseek-streaming: /opt/venv on 3.13, then the controller's
    requires-python <3.13 made `uv sync` remove /opt/verifier-controller: "Permission denied").
    Left alone: an interpreter the image names (--python/-p, UV_PYTHON in its ENV or the command, a `.python-version`
    in the project or working directory), and a `uv sync` whose project's requires-python no version of the base
    image's python satisfies (`project_file(path)`: a COPY'd file's text)."""
    if env.get("UV_PYTHON") or re.search(r"\bUV_PYTHON=", cmd):
        return cmd
    out, here = [], cwd or "/"
    for seg in re.split(r"(&&|\|\||;|\n)", cmd):
        m = re.search(r"(?<![\w/.-])uv\s+(sync|venv)(?=\s|$)", seg)
        cd = re.match(r"\s*cd\s+(\S+)\s*$", seg)
        if cd:
            here = os.path.normpath(os.path.join(here, cd.group(1).strip("'\"")))
        if not m or re.search(r"(?:^|\s)(?:--python|-p)(?:[\s=]|$)", seg):
            out.append(seg)
            continue
        words = _shell_words(seg[m.end():])
        words = words[:next((i for i, w in enumerate(words) if re.match(r"^\d*[<>]", w) or w in ("|", "&")), len(words))]
        proj = next((words[i + 1] for i, w in enumerate(words[:-1]) if w in ("--project", "--directory")), None) or \
            next((w.split("=", 1)[1] for w in words if re.match(r"--(?:project|directory)=", w)), None)
        pdir = os.path.normpath(os.path.join(here, proj)) if proj else here
        requires = None
        if m.group(1) == "venv":
            args, skip = [], False
            for w in words:
                if skip:
                    skip = False
                elif w.startswith("-"):
                    skip = w in UV_VENV_VALUE_OPTS
                else:
                    args.append(w)
            target = os.path.normpath(os.path.join(here, args[0])) if args else os.path.join(pdir, ".venv")
        else:
            inline = re.search(r"""(?:^|\s)UV_PROJECT_ENVIRONMENT=(['"]?)([^\s'"]+)\1""", seg)
            target = inline.group(2) if inline else env.get("UV_PROJECT_ENVIRONMENT", "")
            text = project_file(f"{pdir.rstrip('/')}/pyproject.toml")
            try:
                requires = (tomllib.loads(text).get("project") or {}).get("requires-python") if text else None
            except tomllib.TOMLDecodeError:
                requires = None
        pinned_by_file = any(project_file(f"{d.rstrip('/')}/.python-version") is not None for d in {pdir, here})
        if target.rstrip("/") not in roots or pinned_by_file or (requires and python_satisfies(version, requires) is False):
            out.append(seg)
            continue
        out.append(seg[:m.end()] + f" --python {version}" + seg[m.end():])
    return "".join(out)


def dedupe_puts(puts: list[dict]) -> list[dict]:
    last = {p["path"]: i for i, p in enumerate(puts)}
    return [p for i, p in enumerate(puts) if last[p["path"]] == i]


def translate(dockerfile: str, context: list[str], layout: dict | None = None) -> dict:
    """`POST /v2/sandbox/dockerfile`. The build context is sent as names with empty text: the Worker then resolves each
    COPY (order, ARG expansion, destination) into a step, and the bridge ships the real bytes itself (binary files and
    files over the build context's limits go to the repository or `files`)."""
    body: dict = {"dockerfile": dockerfile, "buildContext": {n: "" for n in context_names(dockerfile, context)}}
    if layout:
        body["layout"] = layout
    return call("POST", "/v2/sandbox/dockerfile", body)


def parse_copy(cmd: str) -> list[tuple[str, str, bool]] | None:
    """A translated COPY step (`cp -a '.dockerfile-context/<src>' '<dest>'`, joined with &&) -> [(src, dest, contents)].
    `contents`: the source is a directory whose contents go into dest. None: not a COPY step."""
    if not cmd.startswith("mkdir -p ") or f"{CTX}/" not in cmd:
        return None
    toks = shlex.split(cmd)
    out = []
    for i, t in enumerate(toks):
        if t == "cp" and toks[i + 1] == "-a":
            src, dest = toks[i + 2][len(CTX) + 1:], toks[i + 3]
            contents = src == "." or src.endswith("/.")
            out.append(("" if src == "." else src[:-2] if contents else src, dest, contents))
    return out


def env_at(dockerfile: str, line: int) -> list[tuple[str, str]]:
    """The (name, value) pairs of the ENV instruction at `line`: the API reports ENV of names the sandbox sets itself
    (PATH, VIRTUAL_ENV, ...) as unmapped, with the line, and drops them."""
    lines = dockerfile.splitlines()
    text, i = lines[line - 1], line
    while text.rstrip().endswith("\\") and i < len(lines):
        text, i = text.rstrip()[:-1] + " " + lines[i], i + 1
    toks = shlex.split(text.strip()[3:].strip())
    if toks and "=" not in toks[0]:
        return [(toks[0], " ".join(toks[1:]))]
    return [tuple(t.split("=", 1)) for t in toks if "=" in t]  # type: ignore[misc]


def expand(v: str, known: dict[str, str]) -> str:
    return re.sub(r"\$\{(\w+)\}|\$(\w+)", lambda m: m.group(0) if (m.group(1) or m.group(2)) == "PATH" else known.get(m.group(1) or m.group(2), m.group(0)), v)


def reserved_env(dockerfile: str, tr: dict, known: dict[str, str]) -> tuple[list[str], dict[str, str]]:
    """The image's ENV PATH entries (outside the system ones, first first) and its other reserved ENV values."""
    path: list[str] = []
    other: dict[str, str] = {}
    for u in tr["unmapped"]:
        if u["instruction"] != "ENV" or not re.match(r"ENV \w+: the sandbox sets", u["reason"]):
            continue
        for k, v in env_at(dockerfile, u["line"]):
            if k == "PATH":
                new: list[str] = []
                for part in expand(v, {**known, **other}).split(":"):
                    new += path if part in ("$PATH", "${PATH}") else ([part] if part and part not in SYSTEM_PATH else [])
                path = list(dict.fromkeys(new))
            elif k in RESERVED:
                other[k] = expand(v, {**known, **other})
    return path, other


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


@dataclass
class Plan:
    task: str
    sandbox: dict
    seeds: list[dict]            # repo puts: {path, file, mode}
    bootstrap: list[dict]        # runtime steps: {command, cwd}
    workdir: str
    notes: list[str] = field(default_factory=list)
    unsupported: list[str] = field(default_factory=list)
    instance: str | dict = "standard-2"
    instruction: str = ""
    verifier_timeout: int = 600
    verifier_env: dict = field(default_factory=dict)
    verifier_path: list = field(default_factory=list)
    # The verifier's image is a separate container in Harbor: its COPYs into task directories and its RUN steps that
    # touch them are applied when the verifier runs (after the agent), not at bootstrap.
    verifier_seeds: list = field(default_factory=list)
    verifier_bootstrap: list = field(default_factory=list)
    shadowed: list = field(default_factory=list)   # /opt directories the verifier sees its own copy of
    # environment_mode "separate": Harbor does not upload tests/; /tests is what the verifier image COPYs there
    # (pretrain-shard-corruption: rewardkit imports every .py in /tests, and tests/generate_hidden_val.py is not one).
    verifier_tests: list | None = None
    # environment_mode "separate": task directories the verifier's image writes (atrx-vep-crispr: /app, where it unpacks
    # its own /app/data) start fresh for the verifier, as in its own container, with the task's `artifacts` copied in.
    verifier_fresh: list = field(default_factory=list)
    artifacts: list = field(default_factory=list)
    artifact_excludes: dict = field(default_factory=dict)   # artifact source -> task.toml `exclude` patterns
    # Packages a Dockerfile installs with apt's default (recommends on); camelRun installs `--no-install-recommends`.
    apt_recommends: list = field(default_factory=list)
    verifier_prefix: str = ""   # exports giving a verifier command its image's PATH and ENV
    agent_venv_bin: str | None = None
    verifier_venv_bin: str | None = None
    verifier_usr_python: bool = False
    has_bun: bool = False
    translate_s: float = 0.0


def plan_task(task_dir: Path, hoist_oracle_apt: bool = False, root_users: bool = True, custom_size: bool = False) -> Plan:
    t_start = time.time()
    cfg = tomllib.loads((task_dir / "task.toml").read_text())
    envc = cfg.get("environment", {})
    sides = {False: task_dir / "environment"}
    if (task_dir / "tests/Dockerfile").exists():
        sides[True] = task_dir / "tests"
    text = {v: (d / "Dockerfile").read_text() for v, d in sides.items()}
    ctx = {v: [rel for rel, _ in collect_files(d)] for v, d in sides.items()}
    separate = True in sides and cfg.get("verifier", {}).get("environment_mode") == "separate"
    plan = Plan(task=task_dir.name, sandbox={}, seeds=[], bootstrap=[], workdir="/app")
    plan.instruction = (task_dir / "instruction.md").read_text()
    plan.verifier_timeout = int(cfg.get("verifier", {}).get("timeout_sec", 600))
    if separate:
        plan.verifier_tests = []
        plan.artifacts = [a if isinstance(a, str) else a.get("source", "") for a in cfg.get("artifacts", [])]
        plan.artifact_excludes = {a["source"]: list(a.get("exclude", [])) for a in cfg.get("artifacts", []) if isinstance(a, dict) and a.get("exclude")}
    plan.instance, warn = pick_size(envc.get("cpus", 1), envc.get("memory_mb", 2048),
                                  envc.get("storage_mb", 0), custom=custom_size)
    if warn:
        plan.notes.append(warn)

    # Expand wildcard COPY/ADD sources against the build context (preserving line numbers) before translation.
    for v in sides:
        text[v], glob_errs = expand_copy_globs(text[v], ctx[v], "tests" if v else "env")
        plan.unsupported.extend(glob_errs)
        text[v], merged = flatten_stages(text[v])
        plan.notes += [f"{'tests' if v else 'env'}: {n}" for n in merged]

    # Pass 1, no layout: which directories the Dockerfiles make, work in and copy to.
    first = {v: translate(text[v], ctx[v]) for v in sides}
    corpus = [plan.instruction, (task_dir / "task.toml").read_text(), *text.values()]
    for d in ("tests", "solution"):
        if (task_dir / d).is_dir():
            corpus += [p.read_text(errors="replace") for _, p in collect_files(task_dir / d) if p.stat().st_size < 1 << 20]
    tops = {d for d in TASK_DIRS if d in ALWAYS or re.search(rf"(?<![\w.-]){re.escape(d)}(/|\b)", "\n".join(corpus))}
    static: list[str] = []
    image_static: dict[bool, set] = {False: set(), True: set()}

    def add_static(d: str, v: bool) -> None:
        image_static[v].add(d)
        if d not in static:
            static.append(d)

    env_dir_candidates: list[tuple[str, bool]] = []
    root_home: dict[bool, list[str]] = {}   # side -> its ENV PATH entries in root's home (/root/.cargo/bin)

    def claim(path: str, v: bool, why: str, copy: bool = False) -> None:
        if path.startswith("/opt/"):
            if not path.startswith("/opt/camelrun"):
                add_static("/".join(path.split("/")[:3]), v)
            return
        top = "/" + path.strip("/").split("/")[0]
        if top != "/" and not NO_LAYOUT.match(top):
            tops.add(top)
        elif top not in ("/tmp", "/") and why and not (copy and SYS_TREE_RE.fullmatch(path)):
            plan.unsupported.append(f"{why} {path}: sandbox.layout cannot map {top} (system tree or /root)")

    def claim_env_dir(path: str, v: bool) -> None:
        if not path.startswith("/"):
            return
        if path.startswith("/opt/"):
            if not path.startswith("/opt/camelrun"):
                add_static("/".join(path.split("/")[:3]), v)
            return
        top = "/" + path.strip("/").split("/")[0]
        if top != "/" and not NO_LAYOUT.match(top):
            env_dir_candidates.append((top, v))

    for v, r in first.items():
        for p in (r.get("suggestedLayout") or {}).get("paths", {}):
            if not NO_LAYOUT.match(p):
                tops.add(p)
        for u in r["unmapped"]:
            m = re.match(r"runs in WORKDIR (\S+),", u["reason"]) or re.match(r"(?:COPY|ADD) to (\S+?):", u["reason"])
            if m:
                claim(m.group(1), v, f"{'tests' if v else 'env'} L{u['line']}", copy=not u["reason"].startswith("runs in WORKDIR"))
        # /opt directories the steps write, also through the image's ENV (reserved like VIRTUAL_ENV and non-reserved
        # like UV_PYTHON_INSTALL_DIR, UV_PROJECT_ENVIRONMENT, ELAN_HOME, ...) and inline VAR=/path prefixes.
        sb_env = (r["sandbox"] or {}).get("env", {})
        rpath, rvals = reserved_env(text[v], r, sb_env)
        if any(ROOT_HOME_ENTRY.match(x) for x in rpath):
            root_home[v] = sorted({x for x in rpath if ROOT_HOME_ENTRY.match(x)})
            add_static(ROOT_HOME, v)
        all_env = {**sb_env, **rvals}
        cmds = [x["command"] for x in (r["sandbox"] or {}).get("setup", [])]
        # a file made right under /opt (`ln -s /usr/lib/*/libnss_wrapper.so /opt/libnss_wrapper.so`) is no layout
        # directory: the VM's root writes /opt itself (system_writes)
        opt_files = {w for c in cmds for w in system_writes(expand(c, all_env)) if re.fullmatch(r"/opt/[^/]+", w)}
        # ... unless the image uses it as a directory as well (`7z x a.7z -o/opt/tool`, then /opt/tool/bin in ENV PATH)
        opt_files = {w for w in opt_files if not any(re.search(rf"{re.escape(w)}/[\w.-]|\bmkdir\b[^;&|\n]*\s{re.escape(w)}/?(?=$|[\s;&|])", expand(x, all_env))
                                                     for x in [*cmds, *rpath, *all_env.values()])}
        for s in [*cmds, *rpath, *all_env.values()]:
            for m in re.finditer(r"(?<![\w/.-])(/opt/[A-Za-z0-9_.+-]+)", expand(s, all_env)):
                if m.group(1) not in opt_files:
                    claim(m.group(1), v, "")
        for k, val in all_env.items():
            if k in ENV_DIR_VARS:
                claim_env_dir(val, v)
        for cmd in cmds:
            for m in re.finditer(r"""(?:^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=([^\s;&|"']+|"[^"]+"|'[^']+')""", expand(cmd, all_env)):
                if m.group(1) in ENV_DIR_VARS:
                    claim_env_dir(m.group(2).strip('"' + "'"), v)
    for top, v in env_dir_candidates:
        if top not in tops:
            add_static(top, v)
    wd = (first[False].get("suggestedLayout") or {}).get("workdir")
    plan.workdir = wd if wd and under(wd, tops) else "/app"
    task_dirs = sorted(tops)

    # The image's global python (`python`, `pip`, `uv pip install --system`): a venv on the base image's Python version
    # (uv downloads that Python), first on PATH after the image's own ENV PATH. Agent and verifier images each get theirs.
    def py_version(v: bool) -> str | None:
        b = first[v]["base"]
        m = re.match(r"(\d+\.\d+)", b.get("tag") or "")
        if playwright_python(b):
            return playwright_python(b)
        if b.get("image", "").endswith("python") and m:
            return m.group(1)
        sb_env = (first[v]["sandbox"] or {}).get("env", {})
        steps = (first[v]["sandbox"] or {}).get("setup", [])
        if re.fullmatch(r"/usr(/local)?", sb_env.get("UV_PROJECT_ENVIRONMENT", "")) or any(
            re.search(r"UV_PROJECT_ENVIRONMENT=/usr(/local)?(\s|$)", s["command"]) for s in steps
        ):
            return base_python(b) or "3.13"
        return None

    pyv = {v: py_version(v) for v in sides}
    if pyv[False]:
        plan.agent_venv_bin = f"{AGENT_VENV}/bin"
    if True in sides and pyv[True]:
        plan.verifier_venv_bin = f"{VERIFIER_VENV}/bin"
        v_sb_env = (first[True]["sandbox"] or {}).get("env", {})
        v_steps = (first[True]["sandbox"] or {}).get("setup", [])
        if v_sb_env.get("UV_PROJECT_ENVIRONMENT") == "/usr" or any(
            re.search(r"UV_PROJECT_ENVIRONMENT=/usr(\s|$)", s["command"]) for s in v_steps
        ):
            plan.verifier_usr_python = True

    def bun_version(v: bool) -> str | None:
        b = first[v]["base"]
        img = re.sub(r"^(?:docker\.io/)?", "", b.get("image") or "")
        if img != "oven/bun":
            return None
        m = re.match(r"(\d+\.\d+\.\d+)", b.get("tag") or "")
        return m.group(1) if m else ""

    bunv = {v: bun_version(v) for v in sides}
    # mambaorg/micromamba:<v> (freecad-*): the image's one tool is micromamba, with its root prefix /opt/conda (an env
    # layout path, from the image's ENV PATH). The bridge fetches the same micromamba line into the environment.
    # mcr.microsoft.com/playwright/python (layout-config-recreation): the image has Chromium in /ms-playwright and its
    # libraries; the bridge installs those libraries from Debian and the browser of the python's playwright.
    playwright = [v for v in sides if pyv[v] and re.search(r"(^|/)playwright/python$", first[v]["base"].get("image") or "")]
    if playwright:
        add_static(PLAYWRIGHT_BROWSERS, False)
    if any(fedora_release(first[v]["base"]) and re.search(rf"\bdnf\b[^\n]*\binstall\b[^\n]*\b({'|'.join(map(re.escape, FEDORA_RPMS))})\b",
                                                         re.sub(r"\\\n", " ", text[v])) for v in sides):
        add_static(FEDORA_ROOT, False)
    mamba = [v for v in sides if re.sub(r"^(?:docker\.io/)?", "", first[v]["base"].get("image") or "") == "mambaorg/micromamba"]
    if mamba:
        add_static(MAMBA_PREFIX, False)
        if True in mamba:
            add_static(MAMBA_PREFIX, True)
    # vllm/vllm-openai-cpu:v<X> (vllm-deepseek-streaming): the image is its /opt/venv, Python 3.12 with vLLM X. The
    # bridge makes that venv from vLLM's CPU wheel of the release; both images' venvs (shadowed for the verifier).
    vllm = {v: vllm_cpu_version(first[v]["base"]) for v in sides}
    vllm = {v: x for v, x in vllm.items() if x}
    vllm_wheels = {x: vllm_cpu_wheel(x) for x in set(vllm.values())}
    for v in vllm:
        add_static(VLLM_VENV, v)
        add_static(UV_PYTHONS, v)
    for v in sides:
        if pyv[v]:
            for d in (VERIFIER_VENV_ROOT if v else AGENT_VENV_ROOT, UV_PYTHONS):
                add_static(d, v)
        else:
            # If a side runs uv without setting UV_PYTHON_INSTALL_DIR, uv may download Python into UV_PYTHONS.
            sb_env = (first[v]["sandbox"] or {}).get("env", {})
            steps = (first[v]["sandbox"] or {}).get("setup", [])
            if not sb_env.get("UV_PYTHON_INSTALL_DIR") and any(
                re.search(r"(?:^|[\s;&|(/])uv(?:\s|$)", s["command"]) and "UV_PYTHON_INSTALL_DIR=" not in s["command"]
                for s in steps
            ):
                add_static(UV_PYTHONS, v)
    shared = sorted((image_static[True] & image_static[False]) - {UV_PYTHONS}) if True in sides else []
    if shared:
        add_static(SHADOW, True)
        plan.shadowed = shared
        plan.notes.append(f"verifier image has its own copy of {', '.join(shared)}")
    static = [d for d in static if d not in tops]
    paths = {d: {"source": "workspace"} for d in task_dirs} | {d: {"source": "env"} for d in static}
    if len(paths) > 16:
        raise RuntimeError(f"{len(paths)} layout paths ({', '.join(paths)}); sandbox.layout takes at most 16")
    layout = {"paths": paths, "workdir": plan.workdir}

    # Pass 2, with the layout: steps keep their WORKDIR, COPY destinations resolve.
    second = {v: translate(text[v], ctx[v], layout) for v in sides}
    plan.translate_s = round(time.time() - t_start, 1)
    system: list[str] = []
    pip: list[str] = []
    npm: list[str] = []
    side_pip: dict[bool, list[str]] = {}   # each image's hoisted `pip install` requirements
    for v, r in second.items():
        label = "tests" if v else "env"
        for u in r["unmapped"]:
            # ENV PATH/VIRTUAL_ENV go to env.sh; COPY to /tmp is a setup step here
            if r["base"].get("family") == "fedora" and (u["instruction"] == "FROM" or "runs dnf" in u["reason"]):
                continue   # the dnf install maps to Debian packages below
            if not (u["instruction"] == "ENV" and re.match(r"ENV \w+: the sandbox sets", u["reason"])) and not re.match(r"(COPY|ADD) to /tmp/", u["reason"]) \
                    and not HANDLED_UNMAPPED.match(u["reason"]) and not (v in mamba and u["reason"].startswith("base image mambaorg/micromamba")) \
                    and not (v in vllm and re.match(r"base image (?:docker\.io/)?vllm/vllm-openai-cpu[:@]", u["reason"])):
                plan.unsupported.append(f"{label} L{u['line']} {u['instruction']}: {u['reason']}")
        pk = (r["sandbox"] or {}).get("packages", {})
        system += [p for p in pk.get("system", []) if p not in system]
        pip += [p for p in pk.get("pip", []) if p not in pip]
        side_pip[v] = list(pk.get("pip", []))
        npm += [p for p in pk.get("npm", []) if p not in npm]
        if r["base"].get("family") in ("debian", "ubuntu") and apt_takes_recommends(text[v]):
            plan.apt_recommends += [p for p in pk.get("system", []) if p not in plan.apt_recommends]

    bun_pick = next((ver for ver in bunv.values() if ver is not None), None)
    if bun_pick is not None:
        pkg = f"bun@{bun_pick}" if bun_pick else "bun"
        if not any(p == "bun" or p.startswith("bun@") for p in npm):
            npm.append(pkg)
            plan.notes.append(f"base image oven/bun: installed {pkg} via npm")
        plan.has_bun = True

    env = dict((second[False]["sandbox"] or {}).get("env", {}))
    if pyv[False] and re.fullmatch(r"/usr(/local)?", env.get("UV_PROJECT_ENVIRONMENT", "")):
        env["UV_PROJECT_ENVIRONMENT"] = AGENT_VENV
    agent_path, agent_exports = reserved_env(text[False], first[False], env)
    agent_exports.pop("HOME", None)  # the sandbox user's home stays writable (Docker's /root is not mappable)
    if True in sides:
        venv_env = dict((second[True]["sandbox"] or {}).get("env", {}))
        if pyv[True] and re.fullmatch(r"/usr(/local)?", venv_env.get("UV_PROJECT_ENVIRONMENT", "")):
            venv_env["UV_PROJECT_ENVIRONMENT"] = VERIFIER_VENV
        vpath, vres = reserved_env(text[True], first[True], venv_env)
        vres.pop("HOME", None)
        if separate:
            # separate mode: the verifier image's ENV is its own container's (gsea-proteomics: its UV_SYSTEM_PYTHON=1
            # must not send the agent's `uv pip install` to the system python)
            plan.verifier_env = {**venv_env, **vres}
        else:
            plan.verifier_env = vres
            env.update({k: x for k, x in venv_env.items() if k not in env})
        # The base image's global python comes after the image's own ENV PATH entries, as /usr/local/bin in Docker
        # (roy-polymorph-cn: `ENV PATH=/opt/venv/bin:$PATH` must win over the python:3.12 base's python).
        # vllm/vllm-openai-cpu: /opt/venv/bin is first on the image's ENV PATH, before any global-python stand-in
        plan.verifier_path = vpath + ([f"{VLLM_VENV}/bin"] if True in vllm else []) + ([f"{VERIFIER_VENV}/bin"] if pyv[True] else [])
        if True in vllm:
            plan.verifier_env.setdefault("VIRTUAL_ENV", VLLM_VENV)
    if False in vllm:
        agent_path.append(f"{VLLM_VENV}/bin")
        agent_exports.setdefault("VIRTUAL_ENV", VLLM_VENV)
    if pyv[False]:
        agent_path.append(f"{AGENT_VENV}/bin")

    files: list[dict] = []
    setup: list[dict] = []
    seeded: set[str] = set()
    deferred: dict[bool, set[str]] = {False: set(), True: set()}   # system paths only the runtime (root) writes

    def owner(path: str) -> str:
        return next(d for d in task_dirs if under(path, [d]))

    def fresh(d: str) -> None:
        if d not in ("/tests", "/logs") and d not in plan.verifier_fresh:
            plan.verifier_fresh.append(d)

    uv_dests = {v: uv_copy_dests(text[v]) for v in sides}
    fedora_rpms: dict[str, str] = {}   # FEDORA_RPMS name -> fedora release, installed from Fedora's RPMs
    fedora_sides: set[bool] = set()     # the images whose `dnf install` named one (they get the runtime links)
    fedora_at: int | None = None        # setup index of the first RPM install: that image's later build steps see it
    build_cmds = {v: [x["command"] for x in (second[v]["sandbox"] or {}).get("setup", []) if parse_copy(x["command"]) is None] for v in sides}

    def build_reads(path: str, v: bool) -> bool:
        """A build step names `path` or its /opt/<dir> (then it may read it at build)."""
        top = "/".join(path.split("/")[:3])
        return any(path in c or re.search(rf"{re.escape(top)}(?=[/\s'\";&|]|$)", c) for c in build_cmds[v])

    copied: dict[bool, dict[str, Path]] = {False: {}, True: {}}   # each image's COPY destinations -> source file

    def project_file(path: str, v: bool) -> str | None:
        f = copied[v].get(path)
        return f.read_text(errors="replace") if f else None

    def redirect(cmd: str, venv: str, v: bool, cwd: str | None = None) -> str:
        # `uv venv X --python python3`: the base image's python3, not the sandbox's 3.13 (glycan: ubuntu:24.04's 3.12; a
        # venv on the wrong version is recreated by `uv sync`, and a layout path cannot be removed)
        bp = base_python(first[v]["base"])
        if bp:
            cmd = re.sub(r"--python[ =]python3(?=\s|$)", f"--python {bp}", cmd)
            cmd = venv_on(cmd, bp)
        cmd = uv_copies_to_uv(cmd, uv_dests[v])
        if bp:
            roots = {d for d in image_static[v] if d.startswith("/opt/")}
            cmd = pin_uv_python(cmd, bp, roots, (second[v]["sandbox"] or {}).get("env", {}), lambda p: project_file(p, v), cwd)
        cmd = shallow_pinned_clone(cmd)  # `COPY --from=<uv image> /uv /tmp/uv`: the sandbox image has uv
        return re.sub(r"UV_PROJECT_ENVIRONMENT=/usr(/local)?(?=\s|$)", f"UV_PROJECT_ENVIRONMENT={venv}", cmd)

    for v in sides:
        venv = VERIFIER_VENV if v else AGENT_VENV
        label = "tests" if v else "env"
        if v in vllm:
            wheel, sha = vllm_wheels[vllm[v]]
            setup.append({"command": vllm_cpu_install(wheel, sha, [] if pyv[v] else side_pip.get(v, [])), "_v": v})
            plan.notes.append(f"{label} base image vllm/vllm-openai-cpu:v{vllm[v]}: {VLLM_VENV} on Python 3.12 with vLLM's CPU wheel "
                              f"{wheel.rsplit('/', 1)[-1].replace('%2B', '+')} (sha256 {sha[:12]}...)")
        if pyv[v]:
            cmd = f"uv venv --seed --python {pyv[v]} {venv}"
            if tuple(map(int, pyv[v].split("."))) < (3, 12):
                # The official python:<3.12 images ship setuptools and wheel next to pip (3.12+ ship pip only); uv's seed
                # gives the latest setuptools, which no longer has pkg_resources (pretrain-shard-corruption: litdata
                # imports it). 79.0.1 is what python:3.11-slim@sha256:da047cb8... has (`pip list` in the image).
                cmd += f" && uv pip install -q --python {venv}/bin/python setuptools==79.0.1 wheel"
            setup.append({"command": cmd, "_v": v})
            # the image's python has what its `pip install`s installed (packages.pip, the sandbox's own venv, is not
            # this python), and playwright/python:v<ver>-<ubuntu> has playwright==<ver> (pip list in the image)
            reqs = list(side_pip.get(v, []))
            pw = re.match(r"v(\d+\.\d+\.\d+)\b", first[v]["base"].get("tag") or "") if v in playwright else None
            if pw and not any(re.match(r"playwright(?:$|[\s\[=<>!~;@])", x, re.I) for x in reqs):
                reqs.insert(0, f"playwright=={pw.group(1)}")
            if reqs:
                setup.append({"command": f"uv pip install -q --python {venv}/bin/python {' '.join(map(shlex.quote, reqs))}", "_v": v})
        for s in (second[v]["sandbox"] or {}).get("setup", []):
            cmd, cwd = s["command"], s.get("cwd")
            copies = parse_copy(cmd)
            if copies is not None:
                sys_copies: list[str] = []
                for src, dest, contents in copies:
                    base = sides[v] / src if src else sides[v]
                    if contents:
                        items = [(dest.rstrip("/") + "/" + rel, f) for rel, f in collect_files(base)]
                    else:
                        items = [((dest + base.name) if dest.endswith("/") else dest, base)]
                    for d, f in items:
                        copied[v][d] = f
                        if v and under(d, ["/tests"]):
                            if plan.verifier_tests is not None:
                                plan.verifier_tests.append(file_put(d, f))
                            continue  # written when the verifier runs
                        if under(d, task_dirs):
                            if v and separate:
                                fresh(owner(d))
                            seeded.add(os.path.dirname(d.rstrip("/")) or "/")
                            (plan.verifier_seeds if v else plan.seeds).append(file_put(d, f))
                        elif under(d, static) and f.stat().st_size >= BIG_COPY and not build_reads(d, v):
                            # a large file no build step reads (freecad-*: the verifier's /opt/grader/*.FCStd, 600 KiB
                            # of zip, over `sandbox.files`' 768 KiB): through the workspace, copied as root at runtime
                            staged = f"{SYS_STAGE}/{'verifier' if v else 'agent'}{d}"
                            (plan.verifier_seeds if v else plan.seeds).append(file_put(staged, f))
                            sys_copies.append(f"mkdir -p {shlex.quote(os.path.dirname(d))} && cp -a /workspace/{shlex.quote(staged)} {shlex.quote(d)}")
                        elif under(d, static) or d.startswith("/tmp/"):
                            tmp = f"cr/ctx/{len(files)}"
                            files.append({"path": tmp, "data": b64(f.read_bytes())})
                            setup.append({"command": f"mkdir -p {shlex.quote(os.path.dirname(d))} && cp {tmp} {shlex.quote(d)} && chmod {mode_of(f):o} {shlex.quote(d)}", "_v": v})
                        elif SYS_TREE_RE.fullmatch(d):
                            # /root/data, /usr/local/libexec/x: the build (uid 1000) cannot write there and layout
                            # cannot map them, but the VM's root can: staged in the workspace, copied after seeding.
                            staged = f"{SYS_STAGE}/{'verifier' if v else 'agent'}{d}"
                            (plan.verifier_seeds if v else plan.seeds).append(file_put(staged, f))
                            sys_copies.append(f"mkdir -p {shlex.quote(os.path.dirname(d))} && cp -a /workspace/{shlex.quote(staged)} {shlex.quote(d)}")
                            deferred[v].add(d)
                        else:
                            plan.unsupported.append(f"{label} COPY to {d}: not a layout path")
                if sys_copies:
                    (plan.verifier_bootstrap if v else plan.bootstrap).append({"command": " && ".join(sys_copies), "cwd": "/"})
                    plan.notes.append(f"{label} COPY to {', '.join(sorted({os.path.dirname(c.split()[-1]) for c in sys_copies}))}: copied as root after seeding (staged in /workspace/{SYS_STAGE})")
                continue
            body = cmd[EXPORTS.match(cmd).end():]
            if first[v]["base"].get("family") == "fedora" and re.match(r"^dnf\s+(-\S+\s+)*install\b", body):
                # fedora:<v> (retro-console-soc): its packages by their Debian names (FEDORA_DEBIAN), from trixie
                names = [w for w in re.split(r"&&|;", body)[0].split()[2:] if not w.startswith("-")]
                rel = fedora_release(first[v]["base"])
                for n in [n for n in names if n in FEDORA_RPMS]:
                    if not rel:
                        b = first[v]["base"]
                        plan.notes.append(f"{label} {b.get('image')}:{b.get('tag')} `dnf install {n}`: Debian's {n} (Fedora's RPMs are by numeric fedora release)")
                        continue
                    rpms, libs = FEDORA_RPMS[n]
                    system += [d for d in ["libarchive-tools", *libs] if d not in system]
                    fedora_sides.add(v)
                    if n not in fedora_rpms:
                        fedora_rpms[n] = rel
                        if fedora_at is None:
                            fedora_at = len(setup)
                        setup.append({"command": fedora_rpm_install(rel, rpms), "_v": False})
                        plan.notes.append(f"{label} fedora `dnf install {n}`: Fedora {rel}'s RPMs {', '.join(rpms)} in {FEDORA_ROOT}, linked into /usr at runtime")
                names = [n for n in names if not (rel and n in FEDORA_RPMS)]
                debs = [FEDORA_DEBIAN.get(n, n) for n in names]
                system += [d for d in debs if d and d not in system]
                plan.notes.append(f"{label} fedora `dnf install`: Debian packages {', '.join(d for d in debs if d)}")
                continue
            if UV_INSTALL.search(body):
                plan.notes.append(f"{label}: uv installer skipped (the sandbox image has uv)")
                continue
            cmd = redirect(cmd, venv, v, cwd)
            body = cmd[EXPORTS.match(cmd).end():]
            touched = [d for d in task_dirs if re.search(rf"(^|\s|=|>){re.escape(d)}(/|\s|$)", body)]
            # an /opt/<name> output the image also uses as a directory is a layout path (Pass 1): the build writes it
            writes = [w for w in system_writes(body) if w not in static]
            if NEEDS_ROOT.match(body) or writes or any(p in body for p in deferred[v]):
                # The VM's commands run as root of its user namespace; the build's run as uid 1000. Steps that
                # need root, write a system tree (/usr/local/bin, /etc, /root), or read what such a step left
                # there run after the build, as root, in order (`useradd` made idempotent for a second image).
                deferred[v].update(writes)
                cmd = idempotent_users(cmd, base_home_mode(first[v]["base"]))
                if v and not touched and cmd in [b["command"] for b in plan.bootstrap] and not ENV_SENSITIVE.search(body):
                    # the agent's image ran the same step outside the task directories (coq-block-bound: both images
                    # build the same opam switch in /home/coq, 18 min; a second `opam switch create` fails, and a
                    # model run's verify step has 1170 s in all): the verifier uses what that step made
                    plan.notes.append(f"{label} `{body[:60]}` same as the agent image's runtime step: not run again")
                    continue
                if v and separate:
                    for d in touched:
                        fresh(d)
                (plan.verifier_bootstrap if v else plan.bootstrap).append({"command": cmd, "cwd": cwd or "/"})
                plan.notes.append(f"{label} `{body[:60]}` runs as root after the build (the build runs as uid 1000)")
                continue
            if (cwd and under(cwd, [d for d in seeded if d != "/"])) or touched:
                if v and separate:
                    for d in touched + ([owner(cwd)] if cwd and under(cwd, task_dirs) else []):
                        fresh(d)
                (plan.verifier_bootstrap if v else plan.bootstrap).append({"command": cmd, "cwd": cwd or "/"})
            else:
                setup.append({"command": cmd, **({"cwd": cwd} if cwd else {}), "_v": v})
        if pyv[v]:
            setup.append({"command": f"uv pip install --python {venv}/bin/python pip -q", "_v": v})  # `uv sync` removes the seeded pip
        if v in playwright:
            # the image's browsers: the Chromium build of the playwright the image's python has
            setup.append({"command": f"PATH={venv}/bin:$PATH python -m playwright install chromium", "_v": v})

    plan.seeds = dedupe_puts(plan.seeds)
    plan.verifier_seeds = dedupe_puts(plan.verifier_seeds)
    if plan.verifier_tests is not None:
        plan.verifier_tests = dedupe_puts(plan.verifier_tests)

    if hoist_oracle_apt:
        sol = (task_dir / "solution/solve.sh").read_text() if (task_dir / "solution/solve.sh").exists() else ""
        # up to a redirection or the next command (vllm-deepseek-streaming: `apt-get install -y patch >/dev/null`);
        # only Debian package names (`2>&1` leaves a `2`, `$PKGS` is unknown here)
        for m in re.finditer(r"apt-get install(?: -\S+)* ([^\n&|;<>]+)", sol.replace("\\\n", " ")):
            for p in m.group(1).replace("\\", " ").split():
                if re.fullmatch(r"[a-z0-9][a-z0-9+.-]+(=([0-9]+:)?[0-9][A-Za-z0-9.+~-]*)?", p) and p not in system:
                    system.append(p)
                    plan.notes.append(f"oracle apt package {p} hoisted into the environment")

    def unmount_safe(cmd: str, non_root: bool = True) -> str:
        # A layout path is a mount point: `rm -rf` of it itself fails ("busy"), so empty it instead.
        def fix(m: re.Match) -> str:
            args = m.group(1).split()
            # /root is the sandbox user's no-access home of root in non-root mode: cleanups there (`rm -rf /root/.cache/uv`) have nothing to do
            keep = [x for x in args if x.rstrip("/") not in paths and (not non_root or not under(x, ["/root"]))]
            out = [f"rm -rf {' '.join(keep)}"] if keep else []
            out += [f"find {x.rstrip('/')} -mindepth 1 -delete" for x in args if x.rstrip("/") in paths]
            return "; ".join(out) or "true"
        cmd = re.sub(r"rm -rf ((?:[^\s;&|]+ ?)+)", fix, cmd)

        # A layout path is pre-created as an empty directory, so `cp -a SRC /opt/foo` (no trailing `/`) nests SRC
        # inside /opt/foo/basename(SRC) instead of populating /opt/foo as Docker does when /opt/foo does not exist yet.
        def fix_cp(m: re.Match) -> str:
            flags, src, dst = m.group(1), m.group(2), m.group(3)
            if dst in paths and "T" not in flags:
                return f"cp {flags} -T {src} {dst}"
            return m.group(0)
        cmd = re.sub(r"\bcp\s+(-[a-zA-Z]*[arR][a-zA-Z]*)\s+([^\s;&|]+)\s+(/[^\s;&|/]+(?:/[^\s;&|/]+)*)(?=\s*(?:&&|;|\||$))", fix_cp, cmd)

        if not non_root:
            return cmd

        # `chmod -R 444 D` as root leaves D traversable to root; as the sandbox user it locks D (telecom-entity-
        # resolution: `chmod -R 444 /app/data`). Directories keep x where they have r, as root effectively sees them.
        def chmod(m: re.Match) -> str:
            mode = int(m.group(1), 8)
            if mode & 0o111:
                return m.group(0)
            dmode = mode | ((mode & 0o444) >> 2)
            d = m.group(2).strip()
            return f"chmod -R {dmode:o} {d} && find {d} ! -type d -exec chmod {m.group(1)} {{}} + "
        return re.sub(r"chmod -R ([0-7]{3,4}) ((?:/[^\s;&|]+ ?)+?)(?=\s*(?:&&|;|\||$))", chmod, cmd)

    # The image's own ENV for the verifier's commands (its PATH, VIRTUAL_ENV, separate-mode ENV), not the agent's.
    # One image (no tests/Dockerfile): test.sh runs in the agent's image, with its ENV (env.sh), as in Harbor.
    vprefix = (BASE_PATH if True in sides else "") + "".join(f"export {k}={shlex.quote(x)}; " for k, x in plan.verifier_env.items())
    if plan.verifier_path:
        vprefix += f"export PATH={shlex.quote(':'.join(plan.verifier_path))}:$PATH; "
    plan.verifier_prefix = vprefix
    for sd in plan.verifier_seeds:   # the separate verifier's seeds into its fresh directories: staged in the workspace
        if under("/" + sd["path"], plan.verifier_fresh):
            sd["path"] = VFRESH + "/" + sd["path"]
    if plan.verifier_fresh:
        plan.notes.append(f"separate verifier: fresh {', '.join(plan.verifier_fresh)} (artifacts: {', '.join(plan.artifacts) or 'none'})")
    if fedora_at is not None:   # build steps after the RPMs' install find their programs (no /usr/bin links yet)
        for st in setup[fedora_at + 1:]:
            if st.get("_v", False) in fedora_sides:
                st["command"] = f'export PATH="$PATH:{FEDORA_ROOT}/usr/bin"; ' + st["command"]
    for st in setup:
        st["command"] = unmount_safe(st["command"], non_root=True)
        if st.get("_v", False) in root_home:
            st["command"] = root_home_prefix(root_home[st.get("_v", False)]) + st["command"].replace("/root/.", f"{ROOT_HOME}/.")
        if st.pop("_v", False):
            st["command"] = in_verifier_ns(vprefix + st["command"], plan.shadowed) if plan.shadowed else vprefix + st["command"]
    for st in plan.bootstrap:
        st["command"] = unmount_safe(st["command"], non_root=not root_users)
    if root_users:
        expose_agent = _expose_usr_local_bin_cmd(plan.agent_venv_bin, plan.has_bun)
        if expose_agent:
            plan.bootstrap.insert(0, {"command": expose_agent, "cwd": "/"})
    for st in plan.verifier_bootstrap:
        st["command"] = vprefix + unmount_safe(st["command"], non_root=not root_users)
    for v in sides:
        if first[v]["base"].get("family") == "ubuntu":
            (plan.verifier_bootstrap if v else plan.bootstrap).insert(0, {"command": UBUNTU_FONTCONFIG, "cwd": "/"})
            plan.notes.append(f"{'tests' if v else 'env'}: Ubuntu base: fontconfig subpixel rendering rgb, as Ubuntu's default")
    if fedora_rpms:
        if False in fedora_sides:   # the agent image's own RPMs; a verifier-only fedora image links them in its own steps
            plan.bootstrap.insert(0, {"command": fedora_rpm_links(), "cwd": "/"})
        if True in fedora_sides:   # idempotent; a fedora verifier image links them as well
            plan.verifier_bootstrap.insert(0, {"command": fedora_rpm_links(), "cwd": "/"})
    for v in root_home:
        (plan.verifier_bootstrap if v else plan.bootstrap).insert(0, {"command": ROOT_HOME_LINKS, "cwd": "/"})
        plan.notes.append(f"{'tests' if v else 'env'}: build steps ran with HOME={ROOT_HOME} (ENV PATH {', '.join(root_home[v])}); linked into /root at runtime")

    # ENV PATH and the reserved names (VIRTUAL_ENV, ...): the sandbox API does not take them, so a BASH_ENV file sets
    # them for every bash (agent tool, wf.bash, setup steps, verify), once per process tree.
    env_sh = '[ -n "$CR_ENV_DONE" ] && return 0\nexport CR_ENV_DONE=1 CR_BASE_PATH="$PATH"\n'
    if agent_path:
        env_sh += f"export PATH={shlex.quote(':'.join(agent_path))}:\"$PATH\"\n"
    env_sh += "".join(f"export {k}={shlex.quote(x)}\n" for k, x in agent_exports.items())
    files.append({"path": "cr/env.sh", "data": b64(env_sh.encode())})
    setup.insert(0, {"command": f"install -D -m644 cr/env.sh {ENV_SH} && mkdir -p /opt/camelrun/env/bin && printf '#!/bin/sh\\nexec uv tool uvx \"$@\"\\n' > /opt/camelrun/env/bin/uvx && chmod +x /opt/camelrun/env/bin/uvx"})  # `COPY --from=uv /uv /uvx`: the image has uv only
    env.update({"BASH_ENV": ENV_SH, "UV_CACHE_DIR": UV_CACHE, "PIP_CACHE_DIR": PIP_CACHE,
                "PIP_BREAK_SYSTEM_PACKAGES": "1", "UV_BREAK_SYSTEM_PACKAGES": "1", "UV_VENV_CLEAR": "1", "TAR_OPTIONS": "--no-same-owner"})
    env.setdefault("UV_PYTHON_INSTALL_DIR", UV_PYTHONS)
    if playwright:
        env.setdefault("PLAYWRIGHT_BROWSERS_PATH", PLAYWRIGHT_BROWSERS)
        system += [p for p in PLAYWRIGHT_DEPS if p not in system]
        plan.notes.append(f"base image playwright/python: Chromium in {PLAYWRIGHT_BROWSERS} (PLAYWRIGHT_BROWSERS_PATH) and its Debian libraries")
    if mamba:
        env.setdefault("MAMBA_ROOT_PREFIX", MAMBA_PREFIX)
        setup.insert(1, {"command": f"curl -fsSL --retry 3 -o /opt/camelrun/env/bin/micromamba {MICROMAMBA_URL} && chmod +x /opt/camelrun/env/bin/micromamba"})
        plan.notes.append(f"base image mambaorg/micromamba: micromamba {MICROMAMBA_URL.split('/')[-2]} in the environment, root prefix {MAMBA_PREFIX}")
    # The bridge's download caches go once the image's steps ran, as a Docker image has none of them (risk-scorer-replay:
    # the verifier fails on any ELF file in /tmp, and uv's cache holds unpacked wheels' .so files).
    setup.append({"command": DROP_CACHES})
    if plan.bootstrap:
        plan.bootstrap.append({"command": DROP_CACHES, "cwd": "/"})
    files, unpack = bundle_files(files)
    if unpack:
        setup.insert(0, {"command": unpack})
        plan.notes.append("sandbox.files over 768 KiB of base64: the COPY sources go as one gzip tar")
    packages = {k: x for k, x in {"system": system, "pip": pip, "npm": npm}.items() if x}
    # Every command starts in the layout's workdir; a WORKDIR the build does not make (sglang-qwen-burst: /app/sglang,
    # a `git clone` run after the build) does not exist yet when the first runtime step runs, so the shell starts in
    # its task directory and the bridge's own commands `cd` to plan.workdir.
    top = next((d for d in task_dirs if under(plan.workdir, [d])), None)
    if top and plan.workdir != top and not any(under("/" + p["path"], [plan.workdir]) for p in plan.seeds):
        layout = {**layout, "workdir": top}
        plan.notes.append(f"WORKDIR {plan.workdir} is made at runtime: the shell starts in {top}")
    plan.sandbox = {"packages": packages, "setup": setup, "env": env, "files": files, "layout": layout, "instanceType": plan.instance}
    return plan


def _expose_usr_local_bin_cmd(venv_bin: str | None, expose_bun: bool, wrap_usr_bin_python: bool = False) -> str:
    """In root-users mode `/usr/local/bin` is writable (overlayfs). Expose stand-in base-image runtimes
    (Python venv via PEP 405 exec wrappers so `sys.prefix` stays in the venv; Bun from npm prefix) in
    `/usr/local/bin` so subprocesses that sanitize `PATH` (e.g. rewardkit's `Worker` running `/bin/sh -c`)
    find `python`, `python3`, `bun`, etc. just as they do in Docker base images. When a verifier image
    targets `UV_PROJECT_ENVIRONMENT=/usr` (e.g. ubuntu:24.04 Python 3.12 with cp312 wheels), also wrap
    `/usr/bin/python3` so hardcoded `/usr/bin/python3` invocations match the base image's Python."""
    parts: list[str] = []
    if venv_bin:
        qv = shlex.quote(venv_bin)
        parts.append(
            f'for _b in {qv}/*; do [ -f "$_b" ] && [ -x "$_b" ] || continue; _n=$(basename "$_b"); '
            'case "$_n" in activate*|Activate*) continue ;; '
            'python*|pip*) printf \'#!/bin/sh\\nexec %s "$@"\\n\' "$_b" > "/usr/local/bin/$_n" && chmod 755 "/usr/local/bin/$_n" ;; '
            '*) [ -e "/usr/local/bin/$_n" ] || { printf \'#!/bin/sh\\nexec %s "$@"\\n\' "$_b" > "/usr/local/bin/$_n" && chmod 755 "/usr/local/bin/$_n"; } ;; '
            'esac; done'
        )
        # `python3 -I -S` (ontology-kg-querying) skips site, so sys.prefix stays the base interpreter's and sysconfig's
        # purelib is its site-packages: in a python:<v> image that is where the packages are, so here it is the venv's
        parts.append(
            f'_sp=$({qv}/python3 -I -S -c "import sysconfig; print(sysconfig.get_path(\'purelib\'))") && '
            f'_vp=$({qv}/python3 -c "import sysconfig; print(sysconfig.get_path(\'purelib\'))") && '
            '{ [ "$_sp" = "$_vp" ] || { { [ -L "$_sp" ] || { rm -rf "$_sp.cr-orig"; mv "$_sp" "$_sp.cr-orig" 2>/dev/null; true; }; } && mkdir -p "$(dirname "$_sp")" && ln -sfn "$_vp" "$_sp"; }; }'
        )
        # python:<v>'s /usr/local/lib/python<v> (its site-packages, which tasks name: vpp-loss-divergence) is the venv's
        parts.append(
            f'for _l in {shlex.quote(venv_bin[:-4])}/lib/python3.*; do [ -d "$_l" ] || continue; _t=/usr/local/lib/$(basename "$_l"); '
            '{ [ -e "$_t" ] && [ ! -L "$_t" ]; } || { mkdir -p /usr/local/lib && ln -sfn "$_l" "$_t"; }; done'
        )
        if wrap_usr_bin_python:
            parts.append(
                f'if [ -x {qv}/python3 ]; then printf \'#!/bin/sh\\nexec %s "$@"\\n\' {qv}/python3 > /usr/bin/python3 && chmod 755 /usr/bin/python3; fi'
            )
    if expose_bun:
        parts.append(
            'for _n in bun bunx; do [ -x "/opt/camelrun/env/npm/bin/$_n" ] && ln -sf "/opt/camelrun/env/npm/bin/$_n" "/usr/local/bin/$_n"; done'
        )
    return " && ".join(parts)


# A container's /run is a directory of its image (on disk); the VM's is a 64 MiB tmpfs. rewardkit's Worker stages each
# call in /run/rewardkit/<uid> (retro-console-soc: g++ "cannot write PCH file: No space left on device" there), so in the
# verifier's mount namespace /run/rewardkit is a disk-backed directory. Only that directory: the rest of /run stays the
# VM's live one, with the sockets and pid files of daemons the agent or solve.sh started (/run/postgresql, ...).
RUNTIME_DIR = "/run/rewardkit"
VRUN = "/var/lib/camelrun/verifier-run"   # on the VM's disk, outside /tmp (verifiers scan /tmp); removed afterwards
RUN_ON_DISK = (f"if [ \"$(findmnt -n -o FSTYPE /run 2>/dev/null)\" = tmpfs ]; then rm -rf {VRUN} && mkdir -p {VRUN} {RUNTIME_DIR} && "
               f"{{ cp -a {RUNTIME_DIR}/. {VRUN}/ 2>/dev/null || true; }} && chmod 711 {VRUN} && mount --bind {VRUN} {RUNTIME_DIR}; fi")
# before the namespace: whether /run/rewardkit was there (its mount point is made in the VM's /run); after: cleanup
RUN_ON_DISK_PRE = f"[ -e {RUNTIME_DIR} ] && cr_rundir=1 || cr_rundir="
RUN_ON_DISK_POST = f"rm -rf {VRUN}; [ -n \"$cr_rundir\" ] || rmdir {RUNTIME_DIR} 2>/dev/null; true"


def in_verifier_ns(cmd: str, shadowed: list[str], fresh: list[str] = (), run_tmpfs: bool = False, root_users: bool = False,
                   run_on_disk: bool = False) -> str:
    """Runs `cmd` as the verifier's own container would see the filesystem: a user+mount namespace (uid 0 inside is the
    sandbox user) where the verifier image's copies of shared /opt directories and fresh task directories are bound
    over the agent's. Under `root_users`, the VM already runs as real root in a multi-UID user namespace with a fresh
    root-owned `/run` tmpfs, so omit `unshare -Ur` (which would collapse the UID map and mask root mode) and `/run`
    remounting; enter a private mount namespace (`unshare -m`) for the `shadowed` and `fresh` binds, and with
    `run_on_disk` for a disk-backed /run/rewardkit (RUN_ON_DISK; the caller runs RUN_ON_DISK_PRE/POST around it)."""
    binds = [f"mkdir -p {SHADOW}{d} && mount --bind {SHADOW}{d} {d}" for d in shadowed]
    binds += [f"mount --bind {VFRESH_DIR}{d} {d}" for d in fresh]
    if root_users and run_on_disk:
        binds.append(RUN_ON_DISK)
    if root_users:
        if not binds:
            return cmd
        inner = "{ " + " && ".join(binds) + '; } || exit 97; exec bash -c "$1"'
        return f"unshare -m --kill-child bash -c {shlex.quote(inner)} _ {shlex.quote(cmd)}"
    if run_tmpfs:
        binds.append("mount -t tmpfs -o size=16m,mode=755 tmpfs /run")  # rewardkit wants a root-owned /run/<dir> parent
    inner = ("{ " + " && ".join(binds) + "; } || exit 97; " if binds else "") + 'exec bash -c "$1"'
    return f"unshare -Urm --kill-child bash -c {shlex.quote(inner)} _ {shlex.quote(cmd)}"


def site_artifact_copies(plan: Plan) -> list[str]:
    """Artifacts in a python:<v> image's site-packages (vpp-loss-divergence: /usr/local/lib/python3.11/site-packages/
    nemo/lightning, with `exclude`): here the agent's packages are in its stand-in venv and the verifier's in its own,
    so the agent's copy goes over the verifier's, as Harbor uploads it into the verifier image, less the excludes."""
    agent = getattr(plan, "agent_venv_bin", None)
    verifier = getattr(plan, "verifier_venv_bin", None)
    if not agent or not verifier or agent == verifier:
        return []
    out = []
    for a in plan.artifacts:
        m = re.match(r"^/usr/local/lib/(python3\.\d+)/site-packages/(.+?)/?$", a or "")
        if not m:
            continue
        rel = f"lib/{m.group(1)}/site-packages/{m.group(2)}"
        src = shlex.quote(f"{agent[:-4]}/{rel}")
        dst = shlex.quote(f"{verifier[:-4]}/{rel}")
        excl = "".join(f" --exclude={shlex.quote(x)}" for x in getattr(plan, "artifact_excludes", {}).get(a, []))
        out.append(f"if [ -d {src} ]; then mkdir -p {dst} && tar -C {src}{excl} -cf - . | tar -C {dst} -xf -; "
                   f"elif [ -e {src} ]; then mkdir -p $(dirname {dst}) && cp -a {src} {dst}; fi")
    return out


def verifier_script(plan: Plan, bundle: bool, root_users: bool = True) -> str:
    """One bash script that does what Harbor's verifier does after the agent: (model runs) unpacks the verifier's
    files, gives a separate-mode verifier its fresh task directories, runs the verifier image's runtime steps, runs
    tests/test.sh from the task's working directory, and prints /logs/verifier's reward files."""
    out = ["cd /workspace || exit 96"]
    if bundle:
        out.append(f"openssl enc -d -aes-256-cbc -pbkdf2 -pass env:CR_BUNDLE_KEY -in {BUNDLE} | tar -xzf - -C /workspace || {{ echo '##CR## verifier bundle did not unpack'; exit 95; }}; rm -f {BUNDLE}")
    if plan.verifier_fresh:
        # Fresh task directories live in /tmp, on the VM's disk: a second copy of a large task tree does not fit the
        # workspace's 512 MiB writable layer (atrx-vep-crispr: two extracted VEP trees), and Harbor throws the
        # verifier's container away too. Artifacts are staged from the agent's view first (below).
        out += [f"rm -rf {VFRESH_DIR} {VARTIFACTS}"] + [f"mkdir -p {VFRESH_DIR}{d}" for d in plan.verifier_fresh]
        out.append(f"if [ -d {VFRESH} ]; then cp -a {VFRESH}/. {VFRESH_DIR}/; fi")
    # Harbor uploads the artifacts into the verifier's container, after its image is built: staged from the agent's
    # view here, they go in place after the image's runtime steps (sglang-qwen-burst: the image's `git clone` into
    # /app/sglang, then the agent's /app/sglang/python/sglang/srt/function_call/ over it).
    placed: list[str] = []
    for a in plan.artifacts if plan.verifier_fresh else []:
        a_clean = a.rstrip("/") if a else ""
        if a_clean and under(a_clean, plan.verifier_fresh):
            q, st = shlex.quote(a_clean), shlex.quote(VARTIFACTS + a_clean)
            parent, st_parent = shlex.quote(os.path.dirname(a_clean)), shlex.quote(os.path.dirname(VARTIFACTS + a_clean))
            out.append(f"if [ -d {q} ]; then mkdir -p {st} && cp -a {q}/. {st}/; "
                       f"elif [ -e {q} ] || [ -L {q} ]; then mkdir -p {st_parent} && cp -a {q} {st}; fi")
            placed.append(f"if [ -d {st} ]; then mkdir -p {q} && cp -a {st}/. {q}/; "
                          f"elif [ -e {st} ] || [ -L {st} ]; then mkdir -p {parent} && cp -a {st} {q}; fi")
    inner = [verifier_step(i, st) for i, st in enumerate(plan.verifier_bootstrap)]
    # the bridge's caches go before test.sh even with no verifier steps: the agent or solve.sh may have run uv/pip
    inner.append(DROP_CACHES)
    inner += placed
    if placed:
        inner.append(f"rm -rf {VARTIFACTS}")   # not left in /tmp for test.sh (verifiers scan /tmp)
    inner += site_artifact_copies(plan)
    if root_users:
        expose_verifier = _expose_usr_local_bin_cmd(
            getattr(plan, "verifier_venv_bin", None) or getattr(plan, "agent_venv_bin", None),
            getattr(plan, "has_bun", False),
            wrap_usr_bin_python=getattr(plan, "verifier_usr_python", False),
        )
        if expose_verifier:
            inner.insert(0, expose_verifier)
    inner.append(f"{plan.verifier_prefix}{UNSET_CACHES if root_users else ''}mkdir -p /logs/verifier && cd {shlex.quote(plan.workdir)} && bash /tests/test.sh > /logs/verifier/test-stdout.txt 2>&1; echo $? > /logs/verifier/exit-code")
    if root_users:
        out.append(RUN_ON_DISK_PRE)
    out.append(in_verifier_ns("\n".join(inner), plan.shadowed, plan.verifier_fresh, run_tmpfs=not root_users, root_users=root_users,
                              run_on_disk=True))
    out.append("rc=$?; " + (RUN_ON_DISK_POST + "; " if root_users else "") + "echo '##REWARD_TXT##'; cat /logs/verifier/reward.txt 2>/dev/null; echo; echo '##REWARD_JSON##'; cat /logs/verifier/reward.json 2>/dev/null; echo; echo '##END##'; "
               "echo \"verifier exit: $(cat /logs/verifier/exit-code 2>/dev/null)\"; tail -n 30 /logs/verifier/test-stdout.txt 2>/dev/null; exit $rc")
    return "\n".join(out) + "\n"


def verifier_files(plan: Plan, task_dir: Path) -> list[dict]:
    """The files the verifier needs written after the agent: tests (all of tests/, or what a separate verifier's image
    COPYs to /tests) and the verifier image's own seeds."""
    tests = plan.verifier_tests if plan.verifier_tests is not None else [file_put("/tests/" + rel, f) for rel, f in collect_files(task_dir / "tests")]
    return tests + plan.verifier_seeds


def seal_bundle(puts: list[dict], workdir: Path) -> tuple[Path, str]:
    """The verifier's files as one encrypted tar (model runs): written to the workspace before the run, unreadable to
    the agent, unpacked by the verify step with the key only it gets (`verify.env`)."""
    key = base64.urlsafe_b64encode(os.urandom(32)).decode()
    tar = workdir / "bundle.tar.gz"
    with tarfile.open(tar, "w:gz") as tf:
        for p in puts:
            ti = tf.gettarinfo(p["file"], arcname=p["path"])
            ti.mode, ti.uid, ti.gid, ti.uname, ti.gname = p["mode"], 0, 0, "", ""
            with open(p["file"], "rb") as fh:
                tf.addfile(ti, fh)
    enc = workdir / "bundle.enc"
    subprocess.run(["openssl", "enc", "-aes-256-cbc", "-pbkdf2", "-salt", "-pass", "env:CR_BUNDLE_KEY", "-in", str(tar), "-out", str(enc)],
                   check=True, env={**os.environ, "CR_BUNDLE_KEY": key})
    tar.unlink()
    return enc, key


# --- camelRun API -----------------------------------------------------------------------------------------------

def agent_payload(plan: Plan, model: str, effort: str | None, instructions: str, repo_id: str | None, builtins: list[str], root_users: bool = True) -> dict:
    """The agent upsert. `root_users` is kept for callers and ignored: `workspace.rootUsers` is deprecated (every
    Cloudflare VM is root of its user namespace) and the bridge no longer sends it."""
    body: dict = {"model": model, "builtins": builtins, "instructions": instructions, "sandbox": plan.sandbox, "language": None}
    if repo_id:
        body["repoId"] = repo_id
    if effort:
        body["thinkingLevel"] = effort
    return body


def put_agent(key: str, plan: Plan, model: str, effort: str | None, instructions: str, repo_id: str | None, builtins: list[str], root_users: bool = True) -> dict:
    return call("PUT", f"/v2/agents/{key}", agent_payload(plan, model, effort, instructions, repo_id, builtins, root_users=root_users))


def wait_env(key: str, timeout: int = 1500, not_env: str | None = None) -> dict:
    """Waits for the agent's environment build; `not_env`: after a rebuild, ignore the previous environment's status."""
    t0 = time.time()
    moved = not_env is None
    while time.time() - t0 < timeout:
        st = call("GET", f"/v2/agents/{key}").get("sandboxStatus") or {}
        done = st.get("state") in ("ready", "failed")
        moved = moved or not done or st.get("envKey") != not_env
        if done and moved:
            return st
        time.sleep(5)
    raise TimeoutError("environment build did not finish")


WF_ATTEMPTS = 3              # tries per logical workflow call when the failure is transient (below)
WF_BACKOFF_S = 10.0          # first backoff; doubles per retry, capped at WF_BACKOFF_MAX_S, with jitter
WF_BACKOFF_MAX_S = 60.0
POLL_INTERVAL_S = 8          # between polls of a detached job
WORKFLOW_RETRIES: list[dict] = []   # each transient retry, reported in the job result ("retries")
TRANSIENT_NET = (OSError, http.client.HTTPException)   # URLError, socket timeouts, resets, RemoteDisconnected


class WorkflowTimeout(TimeoutError):
    """The client stopped waiting while the workflow was still `running` (it may still finish on the server)."""

    def __init__(self, workflow_id: str | None, waited_s: float):
        super().__init__(f"workflow did not finish (workflowId={workflow_id}, waited {waited_s:.0f}s)")
        self.workflow_id = workflow_id


def transient(e: BaseException) -> bool:
    """A failure worth retrying: the workflow was still running when we stopped waiting, a 5xx, or a dropped
    connection. Never a 4xx, and never a workflow that finished `failed` (that is returned, not raised)."""
    if isinstance(e, WorkflowTimeout):
        return True
    if isinstance(e, ApiError):
        return e.status >= 500
    return isinstance(e, TRANSIENT_NET)


def backoff_s(retry: int) -> float:
    """Exponential backoff with jitter for retry 1, 2, ...: 10 s, 20 s, 40 s, 60 s (capped), each scaled by 0.5-1.0."""
    return min(WF_BACKOFF_MAX_S, WF_BACKOFF_S * 2 ** (retry - 1)) * random.uniform(0.5, 1.0)


def workflow(key: str, code: str, timeout: int = 1500, idempotency_key: str | None = None,
             workflow_id: str | None = None) -> dict:
    """Starts a workflow (POST) and polls it until it leaves `running`; with `workflow_id`, polls that workflow and
    never POSTs (a retry of a workflow whose id is known). Transient GET errors are polled through (a GET is
    read-only); a POST error is raised. The status is checked after every GET, so a workflow that finished on the last
    GET is returned, never reported as a timeout. Raises WorkflowTimeout when `timeout` passes with it still running."""
    t0 = time.time()
    if workflow_id:
        wid, r = workflow_id, {"status": "running"}
        try:
            r = call("GET", f"/v2/agents/{key}/workflows/{wid}")
        except Exception as e:  # noqa: BLE001
            if not transient(e):
                raise
    else:
        body: dict = {"code": code, "wait": False}
        if idempotency_key:
            body["idempotencyKey"] = idempotency_key
        r = call("POST", f"/v2/agents/{key}/workflows", body)
        wid = r["workflowId"]
    while r.get("status") == "running":
        if time.time() - t0 >= timeout:
            raise WorkflowTimeout(wid, time.time() - t0)
        time.sleep(2)
        try:
            r = call("GET", f"/v2/agents/{key}/workflows/{wid}")
        except Exception as e:  # noqa: BLE001
            if not transient(e):
                raise
    return r


def find_workflow(key: str, idempotency_key: str) -> str | None:
    """The id of the newest workflow started under `idempotency_key` (its scope is `wf:<key>`), or None."""
    listed = call("GET", f"/v2/agents/{key}/workflows?limit=50")
    for w in listed.get("workflows") or []:
        if w.get("scope") == f"wf:{idempotency_key}":
            return w.get("workflowId")
    return None


def note_retry(what: str, attempt: int, e: BaseException, wid: str | None, of: str = f"{WF_ATTEMPTS}",
               max_wait: float | None = None) -> None:
    """Logs a transient failure (stderr and WORKFLOW_RETRIES) and sleeps the backoff (at most `max_wait`)."""
    wait = backoff_s(attempt)
    if max_wait is not None:
        wait = max(0.0, min(wait, max_wait))
    rec = {"what": what[:120], "attempt": attempt, "of": of, "error": f"{type(e).__name__}: {e}"[:300],
           "workflowId": getattr(e, "workflow_id", None) or wid, "backoff_s": round(wait, 1), "at": round(time.time(), 1)}
    WORKFLOW_RETRIES.append(rec)
    print(f"[bridge] transient {rec['error']} on {rec['what']!r} (workflow {rec['workflowId']}): attempt {attempt + 1} "
          f"of {of} in {wait:.0f}s", file=sys.stderr, flush=True)
    time.sleep(wait)


def _bash_short(key: str, command: str, timeout_s: int, attempts: int = WF_ATTEMPTS, state: dict | None = None) -> dict:
    """One wf.bash call, retried only on transient failures (transient()), at most `attempts` times, never run twice:
    - once the workflow's id is known (from the POST, or a WorkflowTimeout), a retry only polls that same workflow
      (GET), so one that finished meanwhile, `completed` or `failed`, is returned as it is;
    - a POST that failed may still have started one: the retry first looks it up by its idempotency key, and POSTs
      again (same key) only when there is none. While a workflow runs under that key, the API returns it instead of
      starting another.
    `state` ({"idem", "wid"}) carries the call across invocations (bash()'s polls of one job); it is updated in place."""
    st = state if state is not None else {}
    st.setdefault("idem", f"cr-bash-{uuid.uuid4().hex}")
    code = f"const r = await wf.bash({json.dumps(command)}, {json.dumps({'timeoutSeconds': timeout_s})}); return r;"
    for attempt in range(1, attempts + 1):
        try:
            if not st.get("wid") and st.get("posted"):
                st["wid"] = find_workflow(key, st["idem"])
            st["posted"] = True
            r = workflow(key, code, timeout_s + 60, idempotency_key=st["idem"], workflow_id=st.get("wid"))
            break
        except Exception as e:  # noqa: BLE001
            st["wid"] = getattr(e, "workflow_id", None) or st.get("wid")
            if not transient(e) or attempt == attempts:
                raise
            note_retry(command.split("\n", 1)[0], attempt, e, st.get("wid"))
    res = r.get("result") or {}
    return {"status": r.get("status"), "error": r.get("error"), "exitCode": res.get("exitCode"), "stdout": res.get("stdout", ""), "stderr": res.get("stderr", "")}


def verifier_step(i: int, step: dict) -> str:
    """One verifier runtime step in a subshell; a failure stops the verifier (exit 98). The command ends on its own
    line: a RUN with a heredoc (vpp-loss-divergence: `python - <<'PYEOF' ... PYEOF`) needs its terminator alone on
    the last line, and ` )` after it would leave the heredoc open ("delimited by end-of-file")."""
    return f"( cd {shlex.quote(step['cwd'])} && {step['command']}\n) || {{ echo \"##CR## verifier step {i + 1} failed: $?\"; exit 98; }}"


def bash(key: str, command: str, timeout_s: int = 1170) -> dict:
    """Runs a command in the agent's sandbox. Up to 90 s it is one wf.bash; anything longer runs detached in the VM
    (one wf.bash may take up to 1,170 s, but the bridge's 3,600 s steps cannot) and is polled with short calls, which
    also keep the VM from idling out."""
    if timeout_s <= 90:
        return _bash_short(key, command, timeout_s)
    job = f"/tmp/cr-job-{int(time.time() * 1000) % 10**9}-{uuid.uuid4().hex[:6]}"
    # `mkdir {job}/launched` is atomic: the job starts at most once for this directory. The group's status is
    # mkdir/base64's: a failure there fails the start (exit != 0) instead of printing `started`; a start that finds the
    # job already launched still says `started`. The exit status goes through exit.tmp, so a poll never reads it half
    # written.
    start = (f"mkdir -p {job} && {{ if mkdir {job}/launched 2>/dev/null; then echo {b64(command.encode())} | base64 -d > {job}/cmd.sh && "
             f"(setsid nohup bash -c 'bash {job}/cmd.sh > {job}/out 2>&1; echo $? > {job}/exit.tmp && mv {job}/exit.tmp {job}/exit' "
             f"> /dev/null 2>&1 < /dev/null &) ; fi; }} && echo started")
    r = _bash_short(key, start, 60)
    if r["exitCode"] != 0:
        return r
    # A poll only reads the job's files, so a poll that failed transiently (still running when we stopped waiting, a
    # 5xx, a dropped connection) is polled again, with backoff, until the command's own timeout: a slow poll never
    # fails the command, and the command never runs twice. The retry keeps the failed poll's workflow (one poll at a
    # time, never a queue of them). A poll's wf.bash can be slow when the job writes much to the workspace: each
    # wf.bash checkpoints the workspace after its command, the job's files included (takens: 204 s and 234 s).
    t0 = time.time()
    poll, fails, wait = f"cat {job}/exit 2>/dev/null && echo @@ && cat {job}/out", 0, POLL_INTERVAL_S
    st: dict = {}
    while time.time() - t0 < timeout_s:
        time.sleep(wait)
        try:
            p = _bash_short(key, poll, 60, attempts=1, state=st)
        except Exception as e:  # noqa: BLE001
            if not transient(e):
                raise
            left = timeout_s - (time.time() - t0)
            if left <= 0:
                break
            fails += 1
            note_retry(f"poll {job}", fails, e, st.get("wid"), of="until the command timeout", max_wait=left)
            wait = 0
            continue
        st, fails, wait = {}, 0, POLL_INTERVAL_S
        if p["exitCode"] == 0 and p["stdout"].strip():
            code, _, out = p["stdout"].partition("@@\n")
            return {"status": "completed", "error": None, "exitCode": int(code.strip() or 1), "stdout": out, "stderr": ""}
    try:
        _bash_short(key, f"pkill -f {job}/cmd.sh || true", 30)
    except Exception as e:  # noqa: BLE001  -- the timeout below is the answer either way
        print(f"[bridge] could not stop {job}: {type(e).__name__}: {e}", file=sys.stderr, flush=True)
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
                batch.append({"path": p["path"], "blob": upload_blob(repo_id, p["file"], size), "mode": p["mode"]})
                blobs += size
                continue
            p = {"path": p["path"], "base64": b64(Path(p["file"]).read_bytes()), "mode": p["mode"]}
        if inline + len(p["base64"]) > WRITE_JSON_BYTES:
            flush()
        batch.append(p)
        inline += len(p["base64"])
    flush()


def read_reward(repo_id: str) -> dict:
    """The verifier's result like Harbor reads it: /logs/verifier/reward.txt (a float), else reward.json, read from the
    committed workspace (`logs/verifier/`)."""
    for name in ("reward.txt", "reward.json"):
        try:
            txt = (call("GET", f"/v2/repos/{repo_id}/files?path=logs/verifier/{name}").get("content") or "").strip()
        except ApiError as e:
            if e.status == 404:
                continue
            raise
        res: dict = {"reward": None, "raw": txt, "from": f"logs/verifier/{name}"}
        try:
            if name == "reward.txt":
                res["reward"] = float(txt.split()[0])
            else:
                doc = res["raw"] = json.loads(txt)
                res["reward"] = float(doc["reward"]) if "reward" in doc else float(next(iter(doc.values())))
        except (ValueError, IndexError, KeyError, StopIteration, TypeError, AttributeError):
            pass
        return res
    return {"reward": None, "raw": None, "from": None}


def read_failed_checks(repo_id: str, limit: int = 20) -> list[dict]:
    """Diagnostics only (not the reward): the failed tests a verifier reported in /logs/verifier/ctrf.json."""
    try:   # never fails the result it decorates: any unreadable or malformed report is no diagnostics
        txt = call("GET", f"/v2/repos/{repo_id}/files?path=logs/verifier/ctrf.json").get("content") or ""
        tests = json.loads(txt)["results"]["tests"]
        return [{"name": str(t.get("name")), "message": str(t.get("message") or "")[:600]}
                for t in tests if isinstance(t, dict) and t.get("status") != "passed"][:limit]
    except Exception:  # noqa: BLE001
        return []


# --- apt Recommends -----------------------------------------------------------------------------------------------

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
