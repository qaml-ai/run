#!/usr/bin/env python3
"""The camelFS base snapshot's artifacts: the daemon binary and the pinned tools tarball (v2/docs/COLD_BOOT.md#base-snapshot).

  python3 camelfs_base.py lock              resolve base.config.json's packages at its Debian snapshot into base.lock.json
  python3 camelfs_base.py build --out DIR   build DIR/camelfs-cf-containerd and DIR/camelrun-tools.tar from the pins,
                                            and write DIR/manifest.json (their sha256 and sizes)
  python3 camelfs_base.py manifest-ts DIR   write v2/worker/src/camelfs/base-manifest.ts from DIR/manifest.json
  python3 camelfs_base.py check DIR         fail unless DIR/manifest.json equals the committed base-manifest.ts
  python3 camelfs_base.py check-daemon      build only the daemon and fail unless it has the committed digest (CI)

Both artifacts are reproducible: the same pins give the same bytes (the daemon from a pinned Go toolchain with
-trimpath and no build id; the tarball from Debian packages pinned by version and sha256 at snapshot.debian.org, the
Node.js release pinned by sha256, written in sorted order with fixed owners and times). Needs Python 3.11+, Go is
fetched by GOTOOLCHAIN. No Docker and no root.

The lock trusts snapshot.debian.org over HTTPS when it is made, and pins each suite's Release file by sha256 (a later
lock that sees another Release for the same timestamp fails); every package after that is checked against the lock.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import lzma
import os
import re
import subprocess
import sys
import tarfile
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
CAMELFSD = HERE.parent
REPO_V2 = CAMELFSD.parent
CONFIG = HERE / "base.config.json"
LOCK = HERE / "base.lock.json"
MANIFEST_TS = REPO_V2 / "worker" / "src" / "camelfs" / "base-manifest.ts"
SNAPSHOT = "https://snapshot.debian.org/archive"
ARCH = "amd64"
# Every entry of the tarball lives under this directory; the build extracts it to /opt and removes it after installing.
ROOT = "camelrun-base"


def fetch(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "camelrun-base-lock/1"})
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=120) as res:
                return res.read()
        except Exception as err:  # snapshot.debian.org is slow and drops connections now and then
            if attempt == 4:
                raise RuntimeError(f"fetch {url}: {err}") from err
    raise AssertionError


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# ---- Debian versions (deb-version(7)) ----

def _order(c: str) -> int:
    if c == "~":
        return -1
    if c.isdigit():
        return 0
    if c.isalpha():
        return ord(c)
    return ord(c) + 256


def _cmp_part(a: str, b: str) -> int:
    i = j = 0
    while i < len(a) or j < len(b):
        diff = 0
        while (i < len(a) and not a[i].isdigit()) or (j < len(b) and not b[j].isdigit()):
            ac = _order(a[i]) if i < len(a) and not a[i].isdigit() else 0
            bc = _order(b[j]) if j < len(b) and not b[j].isdigit() else 0
            if ac != bc:
                return ac - bc
            i += 1
            j += 1
        while i < len(a) and a[i] == "0":
            i += 1
        while j < len(b) and b[j] == "0":
            j += 1
        while i < len(a) and a[i].isdigit() and j < len(b) and b[j].isdigit():
            if not diff:
                diff = ord(a[i]) - ord(b[j])
            i += 1
            j += 1
        if i < len(a) and a[i].isdigit():
            return 1
        if j < len(b) and b[j].isdigit():
            return -1
        if diff:
            return diff
    return 0


def _split(v: str) -> tuple[int, str, str]:
    epoch = 0
    if ":" in v:
        e, v = v.split(":", 1)
        epoch = int(e)
    rev = "0"
    if "-" in v:
        v, rev = v.rsplit("-", 1)
    return epoch, v, rev


def vercmp(a: str, b: str) -> int:
    ea, ua, ra = _split(a)
    eb, ub, rb = _split(b)
    if ea != eb:
        return ea - eb
    return _cmp_part(ua, ub) or _cmp_part(ra, rb)


def satisfies(version: str, op: str | None, want: str | None) -> bool:
    if not op:
        return True
    c = vercmp(version, want or "")
    return {"<<": c < 0, "<=": c <= 0, "=": c == 0, ">=": c >= 0, ">>": c > 0}[op]


# ---- Packages indexes ----

def parse_stanzas(text: str) -> list[dict[str, str]]:
    out = []
    for block in text.split("\n\n"):
        fields: dict[str, str] = {}
        key = None
        for line in block.splitlines():
            if not line:
                continue
            if line[0] in " \t" and key:
                fields[key] += "\n" + line
            else:
                key, _, value = line.partition(":")
                fields[key] = value.strip()
        if fields.get("Package"):
            out.append(fields)
    return out


DEP_RE = re.compile(r"^([a-z0-9][a-z0-9+.\-]+)(?::[a-z0-9]+)?\s*(?:\(\s*(<<|<=|=|>=|>>)\s*([^)\s]+)\s*\))?\s*(?:\[[^\]]*\])?$")


def parse_deps(value: str) -> list[list[tuple[str, str | None, str | None]]]:
    groups = []
    for group in value.split(","):
        group = group.strip()
        if not group:
            continue
        alts = []
        for alt in group.split("|"):
            m = DEP_RE.match(alt.strip())
            if not m:
                raise ValueError(f"cannot parse dependency {alt!r}")
            alts.append((m.group(1), m.group(2), m.group(3)))
        groups.append(alts)
    return groups


def load_indexes(config: dict, pinned: dict[str, str] | None) -> tuple[dict[str, dict], dict[str, str]]:
    """The newest stanza of each package over the suites, with its source suite; and each suite's Release sha256."""
    best: dict[str, dict] = {}
    releases: dict[str, str] = {}
    ts = config["debianSnapshot"]
    for s in config["suites"]:
        base = f"{SNAPSHOT}/{s['archive']}/{ts}/dists/{s['suite']}"
        release = fetch(f"{base}/Release")
        rsha = sha256(release)
        name = f"{s['archive']}/{s['suite']}"
        if pinned and pinned.get(name) != rsha:
            raise SystemExit(f"{name} Release at {ts} is {rsha}, the lock pins {pinned.get(name)}")
        releases[name] = rsha
        want = None
        in_sha = False
        for line in release.decode().splitlines():
            if line.startswith("SHA256:"):
                in_sha = True
                continue
            if in_sha and line.startswith(" "):
                digest, _size, path = line.split()
                if path == f"main/binary-{ARCH}/Packages.xz":
                    want = digest
            elif in_sha:
                in_sha = False
        if not want:
            raise SystemExit(f"{name}: Release lists no main/binary-{ARCH}/Packages.xz")
        packed = fetch(f"{base}/main/binary-{ARCH}/Packages.xz")
        if sha256(packed) != want:
            raise SystemExit(f"{name}: Packages.xz does not match its Release")
        for st in parse_stanzas(lzma.decompress(packed).decode()):
            st["_archive"] = s["archive"]
            cur = best.get(st["Package"])
            if cur is None or vercmp(st["Version"], cur["Version"]) > 0:
                best[st["Package"]] = st
    return best, releases


