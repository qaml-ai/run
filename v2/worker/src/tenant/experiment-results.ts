/** Wilson score interval at 95%. No observations means no rate. */
function wilson(hits: number, n: number) {
  if (!n) return { rate: null, low: null, high: null };
  const z = 1.96;
  const rate = hits / n;
  const center = hits + z * z / 2;
  const margin = z * Math.sqrt(hits * (1 - rate) + z * z / 4);
  const scale = n + z * z;
  return { rate, low: hits ? (center - margin) / scale : 0, high: hits === n ? 1 : (center + margin) / scale };
}

const terminal = `FROM runs_index WHERE experiment_id = ? AND experiment_arm = ?
  AND status IN ('completed', 'failed', 'cancelled')`;

// MONEY: independent receipts never enter runs_index.cost_usd (pi/engine-billing.ts).
// Range scans on the unique ref_id index keep the lookup per run. ';' immediately follows ':'.
function receipts(kind: "cost" | "search" | "browser") {
  const prefix = `'${kind}:' || agent_id || ':' || run_id`;
  return `(SELECT total(-amount_usd) FILTER (WHERE kind = 'usage') FROM credit_ledger
           WHERE ref_id >= ${prefix} || ':' AND ref_id < ${prefix} || ';')`;
}

// BYOK usage includes provider estimates. Count only recorded camelRun charges, including covered usage.
// Platform model runs include the tools but settle delayed OpenRouter receipts separately.
const billed = `CASE WHEN billing_mode = 'byok' THEN
    (SELECT total(-amount_usd) FROM credit_ledger WHERE ref_id = 'run:' || run_id AND kind = 'usage')
  + (SELECT total(amount_usd) FROM starter_credit_refs WHERE ref_id = 'run:' || run_id AND kind = 'usage')
  + (SELECT total(amount_usd) FROM infra_credit_refs WHERE ref_id = 'run:' || run_id AND kind = 'usage')
  + ${receipts("search")} + ${receipts("browser")}
  ELSE cost_usd + ${receipts("cost")} END`;

export function experimentResults(sql: SqlStorage, id: string) {
  function arm(name: string) {
    const { timed, ...counts } = sql.exec<{
      runs: number; completed: number; failed: number; goalHits: number; costUsd: number; timed: number;
    }>(`SELECT count(*) AS runs, count(*) FILTER (WHERE status = 'completed') AS completed,
       count(*) FILTER (WHERE status = 'failed') AS failed, count(*) FILTER (WHERE goal_hits_json != '[]') AS goalHits,
       total(${billed}) AS costUsd, count(duration_ms) AS timed ${terminal}`, id, name).one();
    // Nearest rank on the experiment index. Don't bring the whole distribution into the isolate.
    const latency = (p: number) => timed ? sql.exec<{ duration_ms: number }>(
      `SELECT duration_ms ${terminal} AND duration_ms IS NOT NULL ORDER BY duration_ms LIMIT 1 OFFSET ?`,
      id, name, Math.ceil(timed * p) - 1).one().duration_ms : null;
    return { ...counts, p50Ms: latency(0.5), p90Ms: latency(0.9),
      completionRate: wilson(counts.completed, counts.runs), failureRate: wilson(counts.failed, counts.runs),
      goalRate: wilson(counts.goalHits, counts.runs) };
  }
  const control = arm("control"), candidate = arm("candidate");
  const a = control.completionRate, b = candidate.completionRate;
  // Repeated runs from the same actor need not be independent. Never declare a winner.
  const separate = a.low !== null && b.low !== null && (a.low > b.high || b.low > a.high);
  return { control, candidate, significance: separate ? "Completion intervals do not overlap" : "Not significant yet" };
}
