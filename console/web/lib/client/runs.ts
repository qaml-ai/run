import { useMemo } from "react";
import { accountMap } from "@/lib/account-session";
import { fromRecordedRun, fromRun, type ListRun } from "@/components/obs/drawers/run-list";
import { api } from "./api";
import { useRead } from "./request";
import type {
  HistoryMessage, Poll, RecordedRuns, RecordedRunsQuery, Run, RunErrorsQuery, RunFilters, RunLookup, RunQuery,
  Runs, RunsQuery, SummaryQuery,
} from "./types";

export const { summarizeRuns, requiresRunSession, getRun, listHistory, listRunErrors } = api;

type KnownRun = { sessionId: string; run?: Run };
const recent = accountMap<string, KnownRun>();

export function knownRun(runId: string): KnownRun | undefined {
  return recent.get(runId);
}

function remember(id: string, sessionId: string, run?: Run) {
  const previous = recent.get(id);
  recent.delete(id);
  // A warehouse lookup shouldn't discard the richer index row.
  recent.set(id, run ? { sessionId, run } : previous?.sessionId === sessionId ? previous : { sessionId });
  if (recent.size > 2000) recent.delete(recent.keys().next().value!);
}

/** A run this console just started or reached: its session is known, so the drawer reads it by the session route. The
 *  flat run lookup can answer 404 for a moment, until the run is indexed. */
export function rememberRun(id: string, sessionId: string) {
  remember(id, sessionId);
}

export async function listRuns(query: RunsQuery, signal?: AbortSignal): Promise<Runs> {
  const page = await api.listRuns(query, signal);
  for (const run of page.runs) remember(run.id, run.sessionId, run);
  return page;
}

export async function findRuns(query: RecordedRunsQuery, signal?: AbortSignal): Promise<RecordedRuns> {
  const page = await api.findRuns(query, signal);
  for (const run of page.runs) remember(run.id, run.sessionId);
  return page;
}

export async function locateRun(runId: string, signal?: AbortSignal): Promise<{ sessionId: string } | null> {
  const match = knownRun(runId) ?? (await findRuns({ ids: [runId], limit: 1 }, signal)).runs[0];
  return match ? { sessionId: match.sessionId } : null;
}

// Backward pages are themselves chronological. Walk them newest first so callers can stop mid-page.
async function* newestMessages(session: string, maxMessages: number, maxPages: number, signal?: AbortSignal) {
  let before: number | "latest" = "latest";
  for (let page = 0; page < maxPages && maxMessages > 0 && !signal?.aborted; page++) {
    const limit = Math.min(200, maxMessages);
    const { messages, nextBefore } = await listHistory({ session, before, limit }, signal);
    for (let i = messages.length - 1; i >= 0 && maxMessages > 0; i--, maxMessages--) yield messages[i];
    if (!nextBefore || (before !== "latest" && nextBefore >= before)) break;
    before = nextBefore;
  }
}

type RunMessagesQuery = RunQuery & { historyAfter?: number };

export async function readRunMessages({ session, run, historyAfter }: RunMessagesQuery, signal?: AbortSignal): Promise<HistoryMessage[]> {
  const result: HistoryMessage[] = [];
  if (historyAfter === undefined) {
    for await (const message of newestMessages(session, 1000, 5, signal)) {
      if (message.runId === run) result.push(message);
      else if (result.length && message.runId) break;
    }
    return result.reverse();
  }

  let after = historyAfter;
  while (!signal?.aborted) {
    const { messages, nextAfter } = await listHistory({ session, after, limit: 200 }, signal);
    for (const message of messages) {
      if (message.runId === run) result.push(message);
      else if (message.role === "user" && message.runId) return result;
    }
    if (messages.length < 200 || nextAfter === null || nextAfter <= after) break;
    after = nextAfter;
  }
  return result;
}

export async function readRunTitles(session: string, signal?: AbortSignal): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  for await (const { role, runId, text } of newestMessages(session, 500, Infinity, signal)) {
    // Earlier user messages replace later ones, including across a page boundary.
    if (role === "user" && runId && text !== undefined) titles.set(runId, text);
  }
  return titles;
}

