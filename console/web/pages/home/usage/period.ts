import type { HomeState, Range } from "@/lib/home-state";

type Window = HomeState["window"];
type Day = { day: string; since: number; until: number; inRange: boolean; isToday: boolean };

function calendar(days: string[], before: number, length: number): Day[] {
  const [year, month, date] = days[0].split("-").map(Number);
  const midnight = (i: number) => new Date(year, month - 1, date + i);
  const two = (n: number) => String(n).padStart(2, "0");
  return Array.from({ length }, (_, i) => {
    const offset = i - before;
    const start = midnight(offset);
    return {
      day: `${start.getFullYear()}-${two(start.getMonth() + 1)}-${two(start.getDate())}`,
      since: +start, until: +midnight(offset + 1),
      inRange: offset >= 0, isToday: offset === days.length - 1,
    };
  });
}

export function chartDays({ range, days }: { range: Range; days: string[] }) {
  const before = range === "today" ? 6 : range === "7d" ? 7 : 0;
  return calendar(days, before, before + days.length);
}

export function historyDays(days: string[]) {
  return calendar(days, 28, 28);
}

const timestamp = (ms: number) => `'${new Date(ms).toISOString().replace(".000Z", "Z")}'`;

export function timeClause(column: string, { since, until }: Pick<Window, "since" | "until">) {
  return `${column} >= ${timestamp(since)} AND ${column} < ${timestamp(until)}`;
}

/** The WHERE clause bounds the first and last days. The days in between are consecutive. */
export function dayCase(column: string, days: Day[]) {
  return `CASE ${days.map(({ until }, i) => `WHEN ${column} < ${timestamp(until)} THEN ${i}`).join(" ")} END`;
}

export function periodCase(column: string, window: Window) {
  const current = timeClause(column, window);
  const previous = timeClause(column, { since: window.prevSince, until: window.prevUntil });
  return {
    expression: `CASE WHEN ${current} THEN 'current' WHEN ${previous} THEN 'previous' END`,
    where: `((${current}) OR (${previous}))`,
  };
}
