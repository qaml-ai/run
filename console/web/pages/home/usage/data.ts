import { useMemo } from "react";
import { requireWarehouseTime } from "@/lib/client/warehouse-time";
import { columns, isAnalyticsUnavailable, literal, sql } from "@/lib/client/analytics";
import { getPerson } from "@/lib/client/people";
import { summarizeRuns } from "@/lib/client/runs";
import type { RunsSummary } from "@/lib/client/types";
import type { HomeState } from "@/lib/home-state";
import { usualRange } from "@/lib/usual-range";
import type {
  AgentRow, AgentRows, Daily, People, PeopleSort, PeriodTotals, Read, Tools, Totals,
} from "./model";
import { bucketWidth, durationBucket, nearestRank, type Bucket } from "./percentiles";
import { chartDays, dayCase, historyDays, periodCase, timeClause } from "./period";
import {
  agentFilter, agentGroup, calls, currentFilter, readRows, requireComplete, runMetrics, scope, type Scope, useAnalytics,
  useRenamedUntitled, warehouseTotals,
} from "./queries";

type DayCounts = { idx: number; runs: number; failed: number; spend: number; failed_spend: number };

function reachesNow({ day, window }: Scope) {
  return !day || day === window.days.at(-1);
}

function chartFilter(days: ReturnType<typeof chartDays>, query: Scope) {
  // Keep today's bucket through midnight, but don't let a later refresh admit
  // runs beyond the headline's cutoff. A historical pick still shows the full chart.
  const until = reachesNow(query) ? query.window.until : days.at(-1)!.until;
  return timeClause("r.ts", { since: days[0].since, until }) + agentFilter(query.agent);
}

async function readDaily(query: Scope, signal?: AbortSignal): Promise<Daily> {
  const { range, window } = query;
  const chart = chartDays({ range, days: window.days });
  const history = historyDays(window.days);
  // The chart's context days already occur at the end of history.
  const days = [...history, ...chart.filter(d => d.inRange)];
  const page = await sql<DayCounts>(`SELECT ${dayCase("r.ts", days)} AS idx, ${runMetrics}
    FROM runs r WHERE ${chartFilter(days, query)} GROUP BY 1`, days.length, signal);
  requireComplete(page);
  const { rows, coverage } = page;
  const counts = new Map(rows.map(row => [days[row.idx].day, row]));
  const start = coverage.dataStartAt ? requireWarehouseTime(coverage.dataStartAt) : undefined;
  const samples = history.filter(d => start !== undefined && d.until > start).map(d => counts.get(d.day));
  const lag = coverage.freshnessLagMs;
  return {
    days: chart.map(({ day, inRange, isToday }) => {
      const row = counts.get(day);
      return { day, inRange, isToday, runs: row?.runs ?? 0, failedRuns: row?.failed ?? 0,
        spend: row?.spend ?? 0, failedSpend: row?.failed_spend ?? 0 };
    }),
    usual: {
      runs: usualRange(samples.map(row => row?.runs ?? 0)),
      spend: usualRange(samples.map(row => row?.spend ?? 0)),
    },
    dataStartsAt: start !== undefined && start > chart[0].since ? start : undefined,
    lagMs: reachesNow(query) && lag != null && lag > 600_000 ? lag : undefined,
  };
}

export const useDaily = (state: HomeState): Read<Daily> => useAnalytics(readDaily, scope(state));

function indexTotals({ totals, counts }: RunsSummary): Totals {
  return {
    runs: totals.runs, sessions: counts.groupsTotal, people: counts.distinctPeople, failedRuns: totals.failed,
    spend: totals.costUsd, failedSpend: null, durationMs: null,
  };
}

async function readPeriodTotals(query: Scope, signal?: AbortSignal): Promise<PeriodTotals> {
  try {
    return await warehouseTotals(query, signal);
  } catch (error) {
    if (!isAnalyticsUnavailable(error) || signal?.aborted) throw error;
    const { agent, window: { since, until, prevSince, prevUntil } } = query;
    const summary = (since: number, until: number) =>
      summarizeRuns({ since, until, agent, groupBy: "session", limit: 1 }, signal);
    const [current, previous] = await Promise.all([summary(since, until), summary(prevSince, prevUntil)])
      .catch(() => { throw error; });
    return {
      current: indexTotals(current), previous: indexTotals(previous), source: "runIndex",
      comparable: !previous.truncated, countedSince: current.truncated ? current.scannedWindow.since : undefined,
    };
  }
}

export const usePeriodTotals = (state: HomeState): Read<PeriodTotals> => useAnalytics(readPeriodTotals, scope(state));

type Duration = Bucket & { label: string };

