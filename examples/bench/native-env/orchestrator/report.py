#!/usr/bin/env python3
"""Builds FR/results.csv and FR/chart.png from FR/jobs/<stage>/*.agent.json and prints a markdown summary.

  uv run --with matplotlib python3 scripts/report.py [--root FR]     (the repo copy has no default FR: pass --root)
"""
from __future__ import annotations

import argparse
import csv
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from fullrun import BUCKETS, FR, STAGES, TASKS, bucket, job_cost  # noqa: E402

COLS = ["stage", "model", "effort", "task", "bucket", "outcome", "reward", "failure_class", "infra_reason", "wall_timeout", "run_status", "cost_usd",
        "input_tokens", "cached_tokens", "output_tokens", "turns", "tool_calls", "run_s", "total_s", "verifier_status",
        "tests_passed", "tests_total", "job_path"]
MODEL_LIMIT = re.compile(r"spend_limit|spend limit|turn_limit|max ?steps|maxSteps", re.I)


def tests_from(tail: str, reward: dict) -> tuple[int | None, int | None]:
    """pytest summary ("3 passed, 1 failed") or "k/n criteria|checks|tests" in the verifier tail or reward details."""
    text = (tail or "") + "\n" + json.dumps(reward or {})
    p = re.findall(r"(\d+) passed", text)
    f = re.findall(r"(\d+) failed", text)
    e = re.findall(r"(\d+) errors?\b", text)
    if p or f:
        passed, failed, err = int(p[-1]) if p else 0, int(f[-1]) if f else 0, int(e[-1]) if e else 0
        return passed, passed + failed + err
    m = re.findall(r"(\d+)\s*/\s*(\d+)\s*(?:criteria|checks|tests|passed)", text, re.I)
    if m:
        return int(m[-1][0]), int(m[-1][1])
    return None, None


def classify(j: dict | None, state_rec: dict | None) -> tuple[str, str, str]:
    """(outcome, failure_class, infra_reason)"""
    if j is None:
        o = (state_rec or {}).get("outcome") or (state_rec or {}).get("status") or "not_started"
        return o, ("infra" if o in ("no_result", "exception_pre_run") else ""), (o if o in ("no_result", "exception_pre_run") else "")
    o = j.get("outcome", "?")
    run = j.get("run") or {}
    reward = ((j.get("verifier") or {}).get("reward") or {}).get("reward")
    if o == "pass":
        return o, "pass", ""
    if o in ("env_failed", "bootstrap_failed"):
        err = (j.get("env") or {}).get("error") or next((s.get("out", "")[-200:] for s in j.get("bootstrap") or [] if s.get("exit")), "")
        return o, "infra", f"{o}: {str(err)[:200]}"
    if o in ("error", "interrupted"):
        return o, "infra", f"{o}: {str(j.get('error'))[:200]}"
    if j.get("wall_timeout") or o == "wall_timeout":
        # agent timeout is graded like Harbor: a model failure, unless the verifier gave no reward
        if reward is None:
            v = j.get("verifier") or {}
            return o, "infra", f"wall_timeout/no_reward: status={v.get('status')} {str(v.get('error') or '')[:150]}"
        o = "pass" if reward == 1.0 else "fail"   # older JSONs wrote outcome "wall_timeout"
        return o, "pass" if reward == 1.0 else "model_fail", "" if reward == 1.0 else "agent_timeout"
    status, err = run.get("status"), json.dumps(run.get("error") or "") + str(run.get("code") or "")
    if status == "failed" and not MODEL_LIMIT.search(err):
        return o, "infra", f"run_failed: {err[:200]}"
    if status == "cancelled":
        return o, "infra", "run_cancelled"
    if reward is None:
        v = j.get("verifier") or {}
        return o, "infra", f"verify_error/no_reward: status={v.get('status')} {str(v.get('error') or '')[:150]}"
    return o, "model_fail", ""


def build(root: Path) -> list[dict]:
    state = json.loads((root / "state.json").read_text())["jobs"] if (root / "state.json").exists() else {}
    rows = []
    for stage, (model, effort, _cap) in STAGES.items():
        sdir = root / "jobs" / stage
        if not sdir.exists() and not any(k.startswith(stage + "/") for k in state):
            continue
        seen = {k.split("/", 1)[1] for k in state if k.startswith(stage + "/")}
        if sdir.exists():   # <task>.agent.json, not <task>.agent.attemptN.json
            seen |= {p.name[: -len(".agent.json")] for p in sdir.glob("*.agent.json")}
        for task in list(TASKS) + sorted(seen - set(TASKS)):   # the 23 always (not_started rows), plus any other task run
            jp = sdir / f"{task}.agent.json"
            j = json.loads(jp.read_text()) if jp.exists() else None
            outcome, fclass, reason = classify(j, state.get(f"{stage}/{task}"))
            rec = state.get(f"{stage}/{task}") or {}
            r = {"stage": stage, "model": rec.get("model", model), "effort": rec.get("effort", effort), "task": task, "bucket": bucket(task), "outcome": outcome,
                 "failure_class": fclass, "infra_reason": reason,
                 "wall_timeout": bool(j and j.get("wall_timeout")), "job_path": str(jp) if j else ""}
            if j:
                run = j.get("run") or {}
                u = run.get("usage") or {}
                v = j.get("verifier") or {}
                ev = run.get("eventCounts") or {}
                tc = run.get("toolCalls")
                passed, total = tests_from(v.get("tail", ""), v.get("reward"))
                r.update(reward=(v.get("reward") or {}).get("reward"), run_status=run.get("status"), cost_usd=round(job_cost(j), 6),
                         input_tokens=u.get("inputTokens"), cached_tokens=u.get("cacheReadTokens"), output_tokens=u.get("outputTokens"),
                         turns=run.get("turns") or ev.get("turn_opened"), tool_calls=tc if isinstance(tc, int) else ev.get("tool_call_start"),
                         run_s=run.get("s"), total_s=(j.get("timing_s") or {}).get("total"), verifier_status=v.get("status"),
                         tests_passed=passed, tests_total=total)
            rows.append(r)
    return rows


