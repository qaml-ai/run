# Cold-activation rounds against the probe front. mode=version: re-upload each probe, then ping. mode=idle: sleep IDLE s.
import json, os, random, subprocess, sys, time, urllib.request
mode, rounds = sys.argv[1], int(sys.argv[2])
IDLE = int(os.environ.get("IDLE", "150"))
FRONT = os.environ["DOSPLIT_FRONT"]  # https://dosplit-probe-front.<subdomain>.workers.dev
T = ["big", "camelfs", "agent", "trivial"]
out = open(f"./{mode}{os.environ.get("SUFFIX","")}.jsonl", "a")
T = os.environ.get("TARGETS", ",".join(T)).split(",")
def get(path):
    t0 = time.time()
    r = json.load(urllib.request.urlopen(urllib.request.Request(FRONT + path, headers={"User-Agent": "curl/8.5.0"}), timeout=60))
    return r, (time.time() - t0) * 1000
for i in range(rounds):
    if mode == "version":
        for t in T:
            subprocess.run(["python3", "./upload.py", f"dosplit-probe-{t}", f".out/{t}"], check=True, capture_output=True)
        time.sleep(15)
    else:
        time.sleep(IDLE)
    order = T[:]; random.shuffle(order)
    for t in order:
        r, client = get(f"/ping?t={t}&id=stable-{t}")
        s = r["samples"][0]
        rec = {"mode": mode, "round": i, "t": t, "kind": "existing", "ms": s["ms"], "isolateFirst": s["isolateFirst"], "instanceFirst": s["instanceFirst"], "client": round(client), "colo": r["colo"]}
        out.write(json.dumps(rec) + "\n"); out.flush(); print(rec, flush=True)
        r, client = get(f"/ping?t={t}&id=fresh-{mode}-{i}-{random.random()}")
        s = r["samples"][0]
        rec = {"mode": mode, "round": i, "t": t, "kind": "fresh", "ms": s["ms"], "isolateFirst": s["isolateFirst"], "instanceFirst": s["instanceFirst"], "client": round(client), "colo": r["colo"]}
        out.write(json.dumps(rec) + "\n"); out.flush(); print(rec, flush=True)
