#!/usr/bin/env python3
"""Light load on the rehearsal's source Worker during the transfer: reads of every seeded lineage (hashes checked
against the seed), small writes and a command in the running container. One JSON line per request to stdout.
  REHEARSAL_TOKEN=... [BOOT_EVERY=3 BOOT_PREFIX=b1] python3 -I load.py <base-url> <seed.json> <vm.json> [reads/s]
BOOT_EVERY > 0 also boots a new VM on a new workspace every BOOT_EVERY seconds (kind "boot") and stops it."""
import json, os, sys, threading, time, urllib.request, urllib.error

base, seed_path, vm_path = sys.argv[1], sys.argv[2], sys.argv[3]
rate = float(sys.argv[4]) if len(sys.argv) > 4 else 4.0
token = os.environ["REHEARSAL_TOKEN"]
seeds = json.load(open(seed_path))
lock = threading.Lock()
stop = False

def call(kind, path):
    t0 = time.time()
    req = urllib.request.Request(base + path, headers={"authorization": f"Bearer {token}", "user-agent": "dosplit-rehearsal/1"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            status, body = r.status, r.read()
    except urllib.error.HTTPError as e:
        status, body = e.code, e.read()
    except Exception as e:  # noqa: BLE001
        status, body = 0, json.dumps({"error": "transport", "message": str(e)[:200]}).encode()
    ms = (time.time() - t0) * 1000
    try:
        data = json.loads(body)
    except Exception:  # noqa: BLE001
        data = {"error": "non_json", "message": body[:200].decode(errors="replace")}
    return t0, ms, status, data

def emit(rec):
    with lock:
        print(json.dumps(rec), flush=True)

def reads():
    i = 0
    while not stop:
        s = seeds[i % len(seeds)]
        i += 1
        paths = ",".join(s["expected"].keys())
        t0, ms, status, data = call("read", f"/read?lineage={s['lineage']}&paths={paths}")
        ok = status == 200 and all(data.get("files", {}).get(p) == h for p, h in s["expected"].items())
        emit({"t": t0, "kind": "read", "ms": round(ms, 1), "status": status, "ok": ok, "err": None if ok else (data.get("error") or "hash_mismatch"), "msg": None if ok else data.get("message")})
        time.sleep(max(0, 1 / rate - ms / 1000))

def writes():
    n = 0
    while not stop:
        n += 1
        s = seeds[n % len(seeds)]
        t0, ms, status, data = call("write", f"/write?lineage={s['lineage']}-w&n={n}")
        emit({"t": t0, "kind": "write", "ms": round(ms, 1), "status": status, "ok": status == 200, "err": data.get("error"), "msg": data.get("message")})
        time.sleep(1)

def execs():
    while not stop:
        try:
            vm = json.load(open(vm_path))
        except Exception:  # noqa: BLE001
            time.sleep(2)
            continue
        t0, ms, status, data = call("exec", f"/vm/exec?lineage={vm['lineage']}&vm={vm['vmId']}&cmd=cat%20/proc/uptime")
        out = (data.get("r") or {}).get("stdout")
        emit({"t": t0, "kind": "exec", "ms": round(ms, 1), "status": status, "ok": status == 200 and (data.get("r") or {}).get("exitCode") == 0, "err": data.get("error"), "msg": data.get("message"), "uptime": out.strip() if isinstance(out, str) else None})
        time.sleep(5)

def boots():
    # A new VM on a new workspace every BOOT_EVERY seconds: each one's Lineage object and Container object are new, so
    # they wake on the newest version of the script that owns their class (the f3-f4 window's failure case). The VM is
    # stopped right after, so containers do not pile up.
    every = float(os.environ.get("BOOT_EVERY", "0"))
    if every <= 0:
        return
    prefix = os.environ.get("BOOT_PREFIX", "boot")
    n = 0
    while not stop:
        n += 1
        lineage = f"{prefix}-{int(time.time())}-{n}"
        t0, ms, status, data = call("boot", f"/seed?lineage={lineage}&commits=1&files=1")
        if status == 200:
            t0b, msb, status, data = call("boot", f"/vm/ensure?lineage={lineage}")
            ms += msb
        ok = status == 200 and bool((data.get("vm") or {}).get("vmId"))
        emit({"t": t0, "kind": "boot", "ms": round(ms, 1), "status": status, "ok": ok, "err": None if ok else data.get("error"), "msg": None if ok else data.get("message"), "lineage": lineage})
        if ok:
            vm = data["vm"]["vmId"]
            threading.Thread(target=call, args=("stop", f"/vm/stop?lineage={lineage}&vm={vm}"), daemon=True).start()
        time.sleep(max(0, every - ms / 1000))

threads = [threading.Thread(target=f, daemon=True) for f in (reads, writes, execs, boots)]
for t in threads:
    t.start()
try:
    while True:
        time.sleep(1)
except KeyboardInterrupt:
    stop = True
