import { useMemo } from "react";
import { listAdmissionEvents } from "@/lib/client/admission";
import { columns, literal, sql, timeFilter } from "@/lib/client/analytics";
import { useGoals } from "@/lib/client/goals";
import { listErrorIssues } from "@/lib/client/issues";
import { useBudget } from "@/lib/client/budget";
import { useMe } from "@/lib/client/me";
import { useRead } from "@/lib/client/request";
import { summarizeRuns } from "@/lib/client/runs";
import { getSession, useSessions } from "@/lib/client/sessions";
import type { Bounds, RunsSummary, Session, SummaryEntry, SummaryQuery } from "@/lib/client/types";
import { rangeWindow, type HomeState } from "@/lib/home-state";
import { requester } from "@/lib/requester";
import { personFullName } from "../../sessions/model";
import { goalScope } from "../outcomes/people";
import { readDaily, readGoalWindow } from "./daily";

const additive = [
  "runs", "completed", "failed", "cancelled", "active", "costUsd", "inputTokens", "outputTokens",
  "cacheReadTokens", "cacheWriteTokens", "goalHits", "toolSteps", "toolErrors",
] as const;
type Entry = Pick<SummaryEntry, "key" | typeof additive[number]> &
  Partial<Pick<SummaryEntry, "distinctPeople" | "durationMs" | "firstTokenMs" | "conversion">>;
type Chunk = Pick<RunsSummary, "totals" | "truncated" | "scannedWindow">;
type Summary = { totals: Entry; complete: boolean; chunks: number };

// Percentiles and unique counts from individual chunks cannot be added.
function add(previous: Entry | undefined, row: SummaryEntry): Entry {
  const { distinctActors, failureRate, ...fields } = row;
  const sum: Entry = { ...fields, distinctPeople: undefined, durationMs: undefined, firstTokenMs: undefined, conversion: undefined };
  if (previous) for (const field of additive) sum[field] += previous[field];
  return sum;
}

export async function summarizeAll(query: SummaryQuery, signal?: AbortSignal,
  read: (q: SummaryQuery, signal?: AbortSignal) => Promise<Chunk> = summarizeRuns): Promise<Summary> {
  const first = await read(query, signal);
  if (!first.truncated) return { totals: first.totals, complete: true, chunks: 1 };
  // A truncated scan covers every run that started after its oldest start, but maybe not all the runs that share
  // that millisecond. So count the newer slice on its own (it fits in one scan), then continue from the boundary
  // millisecond inclusive: no run is counted twice or skipped.
  let totals: Entry | undefined;
  let page = first;
  let until = query.until;
  let chunks = 1;
  let complete = false;
  while (chunks < 21) {
    const boundary = page.scannedWindow.since;
    if (boundary + 1 >= until) break;
    signal?.throwIfAborted();
    const newer = await read({ ...query, since: boundary + 1, until }, signal);
    chunks++;
    if (newer.truncated) break;
    totals = add(totals, newer.totals);
    until = boundary + 1;
    page = await read({ ...query, until }, signal);
    chunks++;
    if (!page.truncated) {
      totals = add(totals, page.totals);
      complete = true;
      break;
    }
  }
  return { totals: totals ?? add(undefined, first.totals), complete, chunks };
}

type WindowQuery = Bounds & { agent?: string };

async function distinctPeople(query: WindowQuery & { failed?: boolean }, signal?: AbortSignal) {
  const agent = query.agent ? ` AND ${columns.agent} = ${literal(query.agent)}` : "";
  const failed = query.failed ? " AND status = 'failed'" : "";
  const statement = `SELECT COUNT(DISTINCT NULLIF(user_id, '')) AS people FROM runs WHERE ${timeFilter(query)}${agent}${failed}`;
  const { rows } = await sql<{ people: number | string }>(statement, 1, signal);
  const value = rows[0]?.people;
  if (value != null && /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value))) return Number(value);
}

export function useTopIssue({ since, until }: Bounds, failed: number) {
  const { data, error } = useRead(listErrorIssues, { since, until, limit: 5 });
  if (error || !data) return;
  const top = data.toSorted((a, b) => b.failedRunCount - a.failedRunCount)[0];
  if (top && top.failedRunCount >= 5 && top.failedRunCount >= failed * 0.25) return top;
}

