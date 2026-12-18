import { useMemo } from "react";
import { dayBounds, Parts } from "@/components/obs/issue-table";
import { openEndedRuns as openRuns } from "@/components/obs/drawers/runs-filter";
import { WorthALook, type WorthALookRow } from "@/components/obs/worth-a-look";
import { useRead } from "@/lib/client/request";
import { openDrawer } from "@/lib/drawers";
import type { HomeState } from "@/lib/home-state";
import type { IssueList, IssueView } from "@/lib/issue-model";
import { formatCount, formatDayLabel, formatDayRange } from "@/lib/time-words";
import { readFailedIssues, usualWords, type FailedRuns } from "./failed-runs";

const sum = (values: number[]) => values.reduce((total, n) => total + n, 0);
const listing = (items: string[]) => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/** Runs of consecutive days above the usual range, biggest outlier first. */
function spikes(days: string[], count: (day: string) => number, high: number) {
  const spans: string[][] = [];
  let span: string[] = [];
  for (const day of days) {
    if (count(day) > high) {
      span.push(day);
    } else if (span.length) {
      spans.push(span);
      span = [];
    }
  }
  if (span.length) spans.push(span);
  const outlier = (span: string[]) => Math.max(...span.map(day => (count(day) - high) / Math.max(1, high)));
  return spans.toSorted((a, b) => outlier(b) - outlier(a));
}

/** The issue behind at least half of a span's failed runs, from its daily affected runs. */
function mostly(span: string[], failed: number, list: IssueList | undefined, counts?: Map<string, Map<string, number>>): IssueView | undefined {
  if (!list || !failed || !counts) return undefined;
  let top: IssueView | undefined, most = 0;
  for (const issue of list.issues) {
    // Waiting for a slot isn't failing, and silent failures finished.
    if (issue.silent || issue.source === "queue") continue;
    const runs = sum(span.map(day => counts.get(issue.key)?.get(day) ?? 0));
    if (runs > most) [top, most] = [issue, runs];
  }
  return top && most * 2 >= failed ? top : undefined;
}

export function IssuesWorth({ state, failed, list, onHighlight }: {
  state: HomeState; failed: FailedRuns; list: IssueList | undefined; onHighlight: (days: string[] | undefined) => void;
}) {
  const { counts, usual } = failed;
  const { days, since, until } = state.window;
  const explain = !state.day && !!list?.issues.length && !!usual && days.some(day => (counts?.get(day) ?? 0) > usual.high);
  const issues = useRead(readFailedIssues, { days, since, until, agent: state.agent }, {}, explain);
  const rows = useMemo((): WorthALookRow[] => {
    if (state.day || !usual || !counts) return [];
    const count = (day: string) => counts.get(day) ?? 0;
    // Two spans behind the same issue would open the same drawer: the bigger outlier speaks for both.
    const opens = new Set<string>();
    return spikes(state.window.days, count, usual.high).flatMap((span): WorthALookRow[] => {
      const first = span[0], last = span[span.length - 1];
      const values = span.map(count);
      const total = sum(values);
      const today = formatDayLabel(last) === "Today";
      const when = span.length === 1 ? formatDayLabel(first) : today ? `${formatDayLabel(first)}–Today` : formatDayRange(first, last);
      const top = mostly(span, total, list, issues.data);
      const bounds = dayBounds(first, last);
      if (top && opens.has(top.key)) return [];
      if (top) opens.add(top.key);
      // Up to four days read as a list; a longer stretch reads as its length and its worst day.
      const counts = span.length > 4
        ? `${span.length} days above usual, up to ${formatCount(Math.max(...values))} failed in a day`
        : `${listing(values.map(formatCount))} failed${span.length === 1 && today ? " so far" : ""}`;
      const text = (
        <>
          {counts} ({usualWords(usual)})
          {top ? <>, mostly <Parts parts={top.shortName} />.</> : "."}
        </>
      );
      const action = top
        ? { label: "See issue", onClick: () => openDrawer("issue", top.key) }
        : {
          label: `See ${formatCount(total)} ${total === 1 ? "run" : "runs"}`,
          onClick: () => openRuns({ since: bounds.since, until: Math.min(bounds.until, until), status: ["failed"], agent: state.agent }),
        };
      return [{ key: first, when, days: span, text, action }];
    }).slice(0, 3);
  }, [state.day, state.window.days, until, state.agent, usual, counts, list, issues.data]);
  return <WorthALook rows={rows} onHighlight={onHighlight} />;
}
