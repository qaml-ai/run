import { isAnalyticsUnavailable } from "@/lib/client/analytics";
import { listGoals, useGoals } from "@/lib/client/goals";
import { listIssues } from "@/lib/client/issues";
import { useRead } from "@/lib/client/request";
import { listRuns, summarizeRuns } from "@/lib/client/runs";
import type { Goal, Run, RunFilters, RunsSummary } from "@/lib/client/types";
import { usualRange, type UsualRange } from "@/lib/usual-range";
import { completeSessions } from "../goal-sessions";
import { runDays } from "../run-days";

export type Scope = { since: number; until: number; agent?: string };
type Comparison = { current: Scope; previous: Scope };

export type Period = Endings & { reachedRuns: number; rate: number | null };
export type Totals = { current: Period; previous: Period };

function summary(filters: RunFilters, signal?: AbortSignal) {
  return summarizeRuns({ ...filters, groupBy: "model" }, signal);
}

function rate(reachedRuns: number, runs: number) {
  return runs === 0 ? null : reachedRuns / runs;
}

function ended({ totals, truncated }: RunsSummary) {
  const { runs, completed, failed, cancelled, active, goalHits } = totals;
  return { runs, completed, failed, stopped: cancelled, active, goalHits, truncated };
}

export type Endings = ReturnType<typeof ended>;
type TotalsQuery = Comparison & { endings?: { current: Endings; previous: Endings } };

// A single run can hit several goals. Count it only once in the numerator.
// Either side of a fraction can be clipped independently by the run index.
export async function readTotals(q: TotalsQuery, signal?: AbortSignal): Promise<Totals> {
  async function period(key: keyof Comparison): Promise<Period> {
    const [all, reached] = await Promise.all([
      q.endings?.[key] ?? summary(q[key], signal).then(ended),
      summary({ ...q[key], goalHit: true }, signal),
    ]);
    const reachedRuns = reached.counts.matchedRuns;
    const truncated = all.truncated || reached.truncated;
    return { ...all, reachedRuns, truncated, rate: truncated ? null : rate(reachedRuns, all.runs) };
  }
  const [current, previous] = await Promise.all([period("current"), period("previous")]);
  return { current, previous };
}

export type ChartDay = {
  day: string; runs: number | null; reachedRuns: number | null; rate: number | null; inRange: boolean;
};
/** `unavailable`: analytics, which splits runs into local days, couldn't answer for some of the days. */
export type Daily = { days: ChartDay[]; usual?: UsualRange; truncated: boolean; unavailable: boolean };
export type DailyQuery = {
  days: string[]; inRange: string[]; until: number; usualDays: string[]; agent?: string;
};

export async function readDaily(q: DailyQuery, signal?: AbortSignal): Promise<Daily> {
  const first = q.usualDays[0] ?? q.days[0];
  const [year, month, date] = first.split("-").map(Number);
  const { rows, truncated, unavailable } = await runDays({
    since: +new Date(year, month - 1, date), until: q.until, agent: q.agent,
  }, signal);
  const counts = new Map(rows.map(row => [row.day, row]));
  const selected = new Set(q.inRange);
  function dayCounts(day: string) {
    const inRange = selected.has(day);
    if (unavailable || truncated) return { day, inRange, runs: null, reachedRuns: null, rate: null };
    const row = counts.get(day);
    const runs = Number(row?.runs ?? 0);
    const reachedRuns = Number(row?.reached ?? 0);
    return { day, inRange, runs, reachedRuns, rate: rate(reachedRuns, runs) };
  }
  const usual = usualRange(q.usualDays.flatMap(day => dayCounts(day).rate ?? []));
  return { days: q.days.map(dayCounts), usual, truncated, unavailable };
}

export const useDaily = (q: DailyQuery, enabled: boolean) => useRead(readDaily, q, {}, enabled);

export type Conversion = { eligibleRuns: number; reachedRuns: number; rate: number | null; truncated: boolean };
export type GoalRow = { goal: Goal; current: Conversion; previous: Conversion };

async function readConversion(scope: Scope, goal: string, signal?: AbortSignal): Promise<Conversion> {
  const { totals, truncated } = await summary({ ...scope, goal }, signal);
  if (!totals.conversion && totals.runs && !truncated) throw new Error("Missing conversion for goal " + goal);
  const eligibleRuns = totals.conversion?.eligibleRuns ?? 0;
  const reachedRuns = totals.conversion?.convertedRuns ?? 0;
  return { eligibleRuns, reachedRuns, rate: truncated ? null : rate(reachedRuns, eligibleRuns), truncated };
}

async function readConversions(q: Comparison, goal: string, signal?: AbortSignal) {
  const [current, previous] = await Promise.all([
    readConversion(q.current, goal, signal), readConversion(q.previous, goal, signal),
  ]);
  return { current, previous };
}

export function activeGoal(row: GoalRow, agent?: string) {
  return !agent || row.current.truncated || row.previous.truncated || !!(row.current.reachedRuns || row.previous.reachedRuns);
}

export async function readGoalRows(q: Comparison & { goals?: Goal[] }, signal?: AbortSignal): Promise<GoalRow[]> {
  const goals = q.goals ?? await listGoals({ enabled: true }, signal);
  const rows = await Promise.all(goals.filter(goal => goal.enabled).map(async goal => ({
    goal, ...await readConversions(q, goal.slug, signal),
  })));
  return rows.filter(({ current, previous }) =>
    current.truncated || previous.truncated || current.eligibleRuns > 0 || previous.eligibleRuns > 0);
}

