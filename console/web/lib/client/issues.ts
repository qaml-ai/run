import { accountMap } from "@/lib/account-session";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { pollWhileVisible } from "../api";
import { buildIssueList, type IssueList } from "../issue-model";
import { api } from "./api";
import { ApiError, isAnalyticsUnavailable, useRead } from "./request";
import type { Bounds, IssueDetail, IssueDetailQuery, IssueRuns, IssueRunsQuery, IssuesQuery, Poll } from "./types";

export const { listIssues, getIssue, setIssueState, listIssueGroups, getIssueDetail, listIssueRuns } = api;
export const useIssue = (id: string, options?: Poll) => useRead(getIssue, id, options);
export const useIssues = (query: IssuesQuery, options?: Poll) => useRead(listIssues, query, options);

const two = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const midnight = (day: string, offset = 0) => {
  const [year, month, date] = day.split("-").map(Number);
  return +new Date(year, month - 1, date + offset);
};

function localDays({ since, until }: Bounds) {
  const days: string[] = [];
  let day = new Date(since);
  day.setHours(0, 0, 0, 0);
  while (+day < until) {
    days.push(ymd(day));
    day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
  }
  return days;
}

async function readRange(rangeDays: string[], agent?: string) {
  const now = Date.now();
  const last = rangeDays[rangeDays.length - 1];
  const length = Math.max(7, rangeDays.length);
  const buckets = Array.from({ length }, (_, i) => midnight(last, i + 1 - length));
  const groups = await listIssueGroups({
    since: midnight(rangeDays[0]), until: Math.min(now, midnight(last, 1)), buckets, agent,
  });
  return { groups, ctx: { rangeDays, bucketDays: buckets.map(ms => ymd(new Date(ms))), now } };
}

type RangeResult = {
  data?: Awaited<ReturnType<typeof readRange>>;
  error?: ApiError;
  expires: number;
};
const cache = accountMap<string, RangeResult>();
const listeners = new Map<string, Set<() => void>>();

// Each read belongs to the range. Subscribers can leave, change day or reload independently.
async function refresh(key: string, days: string[], agent?: string, force = false) {
  const now = Date.now();
  for (const [id, result] of cache) {
    if (result.expires <= now && !listeners.has(id)) cache.delete(id);
  }
  if (!force && (cache.get(key)?.expires ?? 0) > now) return;
  const pending = { expires: Infinity };
  const publish = (result: RangeResult) => {
    cache.set(key, result);
    listeners.get(key)?.forEach(listener => listener());
  };
  publish(pending);
  let result: Pick<RangeResult, "data" | "error">;
  try {
    result = { data: await readRange(days, agent) };
  } catch (error) {
    result = { error: error instanceof ApiError ? error : new ApiError(0, String(error)) };
  }
  // A manual reload can overtake an earlier read.
  if (cache.get(key) === pending) publish({ ...result, expires: Date.now() + 60_000 });
}

function useRange(days: string[], agent?: string, pollMs?: number) {
  const key = JSON.stringify([days, agent]);
  const read = useCallback((force = false) => { void refresh(key, days, agent, force); }, [key]);
  const reload = useCallback(() => read(true), [read]);
  const subscribe = useCallback((listener: () => void) => {
    const subscribers = listeners.get(key) ?? new Set<() => void>();
    subscribers.add(listener);
    listeners.set(key, subscribers);
    read();
    const stop = pollMs ? pollWhileVisible(read, pollMs) : undefined;
    return () => {
      stop?.();
      subscribers.delete(listener);
      if (!subscribers.size) listeners.delete(key);
    };
  }, [key, read, pollMs]);
  const result = useSyncExternalStore(subscribe, () => cache.get(key));
  return { data: result?.data, error: result?.error, loading: !result?.data && !result?.error, reload };
}

function useList(days: string[], agent?: string, pickedDay?: string, pollMs?: number) {
  const { data: range, ...state } = useRange(days, agent, pollMs);
  const data = useMemo(() => range && buildIssueList(range.groups, { ...range.ctx, pickedDay }), [range, pickedDay]);
  return { ...state, data, unavailable: isAnalyticsUnavailable(state.error) };
}

/** Range-wide issue list shared by the shell, Issues, Overview and the drawer. */
export function useIssueList({ days, agent, pickedDay }: { days: string[]; agent?: string; pickedDay?: string }): {
  data?: IssueList; error?: ApiError; loading: boolean; unavailable: boolean; reload: () => void;
} {
  return useList(days, agent, pickedDay);
}

export function useIssueCount(window: Bounds & { days?: string[] }, agent?: string, options?: Poll): {
  data: number | undefined; loading?: boolean; error?: Error;
} {
  const days = window.days ?? localDays(window);
  const start = ymd(new Date(window.since));
  const picked = days.length > 1 && days.includes(start) && window.until <= midnight(start, 1) ? start : undefined;
  const { data, loading, error } = useList(days, agent, picked, options?.pollMs);
  return { data: data?.issues.length, loading, error };
}

export function useIssueDetail(query: IssueDetailQuery | undefined): {
  data?: IssueDetail; error?: ApiError; loading: boolean; unavailable: boolean;
} {
  const { data, error, loading } = useRead(getIssueDetail, query!, undefined, !!query);
  return { data, error, loading, unavailable: isAnalyticsUnavailable(error) };
}

export function useIssueRuns(query: IssueRunsQuery | undefined): {
  data?: IssueRuns; error?: ApiError; loading: boolean;
} {
  const { data, error, loading } = useRead(listIssueRuns, query!, undefined, !!query);
  return { data, error, loading };
}
