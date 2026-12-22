import { useMemo } from "react";
import { elicitation, questionOf } from "@/lib/elicitation";
import { listAdmissionEvents } from "@/lib/client/admission";
import { columns, sql } from "@/lib/client/analytics";
import { useGoals } from "@/lib/client/goals";
import { useBudget } from "@/lib/client/budget";
import { useMe } from "@/lib/client/me";
import { useRead } from "@/lib/client/request";
import { getSession, useSessions } from "@/lib/client/sessions";
import type { Bounds, Session } from "@/lib/client/types";
import { rangeWindow, type HomeState } from "@/lib/home-state";
import { requester } from "@/lib/requester";
import { personFullName } from "../../sessions/model";
import { endedTotals, endedWhere } from "../ended";
import { nearestRank, type Bucket } from "../usage/percentiles";
import { readRows } from "../usage/queries";
import { goalScope } from "../outcomes/people";
import { firstDayEnd } from "../usage/queries";
import { readDaily, readGoalWindow } from "./daily";

type WindowQuery = Bounds & { agent?: string };

async function typicalReply(query: WindowQuery, signal?: AbortSignal) {
  const histogram = await readRows<Bucket>(after => `SELECT r.duration_ms AS value, COUNT(*) AS n
    FROM runs r WHERE ${endedWhere(query)} AND r.duration_ms IS NOT NULL
    ${after ? "AND r.duration_ms > " + Number(after.value) : ""} GROUP BY 1 ORDER BY 1`, signal);
  return nearestRank(histogram, .5);
}

async function leadingIssue(query: Bounds, signal?: AbortSignal) {
  // The denominator is failed runs ending in this window. Count each such
  // run once per issue, wherever in the run the error happened.
  const page = await sql<{ issue_key: string; n: number }>(`SELECT e.issue_key, COUNT(DISTINCT r.run_id) AS n
    FROM runs r JOIN errors e ON e.run_id = r.run_id AND e.${columns.sessionId} = r.${columns.sessionId}
    WHERE ${endedWhere({ ...query, status: "failed" })} GROUP BY 1 ORDER BY n DESC, 1 LIMIT 1`, 1, signal);
  const top = page.rows[0];
  if (top && !page.coverage.sampled && !page.coverage.unavailableTables?.length) return { key: top.issue_key, failedRunCount: Number(top.n) };
}

export function useTopIssue({ since, until }: Bounds, failed: number) {
  const { data } = useRead(leadingIssue, { since, until }, {}, failed >= 5);
  if (data && data.failedRunCount >= 5 && data.failedRunCount >= failed * 0.25) return data;
}

export function useOverview({ range, day, agent, window }: HomeState) {
  // The picked window ends on the chosen day. Anchor its context to today, once per filter change.
  const context = useMemo(() => range === "today" ? rangeWindow("7d", window.until)
    : day && day !== window.days.at(-1) ? rangeWindow(range, Date.now()) : window, [range, day, window]);
  const now = { since: window.since, until: window.until, agent };
  const then = { since: window.prevSince, until: window.prevUntil, agent };
  const current = useRead(endedTotals, now);
  const previous = useRead(endedTotals, then);
  const typical = useRead(typicalReply, now);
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
  // The previous period is only a fair comparison when recording began by its first day. Until the daily read says so,
  // no comparison shows, so a claim is never made and then taken back.
  const start = series.data?.dataStart;
  const known = series.data !== undefined;
  const compare = known && (start === undefined || start < firstDayEnd(window.prevSince));
  const recordedSince = known && start !== undefined && !compare ? start : undefined;

  return {
    index,
    newAccount: !current.error && current.data?.runs === 0 && !index.error && index.data?.total === 0,
    current, previous: compare ? previous.data : undefined, compare, recordedSince, p50: typical.data,
    people: current.data?.people, failedPeople: current.data?.failedPeople,
    billing: billing.data, hasGoals,
    // Some goal applies to only some sessions, so its people are a subset of everyone's.
    goalScoped: sessions === undefined || sessions.length > 0,
    goalLoading: goals.loading || goalCurrent.loading,
    goalError: !!goals.error || !!goalCurrent.error,
    goal: goalCurrent.data, previousGoal: compare ? goalPrevious.data : undefined,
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
type Kinds = { approval: number; question: number; signIn: number; summary?: string; question_text?: string; actor?: string; requester?: ReturnType<typeof requester> };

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
    const counts = { approval: 0, question: 0, signIn: 0 };
    for (const input of pending) counts[elicitation(input.prompt)?.mode === "url" ? "signIn" : input.kind]++;
    const asked = pending.map(input => input.kind === "question" ? questionOf(input.prompt) : "").find(Boolean);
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
  const result = { approval: 0, question: 0, signIn: 0 };
  for (const session of waiting) {
    const pending = kinds.get(session.id);
    if (!pending) return;
    if (agent && session.agent !== agent) continue;
    result.approval += pending.approval;
    result.question += pending.question;
    result.signIn += pending.signIn;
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
