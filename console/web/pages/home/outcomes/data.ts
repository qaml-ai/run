import { isAnalyticsUnavailable } from "@/lib/client/analytics";
import { listGoals } from "@/lib/client/goals";
import { listIssues } from "@/lib/client/issues";
import { useRead, type ApiError } from "@/lib/client/request";
import { listRuns, summarizeRuns } from "@/lib/client/runs";
import type { Goal, Run, RunFilters, RunsSummary } from "@/lib/client/types";
import { usualRange, type UsualRange } from "@/lib/usual-range";

export type Scope = { since: number; until: number; agent?: string };
type Comparison = { current: Scope; previous: Scope };

export type Period = {
  runs: number; completed: number; failed: number; stopped: number; active: number;
  goalHits: number; reachedRuns: number; rate: number | null; truncated: boolean;
};
export type Totals = { current: Period; previous: Period };

function summary(filters: RunFilters, signal?: AbortSignal) {
  return summarizeRuns({ ...filters, groupBy: "day" }, signal);
}

// A single run can hit several goals. Count it only once in the numerator.
function allAndReached(filters: RunFilters, signal?: AbortSignal) {
  return Promise.all([summary(filters, signal), summary({ ...filters, goalHit: true }, signal)]);
}

function rate(reachedRuns: number, runs: number) {
  return runs === 0 ? null : reachedRuns / runs;
}

// A summary reads at most 20,000 runs, so ask one week at a time.
const CHUNK_DAYS = 7;

/** [since, until) split at local midnights into pieces of at most a week. */
export function weeks(since: number, until: number): [number, number][] {
  const pieces: [number, number][] = [];
  for (let start = since; start < until;) {
    const date = new Date(start);
    const end = Math.min(until, new Date(date.getFullYear(), date.getMonth(), date.getDate() + CHUNK_DAYS).getTime());
    pieces.push([start, end]);
    start = end;
  }
  return pieces;
}

type Sum = {
  runs: number; completed: number; failed: number; cancelled: number; active: number; goalHits: number;
  matchedRuns: number; eligibleRuns: number; convertedRuns: number;
  /** Distinct people don't add up across weeks: only known when the window is one piece. */
  people: number | null; conversion: boolean; truncated: boolean;
};

/** Counts that add up across disjoint windows, summed over weekly summaries. */
async function summed(filters: RunFilters, signal?: AbortSignal): Promise<Sum> {
  const parts = await Promise.all(weeks(filters.since, filters.until).map(([since, until]) =>
    summarizeRuns({ ...filters, since, until, groupBy: "model" }, signal)));
  const sum: Sum = {
    runs: 0, completed: 0, failed: 0, cancelled: 0, active: 0, goalHits: 0, matchedRuns: 0, eligibleRuns: 0,
    convertedRuns: 0, people: parts.length === 1 ? parts[0].counts.distinctPeople : null,
    conversion: parts.length > 0 && parts.every(part => !!part.totals.conversion), truncated: false,
  };
  for (const { totals, counts, truncated } of parts) {
    for (const key of ["runs", "completed", "failed", "cancelled", "active", "goalHits"] as const) sum[key] += totals[key];
    sum.matchedRuns += counts.matchedRuns;
    sum.eligibleRuns += totals.conversion?.eligibleRuns ?? 0;
    sum.convertedRuns += totals.conversion?.convertedRuns ?? 0;
    sum.truncated ||= truncated;
  }
  return sum;
}

async function readPeriod(scope: Scope, signal?: AbortSignal): Promise<Period> {
  const [all, reached] = await Promise.all([summed(scope, signal), summed({ ...scope, goalHit: true }, signal)]);
  const { runs, completed, failed, cancelled, active, goalHits } = all;
  const reachedRuns = reached.matchedRuns;
  return {
    runs, completed, failed, stopped: cancelled, active, goalHits, reachedRuns,
    rate: rate(reachedRuns, runs), truncated: all.truncated || reached.truncated,
  };
}

export async function readTotals(q: Comparison, signal?: AbortSignal): Promise<Totals> {
  const [current, previous] = await Promise.all([readPeriod(q.current, signal), readPeriod(q.previous, signal)]);
  return { current, previous };
}

export const useTotals = (q: Comparison): {
  data?: Totals; error?: ApiError; loading: boolean; reload: () => Promise<void>;
} => useRead(readTotals, q);

export type ChartDay = {
  day: string; runs: number | null; reachedRuns: number | null; rate: number | null; inRange: boolean;
};
/** `unavailable`: analytics, which splits runs into local days, couldn't answer for some of the days. */
export type Daily = { days: ChartDay[]; usual?: UsualRange; truncated: boolean; unavailable: boolean };
export type DailyQuery = {
  days: string[]; inRange: string[]; until: number; usualDays: string[]; agent?: string;
};

function midnight(day: string, offset = 0) {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d + offset).getTime();
}

function runsByDay(summary: RunsSummary) {
  return new Map(summary.groups.map(group => [group.key, group.runs]));
}

