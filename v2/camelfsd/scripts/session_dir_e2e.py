#!/usr/bin/env python3
"""End-to-end check of the sessionDir (/mnt/session) and memoryDir (/mnt/memory) mounts inside the
camelfs-cf-containerd image.

Run by session-dir-e2e.sh beside the real daemon, which is the privileged container's PID 1
(--container-process-scope). It serves a fixture's blobs at http://camelfs.internal/objects, mounts a
workspace with sessionDir through the daemon API and runs commands in the tenant shell (uid 1000).

  both:     /workspace is the workspace root (absolute paths read and, when writable, write).
  writable: /mnt/session/uploads/ reads the workspace's mnt/session/uploads/, /mnt/session/outputs/
            is writable, its files (subdirectories too) are the checkpoint's only changes, the tenant
            cannot replace the link, and a retried mount cannot drop sessionDir.
  readonly: the link exists and uploads read, but nothing (outputs included) can be written and
            there is no checkpoint.
  memory (writable and readonly mount with memoryDir and a read_only store at mnt/memory/ref):
            /mnt/memory is a link to the workspace's mnt/memory, both stores read through it, the
            read_write store is writable through it (its write is in the checkpoint), the read_only
            store is not ("Read-only file system"), and the tenant cannot replace or remove the link.
  plain:    a sessionDir mount without memoryDir has no /mnt/memory.
"""
import hashlib
import http.server
import json
import os
import socketserver
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

TOKEN = os.environ["E2E_TOKEN"]
DAEMON = "http://127.0.0.1:8080"
BLOBS = tempfile.mkdtemp(prefix="blobs-")
failures = []


def check(ok, what, detail=""):
    print(("PASS " if ok else "FAIL ") + what + (("  -- " + str(detail)[:400]) if (detail and not ok) else ""), flush=True)
    if not ok:
        failures.append(what)


def blob(data):
    h = hashlib.sha256(data).hexdigest()
    with open(os.path.join(BLOBS, h), "wb") as f:
        f.write(data)
    return h


class BlobHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        p = os.path.join(BLOBS, self.path.rsplit("/", 1)[-1])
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


def works(vm, label, command, expect=None):
    out = sh(vm, command)
    check(out["exitCode"] == 0 and (expect is None or expect in out.get("stdout", "")), f"allowed: {label}",
          f"exit={out['exitCode']} stdout={out.get('stdout', '')!r} stderr={out.get('stderr', '')!r}")
    return out


def fails(vm, label, command):
    out = sh(vm, command)
    check(out["exitCode"] != 0, f"denied: {label}", f"exit={out['exitCode']} stdout={out.get('stdout', '')!r}")


