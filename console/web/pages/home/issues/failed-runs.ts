import { useMemo } from "react";
import { dayStart } from "@/components/obs/issue-table";
import { useRead } from "@/lib/client/request";
import { summarizeRuns } from "@/lib/client/runs";
import type { RunFilters } from "@/lib/client/types";
import type { HomeState } from "@/lib/home-state";
import { formatCount } from "@/lib/time-words";
import { formatUsual, usualRange, type UsualRange } from "@/lib/usual-range";
import { runDays } from "../run-days";

/** "usually 16–24"; "usually none" for a range that never had a failed run. */
export const usualWords = (usual: UsualRange) => (usual.high ? formatUsual(usual, formatCount) : "usually none");

type Sum = { runs: number; costUsd: number };
export type Totals = Sum;

const two = (n: number) => String(n).padStart(2, "0");
const ymd = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};

/**
 * One runs-index summary over the whole window. A summary scans at most 20,000 runs, newest first, so read the rest
 * of the window until nothing is cut off. Undefined when that takes more than 10 reads: no figure beats a wrong one.
 */
async function summarizeWhole(query: RunFilters, signal?: AbortSignal): Promise<Sum | undefined> {
  const sum: Sum = { runs: 0, costUsd: 0 };
  let until = query.until;
  for (let round = 0; round < 10; round++) {
    const page = await summarizeRuns({ ...query, until, groupBy: "model", limit: 1 }, signal);
    sum.runs += page.totals.runs;
    sum.costUsd += page.totals.costUsd;
    if (!page.truncated) return sum;
    const next = page.scannedWindow.since;
    if (next <= query.since || next >= until) return undefined;
    until = next;
  }
  return undefined;
}

type DailyQuery = { since: number; until: number; agent?: string };

export async function readDays(query: DailyQuery, signal?: AbortSignal): Promise<Map<string, number> | null> {
  const { rows, truncated, unavailable } = await runDays({ ...query, failedOnly: true }, signal);
  return truncated || unavailable ? null : new Map(rows.map(row => [row.day, Number(row.runs)]));
}

type FiguresQuery = { since: number; until: number; prevSince: number; prevUntil: number; agent?: string };
async function readFigures({ since, until, prevSince, prevUntil, agent }: FiguresQuery, signal?: AbortSignal) {
  const totals = async (query: RunFilters): Promise<Totals | undefined> => {
    const sum = await summarizeWhole(query, signal);
    return sum && { runs: sum.runs, costUsd: sum.costUsd };
  };
  const [failed, prevFailed, all, prevAll] = await Promise.all([
    totals({ since, until, agent, status: "failed" }),
    totals({ since: prevSince, until: prevUntil, agent, status: "failed" }),
    totals({ since, until, agent }),
    totals({ since: prevSince, until: prevUntil, agent }),
  ]);
  return { failed, prevFailed, all, prevAll };
}
export type Figures = Awaited<ReturnType<typeof readFigures>>;

/**
 * The totals still work when the warehouse is unavailable. The daily read follows
 * the range and agent only. Picking a day changes just the figures.
 */
export function useFailedRuns({ range, agent, window }: HomeState) {
  const rangeDays = window.days;
  const first = rangeDays[0], last = rangeDays[rangeDays.length - 1], length = rangeDays.length;
  const daily = useMemo(() => {
    const back = Math.max(28, length);
    const all = Array.from({ length: back + length }, (_, i) => ymd(dayStart(first, i - back)));
    const shown = range === "7d" ? 14 : range === "today" ? 7 : length;
    return {
      query: { since: dayStart(first, -back), until: Math.min(Date.now(), dayStart(last, 1)), agent },
      shown: all.slice(-shown), before: all.slice(back - 28, back),
    };
  }, [first, last, length, range, agent]);
  const days = useRead(readDays, daily.query);
  const figures = useRead(readFigures, {
    since: window.since, until: window.until, prevSince: window.prevSince, prevUntil: window.prevUntil, agent,
  });
  const missing = days.data?.size === 0 && !!figures.data?.failed?.runs;
  const counts = missing ? undefined : days.data ?? undefined;
  const usual = useMemo(
    () => counts && usualRange(daily.before.map(day => counts.get(day) ?? 0)),
    [counts, daily.before],
  );
  return {
    /** The chart's days, oldest first, and failed runs by day once loaded. */
    days: daily.shown, counts, loading: days.loading, error: days.error, reload: days.reload,
    /** The totals are known but not their split by day (analytics is down or behind the runs index). */
    unsplit: missing || days.data === null,
    since: daily.query.since, until: daily.query.until,
    usual, figures,
  };
}
export type FailedRuns = ReturnType<typeof useFailedRuns>;
