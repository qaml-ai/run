// MEASURED metrics: everything here comes from RunRecord.usage and the runner's own clock. Nothing is priced here.
//
// Cost: `usage.costUsd` is the run's whole cost (tokens + agent time + VM time + searches/browser). `usage.vmUsd` is
// INCLUDED in it (v2/worker/src/types.ts RunUsage, pi/engine-billing.ts adds each command's VM cost to both), so the
// total is the sum of costUsd alone; vmUsd is reported as a part of it, never added on top.

import { BUCKETS } from "./grade.mjs";

/** Nearest-rank percentile of finite numbers; null when there are none. */
export function percentile(values, p) {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!xs.length) return null;
  const rank = Math.ceil((p / 100) * xs.length);
  return xs[Math.min(xs.length - 1, Math.max(0, rank - 1))];
}

export const round8 = (x) => Number(Number(x).toFixed(8));

function dist(values) {
  const xs = values.filter((v) => Number.isFinite(v));
  return { n: xs.length, p50: percentile(xs, 50), p95: percentile(xs, 95), max: xs.length ? Math.max(...xs) : null };
}

/**
 * Agents running over time from the runner's clock: running(t) = submitted <= t < done. One point per `stepMs`
 * (adaptive when not given).
 * Also counts launched and finished so far.
 */
export function rampCurve(records, stepMs) {
  const started = records.filter((r) => Number.isFinite(r.submitAt));
  if (!started.length) return [];
  const t0 = Math.min(...started.map((r) => r.submitAt));
  const tEnd = Math.max(...started.map((r) => r.doneAt ?? r.submitAt));
  // About 200 points whatever the run's length: 100 ms steps for a short run, at most 5 s for a long one.
  stepMs ??= Math.min(5000, Math.max(100, Math.round((tEnd - t0) / 200)));
  const out = [];
  for (let t = t0; t <= tEnd + stepMs; t += stepMs) {
    let running = 0;
    let launched = 0;
    let done = 0;
    for (const r of started) {
      if (r.submitAt <= t) launched++;
      if (Number.isFinite(r.doneAt) && r.doneAt <= t) done++;
      else if (r.submitAt <= t) running++;
    }
    out.push({ tSec: round8((t - t0) / 1000), running, launched, done });
  }
  return out;
}

/** Summary of a swarm run. `records` are per-agent results (see swarm.mjs `newRecord`). */
export function summarize(records, { requestedN, model, instanceType, usageCrossCheck = null, stopReason = null, httpRetries = 0 } = {}) {
  const ended = records.filter((r) => r.bucket);
  const withUsage = ended.filter((r) => r.usage);
  const sum = (f) => withUsage.reduce((a, r) => a + (Number(f(r.usage)) || 0), 0);
  const totalCostUsd = round8(sum((u) => u.costUsd));
  const vmUsd = round8(sum((u) => u.vmUsd));
  const tokens = {
    input: sum((u) => u.inputTokens),
    cacheRead: sum((u) => u.cacheReadTokens),
    cacheWrite: sum((u) => u.cacheWriteTokens),
    output: sum((u) => u.outputTokens),
  };
  tokens.uncachedInput = Math.max(0, tokens.input - tokens.cacheRead - tokens.cacheWrite);
  const buckets = Object.fromEntries(BUCKETS.map((b) => [b, 0]));
  for (const r of ended) buckets[r.bucket] = (buckets[r.bucket] ?? 0) + 1;
  const vmBootSource = {};
  for (const r of withUsage) if (r.usage.vmBootSource) vmBootSource[r.usage.vmBootSource] = (vmBootSource[r.usage.vmBootSource] ?? 0) + 1;
  const submits = records.map((r) => r.submitAt).filter(Number.isFinite);
  const dones = ended.map((r) => r.doneAt).filter(Number.isFinite);
  const wallMs = submits.length && dones.length ? Math.max(...dones) - Math.min(...submits) : null;
  const runMs = ended.map((r) => (Number.isFinite(r.doneAt) && Number.isFinite(r.submitAt) ? r.doneAt - r.submitAt : NaN));
  const agentMs = withUsage.map((r) => r.usage.agentMs);
  const n = ended.length;
  const per = (x) => (withUsage.length ? x / withUsage.length : null);
  return {
    label: "MEASURED",
    model,
    instanceType,
    requestedN,
    launched: records.filter((r) => Number.isFinite(r.submitAt)).length,
    finished: n,
    success: buckets.success,
    successRate: n ? buckets.success / n : null,
    buckets,
    stopReason,
    httpRetries,
    cost: {
      totalUsd: totalCostUsd,
      vmUsdIncluded: vmUsd,
      perAgentUsd: withUsage.length ? round8(totalCostUsd / withUsage.length) : null,
      perAgent: withUsage.map((r) => round8(r.usage.costUsd ?? 0)),
      agentsWithUsage: withUsage.length,
    },
    tokens: {
      ...tokens,
      perAgent: {
        input: per(tokens.input),
        uncachedInput: per(tokens.uncachedInput),
        cacheRead: per(tokens.cacheRead),
        cacheWrite: per(tokens.cacheWrite),
        output: per(tokens.output),
      },
    },
    firstToolMs: dist(withUsage.map((r) => r.usage.firstToolMs)),
    firstTokenMs: dist(withUsage.map((r) => r.usage.firstTokenMs)),
    vmBootMs: dist(withUsage.map((r) => r.usage.vmBootMs)),
    vmBootSource,
    agentMs: { ...dist(agentMs), sum: agentMs.filter(Number.isFinite).reduce((a, b) => a + b, 0) },
    runMs: dist(runMs),
    wallMs,
    ramp: rampCurve(records),
    usageCrossCheck,
  };
}

/**
 * Cross-check the measured total against the ledger (`GET /v2/usage?by=agent`): sums `cost` of our agent ids. The
 * ledger settles asynchronously, so a small delta right after the run is expected; it is printed, never hidden.
 */
export function crossCheckUsage(usageBody, agentIds, measuredUsd) {
  const ids = new Set(agentIds);
  const rows = Array.isArray(usageBody?.agents) ? usageBody.agents : null;
  if (!rows) return { available: false, reason: "response had no `agents` array" };
  const mine = rows.filter((a) => ids.has(a.agentId));
  const ledgerUsd = round8(mine.reduce((acc, a) => acc + (Number(a.cost) || 0), 0));
  return {
    available: true,
    agentsFound: mine.length,
    agentsExpected: ids.size,
    ledgerUsd,
    measuredUsd,
    deltaUsd: round8(ledgerUsd - measuredUsd),
    note: mine.length < ids.size ? "some agents were not in the top `limit` rows (or not settled yet)" : null,
  };
}
