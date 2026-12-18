import { useMemo } from "react";
import { dayStart } from "@/components/obs/issue-table";
import { columns, literal } from "@/lib/client/analytics";
import { useRead } from "@/lib/client/request";
import type { HomeState } from "@/lib/home-state";
import { formatCount } from "@/lib/time-words";
import { formatUsual, usualRange, type UsualRange } from "@/lib/usual-range";
import { endedWhere } from "../ended";
import { readRows, warehouseTotals, type Scope } from "../usage/queries";
import { runDays } from "../run-days";

/** "usually 16–24"; "usually none" for a range that never had a failed run. */
export const usualWords = (usual: UsualRange) => (usual.high ? formatUsual(usual, formatCount) : "usually none");

export type Totals = { runs: number; costUsd: number };

const two = (n: number) => String(n).padStart(2, "0");
const ymd = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};

type DailyQuery = { since: number; until: number; agent?: string };

export async function readDays(query: DailyQuery, signal?: AbortSignal): Promise<Map<string, number> | null> {
  const { rows, truncated, unavailable } = await runDays({ ...query, failedOnly: true }, signal);
  return truncated || unavailable ? null : new Map(rows.map(row => [row.day, Number(row.runs)]));
}

// Worth a look explains the failed-run bars. The Issues list's daily counts
// are error events and can belong to a different day or a recovered run.
export async function readFailedIssues({ days, ...q }: DailyQuery & { days: string[] }, signal?: AbortSignal) {
  const buckets = days.map(day => `WHEN r.ts < '${new Date(dayStart(day, 1)).toISOString()}' THEN ${literal(day)}`);
  const rows = await readRows<{ day: string; issue_key: string; runs: number }>(
    `SELECT CASE ${buckets.join(" ")} END AS day, e.issue_key, COUNT(DISTINCT r.run_id) AS runs
      FROM runs r JOIN errors e ON e.run_id = r.run_id AND e.${columns.sessionId} = r.${columns.sessionId}
      WHERE ${endedWhere({ ...q, status: "failed" })} GROUP BY 1, 2 ORDER BY 1, 2`, signal);
  const counts = new Map<string, Map<string, number>>();
  for (const { day, issue_key, runs } of rows) {
    const byDay = counts.get(issue_key) ?? new Map<string, number>();
    byDay.set(day, Number(runs));
    counts.set(issue_key, byDay);
  }
  return counts;
}

async function readFigures(query: Scope, signal?: AbortSignal) {
  const { current, previous, comparable } = await warehouseTotals(query, signal);
  return {
    failed: { runs: current.failedRuns, costUsd: current.failedSpend },
    all: { runs: current.runs, costUsd: current.spend },
    prevFailed: comparable ? { runs: previous.failedRuns, costUsd: previous.failedSpend } : undefined,
    prevAll: comparable ? { runs: previous.runs, costUsd: previous.spend } : undefined,
  };
}
export type Figures = Awaited<ReturnType<typeof readFigures>>;

// Picking a day changes the figures and keeps the chart in context.
export function useFailedRuns({ range, agent, window, day }: HomeState) {
  const rangeDays = window.days;
  const first = rangeDays[0], last = rangeDays[rangeDays.length - 1], length = rangeDays.length;
  const daily = useMemo(() => {
    // The daily series needs only the usual 28 days. readFigures compares the full previous period.
    const back = 28;
    const all = Array.from({ length: back + length }, (_, i) => ymd(dayStart(first, i - back)));
    const shown = range === "7d" ? 14 : range === "today" ? 7 : length;
    return {
      query: { since: dayStart(first, -back), until: day && day !== last ? Math.min(Date.now(), dayStart(last, 1)) : window.until, agent },
      shown: all.slice(-shown), before: all.slice(back - 28, back),
    };
  }, [first, last, length, range, agent, day, window.until]);
  const days = useRead(readDays, daily.query);
  const figures = useRead(readFigures, { window, agent, range, day });
  const missing = days.data?.size === 0 && !!figures.data?.failed.runs;
  const counts = missing ? undefined : days.data ?? undefined;
  const usual = useMemo(
    () => counts && usualRange(daily.before.map(day => counts.get(day) ?? 0)),
    [counts, daily.before],
  );
  return {
    /** The chart's days, oldest first, and failed runs by day once loaded. */
    days: daily.shown, counts, loading: days.loading, error: days.error, reload: days.reload,
    unsplit: days.data === null || missing,
    since: daily.query.since, until: daily.query.until,
    usual, figures,
  };
}
export type FailedRuns = ReturnType<typeof useFailedRuns>;
