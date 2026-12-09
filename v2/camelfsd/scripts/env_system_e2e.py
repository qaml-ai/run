#!/usr/bin/env python3
"""End-to-end check of system (Debian) packages in an environment build, inside the camelfs-cf-containerd image.

Run by env-system-e2e.sh beside the real daemon (the privileged container's PID 1, as production runs it). It asks
the daemon for an environment build through its API, as the Worker's holder does, then mounts a VM in the same
container and runs commands in the tenant shell (root inside its user namespace, uid 0 -> kernel uid 1000).

  single:   units, tree and sudo install from deb.debian.org (apt, signature checks on); the tenant runs them in
            root-in-userns mode with no_new_privs; sudo's setuid bit is stripped (no setuid/caps); no /etc/ld.so.preload
            on the container rootfs; the daemon binary on the container rootfs is unchanged; the platform CA is not left
            trusted; apt's lists are cleaned.
  system:   the two-stage build's first stage: apt only, no manifest (the shell then commits this container).
  tenant:   the second stage, in a container from that commit: no apt, setup commands as the tenant use units.
  unknown:  a package Debian does not have fails with environment_package_not_found, apt's message clipped.
  pinned:   a rebuild with the versions single recorded (E2E_PINS) installs exactly those, deb.debian.org first and
            snapshot.debian.org at the recorded time for the rest.
  offline:  no network: the build fails cleanly with environment_package_install_failed; nothing is left installed.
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
PINS = [p for p in os.environ.get("E2E_PINS", "").split(",") if p]
PINNED_AT = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
DAEMON = "http://127.0.0.1:8080"
DAEMON_BIN = "/usr/local/bin/camelfs-cf-containerd"
BLOBS = tempfile.mkdtemp(prefix="blobs-")
failures = []


def check(ok, what, detail=""):
    print(("PASS " if ok else "FAIL ") + what + (("  -- " + str(detail)[:600]) if (detail and not ok) else ""), flush=True)
    if not ok:
        failures.append(what)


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


def call(path, body=None, method="POST"):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(DAEMON + path, data=data, method=method,
                                 headers={"X-Camelfs-Daemon-Token": TOKEN, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def build(spec, label):
    code, out = call("/env/install", spec)
    check(code == 202, f"[{label}] build accepted", f"{code} {out}")
    deadline = time.time() + 900
    while time.time() < deadline:
        _, st = call("/env/status", method="GET")
        if st.get("state") != "running":
            print(f"[{label}] build {st.get('state')} in {st.get('durationMs')} ms", flush=True)
            return st
        time.sleep(2)
    check(False, f"[{label}] build finished")
    return {}


def sh(vm, command):
    code, out = call("/exec", {"vmId": vm, "command": command, "cwd": "/workspace", "timeoutS": 60})
    if code != 200:
        raise RuntimeError(f"exec {command!r}: HTTP {code} {out}")
    return out


def works(vm, label, command, expect=None):
    out = sh(vm, command)
    check(out["exitCode"] == 0 and (expect is None or expect in out.get("stdout", "")), f"tenant: {label}",
          f"exit={out['exitCode']} stdout={out.get('stdout', '')!r} stderr={out.get('stderr', '')!r}")
    return out


def fails(vm, label, command):
    out = sh(vm, command)
    check(out["exitCode"] != 0, f"tenant cannot: {label}", f"exit={out['exitCode']} stdout={out.get('stdout', '')!r}")


def mount(vm):
    data = b"repo"
    h = hashlib.sha256(data).hexdigest()
    open(os.path.join(BLOBS, h), "wb").write(data)
    code, out = call("/mount", {"vmId": vm, "tree": [{"path": "README.md", "type": "file", "mode": 0o644, "size": 4, "hash": h}]})
    check(code == 200, f"[{vm}] mount", f"{code} {out}")
    check(out.get("access", {}).get("rootUsers") is True, f"[{vm}] mount echoes rootUsers", out)
    return code == 200


def sha(p):
    return hashlib.sha256(open(p, "rb").read()).hexdigest()


def hardening(vm, label):
    check(not os.path.lexists("/etc/ld.so.preload"), f"[{label}] no /etc/ld.so.preload")
    check(sha(DAEMON_BIN) == os.environ["E2E_DAEMON_SHA"], f"[{label}] the daemon binary is the image's", sha(DAEMON_BIN))
    works(vm, "is uid 0 inside its user namespace", "id -u", "0")
    works(vm, "has no_new_privs", "grep NoNewPrivs /proc/self/status", "1")
    # Writes inside the VM land in the VM's ephemeral overlay upper layer, never the container's real rootfs.
    sh(vm, f"printf x > /etc/ld.so.preload 2>/dev/null; printf x >> {DAEMON_BIN} 2>/dev/null; true")
    check(not os.path.lexists("/etc/ld.so.preload"), f"[{label}] tenant write did not create container /etc/ld.so.preload")
    check(sha(DAEMON_BIN) == os.environ["E2E_DAEMON_SHA"], f"[{label}] tenant write did not change container daemon binary", sha(DAEMON_BIN))


def main():
    mode = sys.argv[1]
    srv = socketserver.ThreadingTCPServer(("127.0.0.1", 80), BlobHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    for _ in range(100):
        try:
            urllib.request.urlopen(urllib.request.Request(DAEMON + "/healthz", headers={"X-Camelfs-Daemon-Token": TOKEN}), timeout=1)
            break
        except Exception:
            time.sleep(0.1)
    key = "env-e2e-system-" + ("stage" if mode in ("system", "tenant") else mode)
    system = {"packages": ["units", "tree", "sudo"]}
    if mode == "single":
        before = sha(DAEMON_BIN)
        st = build({"envKey": key, "system": system, "env": {"MODE": "e2e"}, "timeoutS": 840}, mode)
        check(st.get("state") == "ready", "[single] ready", st)
        installed = st.get("systemInstalled") or []
        check(any(p.startswith("units=") for p in installed) and any(p.startswith("tree=") for p in installed) and any(p.startswith("sudo=") for p in installed),
              "[single] the status names what apt installed", installed)
        log = st.get("logTail", "")
        check("apt-get install units tree sudo" in log, "[single] apt-get install ran", log[-800:])
        src = open("/etc/camelrun/apt/sources.list").read()
        check("https://deb.debian.org/debian trixie main" in src and "https://deb.debian.org/debian-security trixie-security main" in src
              and src.count("signed-by=") == 3 and "snapshot" not in src, "[single] sources: only the signed CDN archive", src)
        print("PINS=" + ",".join(installed), flush=True)
        check(sha(DAEMON_BIN) == before, "[single] the daemon binary is unchanged")
        lists = [f for f in os.listdir("/var/lib/apt/lists") if f not in ("lock", "partial", "auxfiles")]
        check(not lists, "[single] apt lists are cleaned", lists)
        if not mount("vm_sys_single"):
            return finish()
        hardening("vm_sys_single", mode)
        works("vm_sys_single", "runs units (a conversion)", "units -t '1 mile' km", "1.609344")
        works("vm_sys_single", "runs tree", "mkdir -p d/e && tree d", "└── e")
        works("vm_sys_single", "sudo has no setuid bit (stripped)", "stat -c %A /usr/bin/sudo", "-rwxr-xr-x")
        out = sh("vm_sys_single", "python3 -c \"import os; os.getxattr('/usr/bin/sudo', 'security.capability')\"")
        check(out["exitCode"] != 0 and "No data available" in out.get("stderr", ""), "[single] sudo has no file capability", out)
        check("stripped setuid/setgid/capability bits: /usr/bin/sudo (sudo)" in log, "[single] the log names what was stripped", log[-1500:])
        works("vm_sys_single", "has the environment's variables", "echo $MODE", "e2e")
        call("/unmount", {"vmId": "vm_sys_single"})
    elif mode == "system":
        st = build({"envKey": key, "system": {"packages": ["units"]}, "stage": "system", "timeoutS": 840}, mode)
        check(st.get("state") == "ready" and st.get("stage") == "system", "[system] the system stage is ready", st)
        check(not os.path.exists("/etc/camelrun/env.json"), "[system] no manifest after the system stage")
        check(os.path.exists("/etc/camelrun/env-system.json"), "[system] the stage's record")
    elif mode == "tenant":
        st = build({"envKey": key, "system": {"packages": ["units"]}, "systemInstalled": True,
                    "setup": [{"command": "units -t '2 inch' cm > \"$CAMELRUN_ENV/conv\"; id -u > \"$CAMELRUN_ENV/uid\""}], "timeoutS": 600}, mode)
        check(st.get("state") == "ready", "[tenant] the tenant stage is ready", st)
        check("apt-get" not in st.get("logTail", ""), "[tenant] apt did not run again", st.get("logTail", "")[-600:])
        if not mount("vm_sys_tenant"):
            return finish()
        hardening("vm_sys_tenant", mode)
        works("vm_sys_tenant", "a setup command used units, as uid 1000", "cat $CAMELRUN_ENV/conv $CAMELRUN_ENV/uid", "5.08")
        works("vm_sys_tenant", "setup ran as 1000", "cat $CAMELRUN_ENV/uid", "1000")
        call("/unmount", {"vmId": "vm_sys_tenant"})
    elif mode == "unknown":
        st = build({"envKey": key, "system": {"packages": ["units", "camelrun-no-such-package"]}, "timeoutS": 600}, mode)
        check(st.get("state") == "failed" and st.get("code") == "environment_package_not_found"
              and "camelrun-no-such-package" in st.get("error", ""), "[unknown] environment_package_not_found", st)
        check(len(st.get("error", "")) < 2000, "[unknown] apt's message is clipped")
        check(not os.path.exists("/etc/camelrun/env.json") and not os.path.exists("/etc/camelrun/env-system.json"),
              "[unknown] nothing is left installed")
        check(not os.path.exists("/usr/bin/units"), "[unknown] units was not half-installed")
    elif mode == "pinned":
        check(any(p.startswith("units=") for p in PINS), "[pinned] got the first build's versions", PINS)
        st = build({"envKey": key, "system": {"packages": ["units", "tree", "sudo"], "pins": PINS, "pinnedAt": PINNED_AT}, "timeoutS": 840}, mode)
        check(st.get("state") == "ready", "[pinned] ready", st)
        check(sorted(st.get("systemInstalled") or []) == sorted(PINS), "[pinned] installed exactly the recorded versions",
              f"{st.get('systemInstalled')} vs {PINS}")
        src = open("/etc/camelrun/apt/sources.list").read()
        check(src.count("check-valid-until=no") == 3 and f"snapshot.debian.org/archive/debian/{PINNED_AT}/" in src, "[pinned] snapshot lines for pinned versions", src)
    elif mode == "offline":
        st = build({"envKey": key, "system": {"packages": ["units"]}, "timeoutS": 300}, mode)
        check(st.get("state") == "failed" and st.get("code") == "environment_package_install_failed"
              and "deb.debian.org" in st.get("error", ""), "[offline] environment_package_install_failed", st)
        check(not os.path.exists("/etc/camelrun/env.json") and not os.path.exists("/etc/camelrun/env-system.json"),
              "[offline] nothing is left installed")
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
    except Exception as e:  # noqa: BLE001
        print("ERROR", repr(e), flush=True)
        print("E2E_EXIT=1", flush=True)
        sys.exit(1)