export function useOverview({ range, day, agent, window }: HomeState) {
  // The picked window ends on the chosen day. Anchor its context to today, once per filter change.
  const context = useMemo(() => range === "today" ? rangeWindow("7d", window.until)
    : day ? rangeWindow(range, Date.now()) : window, [range, day, window]);
  const query = ({ since, until }: Bounds): SummaryQuery => ({ since, until, agent, groupBy: "model", limit: 1 });
  const now = query(window);
  const then = query({ since: window.prevSince, until: window.prevUntil });

  const current = useRead(summarizeAll, now);
  const previous = useRead(summarizeAll, then);
  const failedCurrent = useRead(summarizeAll, { ...now, status: "failed" });
  const people = useRead(distinctPeople, { since: now.since, until: now.until, agent }, {}, (current.data?.chunks ?? 0) > 1);
  const failedPeople = useRead(distinctPeople, { since: now.since, until: now.until, agent, failed: true }, {},
    (failedCurrent.data?.chunks ?? 0) > 1);
  const billing = useBudget();
  const goals = useGoals({ enabled: true });
  const hasGoals = goals.data?.some(goal => goal.enabled) ?? false;
  const sessions = hasGoals ? goalScope(goals.data ?? []) : undefined;
  const goalCurrent = useRead(readGoalWindow, { since: now.since, until: now.until, agent, sessions }, {}, hasGoals);
  const goalPrevious = useRead(readGoalWindow, { since: then.since, until: then.until, agent, sessions }, {}, hasGoals);
  // Wait for goal scope so even scoped goals share one daily query with the other three cards.
  const series = useRead(readDaily, {
    since: context.since, until: context.until, length: context.days.length, agent, sessions, hasGoals,
  }, {}, !goals.loading);
  const index = useSessions(undefined, { pollMs: 15_000 });

  return {
    index,
    newAccount: !current.error && current.data?.totals.runs === 0 && !index.error && index.data?.total === 0,
    current, previous: previous.data?.complete ? previous.data.totals : undefined,
    people: current.data?.totals.distinctPeople ?? people.data,
    failedPeople: failedCurrent.data?.totals.distinctPeople ?? failedPeople.data,
    billing: billing.data, hasGoals,
    // Some goal applies to only some sessions, so its people are a subset of everyone's.
    goalScoped: sessions === undefined || sessions.length > 0,
    goalLoading: goals.loading || goalCurrent.loading,
    goalError: !!goals.error || !!goalCurrent.error,
    goal: goalCurrent.data, previousGoal: goalPrevious.data,
    series, seriesLoading: goals.loading || series.loading,
  };
}

export type Overview = ReturnType<typeof useOverview>;

async function queuedAtLimit({ since, until }: Bounds, signal?: AbortSignal) {
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const { events, nextCursor } = await listAdmissionEvents({ since, until, kind: "queued", limit: 200, cursor }, signal);
    const queued = events.filter(event => event.detail !== "rate_limit");
    if (queued.length) {
      const { at, limitValue: limit } = queued[0];
      return { at, limit: queued.every(event => event.limitValue === limit) ? limit : undefined };
    }
    if (!nextCursor) break;
    cursor = nextCursor;
  }
}

const oldestFirst = (a: Session, b: Session) => (a.lastRun?.at ?? Infinity) - (b.lastRun?.at ?? Infinity);
type Kinds = { approval: number; question: number; summary?: string; question_text?: string; actor?: string; requester?: ReturnType<typeof requester> };

/** The oldest waiting request: its session, the person, and the approval's summary or else the question. */
function oldestRequest(session: Session, kinds?: Kinds) {
  const text = kinds?.summary ?? kinds?.question_text;
  if (!text) return;
  const person = kinds?.requester ? undefined : personFullName(kinds?.actor, session.key);
  return { id: session.id, person, requester: kinds?.requester, text };
}