async function readTitles(cache: Map<string, Map<string, string>>, sessions: string[], signal?: AbortSignal) {
  const titles = new Map<string, string>();
  const pending = new Set(sessions).values();
  async function worker() {
    for (const session of pending) {
      if (signal?.aborted) return;
      const entries = cache.get(session) ?? await readRunTitles(session, signal);
      signal?.throwIfAborted();
      cache.set(session, entries);
      for (const [id, text] of entries) titles.set(id, text);
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  return titles;
}

export const useRuns = (query: RunsQuery, options?: Poll) => useRead(listRuns, query, options);
export const useRunsSummary = (query: SummaryQuery, options?: Poll) => useRead(summarizeRuns, query, options);
export const useRun = (query: RunLookup | undefined, options?: Poll) => useRead(getRun, query!, options, !!query);
export const useRunMessages = (query: RunMessagesQuery | undefined, options?: Poll) =>
  useRead(readRunMessages, query!, options, !!query);
export const useRunErrors = (query: RunErrorsQuery | undefined, options?: Poll) =>
  useRead(listRunErrors, query!, options, !!query);
export const useRecordedRuns = (query: RecordedRunsQuery | undefined, options?: Poll) =>
  useRead(findRuns, query!, options, !!query);
export function useRunTitles(sessions: string[]) {
  const read = useMemo(() => readTitles.bind(null, new Map()), []);
  return useRead(read, sessions);
}

export type RunListSource =
  | { kind: "index"; query: RunFilters }
  | { kind: "recorded"; query: Omit<RecordedRunsQuery, "limit" | "offset"> };

type RunList = {
  runs: ListRun[]; total: number; byStatus: RecordedRuns["byStatus"] & { active?: number };
  byAgent?: RecordedRuns["byAgent"]; truncated: boolean;
};

async function indexRows(query: RunFilters, shown: number, signal?: AbortSignal) {
  let page = await listRuns({ ...query, limit: Math.min(shown, 200) }, signal);
  const runs = [...page.runs];
  while (runs.length < shown && page.nextCursor && !signal?.aborted) {
    page = await listRuns({ ...query, limit: 200, cursor: page.nextCursor }, signal);
    runs.push(...page.runs);
  }
  return runs.slice(0, shown).map(fromRun);
}

async function readRunList(previous: RunList | undefined, { source, shown }: { source: RunListSource; shown: number }, signal?: AbortSignal): Promise<RunList> {
  if (source.kind === "recorded") {
    // Back can restore more than one SQL page. Show more needs only the new rows.
    const runs = previous && previous.runs.length < shown ? [...previous.runs] : [];
    for (;;) {
      const limit = Math.min(shown - runs.length, 1000);
      const page = await findRuns({ ...source.query, limit, offset: runs.length }, signal);
      signal?.throwIfAborted();
      runs.push(...page.runs.map(fromRecordedRun));
      if (page.runs.length < limit || runs.length >= shown || runs.length >= page.total) {
        const { total, byStatus, byAgent, truncated } = page;
        return { runs, total, byStatus, byAgent, truncated };
      }
    }
  }
  const [runs, summary] = await Promise.all([
    indexRows(source.query, shown, signal),
    summarizeRuns({ ...source.query, groupBy: "model" }, signal),
  ]);
  const { runs: total, completed, failed, cancelled, active } = summary.totals;
  return { runs, total, byStatus: { completed, failed, cancelled, active }, truncated: summary.truncated };
}

export function useRunList(source: RunListSource, shown: number, enabled = true) {
  const read = useMemo(() => {
    let previous: RunList | undefined;
    return async (query: { source: RunListSource; shown: number }, signal?: AbortSignal) => {
      const page = await readRunList(previous, query, signal);
      if (query.source.kind === "recorded" && !signal?.aborted) previous = page;
      return page;
    };
  }, [JSON.stringify(source)]);
  const { data, loading, error, reload } = useRead(read, { source, shown }, {}, enabled);
  return {
    runs: data?.runs ?? [], total: data?.total, byStatus: data?.byStatus, byAgent: data?.byAgent,
    truncated: data?.truncated ?? false, loading, error, reload,
  };
}