def resolve(config: dict) -> dict:
    index, releases = load_indexes(config, None)
    providers: dict[str, list[str]] = {}
    for name, st in index.items():
        for alts in parse_deps(st.get("Provides", "")):
            for prov, _op, _ver in alts:
                providers.setdefault(prov, []).append(name)

    def pick(alts: list[tuple[str, str | None, str | None]]) -> str:
        for name, op, ver in alts:
            if name in index and satisfies(index[name]["Version"], op, ver):
                return name
        for name, op, _ver in alts:
            if not op and providers.get(name):
                return sorted(providers[name])[0]
        raise SystemExit(f"unsatisfiable dependency {alts}")

    chosen: set[str] = set()
    todo = list(config["packages"])
    while todo:
        name = todo.pop()
        if name in chosen:
            continue
        if name not in index:
            raise SystemExit(f"package {name} is not in the snapshot")
        chosen.add(name)
        st = index[name]
        for field in ("Pre-Depends", "Depends"):
            for alts in parse_deps(st.get(field, "")):
                todo.append(pick(alts))
    debs = []
    for name in sorted(chosen):
        st = index[name]
        debs.append({
            "package": name,
            "version": st["Version"],
            "architecture": st["Architecture"],
            "archive": st["_archive"],
            "filename": st["Filename"],
            "size": int(st["Size"]),
            "sha256": st["SHA256"],
        })
    return {"releases": releases, "debs": debs}


def cmd_lock(_args: argparse.Namespace) -> None:
    config = json.loads(CONFIG.read_text())
    resolved = resolve(config)
    lock = {
        "comment": "Generated by `python3 camelfs_base.py lock` from base.config.json; do not edit.",
        "debianSnapshot": config["debianSnapshot"],
        "packages": config["packages"],
        **resolved,
    }
    LOCK.write_text(json.dumps(lock, indent=1) + "\n")
    total = sum(d["size"] for d in resolved["debs"])
    print(f"locked {len(resolved['debs'])} packages ({total / 1e6:.1f} MB) at {config['debianSnapshot']}")


# ---- Build ----

def build_daemon(config: dict, out: Path) -> None:
    env = {
        **os.environ,
        "GOTOOLCHAIN": config["goToolchain"],
        "CGO_ENABLED": "0",
        "GOOS": "linux",
        "GOARCH": "amd64",
        "GOAMD64": "v1",
        "GOFLAGS": "-mod=readonly",
        "GOEXPERIMENT": "",
    }
    subprocess.run(
        ["go", "build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w -buildid=", "-o", str(out), "./cmd/camelfs-cf-containerd"],
        cwd=CAMELFSD, env=env, check=True,
    )


