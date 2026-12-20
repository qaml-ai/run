import { requireWarehouseTime } from "@/lib/client/warehouse-time";
import { createContext, createElement, useContext, useMemo, type ReactNode } from "react";
import { ApiError } from "@/lib/api";
import { columns, isAnalyticsUnavailable, literal, sql } from "@/lib/client/analytics";
import { useRead } from "@/lib/client/request";
import type { Agent, SqlResult } from "@/lib/client/types";
import type { HomeState } from "@/lib/home-state";
import { renamedUntitledSlugs } from "@/pages/agents-next/untitled";
import type { PeriodTotals, Read, Totals } from "./model";
import { periodCase, timeClause } from "./period";

export type Scope = Pick<HomeState, "window" | "agent" | "day" | "range">;

export function scope({ window, agent, day, range }: HomeState): Scope {
  return { window, agent, day, range };
}

/** The label every untitled agent's runs share in a "by agent" read. Not a valid slug, so it can't be an agent's own. */
export const UNTITLED = "untitled-*";

/**
 * A run's agent for a "by agent" read: its slug, "" with no agent, or `UNTITLED` for the agents v3 makes for every session
 * started without one, as the Agents list folds them. `renamed` are the generated slugs of agents someone renamed.
 */
export const agentGroup = (renamed: string[]) => {
  const slug = `r.${columns.agent}`;
  const except = renamed.length ? ` AND ${slug} NOT IN (${renamed.map(literal).join(", ")})` : "";
  return `CASE WHEN ${slug} LIKE 'untitled-%'${except} THEN ${literal(UNTITLED)} ELSE COALESCE(${slug}, '') END`;
};

const UntitledContext = createContext<string[]>([]);

/**
 * Which agents keep their own row though their slug looks generated, from the Agents list Home already reads. Home
 * provides it so Usage and Spend don't ask for the list again, and they don't wait for it: a Usage or Spend read that
 * started before the list arrived repeats once if the list names a renamed one. Without a provider every untitled-looking
 * slug folds.
 */
export function RenamedUntitled({ agents, children }: { agents?: Agent[]; children: ReactNode }) {
  const renamed = useMemo(() => (agents ? renamedUntitledSlugs(agents) : []), [agents]);
  return createElement(UntitledContext.Provider, { value: renamed }, children);
}

export const useRenamedUntitled = () => useContext(UntitledContext);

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

// A v3 handoff receipt supersedes the status recorded by the terminal event.
export const runStatus = columns.agent === "agent" ? "CASE WHEN r.handoff = TRUE THEN 'completed' ELSE r.status END" : "r.status";
export const failedRun = columns.agent === "agent" ? "status = 'failed' AND COALESCE(handoff, FALSE) = FALSE" : "status = 'failed'";

export const runMetrics = `COUNT(*) AS runs, COUNT(CASE WHEN ${runStatus} = 'failed' THEN 1 END) AS failed,
  SUM(r.cost_usd) AS spend, SUM(CASE WHEN ${runStatus} = 'failed' THEN r.cost_usd ELSE 0 END) AS failed_spend`;

/** An answer analytics couldn't complete reads like analytics being down: the page says "can't load right now". */
export function incomplete(message = "Analytics returned an incomplete answer"): ApiError {
  return new ApiError(503, message, "analytics_backend_unavailable");
}

export function requireComplete({ cut, truncated, coverage }: SqlResult<unknown>): void {
  if (cut || truncated || coverage.sampled || coverage.truncated || coverage.unavailableTables?.length) throw incomplete();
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
    if (page.coverage.sampled || page.coverage.unavailableTables?.length) throw incomplete();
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
export function firstDayEnd(since: number) {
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
