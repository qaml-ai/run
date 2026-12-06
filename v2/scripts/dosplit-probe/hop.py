# Warm RPC hop: same-script (LOCAL, in the front) against cross-script (TRIVIAL), both trivial probe DOs. Each request
# makes n=30 sequential calls to one warm DO; first call of each request dropped. Interleaved, ROUNDS requests each.
import json, os, statistics as st, sys, urllib.request
FRONT = os.environ["DOSPLIT_FRONT"]  # https://dosplit-probe-front.<subdomain>.workers.dev
R = int(sys.argv[1]) if len(sys.argv) > 1 else 20
res = {"local": [], "trivial": []}
for i in range(R):
    for t in ("local", "trivial"):
        r = json.load(urllib.request.urlopen(urllib.request.Request(f"{FRONT}/hop?t={t}&id=hop{i % 8}-{t}&n=30", headers={"User-Agent": "curl/8.5.0"}), timeout=60))
        res[t] += [s["ms"] for s in r["samples"][1:]]
json.dump(res, open("./hop2.json", "w"))
for t, v in res.items():
    v.sort(); n = len(v)
    print(f"{t:8} n={n} median={st.median(v):.1f} p90={v[int(n*.9)]:.1f} p99={v[int(n*.99)]:.1f} mean={st.mean(v):.2f}")
