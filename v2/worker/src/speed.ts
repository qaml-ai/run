/**
 * Production speed: how long runs wait for a VM, for their first tool call and for the model's first output, read
 * from Analytics Engine (`camelrun_runs_prod`), and the hourly speed alert.
 *
 * Every terminal run event (`run_completed`, `run_failed`, `run_cancelled`) carries, since 2026-12-04
 * (analytics.ts, `SPEED_EVENTS`):
 *   double12 vmBootMs, double13 environmentWaitMs, double14 firstToolMs, double15 firstTokenMs (-1: never reached),
 *   blob15 boot source of the run's first command (image, snapshot, warm, unknown, none), blob16 sandbox size.
 * Rows from AgentDOs still on older code (deploys are deferred up to 24 h) have no blob15 and are left out by
 * `blob15 != ''`, never read as zeros.
 *
 * The canary's fresh-agent check (`canary.ts`, `canary_check` with agentId `canary:first_command`) writes the time
 * from creating an agent to its first command in double12.
 *
 * Both need `CF_ANALYTICS_API_TOKEN` (Account Analytics: Read). Without it the report says so (`available: false`)
 * and the alert does not run; the health report's config check lists the missing token.
 */
import type { AdminSpeed, AdminSpeedGroup, AdminSpeedMetric, AdminSpeedStat, AdminSpeedWindow, AdminSpeedWindowKey } from "../../../shared/ops-types.ts";
import { ANALYTICS_DATASET, DEFAULT_ACCOUNT_ID, sendOpsAlert } from "./canary.ts";
import { apiError } from "./lib/error-codes.ts";
import { fetchChecked, isRetryableFetchError, logEvent, retry, RetryError } from "./lib/reliable.ts";
import type { Env } from "./types.ts";

export const SPEED_SINCE = "2026-12-04";
export const SPEED_ALERT_DEFAULT_P90_MS = 20_000;
export const SPEED_ALERT_DEFAULT_MIN_RUNS = 5;

export const SPEED_WINDOWS: ReadonlyArray<{ key: AdminSpeedWindowKey; interval: string }> = [
  { key: "1h", interval: "'1' HOUR" },
  { key: "24h", interval: "'24' HOUR" },
  { key: "7d", interval: "'7' DAY" },
];

/** Each metric's column and the rows it counts. Only rows with the speed columns (`blob15 != ''`). */
export const SPEED_METRICS = {
  boot: { column: "double12", where: "blob15 IN ('image', 'snapshot', 'warm', 'unknown')" },
  first_tool: { column: "double14", where: "double14 >= 0" },
  first_token: { column: "double15", where: "double15 >= 0" },
} as const;
export type SpeedMetric = keyof typeof SPEED_METRICS;

const RUN_EVENTS = "blob1 IN ('run_completed', 'run_failed', 'run_cancelled') AND blob15 != ''";

/** One metric over one window, overall or by boot source and sandbox size. */
export function speedSql(metric: SpeedMetric, interval: string, grouped: boolean): string {
  const { column, where } = SPEED_METRICS[metric];
  return `SELECT ${grouped ? "blob15 AS boot_source, blob16 AS sandbox_size, " : ""}SUM(_sample_interval) AS runs,
       quantileExactWeighted(0.5)(${column}, _sample_interval) AS p50,
       quantileExactWeighted(0.9)(${column}, _sample_interval) AS p90,
       quantileExactWeighted(0.99)(${column}, _sample_interval) AS p99
FROM ${ANALYTICS_DATASET}
WHERE timestamp >= NOW() - INTERVAL ${interval}
  AND ${RUN_EVENTS}
  AND ${where}${grouped ? "\nGROUP BY boot_source, sandbox_size\nORDER BY runs DESC" : ""}
LIMIT ${grouped ? 100 : 1}`;
}

/** The canary's create-to-first-command checks over one window: percentiles of the completed ones, and failures. */
export function canarySpeedSql(interval: string): string {
  return `SELECT blob5 AS status, SUM(_sample_interval) AS runs,
       quantileExactWeighted(0.5)(double12, _sample_interval) AS p50,
       quantileExactWeighted(0.9)(double12, _sample_interval) AS p90,
       quantileExactWeighted(0.99)(double12, _sample_interval) AS p99
FROM ${ANALYTICS_DATASET}
WHERE timestamp >= NOW() - INTERVAL ${interval}
  AND blob1 = 'canary_check'
  AND blob3 = 'canary:first_command'
GROUP BY status
LIMIT 10`;
}

type Row = Record<string, unknown>;

function ms(v: unknown): number | null {
  const n = Number(v);
  return v !== null && v !== undefined && v !== "" && Number.isFinite(n) ? Math.round(n) : null;
}

