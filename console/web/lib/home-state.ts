import { useEffect, useMemo, useState } from "react";
import { routeFor, type HomeTab } from "./nav";
import { navigate, usePath, useSearch } from "./router";
import { formatDayRange } from "./time-words";

export const ranges = ["today", "7d", "30d"] as const;
export type Range = typeof ranges[number];
const labels = { today: "Today", "7d": "Last 7 days", "30d": "Last 30 days" };
const two = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;

// Calendar arithmetic, never multiples of 24 hours. Bounds are half-open.
function midnight(date: Date, offset = 0) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset);
}

export function rangeWindow(range: Range, now: number | Date, day?: string) {
  const today = new Date(now);
  const length = range === "30d" ? 30 : range === "7d" ? 7 : 1;
  const first = midnight(today, 1 - length);
  const days = Array.from({ length }, (_, i) => ymd(midnight(first, i)));
  const picked = day ? days.indexOf(day) : -1;
  const period = { days, label: labels[range], dates: formatDayRange(days[0], days[length - 1]) };
  if (picked < 0 && range !== "today") {
    return { ...period, since: +first, until: +today, prevSince: +midnight(first, -length), prevUntil: +first };
  }
  // A picked day compares with the same weekday, even when the range itself is Today.
  const start = picked < 0 ? today : midnight(first, picked);
  const offset = picked < 0 ? -1 : -7;
  const isToday = picked < 0 || picked === length - 1;
  const prevUntil = isToday ? new Date(today).setDate(today.getDate() + offset) : +midnight(start, offset + 1);
  return {
    ...period, since: +midnight(start), until: isToday ? +today : +midnight(start, 1),
    prevSince: +midnight(start, offset), prevUntil,
  };
}

export type HomeState = ReturnType<typeof useHomeState>;

export function useHomeState() {
  const path = usePath();
  const search = useSearch();
  const tab = routeFor(path, { preview: true }).homeTab ?? "overview";
  const params = new URLSearchParams(search);
  const raw = params.get("range");
  const range: Range = raw === "30d" || raw === "today" ? raw : "7d";
  const agent = params.get("agent") || undefined;
  const candidate = params.get("day") || undefined;
  // Keep request bounds stable through renders, including when a response arrives.
  const [date, setDate] = useState(() => ymd(new Date(Date.now())));
  useEffect(() => {
    const current = Date.now();
    const timer = setTimeout(() => setDate(ymd(new Date(Date.now()))), +midnight(new Date(current), 1) - current);
    return () => clearTimeout(timer);
  }, [date]);
  const now = useMemo(() => Date.now(), [date, range, agent, candidate]);
  const window = useMemo(() => rangeWindow(range, now, candidate), [range, now, candidate]);
  const day = candidate && window.days.includes(candidate) ? candidate : undefined;

  function href(to: string, nextRange: Range, nextAgent?: string, nextDay?: string, keepOther = false) {
    const query = new URLSearchParams(keepOther ? search : "");
    for (const key of ["range", "agent", "day"]) query.delete(key);
    if (nextRange !== "7d") query.set("range", nextRange);
    if (nextAgent) query.set("agent", nextAgent);
    if (nextDay && (nextRange === range ? window : rangeWindow(nextRange, now)).days.includes(nextDay)) query.set("day", nextDay);
    return to + (query.size ? "?" + query : "") + (keepOther ? location.hash : "");
  }
  const setRange = (value: Range) => navigate(href(path, value, agent, day, true));
  const setAgent = (value?: string) => navigate(href(path, range, value, day, true));
  const setDay = (value?: string) => navigate(href(path, range, agent, value, true));
  const clear = (key: "agent" | "day") => key === "day" ? setDay() : setAgent();
  const hrefFor = (next: HomeTab) => href(next, range, agent, day);
  return { tab, range, agent, day, window, setRange, setAgent, setDay, clear, hrefFor };
}