def summarize(rows: list[dict]) -> dict:
    out = {}
    for r in rows:
        s = out.setdefault(r["stage"], {"model": r["model"], **{b: [0, 0] for b in BUCKETS}, "cost": 0.0, "n_cost": 0, "model_fail": 0, "infra": 0})
        if r["failure_class"]:   # finished
            s[r["bucket"]][1] += 1
            s[r["bucket"]][0] += r["failure_class"] == "pass"
            s[r["failure_class"]] = s.get(r["failure_class"], 0) + (r["failure_class"] != "pass")
        if r.get("cost_usd") is not None and r.get("job_path"):
            s["cost"] += r["cost_usd"]
            s["n_cost"] += 1
    return out


def chart(summary: dict, path: Path) -> None:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    ink, ink2, surface, grid = "#0b0b0b", "#52514e", "#fcfcfb", "#e6e5e0"
    c_par, c_root, c_other = "#2a78d6", "#eb6834", "#7a5bc4"   # categorical slots 1, 2 (validated: light surface, CVD dE 24.7), 3
    stages = list(summary)
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(12, 4.8), facecolor=surface)
    for ax in (ax1, ax2):
        ax.set_facecolor(surface)
        for sp in ("top", "right", "left"):
            ax.spines[sp].set_visible(False)
        ax.spines["bottom"].set_color(grid)
        ax.tick_params(colors=ink2, length=0)
        ax.yaxis.grid(True, color=grid, linewidth=0.8)
        ax.set_axisbelow(True)
    labels = [f"{s}\n{summary[s]['model']}" for s in stages]
    groups = [(b, c) for b, c in (("parity16", c_par), ("root7", c_root), ("other", c_other)) if b != "other" or any(summary[s]["other"][1] for s in stages)]
    w = 0.72 / len(groups)
    for i, s in enumerate(stages):
        for gi, (b, col) in enumerate(groups):
            off = (gi - (len(groups) - 1) / 2) * (w + 0.02)
            n, N = summary[s][b]
            rate = 100 * n / N if N else 0
            ax1.bar(i + off, rate, w, color=col, edgecolor=surface, linewidth=2, label=b if i == 0 else None)
            ax1.text(i + off, rate + 1.5, f"{n}/{N}", ha="center", va="bottom", color=ink, fontsize=10)
    ax1.set_xticks(range(len(stages)), labels, color=ink2, fontsize=9)
    ax1.set_ylim(0, 122)
    ax1.set_yticks(range(0, 101, 20)); ax1.set_ylabel("pass rate (%)", color=ink2)
    ax1.set_title("Pass rate per model (one trial per task)", color=ink, loc="left", fontsize=12)
    ax1.legend(frameon=False, labelcolor=ink2, loc="upper left", ncol=2)
    means = [summary[s]["cost"] / summary[s]["n_cost"] if summary[s]["n_cost"] else 0 for s in stages]
    ax2.bar(range(len(stages)), means, 0.5, color=c_par, edgecolor=surface, linewidth=2)
    for i, s in enumerate(stages):
        ax2.text(i, means[i], f"${means[i]:.2f}/task\n(total ${summary[s]['cost']:.2f}, n={summary[s]['n_cost']})",
                 ha="center", va="bottom", color=ink, fontsize=9)
    ax2.set_xticks(range(len(stages)), labels, color=ink2, fontsize=9)
    ax2.set_ylim(0, max(means + [0.01]) * 1.35)
    ax2.set_ylabel("mean cost per task (USD)", color=ink2)
    ax2.set_title("Mean model cost per task", color=ink, loc="left", fontsize=12)
    fig.suptitle("Terminal-Bench 4.1 on camelRun native bridge", color=ink, x=0.01, ha="left", fontsize=13)
    fig.tight_layout()
    fig.savefig(path, dpi=150, facecolor=surface)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", type=Path, default=FR, required=FR is None)
    ap.add_argument("--no-chart", action="store_true")
    a = ap.parse_args()
    rows = build(a.root)
    with open(a.root / "results.csv", "w", newline="") as f:
        w = csv.DictWriter(f, COLS)
        w.writeheader()
        for r in rows:
            w.writerow({k: r.get(k) for k in COLS})
    summ = summarize(rows)
    print("| stage | model | parity16 pass | root7 pass | other pass | model_fail | infra | spent | mean $/task |")
    print("|---|---|---|---|---|---|---|---|---|")
    for s, v in summ.items():
        mean = v["cost"] / v["n_cost"] if v["n_cost"] else 0
        print(f"| {s} | {v['model']} | {v['parity16'][0]}/{v['parity16'][1]} | {v['root7'][0]}/{v['root7'][1]} | {v['other'][0]}/{v['other'][1]} | {v['model_fail']} | {v['infra']} | ${v['cost']:.2f} | ${mean:.2f} |")
    infra = [r for r in rows if r["failure_class"] == "infra"]
    if infra:
        print("\nInfra failures:")
        for r in infra:
            print(f"- {r['stage']}/{r['task']}: {r['infra_reason']}")
    print(f"\n{a.root / 'results.csv'} ({len(rows)} rows)")
    if not a.no_chart and summ:
        chart(summ, a.root / "chart.png")
        print(a.root / "chart.png")
    return 0


if __name__ == "__main__":
    sys.exit(main())