export function parseStat(row: Row | undefined): AdminSpeedStat {
  const runs = Math.round(Number(row?.runs) || 0);
  if (!row || runs === 0) return { runs: 0, p50_ms: null, p90_ms: null, p99_ms: null };
  return { runs, p50_ms: ms(row.p50), p90_ms: ms(row.p90), p99_ms: ms(row.p99) };
}

export function parseGroups(rows: Row[]): AdminSpeedGroup[] {
  return rows
    .map((row) => ({ boot_source: String(row.boot_source ?? ""), sandbox_size: String(row.sandbox_size ?? ""), ...parseStat(row) }))
    .filter((g) => g.runs > 0);
}

export function parseCanary(rows: Row[]): AdminSpeedWindow["canary_create_to_first_command"] {
  const completed = rows.find((r) => r.status === "completed");
  const failed = rows.filter((r) => r.status !== "completed").reduce((n, r) => n + Math.round(Number(r.runs) || 0), 0);
  return { ...parseStat(completed), failed };
}

export class SpeedUnavailable extends Error {
  override name = "SpeedUnavailable";
}

/** One Analytics Engine SQL query (Account Analytics: Read); throws SpeedUnavailable with why. Retried once on a transient failure. */
export async function queryAnalytics(env: Env, sql: string, fetchImpl: typeof fetch = fetch): Promise<Row[]> {
  const token = env.CF_ANALYTICS_API_TOKEN?.trim();
  if (!token) throw new SpeedUnavailable("CF_ANALYTICS_API_TOKEN is not set");
  const account = env.CF_ANALYTICS_ACCOUNT_ID?.trim() || DEFAULT_ACCOUNT_ID;
  try {
    const res = await retry(
      () => fetchChecked(`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`, {
        label: "analytics engine sql",
        timeoutMs: 20_000,
        maxBytes: 1_000_000,
        fetch: fetchImpl,
        init: { method: "POST", headers: { authorization: `Bearer ${token}` }, body: sql },
      }),
      { attempts: 2, baseMs: 500, retryOn: isRetryableFetchError, label: "analytics engine sql" },
    );
    const body = res.json<{ data?: unknown }>();
    if (!Array.isArray(body.data)) throw new SpeedUnavailable("Analytics Engine answered without a data array");
    return body.data as Row[];
  } catch (error) {
    if (error instanceof SpeedUnavailable) throw error;
    const cause = error instanceof RetryError ? error.cause : error;
    const status = (cause as { status?: number } | undefined)?.status;
    // The message names the URL with the account id only; the token is in a header and never in an error.
    throw new SpeedUnavailable(status ? `Analytics Engine answered HTTP ${status}` : `Analytics Engine query failed: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

/** A positive integer setting, its default when unset; an invalid value throws instead of falling back. */
export function intSetting(raw: string | undefined, name: string, fallback: number): number {
  const text = raw?.trim();
  if (!text) return fallback;
  const n = Number(text);
  if (!Number.isInteger(n) || n <= 0) throw new SpeedUnavailable(`${name} must be a positive integer of ms or runs, got "${text}"`);
  return n;
}

export function speedAlertConfig(env: Env): { thresholdMs: number; minRuns: number } {
  return {
    thresholdMs: intSetting(env.SPEED_ALERT_FIRST_TOOL_P90_MS, "SPEED_ALERT_FIRST_TOOL_P90_MS", SPEED_ALERT_DEFAULT_P90_MS),
    minRuns: intSetting(env.SPEED_ALERT_MIN_RUNS, "SPEED_ALERT_MIN_RUNS", SPEED_ALERT_DEFAULT_MIN_RUNS),
  };
}

async function limited<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const out = new Array<T>(tasks.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      const i = next++;
      out[i] = await tasks[i]!();
    }
  }));
  return out;
}

/** The full speed section: 3 windows x (3 metrics x overall and split, plus the canary) = 21 queries, 6 at a time. */
export async function buildSpeedReport(env: Env, fetchImpl: typeof fetch = fetch): Promise<AdminSpeed> {
  try {
    const alert = speedAlertConfig(env);
    const metrics = Object.keys(SPEED_METRICS) as SpeedMetric[];
    const tasks: Array<() => Promise<Row[]>> = [];
    for (const w of SPEED_WINDOWS) {
      for (const m of metrics) {
        tasks.push(() => queryAnalytics(env, speedSql(m, w.interval, false), fetchImpl));
        tasks.push(() => queryAnalytics(env, speedSql(m, w.interval, true), fetchImpl));
      }
      tasks.push(() => queryAnalytics(env, canarySpeedSql(w.interval), fetchImpl));
    }
    const results = await limited(tasks, 6);
    const windows = {} as Record<AdminSpeedWindowKey, AdminSpeedWindow>;
    let i = 0;
    for (const w of SPEED_WINDOWS) {
      const metric = (): AdminSpeedMetric => {
        const all = parseStat(results[i++]![0]);
        return { all, by_boot_source_and_size: parseGroups(results[i++]!) };
      };
      const boot = metric();
      const first_tool = metric();
      const first_token = metric();
      windows[w.key] = { boot, first_tool, first_token, canary_create_to_first_command: parseCanary(results[i++]!) };
    }
    return {
      available: true,
      dataset: ANALYTICS_DATASET,
      since: SPEED_SINCE,
      windows,
      alert: { first_tool_p90_threshold_ms: alert.thresholdMs, min_runs: alert.minRuns },
    };
  } catch (error) {
    if (error instanceof SpeedUnavailable) return { available: false, reason: error.message };
    throw error;
  }
}

/** `GET /v2/admin/ops/speed`: the section alone, or `503 analytics_unavailable` with why. */
export async function speedReportOrThrow(env: Env, fetchImpl: typeof fetch = fetch): Promise<Extract<AdminSpeed, { available: true }>> {
  const report = await buildSpeedReport(env, fetchImpl);
  if (!report.available) throw apiError("analytics_unavailable", `The speed report needs Analytics Engine: ${report.reason}`);
  return report;
}

/** The health report's check: the last hour's p90 time to first tool against the alert threshold. */
export function speedCheck(speed: AdminSpeed): { key: string; label: string; status: "ok" | "warn" | "bad" | "info"; value: string; detail: string } {
  const label = "Time to first tool (p90, 1 h)";
  if (!speed.available) return { key: "speed_first_tool", label, status: "warn", value: "Unavailable", detail: `${speed.reason}. Setup: v2/docs/MONITORING.md#speed.` };
  const { all } = speed.windows["1h"].first_tool;
  const { first_tool_p90_threshold_ms: threshold, min_runs: minRuns } = speed.alert;
  if (all.runs < minRuns || all.p90_ms === null) {
    return { key: "speed_first_tool", label, status: "info", value: `${all.runs} runs`, detail: `Fewer than ${minRuns} runs with a tool call in the last hour: no p90 is judged.` };
  }
  const over = all.p90_ms > threshold;
  return {
    key: "speed_first_tool",
    label,
    status: over ? "bad" : "ok",
    value: `${(all.p90_ms / 1000).toFixed(1)} s`,
    detail: `p50 ${all.p50_ms} ms, p90 ${all.p90_ms} ms, p99 ${all.p99_ms} ms over ${all.runs} runs; alert above ${threshold} ms.`,
  };
}

export interface SpeedAlertResult {
  status: "alerted" | "ok" | "too_few_runs" | "skipped";
  reason?: string;
  runs?: number;
  p90Ms?: number | null;
  thresholdMs?: number;
}

/**
 * The hourly speed alert: p90 time to first tool over the last hour above SPEED_ALERT_FIRST_TOOL_P90_MS (20 s) with at
 * least SPEED_ALERT_MIN_RUNS (5) runs sends one `ops.speed_alert`, with the split by boot source and size. Without the
 * token it is skipped (the health report flags the token); a bad setting or a failed query logs an error line.
 */
export async function checkSpeedAlert(env: Env, scheduledTime: number, fetchImpl: typeof fetch = fetch): Promise<SpeedAlertResult> {
  if (!env.CF_ANALYTICS_API_TOKEN?.trim()) return { status: "skipped", reason: "CF_ANALYTICS_API_TOKEN is not set" };
  try {
    const { thresholdMs, minRuns } = speedAlertConfig(env);
    const all = parseStat((await queryAnalytics(env, speedSql("first_tool", "'1' HOUR", false), fetchImpl))[0]);
    if (all.runs < minRuns || all.p90_ms === null) return { status: "too_few_runs", runs: all.runs, thresholdMs };
    if (all.p90_ms <= thresholdMs) return { status: "ok", runs: all.runs, p90Ms: all.p90_ms, thresholdMs };
    const groups = parseGroups(await queryAnalytics(env, speedSql("first_tool", "'1' HOUR", true), fetchImpl));
    const tick = new Date(scheduledTime).toISOString().slice(0, 13);
    await sendOpsAlert(env, "ops.speed_alert", `speed:${tick}`, {
      tick,
      window: "1h",
      metric: "time_to_first_tool",
      threshold_ms: thresholdMs,
      runs: all.runs,
      p50_ms: all.p50_ms,
      p90_ms: all.p90_ms,
      p99_ms: all.p99_ms,
      by_boot_source_and_size: groups.slice(0, 10),
    });
    return { status: "alerted", runs: all.runs, p90Ms: all.p90_ms, thresholdMs };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logEvent("speed_alert_failed", { reason }, { level: "error" });
    return { status: "skipped", reason };
  }
}
