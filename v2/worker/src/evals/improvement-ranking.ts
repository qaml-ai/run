import type { CaseResult, EvalCase, EvalRunView } from "./types.ts";

// Exact two-sided sign test. Trials of the same case and cases from the same
// conversation get one vote together. Adjust for comparing several candidates.
function verdict(deltas: number[], lift: number, candidates: number) {
  const alpha = 0.05 / candidates;
  if (deltas.every(d => d === 0)) return 2 ** (1 - deltas.length) <= alpha ? "tie" : "inconclusive";
  const wins = deltas.filter(d => d > 0).length;
  const losses = deltas.filter(d => d < 0).length;
  const n = wins + losses;
  let term = 2 ** (1 - n);
  let p = term;
  for (let i = 1; i <= Math.min(wins, losses); i++) {
    term *= (n - i + 1) / i;
    p += term;
  }
  if (p > alpha || lift * (wins - losses) <= 0) return "inconclusive";
  return lift > 0 ? "improved" : "regressed";
}

export function rankImprovements(run: Pick<EvalRunView, "status" | "summary" | "trials">, results: CaseResult[], cases: EvalCase[]) {
  const arms = run.summary.map(summary => {
    const rows = results.filter(r => r.variant === summary.name);
    const passes = new Map<string, number>();
    for (const [id, trials] of Map.groupBy(rows, r => r.caseId)) {
      if (trials.length === run.trials && trials.every(r => r.status === "pass" || r.status === "fail")) {
        passes.set(id, trials.filter(r => r.status === "pass").length);
      }
    }
    return {
      summary, passes,
      diverged: rows.filter(r => r.status === "diverged").length,
      costUsd: rows.some(r => r.metrics.costPending) ? null : summary.costUsd.mean,
    };
  });
  const base = arms[0];
  return arms.map(({ summary, passes, diverged, costUsd }, index) => {
    const { name, passed, planned, runErrors, graderErrors, skipped, latencyMs } = summary;
    const protectedRegressions: string[] = [];
    const deltas = new Map<string, number>();
    for (const c of cases) {
      if (!passes.has(c.id) || !base.passes.has(c.id)) continue;
      const change = passes.get(c.id)! - base.passes.get(c.id)!;
      if (change < 0 && c.tags?.includes("protected")) protectedRegressions.push(c.id);
      const key = c.source ? "agent:" + c.source.agentId : c.id;
      deltas.set(key, (deltas.get(key) ?? 0) + change);
    }
    const complete = planned > 0 && planned === cases.length * run.trials
      && cases.every(c => passes.has(c.id) && base.passes.has(c.id));
    const lift = complete ? (passed - base.summary.passed) / planned : null;
    return {
      name, passed, planned, diverged, errored: runErrors + graderErrors, skipped, protectedRegressions,
      lift, costUsd, latencyMs: latencyMs.p50,
      verdict: !index ? "baseline" : protectedRegressions.length ? "regressed"
        : lift === null || run.status !== "completed" || costUsd === null || base.costUsd === null ? "inconclusive"
        : verdict([...deltas.values()], lift, arms.length - 1),
    } as const;
  }).sort((a, b) =>
    Number(!!a.protectedRegressions.length) - Number(!!b.protectedRegressions.length)
    || (b.lift ?? -Infinity) - (a.lift ?? -Infinity)
    || (a.costUsd ?? Infinity) - (b.costUsd ?? Infinity)
    || (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity));
}
