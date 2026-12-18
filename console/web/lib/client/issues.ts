import { accountMap } from "@/lib/account-session";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { api as consoleApi, pollWhileVisible } from "../api";
import { buildIssueList, groupKey, type IssueList, type IssueStateRow } from "../issue-model";
import { TEAM_PATH, type Team } from "../team";
import { api } from "./api";
import { ApiError, isAnalyticsUnavailable, useRead } from "./request";
import type { Bounds, Issue, IssueDetail, IssueDetailQuery, IssueGroups, IssueRuns, IssueRunsQuery, Poll } from "./types";
import { USE_V3 } from "./version";

export const { listIssues, getIssue, setIssueState, listIssueGroups, getIssueDetail, listIssueRuns } = api;
/** One issue with its full state history. Reads nothing without an ID. */
export const useIssue = (id: string | undefined, options?: Poll) => useRead(getIssue, id ?? "", options, !!id);

/** Keep the first N error groups when the single queue issue ranks ahead of them. */
export async function listErrorIssues(query: Bounds & { session?: string; limit: number }, signal?: AbortSignal) {
  const { issues } = await listIssues({ ...query, limit: query.limit + (USE_V3 ? 1 : 0) }, signal);
  return issues.filter(issue => issue.key !== "admission:queued").slice(0, query.limit);
}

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

// ---- Issue states ----

const rowOf = ({ id, state, actor, at, version }: Issue): IssueStateRow | undefined =>
  id && state && actor !== undefined && at !== undefined && version !== undefined ? { id, state, actor, at, version } : undefined;

/** Read team issue states alongside the SQL groups. Reading also detects regressions. */
async function readStates(window: Bounds, groups: Promise<IssueGroups>) {
  const states = new Map<string, IssueStateRow>();
  function collect(issues: Issue[]) {
    for (const issue of issues) {
      const row = rowOf(issue);
      if (row) states.set(groupKey(issue), row);
    }
  }
  for (let offset = 0, page = 0; page < 5; page++) {
    const { issues, truncated } = await listIssues({ ...window, limit: 200, offset });
    collect(issues);
    if (!truncated) return states;
    if (!issues.length) break;
    offset += issues.length;
  }
  // SQL appends the queue independently of its error group limit, even for a single arrival.
  const queue = (await groups).groups.find(group => group.source === "queue");
  if (queue && !states.has(groupKey(queue))) {
    collect((await listIssues({ ...window, layer: "admission", category: "queued" })).issues);
  }
  return states;
}

/**
 * This tab's own state changes, by issue ID. A change shows everywhere at once and stays until the API answers; then the
 * answer replaces it. A read wins only with a newer version, so a list that started loading before a change never
 * undoes it. A change still on its way has `actor: ""`, which reads as "you".
 */
const changes = accountMap<string, IssueStateRow>();
const changeListeners = new Set<() => void>();
let changeCount = 0;
function publishChanges() {
  changeCount++;
  changeListeners.forEach(listener => listener());
}
const subscribeChanges = (listener: () => void) => {
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
};
const changesVersion = () => changeCount;

function withChanges(states: ReadonlyMap<string, IssueStateRow>) {
  if (!changes.size) return states;
  const merged = new Map(states);
  for (const [key, row] of states) {
    const mine = changes.get(row.id);
    if (mine && mine.version >= row.version) merged.set(key, mine);
  }
  return merged;
}

const queues = accountMap<string, Promise<unknown>>();

/** This tab's latest change to an issue, on its way or answered. */
export const latestChange = (id: string) => changes.get(id);

type Settable = "open" | "resolved" | "ignored";

/** The answer replaces `pending`; a failure restores `before`. */
function write(id: string, state: Settable, pending: IssueStateRow, before: IssueStateRow | undefined, keepalive = false) {
  // On pagehide the request must start immediately. Its answer still matters if the browser restores the page.
  const request = keepalive
    ? consoleApi<Issue>(`/v3/issues/${encodeURIComponent(id)}`, { method: "PATCH", body: { state }, keepalive })
    : (queues.get(id) ?? Promise.resolve()).catch(() => undefined).then(() => setIssueState(id, state));
  queues.set(id, request);
  return request.then(issue => {
    if (changes.get(id) !== pending) return undefined;
    const row = rowOf(issue) ?? { ...pending, actor: "" };
    changes.set(id, row);
    publishChanges();
    return row;
  }, error => {
    if (changes.get(id) !== pending) return undefined;
    if (before) changes.set(id, before);
    else changes.delete(id);
    publishChanges();
    throw error;
  });
}

function show(current: IssueStateRow, state: Settable) {
  const before = changes.get(current.id);
  const pending: IssueStateRow = { id: current.id, state, actor: "", at: Date.now(), version: current.version + 0.5 };
  changes.set(current.id, pending);
  publishChanges();
  return { before, pending };
}

/**
 * Resolve, ignore or reopen an issue for the whole team, right away. Every view of it follows at once. Resolves with the
 * API's answer; rejects when the change didn't happen, after putting the issue back. A change overtaken by a later one
 * for the same issue settles as undefined, failed or not: the later change is the one that counts.
 */