async function waitingKinds(ids: string[], signal?: AbortSignal) {
  const details = await Promise.all(ids.map(id => getSession(id, signal)));
  const kinds = new Map<string, Kinds>();
  for (const { id, lastRun } of details) {
    const pending = lastRun?.inputs.filter(input => input.status === "pending");
    if (!pending?.length) return;
    const counts = { approval: 0, question: 0 };
    for (const input of pending) counts[input.kind]++;
    const asked = pending.map(input => input.kind === "question" && typeof (input.prompt?.question ?? input.prompt?.message) === "string" ? String(input.prompt?.question ?? input.prompt?.message).trim() : "").find(Boolean);
    const actor = lastRun?.actor;
    const prompt = pending.find(input => input.kind === "approval" &&
      typeof input.prompt?.summary === "string" && input.prompt.summary.trim())?.prompt;
    const summary = typeof prompt?.summary === "string" ? prompt.summary.trim() : undefined;
    kinds.set(id, { ...counts, ...(summary && { summary, requester: requester(prompt?.person) }), ...(asked && { question_text: asked }), ...(actor && { actor }) });
  }
  return kinds;
}

function splitWaiting(waiting: Session[], count: number | undefined, agent?: string, kinds?: Map<string, Kinds>) {
  if (!kinds || kinds.size !== count || waiting.length !== count) return;
  const result = { approval: 0, question: 0 };
  for (const session of waiting) {
    const pending = kinds.get(session.id);
    if (!pending) return;
    if (agent && session.agent !== agent) continue;
    result.approval += pending.approval;
    result.question += pending.question;
  }
  return result;
}

export function isActive(session: Session) {
  return session.state === undefined ? !!session.isRunning : session.state === "active";
}

export function isWaiting(session: Session) {
  return session.state === undefined ? !!session.waitingForAnswer : session.state === "waiting";
}

export function useLiveSessions({ agent, window: { since, until } }: HomeState, index: Overview["index"]) {
  const me = useMe({ pollMs: 15_000 });
  const queue = useRead(queuedAtLimit, { since, until });
  const sessions = index.data?.sessions ?? [];
  const filter = index.data?.complete ? agent : undefined;
  const running = sessions.filter(isActive).sort(oldestFirst);
  const mine = filter ? running.filter(row => row.agent === filter) : [];
  const waiting = sessions.filter(isWaiting).sort(oldestFirst);
  const ids = waiting.slice(0, 12).map(row => row.id);
  // Keep the request order oldest first, but changing timestamps alone shouldn't poll the details.
  const idSet = JSON.stringify([...ids].sort());
  const requestIds = useMemo(() => ids, [idSet]);
  const kinds = useRead(waitingKinds, requestIds, {}, ids.length > 0);
  const count = index.data?.complete ? waiting.length : index.data?.counts?.waitingForAnswer;
  const busy = me.data?.busySessions;
  const shown = filter ? waiting.filter(row => row.agent === filter) : waiting;
  // Only when every waiting session is in hand can the oldest be named.
  const oldest = waiting.length === count ? shown[0]?.lastRun?.at : undefined;
  // The index lists the most recent sessions first, so the newest run is on this page.
  const lastRun = Math.max(0, ...sessions.filter(row => !filter || row.agent === filter).map(row => row.lastRun?.at ?? 0));
  return {
    loading: me.loading || index.loading,
    error: !!me.error || !!index.error || (!me.loading && !busy),
    busy, agent: filter,
    active: filter ? mine.length : busy?.active,
    slots: filter ? [...mine, ...running.filter(row => row.agent !== filter)] : running,
    waiting: filter ? waiting.filter(row => row.agent === filter).length : count,
    split: splitWaiting(waiting, count, filter, kinds.data),
    queue: queue.data, now: Date.now(),
    oldestWaitingAt: oldest, lastRunAt: lastRun || undefined,
    // What the oldest one wants approved, in the words its tool gave it.
    oldest: oldest !== undefined && shown[0] ? oldestRequest(shown[0], kinds.data?.get(shown[0].id)) : undefined,
  };
}

export type LiveSessions = ReturnType<typeof useLiveSessions>;
