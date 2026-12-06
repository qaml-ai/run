#!/usr/bin/env python3
"""Summarizes a binding rehearsal (binding-rehearsal.sh): the steps with their times and exit codes, then the load's
requests per window between two step ends (ok and failed per kind, error codes), and per phase the new-VM-boot failure
window (first to last failed boot, and the time from the commit step's end to the binding step's end).
  python3 -I summarize.py out/steps.tsv out/load.jsonl"""
import collections, json, sys

steps = []
for line in open(sys.argv[1]):
    name, t0, t1, rc = line.rstrip("\n").split("\t")
    steps.append((name, float(t0), float(t1), int(rc)))
reqs = [json.loads(l) for l in open(sys.argv[2]) if l.strip().startswith("{")]
if not steps:
    sys.exit("no steps")
base = steps[0][1]

print("steps (s from the first step's start):")
for name, t0, t1, rc in steps:
    print(f"  {name:28s} {t0 - base:8.1f} {t1 - base:8.1f}  {t1 - t0:5.1f}s  exit {rc}")

def window_rows(lo, hi):
    rows = [r for r in reqs if lo <= r["t"] < hi]
    out = collections.defaultdict(lambda: [0, 0])
    errs = collections.Counter()
    for r in rows:
        out[r["kind"]][0 if r["ok"] else 1] += 1
        if not r["ok"]:
            errs[f'{r["kind"]}:{r.get("err")}'] += 1
    return out, errs

print("\nrequests per window (ok/failed):")
edges = [("start", reqs[0]["t"] if reqs else base)] + [(s[0], s[2]) for s in steps if not s[0].startswith("dry-")] + [("end", float("inf"))]
for (a, lo), (b, hi) in zip(edges, edges[1:]):
    out, errs = window_rows(lo, hi)
    if not out:
        continue
    cells = "  ".join(f"{k} {v[0]}/{v[1]}" for k, v in sorted(out.items()))
    print(f"  after {a:24s} {cells}" + (f"   errors {dict(errs)}" if errs else ""))

print("\nnew-VM boots per phase:")
named = {s[0]: s for s in steps}
for phase, commit, bind in (("A (bindings via main)", "A-f3", "A-f4"), ("R (reverse)", "R-r3", "R-r4"), ("B (today's f2)", "B-f3", "B-f4")):
    if commit not in named or bind not in named:
        continue
    c_end, b_end = named[commit][2], named[bind][2]
    lo, hi = named[commit][1] - 30, b_end + 45
    boots = [r for r in reqs if r["kind"] == "boot" and lo <= r["t"] < hi]
    failed = [r for r in boots if not r["ok"]]
    span = f"{failed[0]['t'] - c_end:+.1f}s .. {failed[-1]['t'] - c_end:+.1f}s from the commit's end" if failed else "none"
    codes = collections.Counter(r.get("err") for r in failed)
    print(f"  {phase:22s} commit->bind {b_end - c_end:5.1f}s  boots {len(boots)}  failed {len(failed)}  failures {span}  {dict(codes)}")

total = collections.Counter((r["kind"], r["ok"]) for r in reqs)
print("\ntotals:", {f"{k}{'' if ok else ' failed'}": n for (k, ok), n in sorted(total.items())})
reads = sorted(r["ms"] for r in reqs if r["kind"] == "read" and r["ok"])
if reads:
    print(f"reads p50 {reads[len(reads) // 2]:.0f} ms, p95 {reads[int(len(reads) * 0.95)]:.0f} ms")