export async function readDaily(q: DailyQuery, signal?: AbortSignal): Promise<Daily> {
  const selected = new Set(q.inRange);
  async function chunk(days: string[], until: number): Promise<Daily> {
    const [all, reached] = await allAndReached({ since: midnight(days[0]), until, agent: q.agent }, signal);
    // Days come from analytics, totals from the run index. With no days for runs the index has, the days are unknown,
    // never zero: analytics was unavailable, or the two sources disagreed.
    const unavailable = [all, reached].some(s => !!s.coverage?.unavailableTables?.length);
    if (unavailable || [all, reached].some(s => s.totals.runs > 0 && !s.groups.length)) {
      const unknown = days.map(day => ({ day, inRange: selected.has(day), runs: null, reachedRuns: null, rate: null }));
      return { days: unknown, truncated: all.truncated || reached.truncated, unavailable };
    }
    const totals = runsByDay(all);
    const hits = runsByDay(reached);
    const rows = days.map(day => {
      const inRange = selected.has(day);
      const start = midnight(day);
      // Discard even a nonempty group if the scan stopped partway through its day.
      if ([all, reached].some(s => s.truncated && start < s.scannedWindow.since)) {
        return { day, inRange, runs: null, reachedRuns: null, rate: null };
      }
      const runs = totals.get(day) ?? 0;
      const reachedRuns = hits.get(day) ?? 0;
      return { day, inRange, runs, reachedRuns, rate: rate(reachedRuns, runs) };
    });
    return { days: rows, truncated: all.truncated || reached.truncated, unavailable: false };
  }
  async function span(days: string[], until?: number): Promise<Daily> {
    const chunks: string[][] = [];
    // Weeks from the end, so the last one stops at `until`.
    for (let end = days.length; end > 0; end -= CHUNK_DAYS) chunks.unshift(days.slice(Math.max(0, end - CHUNK_DAYS), end));
    const parts = await Promise.all(chunks.map((part, i) =>
      chunk(part, i === chunks.length - 1 && until !== undefined ? until : midnight(part[part.length - 1], 1))));
    return {
      days: parts.flatMap(part => part.days), truncated: parts.some(part => part.truncated),
      unavailable: parts.some(part => part.unavailable),
    };
  }

  const [chart, usual] = await Promise.all([span(q.days, q.until), span(q.usualDays)]);
  const rates = usual.days.map(day => day.rate).filter(value => value !== null);
  return { ...chart, usual: usualRange(rates) };
}

export const useDaily = (q: DailyQuery) => useRead(readDaily, q);

export type Conversion = { eligibleRuns: number; reachedRuns: number; rate: number | null };
export type GoalRow = { goal: Goal; current: Conversion; previous: Conversion };

async function readConversion(scope: Scope, goal: string, signal?: AbortSignal) {
  const sum = await summed({ ...scope, goal }, signal);
  if (!sum.conversion && sum.runs) throw new Error("Missing conversion for goal " + goal);
  const { eligibleRuns, convertedRuns: reachedRuns } = sum;
  return { conversion: { eligibleRuns, reachedRuns, rate: rate(reachedRuns, eligibleRuns) }, truncated: sum.truncated };
}

async function readConversions(q: Comparison, goal: string, signal?: AbortSignal) {
  const [current, previous] = await Promise.all([
    readConversion(q.current, goal, signal), readConversion(q.previous, goal, signal),
  ]);
  return { current: current.conversion, previous: previous.conversion, truncated: current.truncated || previous.truncated };
}

export async function readGoalRows(q: Comparison, signal?: AbortSignal): Promise<GoalRow[]> {
  const goals = await listGoals({ enabled: true }, signal);
  const rows = await Promise.all(goals.map(async goal => {
    const { current, previous } = await readConversions(q, goal.slug, signal);
    return { goal, current, previous };
  }));
  return rows.filter(row => row.current.eligibleRuns > 0 || row.previous.eligibleRuns > 0);
}

export const useGoalRows = (q: Comparison) => useRead(readGoalRows, q);

/** `truncated`: the summary stopped before reading every run, so the people can't be counted exactly. */
export type NewPeople = { people: number; reached: number; truncated: boolean };

export async function readNewPeople(q: Scope, signal?: AbortSignal): Promise<NewPeople> {
  // Distinct people don't add up across weeks, so this is one summary from the run index.
  const filters: RunFilters = { ...q, personFirstSeenSince: q.since, personFirstSeenUntil: q.until };
  const [all, reached] = await Promise.all([
    summarizeRuns({ ...filters, groupBy: "model" }, signal), summarizeRuns({ ...filters, goalHit: true, groupBy: "model" }, signal),
  ]);
  return {
    people: all.counts.distinctPeople, reached: reached.counts.distinctPeople, truncated: all.truncated || reached.truncated,
  };
}

export const useNewPeople = (q: Scope) => useRead(readNewPeople, q);

/** `people` is null when the window spans more than one weekly summary. */
export type RunSample = { runs: Run[]; count: number; people: number | null };
/** `session` is the goal's own scope, if it has one: a miss only counts inside it. */
export type GoalDetailQuery = {
  slug: string; current: Scope; previous: Scope; tool?: string; missesAreTries: boolean; session?: string;
};
export type GoalDetail = {
  current: Conversion; previous: Conversion; reached: RunSample; stuck?: RunSample; misses?: RunSample;
};

async function readMisses(filters: RunFilters, signal?: AbortSignal): Promise<RunSample> {
  const [sum, { runs }] = await Promise.all([summed(filters, signal), listRuns({ ...filters, limit: 5 }, signal)]);
  return { runs, count: sum.matchedRuns, people: sum.people };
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
    current, previous, reached: { runs, count: current.reachedRuns, people: null },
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