class TarWriter:
    """Entries in the order added (callers sort), owned by root, mtime 0: the same input gives the same bytes."""

    def __init__(self, fileobj):
        self.tar = tarfile.open(fileobj=fileobj, mode="w", format=tarfile.PAX_FORMAT)

    def _info(self, name: str, mode: int) -> tarfile.TarInfo:
        ti = tarfile.TarInfo(name)
        ti.mtime = 0
        ti.uid = ti.gid = 0
        ti.uname = ti.gname = "root"
        ti.mode = mode
        return ti

    def dir(self, name: str, mode: int = 0o755) -> None:
        ti = self._info(name, mode)
        ti.type = tarfile.DIRTYPE
        self.tar.addfile(ti)

    def file(self, name: str, data: bytes, mode: int = 0o644) -> None:
        ti = self._info(name, mode)
        ti.size = len(data)
        self.tar.addfile(ti, io.BytesIO(data))

    def symlink(self, name: str, target: str) -> None:
        ti = self._info(name, 0o777)
        ti.type = tarfile.SYMTYPE
        ti.linkname = target
        self.tar.addfile(ti)

    def close(self) -> None:
        self.tar.close()


def build_tools(config: dict, lock: dict, out: Path, cache: Path) -> dict:
    if lock["debianSnapshot"] != config["debianSnapshot"] or lock["packages"] != config["packages"]:
        raise SystemExit("base.lock.json is stale: run `python3 camelfs_base.py lock`")
    cache.mkdir(parents=True, exist_ok=True)
    debs: list[tuple[str, bytes]] = []
    stanzas = []
    for d in lock["debs"]:
        path = cache / f"{d['sha256']}.deb"
        data = path.read_bytes() if path.exists() else fetch(f"{SNAPSHOT}/{d['archive']}/{lock['debianSnapshot']}/{d['filename']}")
        if sha256(data) != d["sha256"] or len(data) != d["size"]:
            raise SystemExit(f"{d['package']} {d['version']}: sha256 or size does not match the lock")
        path.write_bytes(data)
        base = d["filename"].rsplit("/", 1)[-1]
        debs.append((base, data))
    # The local repository's index: what apt needs to resolve against the stock image's installed packages. The stanzas
    # come from each .deb's own control file, so the index cannot claim anything the package does not.
    for base, data in sorted(debs):
        control = deb_control(data)
        control = re.sub(r"\n+$", "", control)
        stanzas.append(f"{control}\nFilename: ./{base}\nSize: {len(data)}\nSHA256: {sha256(data)}\n")
    node_xz = cache / f"node-{config['node']['sha256']}.tar.xz"
    node = node_xz.read_bytes() if node_xz.exists() else fetch(config["node"]["url"])
    if sha256(node) != config["node"]["sha256"]:
        raise SystemExit("Node.js tarball does not match its pinned sha256")
    node_xz.write_bytes(node)

    meta = {
        "debianSnapshot": lock["debianSnapshot"],
        "packages": lock["packages"],
        "node": config["node"]["version"],
        "debs": len(debs),
    }
    with out.open("wb") as f:
        tw = TarWriter(f)
        tw.dir(f"{ROOT}/")
        tw.file(f"{ROOT}/base.json", (json.dumps(meta, indent=1, sort_keys=True) + "\n").encode())
        # The official Node.js release, byte for byte (the build unpacks it with the xz-utils it installs first).
        tw.file(f"{ROOT}/node.tar.xz", node)
        tw.dir(f"{ROOT}/repo/")
        packages = "\n".join(stanzas).encode()
        tw.file(f"{ROOT}/repo/Packages", packages)
        # A flat repository's Release, so apt reads the index as a whole file it can check, not a bare directory.
        release = f"Origin: camelrun-base\nLabel: camelrun-base\nSHA256:\n {sha256(packages)} {len(packages)} Packages\n"
        tw.file(f"{ROOT}/repo/Release", release.encode())
        for base, data in sorted(debs):
            tw.file(f"{ROOT}/repo/{base}", data)
        tw.close()
    return meta


def deb_control(data: bytes) -> str:
    """The control file of a .deb (an ar archive holding control.tar.{xz,zst,gz})."""
    if not data.startswith(b"!<arch>\n"):
        raise SystemExit("not a .deb")
    pos = 8
    while pos < len(data):
        header = data[pos:pos + 60]
        name = header[:16].decode().strip().rstrip("/")
        size = int(header[48:58].decode().strip())
        body = data[pos + 60:pos + 60 + size]
        pos += 60 + size + (size & 1)
        if name.startswith("control.tar"):
            if name.endswith(".zst"):
                raise SystemExit("control.tar.zst is not supported")
            with tarfile.open(fileobj=io.BytesIO(body), mode="r:*") as t:
                for m in t.getmembers():
                    if m.name in ("./control", "control"):
                        return t.extractfile(m).read().decode()
    raise SystemExit("no control file in .deb")


