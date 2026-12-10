#!/usr/bin/env python3
"""tally_parity.py <bridge-jobs-dir> <docker-jobs-dir>: per-task oracle reward and wall time, bridge vs official Docker
(Harbor)."""
import json
import sys
from datetime import datetime
from pathlib import Path

bridge, docker = Path(sys.argv[1]), Path(sys.argv[2])
rows = {}
for f in sorted(bridge.glob("*.oracle.json")):
    d = json.loads(f.read_text())
    r = (d.get("verifier") or {}).get("reward", {}).get("reward")
    rows.setdefault(d["task"], {})["bridge"] = d["outcome"] if r is None else r
    rows[d["task"]]["bridge_s"] = (d.get("timing_s") or {}).get("total")
for job in sorted(docker.glob("oracle-*")):
    task = job.name.removeprefix("oracle-")
    for res in job.glob("*/result.json"):
        d = json.loads(res.read_text())
        vr = (d.get("verifier_result") or {}).get("rewards") or {}
        rows.setdefault(task, {})["docker"] = vr.get("reward") if vr else ("error" if d.get("exception_info") else None)
        try:
            rows[task]["docker_s"] = round((datetime.fromisoformat(d["finished_at"]) - datetime.fromisoformat(d["started_at"])).total_seconds())
        except (KeyError, TypeError, ValueError):
            pass
print("| task | bridge (camelRun sandbox) | official Docker | bridge s | Docker s |\n|---|---|---|---|---|")
for t, r in sorted(rows.items()):
    print(f"| {t} | {r.get('bridge', '-')} | {r.get('docker', '-')} | {r.get('bridge_s') or '-'} | {r.get('docker_s') or '-'} |")
