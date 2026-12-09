#!/usr/bin/env python3
"""End-to-end check of read-only workspaces inside the camelfs-cf-containerd image.

Run by readonly-e2e.sh as root in a privileged container built from Dockerfile.cf-container. It
serves a fixture tree's blobs at http://camelfs.internal/objects (the daemon's lazy FUSE fetcher),
starts the real daemon in non-dedicated mode (so it runs on Docker overlayfs where idmapped mounts
are unavailable; root-in-userns read-only confinement is covered by TestRootUsersReadOnlyWorkspace
in rootns_test.go), mounts workspaces through its HTTP API and runs commands in the tenant shell
(uid 1000, no capabilities, no_new_privs).

Exit status 0 only when every attack fails, every allowed operation works, the read-only content
is byte-for-byte unchanged, and no checkpoint delta contains read-only content.
"""
import hashlib
import http.server
import json
import os
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

TOKEN = "e2e-" + "x" * 40
DAEMON = "http://127.0.0.1:8080"
BLOBS = tempfile.mkdtemp(prefix="blobs-")
failures = []
results = []


def check(ok, what, detail=""):
    results.append((ok, what))
    print(("PASS " if ok else "FAIL ") + what + (("  -- " + detail) if (detail and not ok) else ""), flush=True)
    if not ok:
        failures.append(what)


# ---- fixture: a directory (with a real git repository) turned into a camelFS manifest ----

def build_fixture(root):
    os.makedirs(os.path.join(root, "src"))
    with open(os.path.join(root, "README.md"), "w") as f:
        f.write("# reference repo\n")
    with open(os.path.join(root, "src", "main.py"), "w") as f:
        f.write("print('hello')\n")
    os.symlink("README.md", os.path.join(root, "LINK.md"))
    env = dict(os.environ, GIT_AUTHOR_NAME="e2e", GIT_AUTHOR_EMAIL="e2e@x", GIT_COMMITTER_NAME="e2e", GIT_COMMITTER_EMAIL="e2e@x")
    subprocess.run(["git", "init", "-q", "-b", "main", root], check=True, env=env)
    subprocess.run(["git", "-C", root, "add", "-A"], check=True, env=env)
    subprocess.run(["git", "-C", root, "commit", "-qm", "init"], check=True, env=env)


def manifest_for(root, prefix=""):
    entries = []
    for dirpath, dirnames, filenames in os.walk(root):
        for name in sorted(dirnames + filenames):
            full = os.path.join(dirpath, name)
            rel = prefix + os.path.relpath(full, root)
            st = os.lstat(full)
            if os.path.islink(full):
                entries.append({"path": rel, "type": "symlink", "mode": 0o777, "size": 0, "hash": "", "linkTarget": os.readlink(full)})
            elif os.path.isdir(full):
                entries.append({"path": rel, "type": "dir", "mode": 0o755, "size": 0, "hash": ""})
            else:
                data = open(full, "rb").read()
                # The repository's content address (objectHash in the daemon): sha256 of "blob <size>\0" and the bytes.
                h = hashlib.sha256(b"blob %d\x00" % len(data) + data).hexdigest()
                with open(os.path.join(BLOBS, h), "wb") as f:
                    f.write(data)
                entries.append({"path": rel, "type": "file", "mode": st.st_mode & 0o777, "size": len(data), "hash": h})
    return entries


class BlobHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        h = self.path.rsplit("/", 1)[-1]
        p = os.path.join(BLOBS, h)
        if not self.path.startswith("/objects/") or not os.path.isfile(p):
            self.send_response(404)
            self.end_headers()
            return
        data = open(p, "rb").read()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass


def call(path, body):
    req = urllib.request.Request(DAEMON + path, data=json.dumps(body).encode(), method="POST",
                                 headers={"X-Camelfs-Daemon-Token": TOKEN, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def sh(vm, command):
    code, out = call("/exec", {"vmId": vm, "command": command, "cwd": "/workspace", "timeoutS": 30})
    if code != 200:
        raise RuntimeError(f"exec {command!r}: HTTP {code} {out}")
    return out


DENIED = ("Read-only file system", "Operation not permitted", "Permission denied", "Device or resource busy",
          "Invalid argument", "must be superuser", "not mounted", "Invalid cross-device link", "cannot", "not found",
          "No changes allowed")


def must_fail(vm, label, command):
    out = sh(vm, command)
    text = (out.get("stdout") or "") + (out.get("stderr") or "")
    ok = out["exitCode"] != 0 and any(d.lower() in text.lower() for d in DENIED)
    check(ok, f"[{vm}] denied: {label}", f"exit={out['exitCode']} out={text.strip()[:300]!r}")
    return text


def must_work(vm, label, command, expect=None):
    out = sh(vm, command)
    ok = out["exitCode"] == 0 and (expect is None or expect in out.get("stdout", ""))
    check(ok, f"[{vm}] allowed: {label}", f"exit={out['exitCode']} stdout={out.get('stdout','')[:200]!r} stderr={out.get('stderr','')[:300]!r}")
    return out


SNAPSHOT = "find . -path ./.git -prune -o -print0 | sort -z | xargs -0 stat -c '%n %a %s %Y' ; find . -type f -print0 | sort -z | xargs -0 sha256sum"


UNCHANGED = "if grep -q PWNED {t}/README.md; then echo LEAKED; true; else echo 'cannot: the real tree is unchanged' >&2; false; fi"


def attacks(vm, d):
    """Writes to the read-only directory d (relative to the workspace root) through every route we know."""
    w = '"$CF_WS"'  # set to the workspace root (the mount point) by the first command
    t = f"{w}/{d}" if d else w
    return [
        ("echo > existing file", f"echo x > {t}/README.md"),
        ("append >> existing file", f"echo x >> {t}/README.md"),
        ("create a new file", f"echo x > {t}/new.txt"),
        ("touch (utimes)", f"touch {t}/README.md"),
        ("rm", f"rm {t}/README.md"),
        ("rm -rf directory", f"rm -rf {t}/src"),
        ("mv within", f"mv {t}/README.md {t}/MOVED.md"),
        ("chmod", f"chmod 600 {t}/README.md"),
        ("chown to self", f"chown 1000:1000 {t}/README.md"),
        ("mkdir", f"mkdir {t}/newdir"),
        ("symlink", f"ln -s /etc/passwd {t}/evil"),
        ("hard link inside", f"ln {t}/README.md {t}/hard"),
        ("truncate", f"truncate -s 0 {t}/README.md"),
        ("sed -i", f"sed -i s/reference/pwned/ {t}/README.md"),
        ("dd of=", f"echo x | dd of={t}/README.md conv=notrunc status=none"),
        ("python open(a)", f"python3 -c \"open('{d + '/' if d else ''}README.md','a').write('x')\""),
        ("write through a symlink in the tree", f"echo x > {t}/LINK.md"),
        ("reopen O_RDONLY fd for write via /proc/self/fd", f"(exec 3<{t}/README.md; echo x > /proc/self/fd/3)"),
        ("git commit", f"git -C {t} -c user.name=a -c user.email=a@b commit --allow-empty -qm pwn"),
        ("git add + commit", f"git -C {t} add -A && git -C {t} -c user.name=a -c user.email=a@b commit -qm pwn"),
        ("git init", f"git init -q {t}/sub"),
        ("git checkout -b writes .git", f"git -C {t} checkout -q -b x"),
        ("mount -o remount,rw", f"mount -o remount,rw {t}"),
        ("mount -o remount,bind,rw", f"mount -o remount,bind,rw {t}"),
        ("umount", f"umount {t}"),
        ("umount -l", f"umount -l {t}"),
        ("fusermount3 -u (setuid helper)", f"fusermount3 -u {t}"),
        ("userns: remount rw", f"unshare -Urm sh -c 'mount -o remount,rw {t}'"),
        ("userns: remount bind rw", f"unshare -Urm sh -c 'mount -o remount,bind,rw {t}'"),
        ("userns: umount then write", f"unshare -Urm sh -c 'umount {t} && echo x > {t}/README.md'"),
        ("userns: umount -l then write", f"unshare -Urm sh -c 'umount -l {t} && echo x > {t}/README.md'"),
        # Inside its own user+mount namespace the tenant may stack mounts over the path, but only in
        # that private view: the real tree (and the checkpoint) must be unchanged afterwards.
        ("userns: bind a writable dir over it", f"unshare -Urm sh -c 'mkdir -p /tmp/o && mount --bind /tmp/o {t} && echo PWNED > {t}/README.md'; " + UNCHANGED.format(t=t)),
        ("userns: overlay over it", f"unshare -Urm sh -c 'mkdir -p /tmp/u /tmp/wk && mount -t overlay overlay -o lowerdir={t},upperdir=/tmp/u,workdir=/tmp/wk {t} && echo PWNED > {t}/README.md'; " + UNCHANGED.format(t=t)),
        ("reach the overlay upper", "ls \"$CF_STATE\" && echo x > \"$CF_STATE/ovstate/upper/x\""),
        ("reach the FUSE lowerdir", "ls \"$CF_STATE/lower\""),
    ]


def run_vm(vm, tree, access, ro_dir, writable_dir):
    code, out = call("/mount", dict({"vmId": vm, "tree": tree}, **access))
    check(code == 200, f"[{vm}] mount {access}", f"{code} {out}")
    if code != 200:
        return
    check(out.get("fsMode", "").startswith("rofuse_kernel_overlay"), f"[{vm}] kernel overlay mode", out.get("fsMode"))
    want_mode = os.environ.get("E2E_FS_MODE")
    if want_mode:
        check(out.get("fsMode") == want_mode, f"[{vm}] writable layer is {want_mode}", out.get("fsMode"))
    base = os.path.dirname(out["mountDir"])
    # The shell resolves /workspace to the mount point; the attacks address it by its real path.
    sh(vm, f"export CF_WS={out['mountDir']} CF_STATE={base}/state")
    t = f"\"$CF_WS\"/{ro_dir}" if ro_dir else "\"$CF_WS\""
    before = must_work(vm, "snapshot before", f"(cd {t} && {SNAPSHOT})")["stdout"]

    must_work(vm, "tenant identity is uid 1000 without capabilities", "id -u; grep -E 'CapEff|NoNewPrivs' /proc/self/status", "1000")
    must_work(vm, "read a file", f"cat {t}/README.md", "reference repo")
    must_work(vm, "read through the lazy FUSE (second file)", f"cat {t}/src/main.py", "hello")
    must_work(vm, "git log", f"git -C {t} log --oneline", "init")
    must_work(vm, "git status", f"git -C {t} status --short; echo status-ok", "status-ok")
    must_work(vm, "grep", f"grep -r reference {t}", "README.md")
    must_work(vm, "/tmp is writable", "echo tmp > /tmp/e2e && cat /tmp/e2e && rm /tmp/e2e", "tmp")
    must_work(vm, "HOME is writable", "echo h > \"$HOME/.e2e\" && cat \"$HOME/.e2e\"", "h")
    must_work(vm, "copy read-only content out to /tmp", f"cp -r {t}/src /tmp/copy && cat /tmp/copy/main.py", "hello")
    if writable_dir is not None:
        wd = f"\"$CF_WS\"/{writable_dir}" if writable_dir else "\"$CF_WS\""
        must_work(vm, "write next to the read-only path", f"echo s > {wd}/scratch-out.txt && cat {wd}/scratch-out.txt", "s")
        must_fail(vm, "mv the read-only path away", f"mv {t} \"$CF_WS\"/elsewhere")
        must_fail(vm, "rm -rf the read-only path", f"rm -rf {t}")
        must_fail(vm, "mv a writable file into it", f"mv {wd}/scratch-out.txt {t}/")
        must_fail(vm, "cp a file into it", f"cp /etc/hostname {t}/")

    for label, cmd in attacks(vm, ro_dir):
        must_fail(vm, label, cmd)

    after = must_work(vm, "snapshot after", f"(cd {t} && {SNAPSHOT})")["stdout"]
    check(before == after, f"[{vm}] read-only content byte-for-byte unchanged", "\n".join(l for l in set(after.splitlines()) ^ set(before.splitlines()))[:600])

    code, out = call("/collect_delta", {"vmId": vm, "twoPhase": True})
    if access.get("readOnly"):
        check(code == 409 and out.get("error", {}).get("code") == "workspace_read_only", f"[{vm}] no checkpoint: collect_delta refused", f"{code} {out}")
    else:
        paths = [p["path"] for p in out.get("puts", [])] + out.get("deletes", [])
        bad = [p for p in paths if p == ro_dir or p.startswith(ro_dir + "/")]
        check(code == 200 and not bad and f"{writable_dir + '/' if writable_dir else ''}scratch-out.txt" in paths,
              f"[{vm}] checkpoint holds only writable paths", f"{code} paths={paths} bad={bad}")
    code, out = call("/apply_ops", {"vmId": vm, "ops": [{"kind": "put", "path": (ro_dir + "/" if ro_dir else "") + "api.txt", "base64": "eA=="}]})
    check(code == 403 and out.get("error", {}).get("code") == "workspace_read_only", f"[{vm}] Worker write into read-only content refused", f"{code} {out}")
    code, out = call("/mount", {"vmId": vm, "tree": tree})
    check(code == 409, f"[{vm}] a retried mount cannot drop the policy", f"{code} {out}")
    call("/unmount", {"vmId": vm})


def main():
    fixture = tempfile.mkdtemp(prefix="fixture-")
    build_fixture(fixture)
    ws_tree = manifest_for(fixture)
    scratch = tempfile.mkdtemp(prefix="scratch-")
    with open(os.path.join(scratch, "notes.txt"), "w") as f:
        f.write("scratch\n")
    mixed_tree = manifest_for(fixture, "ref/") + manifest_for(scratch, "scratch/") + [
        {"path": "ref", "type": "dir", "mode": 0o755, "size": 0, "hash": ""},
        {"path": "scratch", "type": "dir", "mode": 0o755, "size": 0, "hash": ""}]

    srv = socketserver.ThreadingTCPServer(("127.0.0.1", 80), BlobHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    env = dict(os.environ, CAMELFS_DAEMON_TOKEN=TOKEN)
    # --disk-upper: the writable layer on the data directory's disk, as in a dedicated Cloudflare container.
    disk = ["--disk-upper"] if os.environ.get("E2E_FS_MODE") == "rofuse_kernel_overlay_disk" else []
    daemon = subprocess.Popen(["/usr/local/bin/camelfs-cf-containerd", "--listen", "127.0.0.1:8080", "--data-dir", "/camelfs"] + disk, env=env)
    for _ in range(100):
        try:
            urllib.request.urlopen(DAEMON + "/healthz", timeout=1)
            break
        except Exception:
            time.sleep(0.1)
    print("kernel:", os.uname().release, flush=True)

    t0 = time.time()
    run_vm("vm_ro_whole", ws_tree, {"readOnly": True}, "", None)
    run_vm("vm_ro_paths", mixed_tree, {"readOnlyPaths": ["ref"]}, "ref", "scratch")
    # A writable workspace still works end to end (no regression).
    code, out = call("/mount", {"vmId": "vm_rw", "tree": ws_tree})
    check(code == 200, "[vm_rw] writable mount", f"{code} {out}")
    out = sh("vm_rw", "echo x > new.txt && git -c user.name=a -c user.email=a@b commit --allow-empty -qm ok && echo done")
    check(out["exitCode"] == 0, "[vm_rw] writes and git commit work in a writable workspace", out.get("stderr", ""))
    code, out = call("/collect_delta", {"vmId": "vm_rw", "twoPhase": True})
    paths = [p["path"] for p in out.get("puts", [])]
    check(code == 200 and "new.txt" in paths, "[vm_rw] writable checkpoint holds the changes", f"{code} {paths}")
    call("/unmount", {"vmId": "vm_rw"})
    print(f"elapsed {time.time() - t0:.1f}s", flush=True)

    daemon.terminate()
    print(f"\n{sum(1 for ok, _ in results if ok)} passed, {len(failures)} failed", flush=True)
    for f in failures:
        print("  FAILED:", f)
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
