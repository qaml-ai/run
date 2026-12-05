/**
 * The pure half of the performance budgets (scripts/perf-budget.ts): parse what Wrangler prints and writes, judge the
 * numbers against the checked-in baselines in perf/, and render the CI job summary. No I/O here, so the rules are
 * tested with fixtures (tests/perf-budget.test.ts). How to read and update the baselines: perf/README.md.
 */

export class PerfBudgetError extends Error {
  override name = "PerfBudgetError";
}

export interface StartupBaseline {
  /** The Worker config the bundle is built and profiled with, relative to v2/. */
  config: string;
  /** `wrangler check startup` runs per tree; the judged number is their median. */
  runs: number;
  /** Median startup CPU (ms) of `config` at `commit`, measured on `measuredOn`. */
  medianMs: number;
  /**
   * Allowed rise over medianMs before the job fails: a loose guard against slow drift (0.25 = 25%). A runner's speed
   * moves the absolute number by more than a change does, so the same-run base decides most cases.
   */
  tolerance: number;
  /** Allowed rise over the base measured in the same run (same runner, interleaved): 0.05 = 5%. */
  baseTolerance: number;
  /** A rise over the same-run base this small (ms) never fails, whatever baseTolerance says: runner noise. */
  baseSlackMs: number;
  /** Fail above this, whatever the baseline or base say. */
  ceilingMs: number;
  measuredOn: string;
  measuredAt: string;
  commit: string;
}

export interface BundleBudget {
  config: string;
  rawKiB: number;
  gzipKiB: number;
  /** Fail above this compressed size, whatever the baseline says. */
  ceilingGzipKiB: number;
}

export interface BundleBaseline {
  tolerance: number;
  measuredAt: string;
  commit: string;
  workers: Record<string, BundleBudget>;
}

export interface BundleSize {
  rawKiB: number;
  gzipKiB: number;
}

function num(o: Record<string, unknown>, key: string, where: string): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new PerfBudgetError(`${where}: "${key}" must be a non-negative number`);
  return v;
}

function str(o: Record<string, unknown>, key: string, where: string): string {
  const v = o[key];
  if (typeof v !== "string" || !v) throw new PerfBudgetError(`${where}: "${key}" must be a non-empty string`);
  return v;
}

function obj(v: unknown, where: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new PerfBudgetError(`${where}: expected an object`);
  return v as Record<string, unknown>;
}

function tolerance(o: Record<string, unknown>, where: string, key = "tolerance"): number {
  const t = num(o, key, where);
  if (t <= 0 || t >= 1) throw new PerfBudgetError(`${where}: "${key}" must be between 0 and 1 (0.1 = 10%)`);
  return t;
}

/** Every field is required: a missing one is an error, never a default. */
export function parseStartupBaseline(json: unknown, where = "perf/startup-baseline.json"): StartupBaseline {
  const o = obj(json, where);
  const runs = num(o, "runs", where);
  if (!Number.isInteger(runs) || runs < 1 || runs % 2 === 0) throw new PerfBudgetError(`${where}: "runs" must be an odd positive integer`);
  return {
    config: str(o, "config", where),
    runs,
    medianMs: num(o, "medianMs", where),
    tolerance: tolerance(o, where),
    baseTolerance: tolerance(o, where, "baseTolerance"),
    baseSlackMs: num(o, "baseSlackMs", where),
    ceilingMs: num(o, "ceilingMs", where),
    measuredOn: str(o, "measuredOn", where),
    measuredAt: str(o, "measuredAt", where),
    commit: str(o, "commit", where),
  };
}

export function parseBundleBaseline(json: unknown, where = "perf/bundle-baseline.json"): BundleBaseline {
  const o = obj(json, where);
  const workersIn = obj(o.workers, `${where} workers`);
  const workers: Record<string, BundleBudget> = {};
  for (const [name, raw] of Object.entries(workersIn)) {
    const w = obj(raw, `${where} workers.${name}`);
    const at = `${where} workers.${name}`;
    workers[name] = { config: str(w, "config", at), rawKiB: num(w, "rawKiB", at), gzipKiB: num(w, "gzipKiB", at), ceilingGzipKiB: num(w, "ceilingGzipKiB", at) };
  }
  if (!Object.keys(workers).length) throw new PerfBudgetError(`${where}: no workers`);
  return { tolerance: tolerance(o, where), measuredAt: str(o, "measuredAt", where), commit: str(o, "commit", where), workers };
}

