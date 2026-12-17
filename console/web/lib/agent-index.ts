import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { agentIndexSource } from "./client/index-source";
import { api, ApiError, type AgentList, type AgentPage, type AgentSummary } from "./api";
import { isWaiting } from "./status";

export const HEAD_LIMIT = 200;
export const WALK_LIMIT = 2_000;
export const WALK_REFRESH_MS = 300_000;
/** After a walk fails, how long before the next head read tries again. */
export const WALK_RETRY_MS = 30_000;

export interface AgentIndexState {
  /** The current head and walked pages, deduplicated by id in most-recent-first order. */
  agents?: AgentSummary[];
  /** Unknown until a short head or the first page establishes a count. */
  total?: number;
  complete: boolean;
  /** True while the first walk loads pages; a later refresh runs quietly, keeping what's shown. */
  walking: boolean;
  /** Account-wide counts from the head, when the server provides them. */
  counts?: AgentList["counts"];
  failures24h?: { runs: number; agents: number };
  /** Head errors take precedence over walk errors. */
  error?: ApiError;
}

/** Count the rows the console lists unless the index is still loading or stopped at the walk limit. */
export function waitingCount(index: AgentIndexState, listed: AgentSummary[] | undefined): number | undefined {
  if (!index.complete && index.counts) return index.counts.needsInput;
  if (!index.counts && !index.failures24h) return undefined;
  return listed?.filter(isWaiting).length;
}

const emptyState: AgentIndexState = { complete: false, walking: false };
export type AgentIndexSource = {
  headPath: string;
  pagePath: string;
  parse: (data: unknown) => AgentList & Partial<AgentPage>;
};

const defaultSource: AgentIndexSource = {
  headPath: "/v2/agents",
  pagePath: `/v2/agents?limit=${HEAD_LIMIT}&order=recent`,
  parse: data => data as AgentList & Partial<AgentPage>,
};
let source = agentIndexSource ?? defaultSource;

/** Set once when the console client is selected, before any subscriptions. */
export function setAgentIndexSource(value: AgentIndexSource = defaultSource) {
  source = value;
}

// Like the client adapters, read through an alias: the source (v2 or v3) owns the paths.
const fetchApi = api;
async function readPage(path: string, signal: AbortSignal) {
  return source.parse(await fetchApi<unknown>(path, { signal }));
}

const asApiError = (error: unknown) => error instanceof ApiError ? error : new ApiError(0, String(error));
const byRecent = (a: AgentSummary, b: AgentSummary) =>
  b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

const subscribers = new Map<() => void, number | undefined>();
const notify = () => subscribers.forEach((_, listener) => listener());

// Unchanged polls skip publish(). Rows whose own reads failed still need a chance to retry on that poll.
const readListeners = new Set<() => void>();
export function onAgentIndexRead(listener: () => void) {
  readListeners.add(listener);
  return () => { readListeners.delete(listener); };
}

class AgentIndex {
  state = emptyState;
  private readonly account = new AbortController();
  lastHeadAt = -Infinity;
  private head?: AgentList;
  private lastHeadJson?: string;
  private headRead?: Promise<void>;
  /** A reload asked while a head read was already on its way: one more read after it, so the answer is current. */
  private readAgain?: Promise<void>;
  private forceWalk = false;
  /** A reload asked for a walk while one was running: walk again after it. */
  private walkAgain = false;
  private walked = new Map<string, AgentSummary>();
  private walk?: AbortController;
  /** A walk has finished since the head became full: later walks refresh quietly, keeping what's shown. */
  private walkedOnce = false;
  private lastWalkAt = -Infinity;
  private serverTotal?: number;
  private complete = false;
  private headError?: ApiError;
  private walkError?: ApiError;

  private publish() {
    const merged = new Map(this.walked);
    for (const agent of this.head?.agents ?? []) merged.set(agent.id, agent);
    const agents = this.head && [...merged.values()].sort(byRecent);
    let total = this.serverTotal;
    if (this.complete) total = merged.size;
    else if (total !== undefined) total = Math.max(total, merged.size);
    this.state = {
      agents,
      total,
      complete: this.complete,
      walking: !!this.walk && !this.walkedOnce,
      counts: this.head?.counts,
      failures24h: this.head?.failures24h,
      error: this.headError ?? this.walkError,
    };
    notify();
  }