function bySession(scope: Scope, signal?: AbortSignal) {
  return summarizeRuns({ ...scope, groupBy: "session", limit: 200 }, signal);
}

// How runs ended needs just the current summary. Reuse both periods' session
// groups to skip goals outside this filter, without guessing from a cut list.
export function useOutcomes(q: Comparison) {
  const list = useGoals({ enabled: true });
  const enabled = list.data?.filter(goal => goal.enabled) ?? [];
  const current = useRead(bySession, q.current);
  const previous = useRead(bySession, q.previous, {}, enabled.length > 0);
  const now = current.data && completeSessions(current.data);
  const then = previous.data && completeSessions(previous.data);
  const sessions = now && then && new Set([...now, ...then].flatMap(group => [group.key, group.sessionKey]));
  const goals = enabled.filter(goal => !sessions || (goal.session ? sessions.has(goal.session) : sessions.size > 0));
  const waiting = list.loading || (enabled.length > 0 && (current.loading || previous.loading));
  const rows = useRead(readGoalRows, { ...q, goals }, {}, !waiting && !list.error);
  const active = rows.data?.filter(row => activeGoal(row, q.current.agent)) ?? [];
  const endings = current.data && previous.data && { current: ended(current.data), previous: ended(previous.data) };
  const totals = useRead(readTotals, { ...q, endings }, {}, !!active.length && !!endings);
  return {
    ended: { ...current, data: current.data && ended(current.data) },
    goals: { ...rows, loading: waiting || rows.loading, error: list.error ?? rows.error, reload: list.error ? list.reload : rows.reload },
    active,
    totals: {
      ...totals, error: current.error ?? previous.error ?? totals.error,
      reload: current.error ? current.reload : previous.error ? previous.reload : totals.reload,
    },
  };
}

/** `truncated`: the summary stopped before reading every run, so the people can't be counted exactly. */
export type NewPeople = { people: number; reached: number; truncated: boolean };

export async function readNewPeople(q: Scope, signal?: AbortSignal): Promise<NewPeople> {
  const filters: RunFilters = { ...q, personFirstSeenSince: q.since, personFirstSeenUntil: q.until };
  const [all, reached] = await Promise.all([
    summary(filters, signal), summary({ ...filters, goalHit: true }, signal),
  ]);
  return {
    people: all.counts.distinctPeople, reached: reached.counts.distinctPeople, truncated: all.truncated || reached.truncated,
  };
}

export const useNewPeople = (q: Scope, enabled: boolean) => useRead(readNewPeople, q, {}, enabled);

/** The conversion counts runs, without a separate people count for the sample. */
export type RunSample = { runs: Run[]; count: number; people: number | null; truncated?: boolean };
/** `session` is the goal's own scope, if it has one: a miss only counts inside it. */
export type GoalDetailQuery = {
  slug: string; current: Scope; previous: Scope; tool?: string; missesAreTries: boolean; session?: string;
};
export type GoalDetail = {
  current: Conversion; previous: Conversion; reached: RunSample; stuck?: RunSample; misses?: RunSample;
};

async function readMisses(filters: RunFilters, signal?: AbortSignal): Promise<RunSample> {
  const [sum, { runs }] = await Promise.all([summary(filters, signal), listRuns({ ...filters, limit: 5 }, signal)]);
  return { runs, count: sum.counts.matchedRuns, people: sum.counts.distinctPeople, truncated: sum.truncated };
}

export async function readGoalDetail(q: GoalDetailQuery, signal?: AbortSignal): Promise<GoalDetail> {
  const goal = { ...q.current, goal: q.slug };
  // goalHit=false keeps runs outside a scoped goal's session, so name the session.
  const missed = { ...goal, goalHit: false, ...(q.session && { session: q.session }) };
  const [{ current, previous }, { runs }, stuck, misses] = await Promise.all([
    readConversions(q, q.slug, signal),
    listRuns({ ...goal, goalHit: true, limit: 5 }, signal),
    q.tool ? readMisses({ ...missed, tool: q.tool }, signal) : undefined,
    q.missesAreTries ? readMisses(missed, signal) : undefined,
  ]);
  return {
    current, previous, reached: { runs, count: current.reachedRuns, people: null, truncated: current.truncated },
    ...(stuck && { stuck }), ...(misses && { misses }),
  };
}

export const useGoalDetail = (q: GoalDetailQuery, enabled = true) => useRead(readGoalDetail, q, {}, enabled);

export type ToolIssue = { key: string; summary: string; people: number; failedRuns: number };

export async function readToolIssues(q: Scope & { tool: string }, signal?: AbortSignal): Promise<ToolIssue[] | undefined> {
  // Issues can filter by session, but not by an agent slug. The server orders by errors; rank by people here.
  const { since, until, tool } = q;
  try {
    const { issues } = await listIssues({ since, until, tool, limit: 50 }, signal);
    return issues.sort((a, b) => b.affectedPeople - a.affectedPeople).slice(0, 3).map(issue => ({
      key: issue.key, summary: issue.sampleSummary || issue.toolName + ": " + issue.category,
      people: issue.affectedPeople, failedRuns: issue.failedRunCount,
    }));
  } catch (error) {
    if (isAnalyticsUnavailable(error)) return undefined;
    throw error;
  }
}

export const useToolIssues = (q: Scope & { tool: string }, enabled = true) => useRead(readToolIssues, q, {}, enabled);
