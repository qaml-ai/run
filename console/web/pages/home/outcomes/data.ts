import type { ListRun } from "@/components/obs/drawers/run-list";
import { isAnalyticsUnavailable, literal, sql } from "@/lib/client/analytics";
import { listGoals, useGoals } from "@/lib/client/goals";
import { listIssues } from "@/lib/client/issues";
import { useRead } from "@/lib/client/request";
import type { Goal } from "@/lib/client/types";
import { usualRange, type UsualRange } from "@/lib/usual-range";
import { ClippedTotals, endedRows, endedTotals, endedWhere, newPeople, type EndedFilter } from "../ended";
import { parseCount, requireComplete } from "../usage/queries";
import { readGoalPeople, readGoalPeopleDaily, type GoalPeople, type PeopleRate } from "./people";

export type Scope = { since: number; until: number; agent?: string };
type Comparison = { current: Scope; previous: Scope };

function rate(reachedRuns: number, runs: number) {
  return runs === 0 ? null : reachedRuns / runs;
}

export async function readEnded(q: Scope, signal?: AbortSignal) {
  try {
    const { runs, completed, failed, cancelled, handedOff, costUsd } = await endedTotals(q, signal);
    return { runs, completed, failed, stopped: cancelled, handedOff, costUsd, active: 0, truncated: false };
  } catch (error) {
    if (!(error instanceof ClippedTotals)) throw error;
    return { runs: 0, completed: 0, failed: 0, stopped: 0, active: 0, handedOff: undefined, costUsd: 0, truncated: true };
  }
}

export type Endings = Awaited<ReturnType<typeof readEnded>>;
export type ChartDay = {
  day: string; inRange: boolean; people: number | null; reached: number | null; rate: number | null;
};
export type Daily = { days: ChartDay[]; usual?: UsualRange; truncated: boolean; unavailable: boolean };
export type DailyQuery = {
  days: string[]; inRange: string[]; until: number; usualDays: string[]; agent?: string; goals?: Goal[];
};

export async function readDaily(q: DailyQuery, signal?: AbortSignal): Promise<Daily> {
  const selected = new Set(q.inRange);
  // The chart's context days overlap the end of the usual range. Read each local day once.
  const days = [...new Set([...q.usualDays, ...q.days])].sort();
  try {
    const goals = q.goals ?? await listGoals({ enabled: true }, signal);
    const series = await readGoalPeopleDaily({ days, goals, until: q.until, agent: q.agent }, signal);
    const byDay = new Map(series.map(row => [row.day, row]));
    const rates = q.usualDays.map(day => byDay.get(day)!.rate).filter(value => value !== null);
    return {
      days: q.days.map(day => {
        const { people, reached, rate } = byDay.get(day)!;
        return { day, inRange: selected.has(day), people, reached, rate };
      }),
      usual: usualRange(rates), truncated: false, unavailable: false,
    };
  } catch (error) {
    if (!isAnalyticsUnavailable(error)) throw error;
    return {
      days: q.days.map(day => ({ day, inRange: selected.has(day), people: null, reached: null, rate: null })),
      truncated: false, unavailable: true,
    };
  }
}

export const useDaily = (q: DailyQuery, enabled = true) => useRead(readDaily, q, {}, enabled);

export type GoalRow = { goal: Goal; current: PeopleRate; previous: PeopleRate };
export type GoalRows = { rows: GoalRow[]; current: GoalPeople; previous: GoalPeople };

export async function readGoalRows(q: Comparison & { goals?: Goal[] }, signal?: AbortSignal): Promise<GoalRows> {
  const goals = q.goals ?? await listGoals({ enabled: true }, signal);
  const [current, previous] = await Promise.all([
    readGoalPeople({ ...q.current, goals }, signal), readGoalPeople({ ...q.previous, goals }, signal),
  ]);
  const active = (period: PeopleRate) => (period.eligible ?? 0) > 0 || period.reached > 0;
  const rows = goals.filter(goal => goal.enabled).map(goal => ({
    goal, current: current.goals[goal.slug], previous: previous.goals[goal.slug],
  })).filter(row => active(row.current) || active(row.previous));
  return { rows, current, previous };
}

export function useGoalRows(q: Comparison) {
  // The chart needs the full list, even goals without a row in the two selected windows.
  const goals = useGoals({ enabled: true });
  const table = useRead(readGoalRows, { ...q, goals: goals.data }, {}, !!goals.data);
  return {
    ...table, goals: goals.data, loading: goals.loading || table.loading, error: goals.error ?? table.error,
    reload: goals.error ? goals.reload : table.reload,
  };
}

export type Conversion = { eligibleRuns: number; reachedRuns: number; rate: number | null; truncated: boolean };

async function readConversion(scope: Scope, goal: string, session?: string, signal?: AbortSignal): Promise<Conversion> {
  const page = await sql<{ eligible: number; hits: number }>(`SELECT COUNT(*) AS eligible,
    COUNT(CASE WHEN r.run_id IN (SELECT run_id FROM outcomes WHERE goal_slug = ${literal(goal)}) THEN 1 END) AS hits
    FROM runs r WHERE ${endedWhere({ ...scope, session })}`, 1, signal);
  if (page.cut || page.truncated || page.coverage.truncated) {
    return { eligibleRuns: 0, reachedRuns: 0, rate: null, truncated: true };
  }
  requireComplete(page);
  const eligibleRuns = parseCount(page.rows[0]?.eligible), reachedRuns = parseCount(page.rows[0]?.hits);
  return { eligibleRuns, reachedRuns, rate: rate(reachedRuns, eligibleRuns), truncated: false };
}

export const useEnded = (q: Scope) => useRead(readEnded, q);

export const readNewPeople = newPeople;
export type NewPeople = Awaited<ReturnType<typeof newPeople>>;
export const useNewPeople = (q: Scope, enabled: boolean) => useRead(readNewPeople, q, {}, enabled);

/** The conversion counts runs, without a separate people count for the sample. */
export type RunSample = { runs: ListRun[]; count: number; people: number | null; truncated?: boolean };
/** `session` is the goal's own scope, if it has one: a miss only counts inside it. */
export type GoalDetailQuery = {
  slug: string; current: Scope; previous: Scope; tool?: string; missesAreTries: boolean; session?: string;
};
export type GoalDetail = {
  current: Conversion; previous: Conversion; reached: RunSample; stuck?: RunSample; misses?: RunSample;
};

async function readMisses(filters: EndedFilter, signal?: AbortSignal): Promise<RunSample> {
  try {
    const [sum, runs] = await Promise.all([endedTotals(filters, signal), endedRows(filters, 5, signal)]);
    return { runs, count: sum.runs, people: sum.people, truncated: false };
  } catch (error) {
    if (!(error instanceof ClippedTotals)) throw error;
    return { runs: [], count: 0, people: null, truncated: true };
  }
}

export async function readGoalDetail(q: GoalDetailQuery, signal?: AbortSignal): Promise<GoalDetail> {
  const goal = { ...q.current, session: q.session, goal: q.slug };
  const missed = { ...goal, goalHit: false };
  const [current, previous, runs, stuck, misses] = await Promise.all([
    readConversion(q.current, q.slug, q.session, signal),
    readConversion(q.previous, q.slug, q.session, signal),
    endedRows({ ...goal, goalHit: true }, 5, signal),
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
