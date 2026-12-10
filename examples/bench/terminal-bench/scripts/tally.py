"""Markdown table of camelRun trials (reward from Harbor result.json, the rest from summary.json) and total cost.

    python3 scripts/tally.py [jobs-dir]
"""
import json, glob, os, sys
rows=[]; total=0.0
for s in sorted(glob.glob(os.path.join(sys.argv[1] if len(sys.argv) > 1 else "jobs", "*/*/agent/camelrun/summary.json"))):
    trial=os.path.dirname(os.path.dirname(os.path.dirname(s)))
    d=json.load(open(s))
    reward=None
    try:
        r=json.load(open(os.path.join(trial,"result.json")))
        vr=r.get("verifier_result") or {}
        rew=vr.get("rewards") or vr.get("reward")
        reward=rew.get("reward") if isinstance(rew,dict) else rew
        exc=(r.get("exception_info") or {}).get("exception_type")
    except Exception as e:
        exc=f"no result ({e.__class__.__name__})"
    c=d.get("cost_usd") or 0; total+=c
    rows.append([os.path.basename(os.path.dirname(trial)), d["task"].split("__")[0], d["shape"], d.get("transport"), d["model"], reward, exc,
                 d["wall_time_sec"], d["model_turns"], d["tool_calls"], d.get("tool_errors"), d.get("tool_timeouts"), d.get("input_tokens"), d.get("cached_tokens"), d.get("output_tokens"),
                 round(c,4), d.get("run_status"), (d.get("run_error") or {}).get("code") if isinstance(d.get("run_error"),dict) else d.get("run_error"), d.get("adapter_error")])
hdr="job task shape transport model reward exception wall_s turns tools tool_err tool_to in cached out cost status run_error adapter_error".split()
print("| "+" | ".join(hdr)+" |"); print("|"+"---|"*len(hdr))
for r in rows: print("| "+" | ".join("" if x is None else str(x) for x in r)+" |")
print(f"\nTOTAL cost_usd: {total:.4f}")
