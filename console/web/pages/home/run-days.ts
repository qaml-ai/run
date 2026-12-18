import { columns, isAnalyticsUnavailable, literal, sql, timeFilter } from "@/lib/client/analytics";
import type { Bounds } from "@/lib/client/types";
import { midnight, ymd } from "@/lib/local-day";
import { failedRun } from "./usage/queries";

type Day = { day: string; runs: number; reached: number };
type Query = Bounds & { agent?: string; failedOnly?: boolean };

// A single local-day series includes the chart and its history. The run index's
// 20,000-row scan limit has no bearing on these warehouse aggregates.
export async function runDays({ since, until, agent, failedOnly }: Query, signal?: AbortSignal) {
  const buckets: string[] = [];
  for (let date = midnight(new Date(since)); +date < until; date = midnight(date, 1)) {
    buckets.push(`WHEN ts < '${midnight(date, 1).toISOString()}' THEN '${ymd(date)}'`);
  }
  if (!buckets.length) return { rows: [], truncated: false, unavailable: false };
  const filter = agent ? ` AND ${columns.agent} = ${literal(agent)}` : "";
  // Count a run once even if it reached several goals.
  const join = failedOnly ? "" : `LEFT JOIN (
    SELECT ${columns.sessionId} AS hit_session, run_id AS hit_run FROM outcomes GROUP BY 1, 2
  ) AS goals ON ${columns.sessionId} = hit_session AND run_id = hit_run`;
  const statement = `SELECT CASE ${buckets.join(" ")} END AS day, COUNT(*) AS runs${failedOnly ? "" : ", COUNT(hit_run) AS reached"}
    FROM runs ${join} WHERE ${timeFilter({ since, until })}${filter}${failedOnly ? " AND " + failedRun : ""} GROUP BY 1`;
  try {
    const page = await sql<Day>(statement, buckets.length, signal);
    const truncated = !!(page.cut || page.truncated || page.coverage.truncated || page.coverage.sampled);
    const unavailable = !!page.coverage.unavailableTables?.length;
    return { rows: truncated || unavailable ? [] : page.rows, truncated, unavailable };
  } catch (error) {
    if (!isAnalyticsUnavailable(error)) throw error;
    return { rows: [], truncated: false, unavailable: true };
  }
}