/** The sizes from Wrangler's `Total Upload: 5474.87 KiB / gzip: 1463.31 KiB` line. A log without one is an error. */
export function parseTotalUpload(log: string): BundleSize {
  const matches = [...log.replace(/\x1b\[[0-9;]*m/g, "").matchAll(/Total Upload:\s*([\d.]+)\s*KiB\s*\/\s*gzip:\s*([\d.]+)\s*KiB/g)];
  if (matches.length !== 1) throw new PerfBudgetError(`expected one "Total Upload: … KiB / gzip: … KiB" line in the Wrangler output, found ${matches.length}`);
  const [, raw, gzip] = matches[0]!;
  return { rawKiB: Number(raw), gzipKiB: Number(gzip) };
}

/** Startup CPU of one `wrangler check startup` run: the profile's span, in ms (its times are microseconds). */
export function profileStartupMs(profile: unknown): number {
  const p = obj(profile, "cpuprofile");
  const start = p.startTime, end = p.endTime;
  if (typeof start !== "number" || typeof end !== "number" || !(end > start)) throw new PerfBudgetError("cpuprofile: startTime and endTime must be numbers with endTime > startTime");
  if (!Array.isArray(p.samples) || p.samples.length === 0) throw new PerfBudgetError("cpuprofile: no samples");
  return Math.round((end - start) / 100) / 10;
}

export function median(xs: readonly number[]): number {
  if (!xs.length) throw new PerfBudgetError("median of no values");
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export type Verdict = "pass" | "fail";

export interface StartupJudgement {
  verdict: Verdict;
  headMs: number;
  baseMs: number | null;
  limitMs: number;
  failures: string[];
  notes: string[];
}

const pct = (a: number, b: number) => `${a >= b ? "+" : ""}${(((a - b) / b) * 100).toFixed(1)}%`;

/**
 * The startup rules (perf/README.md):
 * - above ceilingMs fails;
 * - above the base measured in the same run (same runner, interleaved) by more than `baseTolerance`, or `baseSlackMs`
 *   when that is more, fails: the main gate, since both trees ran on the same machine;
 * - above the baseline by more than `tolerance` (a loose drift guard, 25%) fails, unless the same-run base is above it
 *   too: then the runner is slower or main has drifted, and the base decides.
 */
export function judgeStartup(baseline: StartupBaseline, head: readonly number[], base: readonly number[] | null): StartupJudgement {
  const headMs = median(head);
  const baseMs = base ? median(base) : null;
  const limitMs = Math.round(baseline.medianMs * (1 + baseline.tolerance) * 10) / 10;
  const failures: string[] = [];
  const notes: string[] = [];
  if (headMs > baseline.ceilingMs) failures.push(`startup ${headMs} ms is above the ceiling of ${baseline.ceilingMs} ms`);
  if (headMs > limitMs) {
    if (baseMs !== null && baseMs > limitMs) {
      notes.push(`the base also measured above the baseline limit (${baseMs} ms > ${limitMs} ms): this runner is slower or main has drifted, so the head is judged against the base`);
    } else {
      failures.push(`startup ${headMs} ms is ${pct(headMs, baseline.medianMs)} over the baseline ${baseline.medianMs} ms (limit ${limitMs} ms)`);
    }
  }
  if (baseMs !== null) {
    const vsBase = Math.round((baseMs + Math.max(baseline.baseSlackMs, baseMs * baseline.baseTolerance)) * 10) / 10;
    if (headMs > vsBase) failures.push(`startup ${headMs} ms is ${pct(headMs, baseMs)} over the base measured in this run, ${baseMs} ms (limit ${vsBase} ms: +${Math.round(baseline.baseTolerance * 100)}% or ${baseline.baseSlackMs} ms, whichever is more)`);
  } else {
    notes.push("no base was measured in this run: judged against the baseline and ceiling only");
  }
  return { verdict: failures.length ? "fail" : "pass", headMs, baseMs, limitMs, failures, notes };
}

export interface BundleRow {
  worker: string;
  measured: BundleSize;
  budget: BundleBudget;
  rawLimitKiB: number;
  gzipLimitKiB: number;
  failures: string[];
}

export interface BundleJudgement {
  verdict: Verdict;
  rows: BundleRow[];
}

/** Bundle sizes are deterministic, so they are judged against the baseline alone: raw and gzip within tolerance, gzip under the ceiling. */
export function judgeBundles(baseline: BundleBaseline, measured: Record<string, BundleSize>): BundleJudgement {
  const rows: BundleRow[] = [];
  for (const [worker, budget] of Object.entries(baseline.workers)) {
    const m = measured[worker];
    if (!m) throw new PerfBudgetError(`no measurement for Worker "${worker}"`);
    const rawLimitKiB = Math.round(budget.rawKiB * (1 + baseline.tolerance) * 100) / 100;
    const gzipLimitKiB = Math.round(budget.gzipKiB * (1 + baseline.tolerance) * 100) / 100;
    const failures: string[] = [];
    if (m.gzipKiB > budget.ceilingGzipKiB) failures.push(`${worker}: gzip ${m.gzipKiB} KiB is above the ceiling of ${budget.ceilingGzipKiB} KiB`);
    if (m.gzipKiB > gzipLimitKiB) failures.push(`${worker}: gzip ${m.gzipKiB} KiB is ${pct(m.gzipKiB, budget.gzipKiB)} over the baseline ${budget.gzipKiB} KiB (limit ${gzipLimitKiB} KiB)`);
    if (m.rawKiB > rawLimitKiB) failures.push(`${worker}: ${m.rawKiB} KiB is ${pct(m.rawKiB, budget.rawKiB)} over the baseline ${budget.rawKiB} KiB (limit ${rawLimitKiB} KiB)`);
    rows.push({ worker, measured: m, budget, rawLimitKiB, gzipLimitKiB, failures });
  }
  const extra = Object.keys(measured).filter((w) => !baseline.workers[w]);
  if (extra.length) throw new PerfBudgetError(`measured Workers with no budget: ${extra.join(", ")}`);
  return { verdict: rows.some((r) => r.failures.length) ? "fail" : "pass", rows };
}

const mark = (v: Verdict) => (v === "pass" ? "pass" : "**FAIL**");

export function renderStartupSummary(baseline: StartupBaseline, j: StartupJudgement, head: readonly number[], base: readonly number[] | null): string {
  const lines = [
    `### Worker cold start: ${mark(j.verdict)}`,
    "",
    `\`wrangler check startup\` on the prebuilt \`${baseline.config}\` bundle, median of ${head.length}${base ? ", head and base interleaved on this runner" : ""}.`,
    "",
    "| tree | median | runs (ms) |",
    "| --- | ---: | --- |",
    `| head | ${j.headMs} ms | ${head.join(" ")} |`,
  ];
  if (base && j.baseMs !== null) lines.push(`| base | ${j.baseMs} ms (head ${pct(j.headMs, j.baseMs)}) | ${base.join(" ")} |`);
  lines.push(
    `| baseline | ${baseline.medianMs} ms (head ${pct(j.headMs, baseline.medianMs)}) | ${baseline.measuredOn}, ${baseline.measuredAt}, ${baseline.commit} |`,
    "",
    `Limits: the same-run base +${Math.round(baseline.baseTolerance * 100)}% or ${baseline.baseSlackMs} ms (whichever is more); baseline +${Math.round(baseline.tolerance * 100)}% = ${j.limitMs} ms (drift); ceiling ${baseline.ceilingMs} ms.`,
  );
  for (const f of j.failures) lines.push(`- FAIL: ${f}`);
  for (const n of j.notes) lines.push(`- note: ${n}`);
  return lines.join("\n") + "\n";
}

export function renderBundleSummary(baseline: BundleBaseline, j: BundleJudgement): string {
  const lines = [
    `### Worker bundle sizes: ${mark(j.verdict)}`,
    "",
    `Wrangler's \`Total Upload\` from \`wrangler deploy --dry-run\`. Limits: baseline +${Math.round(baseline.tolerance * 100)}% and the gzip ceiling. Baseline ${baseline.measuredAt}, ${baseline.commit}.`,
    "",
    "| Worker | KiB | gzip KiB | vs baseline (gzip) | gzip limit | ceiling | |",
    "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const r of j.rows) {
    lines.push(`| ${r.worker} | ${r.measured.rawKiB} | ${r.measured.gzipKiB} | ${pct(r.measured.gzipKiB, r.budget.gzipKiB)} | ${r.gzipLimitKiB} | ${r.budget.ceilingGzipKiB} | ${r.failures.length ? "**FAIL**" : "pass"} |`);
  }
  for (const r of j.rows) for (const f of r.failures) lines.push(`- FAIL: ${f}`);
  return lines.join("\n") + "\n";
}

/** The baselines with the measured numbers written in; tolerances and ceilings are kept as they are. */
export function updatedStartupBaseline(b: StartupBaseline, medianMs: number, measuredOn: string, measuredAt: string, commit: string): StartupBaseline {
  return { ...b, medianMs, measuredOn, measuredAt, commit };
}

export function updatedBundleBaseline(b: BundleBaseline, measured: Record<string, BundleSize>, measuredAt: string, commit: string): BundleBaseline {
  const workers: Record<string, BundleBudget> = {};
  for (const [w, budget] of Object.entries(b.workers)) {
    const m = measured[w];
    if (!m) throw new PerfBudgetError(`no measurement for Worker "${w}"`);
    workers[w] = { ...budget, rawKiB: m.rawKiB, gzipKiB: m.gzipKiB };
  }
  return { ...b, measuredAt, commit, workers };
}