export function changeIssueState(current: IssueStateRow, state: Settable): Promise<IssueStateRow | undefined> {
  const { before, pending } = show(current, state);
  return write(current.id, state, pending, before);
}

export type StagedChange = {
  /** Takes the change back before it's sent, so every view shows exactly what it did before, Regressed included. */
  undo(): boolean;
  /** Sends it. Does nothing after an Undo, or the second time. */
  commit(): void;
  /** The API's answer once sent, undefined after an Undo. Rejects when the write failed and the issue is back as it was. */
  settled: Promise<IssueStateRow | undefined>;
};

type Unsent = { id: string; state: Settable; leave: () => void };
const unsent = new Set<Unsent>();
let listening = false;

/**
 * A change that every view shows at once but the API hears about only on `commit()`, so Undo never writes: the API can't
 * set an issue back to Regressed, and the team's history doesn't fill with changes nobody meant. A page that closes before
 * the commit still sends it.
 */
export function stageIssueState(current: IssueStateRow, state: Settable): StagedChange {
  const { id } = current;
  const { before, pending } = show(current, state);
  let resolve!: (row: IssueStateRow | undefined) => void, reject!: (error: unknown) => void;
  const settled = new Promise<IssueStateRow | undefined>((yes, no) => { resolve = yes; reject = no; });
  let status: "staged" | "sent" | "undone" = "staged";
  const entry: Unsent = {
    id, state,
    leave: () => {
      status = "sent";
      unsent.delete(entry);
      write(id, state, pending, before, true).then(resolve, reject);
    },
  };
  unsent.add(entry);
  if (!listening) {
    listening = true;
    window.addEventListener("pagehide", () => { for (const change of [...unsent]) change.leave(); });
  }
  return {
    settled,
    undo() {
      if (status !== "staged") return false;
      status = "undone";
      unsent.delete(entry);
      if (changes.get(id) === pending) {
        if (before) changes.set(id, before);
        else changes.delete(id);
        publishChanges();
      }
      resolve(undefined);
      return true;
    },
    commit() {
      if (status !== "staged") return;
      status = "sent";
      unsent.delete(entry);
      write(id, state, pending, before).then(resolve, reject);
    },
  };
}

// ---- Who changed it ----

// Names are one team's: they go with the account.
const teams = accountMap<"team", Promise<Map<string, string>>>();
function readTeam() {
  let team = teams.get("team");
  if (!team) {
    const read: Promise<Map<string, string>> = consoleApi<Team>(TEAM_PATH).then(
      ({ members }) => new Map(members.map(m => [m.accountId, m.you ? "you" : m.name || m.email || m.login || ""])),
      () => { if (teams.get("team") === read) teams.delete("team"); return new Map<string, string>(); },
    );
    team = read;
    teams.set("team", read);
  }
  return team;
}

/**
 * Names for the accounts that changed an issue's state: "you", a teammate's name, or undefined for the system, an API
 * key or someone who has left the team.
 */
export function useActorNames(enabled = true): (actor: string) => string | undefined {
  const [names, setNames] = useState<Map<string, string>>();
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void readTeam().then(map => { if (live) setNames(map); });
    return () => { live = false; };
  }, [enabled]);
  return useCallback((actor: string) => (actor === "" ? "you" : names?.get(actor) || undefined), [names]);
}

// ---- The range-wide list ----

async function readRange(rangeDays: string[], agent?: string) {
  const now = Date.now();
  const last = rangeDays[rangeDays.length - 1];
  const length = Math.max(7, rangeDays.length);
  const buckets = Array.from({ length }, (_, i) => midnight(last, i + 1 - length));
  const window = { since: midnight(rangeDays[0]), until: Math.min(now, midnight(last, 1)) };
  // States are the whole team's, so they're read for every agent: the list keeps the ones it shows. Without them the
  // list still loads, with every issue open.
  const pending = listIssueGroups({ ...window, buckets, agent });
  const [groups, states] = await Promise.all([
    pending,
    USE_V3 ? readStates(window, pending).catch(() => "failed" as const) : "unsupported" as const,
  ]);
  return { groups, states, ctx: { rangeDays, bucketDays: buckets.map(ms => ymd(new Date(ms))), now } };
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
  const changed = useSyncExternalStore(subscribeChanges, changesVersion);
  const data = useMemo(() => {
    if (!range) return undefined;
    const { groups, states, ctx } = range;
    const list = buildIssueList(groups, { ...ctx, pickedDay }, typeof states === "string" ? undefined : withChanges(states));
    return typeof states === "string" ? { ...list, stateless: states } : list;
  }, [range, pickedDay, changed]);
  return { ...state, data, unavailable: isAnalyticsUnavailable(state.error) };
}

/**
 * Range-wide issue list shared by the shell, Issues, Overview and the drawer. Every page names an issue by its
 * `titleText`. `issues` holds open, resolved and ignored issues alike; `bucket` says which tab each belongs to.
 */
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
  // Resolved and ignored issues don't count toward the tab.
  return { data: data?.issues.filter(issue => issue.bucket === "open").length, loading, error };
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