function durations(query: Scope & { renamed?: string[] }, kind: "agent" | "tool", signal?: AbortSignal) {
  const tool = kind === "tool";
  const label = tool ? "COALESCE(c.tool_name, '')" : agentGroup(query.renamed ?? []);
  const col = tool ? "c.duration_ms" : "r.duration_ms";
  const from = tool ? `${calls} WHERE c.call_kind = 'tool' AND` : "runs r WHERE";
  return readRows<Duration>(after => {
    const next = after && after.value + bucketWidth(after.value, "duration");
    const resume = after ? ` AND (${label} > ${literal(after.label)} OR (${label} = ${literal(after.label)} AND ${col} >= ${next}))` : "";
    return `SELECT ${label} AS label, ${durationBucket(col)} AS value, COUNT(*) AS n
      FROM ${from} ${currentFilter(query)} AND ${col} IS NOT NULL${resume}
      GROUP BY 1, 2 ORDER BY 1, 2`;
  }, signal);
}

function percentiles(expected: number, histogram: Bucket[] = []) {
  // A missing duration or a late arrival between reads can change either rank.
  if (histogram.reduce((sum, bucket) => sum + bucket.n, 0) !== expected) return { p50Ms: null, p95Ms: null };
  return { p50Ms: nearestRank(histogram, 0.5), p95Ms: nearestRank(histogram, 0.95) };
}

type AgentCounts = {
  agent: string; runs: number; previous_runs: number; people: number; failed: number; spend: number;
};

async function readAgentRows(query: Scope & { renamed: string[] }, signal?: AbortSignal): Promise<AgentRows> {
  const period = periodCase("r.ts", query.window);
  const [counts, histogram, { current }] = await Promise.all([
    readRows<AgentCounts>(`WITH activity AS (
      SELECT ${agentGroup(query.renamed)} AS agent, r.user_id, r.status, r.cost_usd, ${period.expression} AS period
      FROM runs r WHERE ${period.where}${agentFilter(query.agent)}
    ) SELECT agent, COUNT(CASE WHEN period = 'current' THEN 1 END) AS runs,
      COUNT(CASE WHEN period = 'previous' THEN 1 END) AS previous_runs,
      COUNT(DISTINCT CASE WHEN period = 'current' THEN NULLIF(user_id, '') END) AS people,
      COUNT(CASE WHEN period = 'current' AND status = 'failed' THEN 1 END) AS failed,
      SUM(CASE WHEN period = 'current' THEN cost_usd ELSE 0 END) AS spend
      FROM activity GROUP BY 1 ORDER BY runs DESC, agent`, signal),
    durations(query, "agent", signal),
    warehouseTotals(query, signal),
  ]);
  const byAgent = Map.groupBy(histogram, row => row.label);
  const rows = counts.map(({ agent, runs, previous_runs, people, failed, spend }): AgentRow => ({
    agent, runs, previousRuns: previous_runs, people, failedRuns: failed, spend, ...percentiles(runs, byAgent.get(agent)),
  }));
  const total = { agent: "", runs: 0, previousRuns: 0, people: current.people, failedRuns: 0, spend: 0 };
  for (const row of rows) {
    total.runs += row.runs;
    total.previousRuns += row.previousRuns;
    total.failedRuns += row.failedRuns;
    total.spend += row.spend;
  }
  return { rows, total: { ...total, ...percentiles(total.runs, histogram) } };
}

export function useAgentRows(state: HomeState): Read<AgentRows> {
  return useAnalytics(readAgentRows, { ...scope(state), renamed: useRenamedUntitled() });
}

type PeopleOptions = { sort: PeopleSort; limit: number };
type PersonCounts = {
  id: string; runs: number; spend: number; last_seen: string; agent: string | null; agents: number;
};

async function goalHits(query: Scope, rows: PersonCounts[], signal?: AbortSignal) {
  const hits = new Map<string, number>();
  const prefix = `SELECT o.user_id AS id, COUNT(*) AS hits
    FROM outcomes o JOIN runs r ON o.run_id = r.run_id AND o.${columns.sessionId} = r.${columns.sessionId}
    WHERE ${currentFilter(query)} AND ${timeClause("o.ts", query.window)} AND o.user_id IN (`;
  // Usually one IN list. Split long ids before the guard's 8,192-character cap.
  const fetchBatch = async (list: string) => {
    const result = await readRows<{ id: string; hits: number }>(`${prefix}${list}) GROUP BY 1 ORDER BY 1`, signal);
    for (const row of result) hits.set(row.id, row.hits);
  };
  let list = "";
  for (const { id } of rows) {
    const value = literal(id);
    if (list && prefix.length + list.length + value.length + 64 > 8192) {
      await fetchBatch(list);
      list = "";
    }
    list += (list ? "," : "") + value;
  }
  if (list) await fetchBatch(list);
  return hits;
}