  read(force = false): Promise<void> {
    this.forceWalk ||= force;
    if (this.headRead) {
      // A reload (after a delete, say) wants an answer from after it asked, not the one already on its way.
      if (!force) return this.headRead;
      this.readAgain ??= this.headRead.then((): Promise<void> => {
        this.readAgain = undefined;
        return this.read(true);
      });
      return this.readAgain;
    }
    this.headRead = this.readHead();
    return this.headRead;
  }

  private async readHead() {
    const { signal } = this.account;
    let head: AgentList;
    try {
      head = await readPage(source.headPath, signal);
      if (!Array.isArray(head?.agents)) throw new ApiError(0, "The agent list came back without its agents.");
    } catch (error) {
      if (signal.aborted) return;
      this.headRead = undefined;
      this.forceWalk = false;
      this.headError = asApiError(error);
      this.publish();
      return;
    }
    if (signal.aborted) return;
    const force = this.forceWalk;
    this.forceWalk = false;
    this.headRead = undefined;
    const hadHead = this.head !== undefined;
    const hadHeadError = this.headError !== undefined;
    const headJson = JSON.stringify(head);
    // Skip only when publish() would produce an equal state.
    const sameHead = hadHead && !hadHeadError && headJson === this.lastHeadJson;
    this.head = head;
    this.lastHeadJson = headJson;
    this.lastHeadAt = Date.now();
    readListeners.forEach(listener => listener());
    // A failed walk's error stays until a walk succeeds.
    this.headError = undefined;
    const pruned = head.agents.length >= HEAD_LIMIT ? this.pruneDeleted(head.agents) : false;
    if (head.agents.length < HEAD_LIMIT) {
      const hadWalkState = !!this.walk || this.walked.size > 0 || this.serverTotal !== undefined || !this.complete;
      this.walk?.abort();
      this.walk = undefined;
      this.walked.clear();
      this.serverTotal = undefined;
      this.lastWalkAt = -Infinity;
      this.walkedOnce = false;
      this.complete = true;
      if (sameHead && !hadWalkState) return;
    } else if (this.walk) {
      this.walkAgain ||= force;
      if (sameHead && !pruned) return;
    } else if (force || this.lastHeadAt - this.lastWalkAt > WALK_REFRESH_MS) {
      void this.walkPages();
      return;
    } else if (sameHead && !pruned) {
      return;
    }
    this.publish();
  }

  /**
   * The head holds the most recently active agents, and an agent's activity time only grows. So a walked agent that
   * sorts at or above the head's oldest entry would be in the head if it still existed: it was deleted. Drop it now,
   * rather than at the next walk.
   */
  private pruneDeleted(head: AgentSummary[]): boolean {
    const oldest = head.reduce((last, agent) => (byRecent(agent, last) > 0 ? agent : last), head[0]);
    const listed = new Set(head.map(agent => agent.id));
    let removed = false;
    for (const [id, agent] of this.walked) {
      if (!listed.has(id) && byRecent(agent, oldest) <= 0) {
        this.walked.delete(id);
        removed = true;
      }
    }
    return removed;
  }

  private async walkPages() {
    const controller = new AbortController();
    this.walk = controller;
    // The first walk starts from nothing; a refresh keeps the last walk's answer until it has a new one.
    if (!this.walkedOnce) this.complete = false;
    this.publish();
    // Keep the old pages available during a refresh. A finished walk replaces them, pruning deleted agents.
    const fresh = new Map<string, AgentSummary>();
    let loaded = 0;
    let cursor: string | undefined;
    try {
      do {
        const { pagePath } = source;
        const path = cursor === undefined ? pagePath : `${pagePath}&cursor=${encodeURIComponent(cursor)}`;
        const page = await readPage(path, controller.signal);
        if (controller.signal.aborted) return;
        const batch = page.agents.slice(0, WALK_LIMIT - loaded);
        for (const agent of batch) {
          fresh.set(agent.id, agent);
          this.walked.set(agent.id, agent);
        }
        loaded += batch.length;
        this.serverTotal = page.total;
        cursor = page.nextCursor;
        if (cursor === undefined || loaded === WALK_LIMIT) {
          this.walked = fresh;
          this.complete = cursor === undefined && batch.length === page.agents.length;
          this.lastWalkAt = Date.now();
          this.walkedOnce = true;
          this.walkError = undefined;
          break;
        }
        this.publish();
      } while (true);
    } catch (error) {
      if (controller.signal.aborted) return;
      this.walkError = asApiError(error);
      // Try again from a head read a little later, not on every poll.
      this.lastWalkAt = Date.now() - WALK_REFRESH_MS + WALK_RETRY_MS;
    }
    this.walk = undefined;
    this.publish();
    if (this.walkAgain) {
      this.walkAgain = false;
      void this.read(true);
    }
  }