def cmd_build(args: argparse.Namespace) -> None:
    config = json.loads(CONFIG.read_text())
    lock = json.loads(LOCK.read_text())
    out = Path(args.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    daemon = out / "camelfs-cf-containerd"
    build_daemon(config, daemon)
    tools = out / "camelrun-tools.tar"
    meta = build_tools(config, lock, tools, Path(args.cache).resolve() if args.cache else out / ".cache")
    manifest = {
        "stockImage": config["stockImage"],
        "daemon": {"sha256": sha256(daemon.read_bytes()), "size": daemon.stat().st_size, "goToolchain": config["goToolchain"]},
        "tools": {"sha256": sha256(tools.read_bytes()), "size": tools.stat().st_size, **meta},
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=1) + "\n")
    print(json.dumps(manifest, indent=1))


def render_ts(manifest: dict) -> str:
    d, t = manifest["daemon"], manifest["tools"]
    return f"""/**
 * Generated by `python3 v2/camelfsd/base/camelfs_base.py manifest-ts` from a reproducible build of the base
 * snapshot's artifacts (v2/docs/COLD_BOOT.md#base-snapshot); do not edit. The deploy publishes these bytes to
 * CAMELFS_BASE_BUCKET under `baseArtifactKey`, and the Worker and the build container both refuse any other bytes.
 */
export const CAMELFS_BASE_MANIFEST = {{
  stockImage: {json.dumps(manifest["stockImage"])},
  daemon: {{ sha256: {json.dumps(d["sha256"])}, size: {d["size"]}, goToolchain: {json.dumps(d["goToolchain"])} }},
  tools: {{
    sha256: {json.dumps(t["sha256"])},
    size: {t["size"]},
    debianSnapshot: {json.dumps(t["debianSnapshot"])},
    node: {json.dumps(t["node"])},
    debs: {t["debs"]},
    packages: {json.dumps(t["packages"])},
  }},
}} as const;
"""


def cmd_manifest_ts(args: argparse.Namespace) -> None:
    manifest = json.loads((Path(args.dir) / "manifest.json").read_text())
    MANIFEST_TS.write_text(render_ts(manifest))
    print(f"wrote {MANIFEST_TS}")


def cmd_check(args: argparse.Namespace) -> None:
    manifest = json.loads((Path(args.dir) / "manifest.json").read_text())
    if MANIFEST_TS.read_text() != render_ts(manifest):
        print("::error::the built base artifacts differ from v2/worker/src/camelfs/base-manifest.ts. Run "
              "`python3 v2/camelfsd/base/camelfs_base.py build --out dist && python3 v2/camelfsd/base/camelfs_base.py manifest-ts dist` "
              "and commit the result.", file=sys.stderr)
        print(json.dumps(manifest, indent=1), file=sys.stderr)
        sys.exit(1)
    print("base artifacts match base-manifest.ts")


def cmd_check_daemon(_args: argparse.Namespace) -> None:
    config = json.loads(CONFIG.read_text())
    m = re.search(r'daemon: \{ sha256: "([0-9a-f]{64})"', MANIFEST_TS.read_text())
    if not m:
        raise SystemExit("base-manifest.ts names no daemon digest")
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "camelfs-cf-containerd"
        build_daemon(config, out)
        got = sha256(out.read_bytes())
    if got != m.group(1):
        print(f"::error::the daemon builds to {got}, but v2/worker/src/camelfs/base-manifest.ts names {m.group(1)}. "
              "Changing camelfsd changes the base snapshot: run `python3 v2/camelfsd/base/camelfs_base.py build --out dist && "
              "python3 v2/camelfsd/base/camelfs_base.py manifest-ts dist` and commit base-manifest.ts.", file=sys.stderr)
        sys.exit(1)
    print(f"daemon digest {got} matches base-manifest.ts")


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("lock").set_defaults(fn=cmd_lock)
    b = sub.add_parser("build")
    b.add_argument("--out", required=True)
    b.add_argument("--cache", help="reuse downloaded packages (checked against the lock all the same)")
    b.set_defaults(fn=cmd_build)
    m = sub.add_parser("manifest-ts")
    m.add_argument("dir")
    m.set_defaults(fn=cmd_manifest_ts)
    c = sub.add_parser("check")
    c.add_argument("dir")
    c.set_defaults(fn=cmd_check)
    sub.add_parser("check-daemon").set_defaults(fn=cmd_check_daemon)
    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
