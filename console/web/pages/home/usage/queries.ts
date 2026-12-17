import { requireWarehouseTime } from "@/lib/client/warehouse-time";
import { ApiError } from "@/lib/api";
import { columns, isAnalyticsUnavailable, literal, sql } from "@/lib/client/analytics";
import { useRead } from "@/lib/client/request";
import type { SqlResult } from "@/lib/client/types";
import type { HomeState } from "@/lib/home-state";
import type { PeriodTotals, Read, Totals } from "./model";
import { periodCase, timeClause } from "./period";

export type Scope = Pick<HomeState, "window" | "agent" | "day" | "range">;

export function scope({ window, agent, day, range }: HomeState): Scope {
  return { window, agent, day, range };
}

export function useAnalytics<Q, T>(
  read: (query: Q, signal?: AbortSignal) => Promise<T>, query: Q, enabled = true,
): Read<T> {
  const result = useRead(read, query, undefined, enabled);
  const unavailable = isAnalyticsUnavailable(result.error);
  return { ...result, unavailable, error: unavailable ? undefined : result.error };
}

export const calls = `calls c JOIN runs r ON c.run_id = r.run_id AND c.${columns.sessionId} = r.${columns.sessionId}`;
export const agentFilter = (agent?: string) => agent ? ` AND r.${columns.agent} = ${literal(agent)}` : "";
export const currentFilter = ({ window, agent }: Scope) => timeClause("r.ts", window) + agentFilter(agent);

export const runMetrics = `COUNT(*) AS runs, COUNT(CASE WHEN r.status = 'failed' THEN 1 END) AS failed,
  SUM(r.cost_usd) AS spend, SUM(CASE WHEN r.status = 'failed' THEN r.cost_usd ELSE 0 END) AS failed_spend`;

/** An answer analytics couldn't complete reads like analytics being down: the page says "can't load right now". */
export function incomplete(message = "Analytics returned an incomplete answer"): ApiError {
  return new ApiError(503, message, "analytics_backend_unavailable");
}

export function requireComplete({ cut, truncated, coverage }: SqlResult<unknown>): void {
  if (cut || truncated || coverage.truncated || coverage.unavailableTables?.length) throw incomplete();
}

export function parseCount(value: unknown): number {
  const count = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) throw new Error("Invalid analytics count");
  return count;
}

/**
 * Every paged query has a unique ORDER BY. Advance by the rows that fit, including
 * when the byte cap cut a page short. Large histograms can restart after a bucket
 * at the guard's OFFSET ceiling. Never publish a partial aggregate.
 */
export async function readRows<Row>(
  statement: string | ((after?: Row) => string), signal?: AbortSignal, take = Infinity,
): Promise<Row[]> {
  const rows: Row[] = [];
  let offset = 0;
  let query = typeof statement === "string" ? statement : statement();
  for (;;) {
    const limit = Math.min(take - rows.length, 1000);
    const page = await sql<Row>(query + ` LIMIT ${limit}` + (offset ? ` OFFSET ${offset}` : ""), limit, signal);
    if (page.coverage.unavailableTables?.length) throw incomplete();
    rows.push(...page.rows);
    if (rows.length >= take || !(page.truncated || page.cut || page.coverage.truncated)) return rows;
    if (!page.rows.length) throw new RangeError();
    offset += page.rows.length;
    if (offset > 10_000) {
      if (typeof statement === "string") throw new RangeError();
      query = statement(rows.at(-1));
      offset = 0;
    }
  }
}

type PeriodRow = {
  period: "current" | "previous"; runs: number; sessions: number; people: number;
  failed: number; spend: number; failed_spend: number; duration: number | null;
};

/**
 * The warehouse's first record lands a little after its first day begins. Treat the previous period as complete when
 * the data starts on that period's first local day; a later start means the comparison would be against missing days.
 */
function firstDayEnd(since: number) {
  const start = new Date(since);
  return +new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
}

export async function warehouseTotals({ window, agent }: Scope, signal?: AbortSignal): Promise<PeriodTotals> {
  const period = periodCase("r.ts", window);
  const page = await sql<PeriodRow>(`SELECT ${period.expression} AS period, ${runMetrics},
    COUNT(DISTINCT r.${columns.sessionId}) AS sessions, COUNT(DISTINCT NULLIF(r.user_id, '')) AS people,
    CASE WHEN COUNT(r.duration_ms) = COUNT(*) THEN SUM(r.duration_ms) END AS duration
    FROM runs r WHERE ${period.where}${agentFilter(agent)} GROUP BY 1`, 2, signal);
  requireComplete(page);
  const { rows, coverage } = page;
  const totals = (period: PeriodRow["period"]): Totals => {
    const row = rows.find(r => r.period === period);
    return {
      runs: row?.runs ?? 0, sessions: row?.sessions ?? 0, people: row?.people ?? 0,
      failedRuns: row?.failed ?? 0, spend: row?.spend ?? 0, failedSpend: row?.failed_spend ?? 0,
      durationMs: row ? row.duration : 0,
    };
  };
  return {
    current: totals("current"), previous: totals("previous"), source: "warehouse",
    comparable: !coverage.dataStartAt || requireWarehouseTime(coverage.dataStartAt) < firstDayEnd(window.prevSince),
  };
}