  dispose() {
    this.account.abort();
    this.walk?.abort();
  }
}

let index = new AgentIndex();
let accountId: string | undefined;
let interval: number | undefined;
let pollMs: number | undefined;

function updatePolling() {
  const previous = pollMs;
  pollMs = undefined;
  for (const ms of subscribers.values()) {
    if (ms !== undefined && ms > 0 && (pollMs === undefined || ms < pollMs)) pollMs = ms;
  }
  if (pollMs !== previous) {
    window.clearInterval(interval);
    interval = pollMs === undefined ? undefined : window.setInterval(() => {
      if (!document.hidden) void index.read();
    }, pollMs);
  }
  return pollMs !== undefined && (previous === undefined || pollMs < previous);
}

/** A tab shown again after a hidden while reads at once, if a poll fell due meanwhile. */
function onVisible() {
  if (!document.hidden && pollMs !== undefined && Date.now() - index.lastHeadAt >= pollMs) void index.read();
}

function subscribe(listener: () => void, ms?: number) {
  if (subscribers.size === 0) document.addEventListener("visibilitychange", onVisible);
  subscribers.set(listener, ms);
  const faster = updatePolling();
  if ((subscribers.size === 1 || faster) && Date.now() - index.lastHeadAt >= 2_000) void index.read();
  return () => {
    subscribers.delete(listener);
    updatePolling();
    if (subscribers.size === 0) document.removeEventListener("visibilitychange", onVisible);
  };
}

const snapshot = () => index.state;
const emptySnapshot = () => emptyState;
const noop = () => {};

export function useAgentIndex({ pollMs, enabled = true }: { pollMs?: number; enabled?: boolean } = {}) {
  const listen = useCallback((listener: () => void) => enabled ? subscribe(listener, pollMs) : noop, [enabled, pollMs]);
  const state = useSyncExternalStore(listen, enabled ? snapshot : emptySnapshot);
  return { ...state, reload: reloadAgentIndex };
}

export function reloadAgentIndex(): Promise<void> {
  return index.read(true);
}

/**
 * Reads the head again now, without forcing a walk: for a page that saw one agent change (an answered approval, a run
 * that ended), so the sidebar's count and the lists follow it before their next poll.
 */
export function refreshAgentIndex(): Promise<void> {
  return subscribers.size ? index.read() : Promise.resolve();
}

// Searches follow account changes without subscribing to the head or its polling interval.
const accountListeners = new Set<(restart: boolean) => void>();

function clearIndex(restart: boolean) {
  index.dispose();
  index = new AgentIndex();
  notify();
  accountListeners.forEach(listener => listener(restart));
}

export function setAgentIndexAccount(tenantId: string): void {
  if (accountId === tenantId) return;
  accountId = tenantId;
  clearIndex(true);
  if (subscribers.size) void index.read();
}

export function resetAgentIndex(): void {
  accountId = undefined;
  clearIndex(false);
  subscribers.clear();
  readListeners.clear();
  accountListeners.clear();
  updatePolling();
}

interface AgentSearchState {
  agents?: AgentSummary[];
  total?: number;
  loading: boolean;
  error?: ApiError;
}

export function useAgentSearch(prefix: string, enabled: boolean): AgentSearchState {
  const query = enabled ? prefix.trim() : "";
  const [result, setResult] = useState<{ query: string; account: AgentIndex; state: AgentSearchState }>();
  useEffect(() => {
    if (!query) {
      setResult(undefined);
      return;
    }
    let controller: AbortController | undefined;
    let timer: number | undefined;
    function cancel() {
      window.clearTimeout(timer);
      controller?.abort();
    }
    function search(restart: boolean) {
      cancel();
      const account = index;
      setResult({ query, account, state: { loading: restart } });
      if (!restart) return;
      controller = new AbortController();
      const { signal } = controller;
      timer = window.setTimeout(async () => {
        let state: AgentSearchState;
        try {
          const { agents, total } = await readPage(`${source.pagePath}&prefix=${encodeURIComponent(query)}`, signal);
          state = { agents, total, loading: false };
        } catch (error) {
          state = { error: asApiError(error), loading: false };
        }
        if (!signal.aborted) setResult({ query, account, state });
      }, 250);
    }
    search(true);
    accountListeners.add(search);
    return () => {
      cancel();
      accountListeners.delete(search);
    };
  }, [query]);
  return query && result?.query === query && result.account === index ? result.state : { loading: !!query };
}
