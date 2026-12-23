// Safety stops, on by default. Each check returns a reason string (stop launching) or null.
//   1. infra failures (429 / 5xx / container_start_timeout) above 5% of the last 20 results
//   2. total $ (finished runs plus what running runs have spent so far) above --max-total-usd
//   3. --watch-url (another tenant's or a public health URL) non-2xx, or slower than 3x its pre-launch baseline

import { INFRA_BUCKETS } from "./grade.mjs";
import { percentile } from "./metrics.mjs";

export class SafetyMonitor {
  constructor({ windowSize = 20, maxInfraRate = 0.05, maxTotalUsd = Infinity } = {}) {
    this.windowSize = windowSize;
    this.maxInfraRate = maxInfraRate;
    this.maxTotalUsd = maxTotalUsd;
    this.recent = [];
    this.spentByAgent = new Map();
    this.watchReason = null;
    this.tripped = null;
  }

  /** A finished result's bucket. */
  recordResult(bucket) {
    this.recent.push(bucket);
    if (this.recent.length > this.windowSize) this.recent.shift();
  }

  /** The latest costUsd seen for an agent (running or finished). */
  recordSpend(agentKey, costUsd) {
    if (Number.isFinite(costUsd)) this.spentByAgent.set(agentKey, costUsd);
  }

  totalSpentUsd() {
    let t = 0;
    for (const v of this.spentByAgent.values()) t += v;
    return Number(t.toFixed(8));
  }

  infraFailures() {
    return this.recent.filter((b) => INFRA_BUCKETS.has(b)).length;
  }

  /** Rate over a full window: with fewer than `windowSize` results the denominator is still `windowSize`. */
  check() {
    if (this.tripped) return this.tripped;
    const infra = this.infraFailures();
    if (infra / this.windowSize > this.maxInfraRate) {
      this.tripped = `infra failures (429/5xx/container_start_timeout) ${infra} of the last ${this.windowSize} results > ${(this.maxInfraRate * 100).toFixed(0)}%`;
    } else if (this.totalSpentUsd() > this.maxTotalUsd) {
      this.tripped = `total spend $${this.totalSpentUsd().toFixed(8)} > --max-total-usd $${this.maxTotalUsd}`;
    } else if (this.watchReason) {
      this.tripped = this.watchReason;
    }
    return this.tripped;
  }

  /** Spend trips are a kill switch: running runs are aborted too, not only new launches. */
  isSpendTrip() {
    return typeof this.tripped === "string" && this.tripped.startsWith("total spend");
  }
}

/**
 * Probe a watch URL. Returns { ok, status, ms }. The URL is another tenant's or a public health endpoint, so no
 * credentials are sent.
 */
export async function probe(url, { fetchImpl = globalThis.fetch, timeoutMs = 10_000, now = () => performance.now() } = {}) {
  const t0 = now();
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
    await res.arrayBuffer().catch(() => {});
    return { ok: res.ok, status: res.status, ms: now() - t0 };
  } catch (err) {
    return { ok: false, status: 0, ms: now() - t0, error: String(err?.message ?? err) };
  }
}

/**
 * Watcher: measures a baseline (median of `samples` probes, all must be 2xx) before launch, then probes every
 * `intervalMs` and sets `monitor.watchReason` on a non-2xx or a latency above `factor` x baseline.
 * The baseline has a floor (`minBaselineMs`, default 50 ms) so a 5 ms local baseline does not trip on jitter.
 */
export async function startWatcher(url, monitor, { samples = 5, intervalMs = 5000, factor = 3, minBaselineMs = 50, probeImpl = probe, onProbe = () => {}, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval } = {}) {
  const first = [];
  for (let i = 0; i < samples; i++) {
    const p = await probeImpl(url);
    if (!p.ok) throw new Error(`--watch-url baseline probe failed (status ${p.status}); not launching`);
    first.push(p.ms);
  }
  const baselineMs = Math.max(minBaselineMs, percentile(first, 50));
  const limitMs = baselineMs * factor;
  let busy = false;
  const timer = setIntervalImpl(async () => {
    if (busy) return;
    busy = true;
    try {
      const p = await probeImpl(url);
      onProbe(p);
      if (!p.ok) monitor.watchReason = `--watch-url returned ${p.status || "a network error"}`;
      else if (p.ms > limitMs) monitor.watchReason = `--watch-url latency ${Math.round(p.ms)} ms > 3x baseline (${Math.round(baselineMs)} ms)`;
    } finally {
      busy = false;
    }
  }, intervalMs);
  timer.unref?.();
  return { baselineMs, limitMs, stop: () => clearIntervalImpl(timer) };
}
