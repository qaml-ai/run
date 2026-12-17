import { useMemo } from "react";
import { dayStart } from "@/components/obs/issue-table";
import { useRead } from "@/lib/client/request";
import { summarizeRuns } from "@/lib/client/runs";
import type { RunFilters } from "@/lib/client/types";
import type { HomeState } from "@/lib/home-state";
import { formatCount } from "@/lib/time-words";
import { formatUsual, usualRange, type UsualRange } from "@/lib/usual-range";

/** "usually 16–24"; "usually none" for a range that never had a failed run. */
export const usualWords = (usual: UsualRange) => (usual.high ? formatUsual(usual, formatCount) : "usually none");

type Sum = { runs: number; costUsd: number; days: Map<string, number> };
export type Totals = { runs: number; costUsd: number };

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
  const sum: Sum = { runs: 0, costUsd: 0, days: new Map() };
  let until = query.until;
  for (let round = 0; round < 10; round++) {
    const page = await summarizeRuns({ ...query, until, groupBy: "day", limit: 100 }, signal);
    sum.runs += page.totals.runs;
    sum.costUsd += page.totals.costUsd;
    // The adapter keys days by local date. Use them as they come.
    for (const group of page.groups) sum.days.set(group.key, (sum.days.get(group.key) ?? 0) + group.runs);
    if (!page.truncated) return sum;
    const next = page.scannedWindow.since;
    if (next <= query.since || next >= until) return undefined;
    until = next;
  }
  return undefined;
}

type DailyQuery = { since: number; until: number; agent?: string };
async function readDaily(query: DailyQuery, signal?: AbortSignal) {
  const sum = await summarizeWhole({ ...query, status: "failed" }, signal);
  if (!sum) throw new Error("Too many failed runs to count");
  return sum.days;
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
 * Failed runs a day for the Issues chart and its key figures, all from the runs index, so they hold up when the
 * analytics store is down. The daily read follows the range and agent only; picking a day changes just the figures.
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
  const days = useRead(readDaily, daily.query);
  const figures = useRead(readFigures, {
    since: window.since, until: window.until, prevSince: window.prevSince, prevUntil: window.prevUntil, agent,
  });
  const usual = useMemo(
    () => days.data && usualRange(daily.before.map(day => days.data!.get(day) ?? 0)),
    [days.data, daily.before],
  );
  return {
    /** The chart's days, oldest first, and failed runs by day once loaded. */
    days: daily.shown, counts: days.data, loading: days.loading, error: days.error, reload: days.reload,
    since: daily.query.since, until: daily.query.until,
    usual, figures,
  };
}
export type FailedRuns = ReturnType<typeof useFailedRuns>;