async function readPeople(cache: Map<string, number | null>, query: Scope & PeopleOptions, signal?: AbortSignal): Promise<People> {
  const { window: { since, until }, agent, sort, limit } = query;
  const order = { runs: "runs", spend: "spend", lastSeen: "last_seen" }[sort];
  const [ranked, newPeople] = await Promise.all([
    readRows<PersonCounts>(`SELECT r.user_id AS id, COUNT(*) AS runs, SUM(r.cost_usd) AS spend, MAX(r.ts) AS last_seen,
      MIN(NULLIF(r.${columns.agent}, '')) AS agent, COUNT(DISTINCT NULLIF(r.${columns.agent}, '')) AS agents
      FROM runs r WHERE ${currentFilter(query)} AND r.user_id <> ''
      GROUP BY 1 ORDER BY ${order} DESC, id`, signal, limit + 1),
    summarizeRuns({ since, until, agent, personFirstSeenSince: since, personFirstSeenUntil: until, groupBy: "personId", limit: 1 }, signal)
      .then(summary => summary.truncated ? undefined : summary.counts.distinctPeople).catch(() => undefined),
  ]);
  const shown = ranked.slice(0, limit);
  const [hits, firstSeen] = await Promise.all([
    goalHits(query, shown, signal),
    Promise.all(shown.map(async ({ id }) => {
      if (cache.has(id)) return cache.get(id)!;
      try {
        const { firstSeen } = await getPerson(id, signal);
        if (!signal?.aborted) cache.set(id, firstSeen);
        return firstSeen;
      } catch {
        return null;
      }
    })),
  ]);
  return {
    rows: shown.map(({ id, runs, spend, last_seen, agent, agents }, i) => ({
      id, runs, spend, goalHits: hits.get(id) ?? 0, lastSeen: requireWarehouseTime(last_seen), firstSeen: firstSeen[i],
      agent, agentCount: agents,
    })),
    more: ranked.length > limit, newPeople,
  };
}

export function usePeople(state: HomeState, options: PeopleOptions): Read<People> {
  // First seen belongs to a person, independent of the displayed order and range.
  const read = useMemo(() => readPeople.bind(null, new Map()), []);
  return useAnalytics(read, { ...scope(state), ...options });
}

const toolMetrics = "COUNT(*) AS calls, COUNT(CASE WHEN c.ok = FALSE THEN 1 END) AS failed";
type ToolCounts = Tools["current"] & { tool: string; duration: number | null; period: "current" | "previous" };

async function readTools(query: Scope, signal?: AbortSignal): Promise<Tools> {
  const { window, range, agent } = query;
  const days = chartDays({ range, days: window.days });
  const period = periodCase("r.ts", window);
  const from = `${calls} WHERE c.call_kind = 'tool' AND`;
  const [daily, counts, histogram, totals] = await Promise.all([
    sql<{ idx: number; calls: number; failed: number }>(`SELECT ${dayCase("r.ts", days)} AS idx, ${toolMetrics}
      FROM ${from} ${chartFilter(days, query)} GROUP BY 1`, days.length, signal),
    readRows<ToolCounts>(`SELECT ${period.expression} AS period, COALESCE(c.tool_name, '') AS tool, ${toolMetrics},
      SUM(c.cost_usd) AS spend, CASE WHEN COUNT(c.duration_ms) = COUNT(*) THEN SUM(c.duration_ms) END AS duration
      FROM ${from} ${period.where}${agentFilter(agent)} GROUP BY 1, 2 ORDER BY calls DESC, tool, period`, signal),
    durations(query, "tool", signal),
    warehouseTotals(query, signal),
  ]);
  requireComplete(daily);
  const byDay = new Map(daily.rows.map(row => [row.idx, row]));
  const byTool = Map.groupBy(histogram, row => row.label);
  const duration = totals.current.durationMs;
  const result: Tools = {
    days: days.map(({ day, inRange, isToday }, i) => ({
      day, inRange, isToday, calls: byDay.get(i)?.calls ?? 0, failed: byDay.get(i)?.failed ?? 0,
    })),
    current: { calls: 0, failed: 0, spend: 0 }, previous: { calls: 0, failed: 0, spend: 0 }, rows: [],
  };
  for (const row of counts) {
    const { tool, calls, failed, spend, period } = row;
    result[period].calls += calls;
    result[period].failed += failed;
    result[period].spend += spend;
    if (period === "current") result.rows.push({
      tool, calls, failed, spend, ...percentiles(calls, byTool.get(tool)),
      shareOfRunTime: duration && row.duration != null ? row.duration / duration : null,
    });
  }
  return result;
}

export const useTools = (state: HomeState, enabled: boolean): Read<Tools> => useAnalytics(readTools, scope(state), enabled);
