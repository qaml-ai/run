import json, sys, statistics as st, collections
rows = [json.loads(l) for f in sys.argv[1:] for l in open(f)]
g = collections.defaultdict(list)
for r in rows: g[(r["mode"], r["kind"], r["t"], r["isolateFirst"])].append(r["ms"])
for k in sorted(g):
    v = sorted(g[k]); n = len(v)
    print(f"{k[0]:8} {k[1]:9} {k[2]:8} isolateCold={str(k[3]):5} n={n:3} median={st.median(v):6.0f} p25={v[n//4]:5.0f} p75={v[(3*n)//4]:5.0f} min={v[0]:5.0f} max={v[-1]:5.0f}")