def main():
    mode = sys.argv[1]
    upload = b"id,total\n42,9.50\n"
    tree = [
        {"path": "mnt", "type": "dir", "mode": 0o755, "size": 0, "hash": ""},
        {"path": "mnt/session", "type": "dir", "mode": 0o755, "size": 0, "hash": ""},
        {"path": "mnt/session/uploads", "type": "dir", "mode": 0o755, "size": 0, "hash": ""},
        {"path": "mnt/session/uploads/orders.csv", "type": "file", "mode": 0o644, "size": len(upload), "hash": blob(upload)},
        {"path": "README.md", "type": "file", "mode": 0o644, "size": 4, "hash": blob(b"repo")},
        {"path": "mnt/memory", "type": "dir", "mode": 0o755, "size": 0, "hash": ""},
        {"path": "mnt/memory/notes", "type": "dir", "mode": 0o755, "size": 0, "hash": ""},
        {"path": "mnt/memory/notes/prefs.md", "type": "file", "mode": 0o644, "size": 9, "hash": blob(b"Use tabs.")},
        {"path": "mnt/memory/ref", "type": "dir", "mode": 0o755, "size": 0, "hash": ""},
        {"path": "mnt/memory/ref/guide.md", "type": "file", "mode": 0o644, "size": 22, "hash": blob(b"Write short sentences.")},
    ]
    srv = socketserver.ThreadingTCPServer(("127.0.0.1", 80), BlobHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    for _ in range(100):
        try:
            urllib.request.urlopen(urllib.request.Request(DAEMON + "/healthz", headers={"X-Camelfs-Daemon-Token": TOKEN}), timeout=1)
            break
        except Exception:
            time.sleep(0.1)

    vm = "vm_sd_" + mode
    access = {"sessionDir": True}
    if mode == "readonly":
        access.update(readOnly=True, memoryDir=True)
    elif mode == "writable":
        access.update(readOnlyPaths=["mnt/memory/ref"], memoryDir=True)
    code, out = call("/mount", {"vmId": vm, "tree": tree, **access})
    check(code == 200, f"[{mode}] mount {access}", f"{code} {out}")
    if code != 200:
        return finish()
    echoed = out.get("access", {})
    check(echoed.get("sessionDir") is True and echoed.get("sessionLink") is True, f"[{mode}] the mount echoes sessionDir and the link", echoed)
    check(bool(echoed.get("readOnly")) == (mode == "readonly"), f"[{mode}] the mount echoes the read-only policy", echoed)
    check(bool(echoed.get("memoryDir")) == (mode != "plain"), f"[{mode}] the mount echoes memoryDir", echoed)

    works(vm, "tenant is uid 1000", "id -u", "1000")
    works(vm, "/mnt/session is a link into the workspace", "readlink /mnt/session", out["mountDir"] + "/mnt/session")
    works(vm, "/workspace is the workspace root", "readlink /workspace", out["mountDir"])
    works(vm, "absolute /workspace paths read", "cat /workspace/README.md && cd /workspace && cat README.md", "repo")
    fails(vm, "replace the /workspace link", "ln -sfn /tmp /workspace")
    works(vm, "uploads read at the Managed Agents path", "cat /mnt/session/uploads/orders.csv", "42,9.50")
    fails(vm, "replace the link", "ln -sfn /tmp /mnt/session")
    fails(vm, "remove the link", "rm /mnt/session")
    fails(vm, "create a sibling under /mnt", "mkdir /mnt/other")

    if mode == "plain":
        fails(vm, "no /mnt/memory without memoryDir", "test -e /mnt/memory || test -L /mnt/memory")
    else:
        works(vm, "/mnt/memory is a link into the workspace", "readlink /mnt/memory", out["mountDir"] + "/mnt/memory")
        works(vm, "a read_write store reads at its mount_path", "cat /mnt/memory/notes/prefs.md", "Use tabs.")
        works(vm, "a read_only store reads at its mount_path", "cat /mnt/memory/ref/guide.md", "Write short sentences.")
        fails(vm, "replace the /mnt/memory link", "ln -sfn /tmp /mnt/memory")
        fails(vm, "remove the /mnt/memory link", "rm /mnt/memory")
        fails(vm, "rename the /mnt/memory link", "mv /mnt/memory /mnt/memory.old")
        works(vm, "the /mnt/memory link is unchanged", "readlink /mnt/memory", out["mountDir"] + "/mnt/memory")
        ro = sh(vm, "printf pwned > /mnt/memory/ref/guide.md")
        check(ro["exitCode"] != 0 and "Read-only file system" in ro.get("stderr", ""),
              f"[{mode}] denied: write a read_only store through /mnt/memory (Read-only file system)", ro)
        fails(vm, "add a file to a read_only store through /mnt/memory", "printf x > /mnt/memory/ref/new.md")
        works(vm, "the read_only store is unchanged", "cat /workspace/mnt/memory/ref/guide.md", "Write short sentences.")

    if mode == "writable":
        works(vm, "outputs dir exists and is the tenant's", "stat -c '%U %F' /mnt/session/outputs/", "directory")
        works(vm, "write an output", "printf 'claude artifact fixture' > /mnt/session/outputs/parity-report.txt && wc -c < /mnt/session/outputs/parity-report.txt", "23")
        works(vm, "write an output in a subdirectory", "mkdir -p /mnt/session/outputs/tables && printf 'a,b' > /mnt/session/outputs/tables/t.csv && echo ok", "ok")
        works(vm, "the same bytes in the workspace", "cat mnt/session/outputs/parity-report.txt", "claude artifact fixture")
        works(vm, "write by absolute /workspace path", "mkdir -p /workspace/outputs && printf v1 > /workspace/outputs/parity.txt && cat outputs/parity.txt", "v1")
        works(vm, "write a read_write store through /mnt/memory", "printf 'Likes short answers.' > /mnt/memory/notes/learned.md && cat /workspace/mnt/memory/notes/learned.md", "Likes short answers.")
        code, out = call("/collect_delta", {"vmId": vm, "twoPhase": True})
        paths = sorted(p["path"] for p in out.get("puts", []))
        check(code == 200 and paths == ["mnt/memory/notes/learned.md", "mnt/session/outputs/parity-report.txt", "mnt/session/outputs/tables/t.csv", "outputs/parity.txt"],
              "the checkpoint holds exactly the writes", f"{code} {paths} {out.get('deletes')}")
        code, out = call("/mount", {"vmId": vm, "tree": tree})
        check(code == 409, "a retried mount cannot drop sessionDir", f"{code} {out}")
        code, out = call("/mount", {"vmId": vm, "tree": tree, "sessionDir": True, "readOnlyPaths": ["mnt/memory/ref"]})
        check(code == 409, "a retried mount cannot drop memoryDir", f"{code} {out}")
        code, out = call("/mount", {"vmId": "vm_sd_other", "tree": tree, "sessionDir": True})
        check(code == 409, "a dedicated container takes no second VM (and no second link)", f"{code} {out}")
    elif mode == "readonly":
        fails(vm, "write a read_write path through /mnt/memory in a read-only workspace", "printf x > /mnt/memory/notes/x.md")
        fails(vm, "write an output in a read-only workspace", "printf x > /mnt/session/outputs/r.txt")
        fails(vm, "write by absolute /workspace path in a read-only workspace", "printf x > /workspace/new.txt")
        fails(vm, "make the outputs dir in a read-only workspace", "mkdir -p /mnt/session/outputs")
        code, out = call("/collect_delta", {"vmId": vm, "twoPhase": True})
        check(code == 409, "no checkpoint from a read-only workspace", f"{code} {out}")
    call("/unmount", {"vmId": vm})
    return finish()


def finish():
    print(f"\n{len(failures)} failed", flush=True)
    for f in failures:
        print("  FAILED:", f)
    print(f"E2E_EXIT={1 if failures else 0}", flush=True)
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except BaseException as e:  # an exception is a failure, reported to the shell like any other
        print(f"FAIL exception: {e!r}", flush=True)
        print("E2E_EXIT=2", flush=True)
        sys.exit(2)
