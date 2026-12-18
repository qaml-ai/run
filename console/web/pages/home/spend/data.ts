import { spendRate } from "@/components/billing-banner";
import { columns, sql } from "@/lib/client/analytics";
import { useBudget } from "@/lib/client/budget";
import type { Budget } from "@/lib/client/types";
import type { HomeState } from "@/lib/home-state";
import type {
  Breakdown, BreakdownBy, BreakdownRow, CapView, CostNotes, FailedSpend, PeriodTotals, Read,
} from "../usage/model";
import { bucketWidth, moneyBucket, nearestRank, type Bucket } from "../usage/percentiles";
import { periodCase } from "../usage/period";
import {
  agentFilter, agentGroup, calls, currentFilter, readRows, runStatus, scope, type Scope, UNTITLED, useAnalytics, useRenamedUntitled,
  warehouseTotals,
} from "../usage/queries";

type Amounts = Breakdown["total"];
type Group = Amounts & { label: string; n: number };
type CallGroup = Group & { call_kind: string; estimated: number };
type PersonGroup = Group & { first_agent: string | null; agents: number };
type Query = Scope & { by: BreakdownBy; limit: number; renamed: string[] };

const amounts = `SUM(CASE WHEN period = 'current' THEN cost_usd ELSE 0 END) AS spend,
  SUM(CASE WHEN period = 'previous' THEN cost_usd ELSE 0 END) AS previous,
  COUNT(CASE WHEN period = 'current' THEN 1 END) AS n`;

function readCalls({ window, agent, by }: Query, signal?: AbortSignal) {
  const period = periodCase("r.ts", window);
  const model = by === "model";
  const label = model ? "c.model" : "CASE WHEN c.call_kind = 'tool' THEN c.tool_name ELSE '' END";
  return readRows<CallGroup>(`WITH charges AS (
    SELECT c.call_kind, COALESCE(${label}, '') AS label, c.cost_usd, c.cost_status, ${period.expression} AS period
    FROM ${calls} WHERE ${period.where}${agentFilter(agent)}${model ? " AND c.call_kind = 'model'" : ""}
  ) SELECT call_kind, label, ${amounts},
    COUNT(CASE WHEN period = 'current' AND cost_status = 'estimated' THEN 1 END) AS estimated
    FROM charges GROUP BY 1, 2 ORDER BY 1, 2`, signal);
}

function readAgents({ window, agent, renamed }: Query, signal?: AbortSignal) {
  const period = periodCase("r.ts", window);
  return readRows<Group>(`WITH charges AS (
    SELECT ${agentGroup(renamed)} AS label, r.cost_usd, ${period.expression} AS period
    FROM runs r WHERE ${period.where}${agentFilter(agent)}
  ) SELECT label, ${amounts} FROM charges GROUP BY 1 ORDER BY 1`, signal);
}

function readPersonGroups({ window, agent, limit }: Query, anonymous: boolean, signal?: AbortSignal) {
  const period = periodCase("r.ts", window);
  const person = anonymous ? "NULLIF(r.user_id, '') IS NULL" : "r.user_id <> ''";
  // Previous-only people stay in everyoneElse. They don't count toward the current people limit.
  return readRows<PersonGroup>(`WITH charges AS (
    SELECT COALESCE(r.user_id, '') AS label, r.cost_usd, NULLIF(r.${columns.agent}, '') AS agent,
      ${period.expression} AS period
    FROM runs r WHERE ${period.where}${agentFilter(agent)} AND ${person}
  ) SELECT label, ${amounts}, MIN(CASE WHEN period = 'current' THEN agent END) AS first_agent,
    COUNT(DISTINCT CASE WHEN period = 'current' THEN agent END) AS agents
    FROM charges GROUP BY 1${anonymous ? "" : " HAVING COUNT(CASE WHEN period = 'current' THEN 1 END) > 0"}
    ORDER BY spend DESC, label`, signal, anonymous ? 1 : limit + 1);
}

function readSessionGroups({ window, agent, limit }: Query, signal?: AbortSignal) {
  const period = periodCase("r.ts", window);
  return readRows<Group & { previous_runs: number }>(`WITH charges AS (
    SELECT r.${columns.sessionId} AS label, r.cost_usd, ${period.expression} AS period
    FROM runs r WHERE ${period.where}${agentFilter(agent)}
  ) SELECT label, ${amounts}, COUNT(CASE WHEN period = 'previous' THEN 1 END) AS previous_runs
    FROM charges GROUP BY 1 HAVING COUNT(CASE WHEN period = 'current' THEN 1 END) > 0
    ORDER BY spend DESC, label`, signal, limit + 1);
}

function upperBound(lower: number) {
  // Both the bucket and its width are whole cents, including across tier boundaries.
  return Math.round((lower + bucketWidth(lower, "money")) * 100) / 100;
}

async function readTypical(query: Scope, signal?: AbortSignal): Promise<Breakdown["typical"]> {
  const histogram = await readRows<Bucket>(after => `WITH people AS (
    SELECT r.user_id, SUM(r.cost_usd) AS amount FROM runs r
    WHERE ${currentFilter(query)} AND r.user_id <> '' GROUP BY 1
  ) SELECT ${moneyBucket("amount")} AS value, COUNT(*) AS n
    FROM people${after ? ` WHERE amount >= ${upperBound(after.value)}` : ""} GROUP BY 1 ORDER BY 1`, signal);
  const median = nearestRank(histogram, 0.5);
  const p95 = nearestRank(histogram, 0.95);
  return median === null || p95 === null ? undefined : { medianUnder: upperBound(median), topFivePercentOver: p95 };
}

function row(kind: BreakdownRow["kind"], { spend, previous }: Amounts, name = ""): BreakdownRow {
  return { kind, key: name || kind, name, spend, previous: previous === 0 && spend > 0 ? null : previous };
}

function remainder(total: number, used: number) {
  // Suppress only arithmetic noise. A material overage means the two reads
  // disagree and we cannot report a reconciled breakdown.
  const difference = total - used;
  if (Math.abs(difference) <= Number.EPSILON * Math.max(total, used) * 8) return 0;
  if (difference < 0) throw new RangeError();
  return difference;
}

function residual(total: Amounts, rows: BreakdownRow[]) {
  return {
    spend: remainder(total.spend, rows.reduce((sum, r) => sum + r.spend, 0)),
    previous: remainder(total.previous, rows.reduce((sum, r) => sum + (r.previous ?? 0), 0)),
  };
}

function callRows(by: "model" | "tool", groups: CallGroup[], total: Amounts) {
  const rows: BreakdownRow[] = [];
  for (const group of groups) {
    const { label, n, estimated, call_kind } = group;
    if (by === "model") {
      rows.push({ ...row("model", group, label.slice(label.lastIndexOf("/") + 1)), key: label, calls: n, estimatedCalls: estimated });
    } else if (call_kind === "model") {
      rows.push({ ...row("modelCalls", group), calls: n, estimatedCalls: estimated });
    } else if (group.spend || group.previous) {
      rows.push({ ...row("tool", group, label), calls: n });
    }
  }
  if (by === "tool" && !rows.some(r => r.kind === "modelCalls")) {
    rows.push({ ...row("modelCalls", { spend: 0, previous: 0 }), calls: 0, estimatedCalls: 0 });
  }
  rows.push(row(by === "model" ? "notModelCalls" : "runningTime", residual(total, rows)));
  return rows;
}

function personRow(group?: PersonGroup): BreakdownRow {
  const name = group?.label ?? "";
  return {
    ...row(name ? "person" : "noPerson", group ?? { spend: 0, previous: 0 }, name),
    runs: group?.n ?? 0, agents: { first: group?.first_agent ?? "", count: group?.agents ?? 0 },
  };
}

function amountsOf({ current, previous }: PeriodTotals): Amounts {
  return { spend: current.spend, previous: previous.spend };
}

async function readBreakdown(query: Query, signal?: AbortSignal): Promise<Breakdown> {
  const { by, limit } = query;
  const periods = warehouseTotals(query, signal);
  if (by === "session") {
    const [totals, ranked] = await Promise.all([periods, readSessionGroups(query, signal)]);
    const total = amountsOf(totals);
    const shown = ranked.slice(0, limit).map(({ label, n, spend, previous, previous_runs }) => ({
      kind: "session" as const, key: label, name: label, runs: n, spend, previous: previous_runs ? previous : null,
    }));
    // Even with all current sessions shown, previous-only sessions can carry spend.
    const other = {
      ...row("otherSessions", residual(total, shown)), sessions: totals.current.sessions - shown.length,
      runs: totals.current.runs - shown.reduce((sum, r) => sum + r.runs, 0),
    };
    return { by, total, rows: [...shown, other], more: ranked.length > limit };
  }
  if (by === "person") {
    const [totals, ranked, anonymous, typical] = await Promise.all([
      periods, readPersonGroups(query, false, signal), readPersonGroups(query, true, signal), readTypical(query, signal),
    ]);
    const total = amountsOf(totals);
    const shown = ranked.slice(0, limit).map(personRow);
    const noPerson = personRow(anonymous[0]);
    const counted = [...shown, noPerson];
    const everyoneElse = {
      ...row("everyoneElse", residual(total, counted)), people: totals.current.people - shown.length,
      runs: totals.current.runs - counted.reduce((sum, r) => sum + r.runs!, 0),
    };
    return { by, total, rows: [...shown, everyoneElse, noPerson], more: ranked.length > limit, typical };
  }
  let rows: BreakdownRow[];
  let total: Amounts;
  if (by === "agent") {
    const [totals, agents] = await Promise.all([periods, readAgents(query, signal)]);
    total = amountsOf(totals);
    rows = agents.map(group => ({
      ...(group.label === UNTITLED ? row("untitledAgents", group) : row(group.label ? "agent" : "noAgent", group, group.label)),
      runs: group.n,
    }));
  } else {
    const [totals, groups] = await Promise.all([periods, readCalls(query, signal)]);
    total = amountsOf(totals);
    rows = callRows(by, groups, total);
  }
  rows.sort((a, b) => b.spend - a.spend || a.key.localeCompare(b.key));
  return { by, total, rows };
}

export function useBreakdown(state: HomeState, by: BreakdownBy, { limit }: { limit: number }, enabled = true): Read<Breakdown> {
  // Only the agent view folds untitled agents.
  const renamed = useRenamedUntitled();
  return useAnalytics(readBreakdown, { ...scope(state), by, limit, renamed: by === "agent" ? renamed : [] }, enabled);
}

type Failure = {
  issue: string | null; layer: string; category: string; tool: string | null; failed: number; people: number; spend: number;
};

async function readFailedSpend(query: Scope, signal?: AbortSignal): Promise<FailedSpend> {
  // Reduce to a single (time, key) per run, then collapse duplicate error
  // records before joining any costs. The left join keeps runs without errors.
  const groups = await readRows<Failure>(`WITH failed AS (
    SELECT r.${columns.sessionId}, r.run_id, r.user_id, r.cost_usd FROM runs r
    WHERE ${currentFilter(query)} AND ${runStatus} = 'failed'
  ), latest AS (
    SELECT f.${columns.sessionId}, f.run_id, MAX(e.ts) AS error_time FROM failed f
    JOIN errors e ON e.run_id = f.run_id AND e.${columns.sessionId} = f.${columns.sessionId} GROUP BY 1, 2
  ), chosen AS (
    SELECT l.${columns.sessionId}, l.run_id, l.error_time, MIN(e.issue_key) AS issue FROM latest l
    JOIN errors e ON e.run_id = l.run_id AND e.${columns.sessionId} = l.${columns.sessionId} AND e.ts = l.error_time GROUP BY 1, 2, 3
  ), attributed AS (
    SELECT k.${columns.sessionId}, k.run_id, k.issue, MIN(e.layer) AS layer, MIN(e.category) AS category, MIN(e.tool_name) AS tool
    FROM chosen k JOIN errors e ON e.run_id = k.run_id AND e.${columns.sessionId} = k.${columns.sessionId}
      AND e.ts = k.error_time AND e.issue_key = k.issue GROUP BY 1, 2, 3
  ) SELECT a.issue, MIN(a.layer) AS layer, MIN(a.category) AS category, MIN(a.tool) AS tool,
    COUNT(*) AS failed, COUNT(DISTINCT NULLIF(f.user_id, '')) AS people, SUM(f.cost_usd) AS spend
    FROM failed f LEFT JOIN attributed a ON a.run_id = f.run_id AND a.${columns.sessionId} = f.${columns.sessionId}
    GROUP BY 1 ORDER BY spend DESC, issue`, signal);
  const result: FailedSpend = { causes: [], total: { failedRuns: 0, spend: 0 }, other: { failedRuns: 0, spend: 0 } };
  for (const { issue, layer, category, tool, failed, people, spend } of groups) {
    result.total.failedRuns += failed;
    result.total.spend += spend;
    if (issue && failed >= 2) {
      result.causes.push({ key: issue, layer, category, tool: tool ?? "", failedRuns: failed, people, spend });
    } else {
      result.other.failedRuns += failed;
      result.other.spend += spend;
    }
  }
  return result;
}

export const useFailedSpend = (state: HomeState): Read<FailedSpend> => useAnalytics(readFailedSpend, scope(state));

async function readCostNotes(query: Scope, signal?: AbortSignal): Promise<CostNotes> {
  const { rows: [counts] } = await sql<{ estimated: number; pending: number }>(`SELECT
    COUNT(CASE WHEN c.cost_status = 'estimated' THEN 1 END) AS estimated,
    COUNT(CASE WHEN c.cost_status = 'pending' THEN 1 END) AS pending
    FROM ${calls} WHERE ${currentFilter(query)}`, 1, signal);
  return { estimatedCalls: counts.estimated, pendingCalls: counts.pending };
}

export const useCostNotes = (state: HomeState): Read<CostNotes> => useAnalytics(readCostNotes, scope(state));

const utcDay = 86_400_000;
const dateKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function capView({ days: ledger, ...amounts }: Budget, now: number): CapView {
  if (!Number.isFinite(+new Date(now))) now = Date.now();
  const date = new Date(now);
  const monthEndsAt = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  const days = ledger.filter(({ day }) => {
    const ms = Date.parse(day);
    return Number.isFinite(ms) && dateKey(ms) === day;
  });
  const today = Date.parse(dateKey(now));
  const first = days.length ? Math.max(Date.parse(days[0].day), today - 7 * utcDay) : today;
  const count = (today - first) / utcDay;
  const sum = days.reduce((sum, { day, spendUsd }) => {
    const time = Date.parse(day);
    return time >= first && time < today ? sum + spendUsd : sum;
  }, 0);
  const pace = count < 3 ? null : {
    perDayUsd: sum / count, days: count, firstDay: dateKey(first), lastDay: dateKey(today - utcDay),
  };
  const projectedUsd = pace ? amounts.monthSpendUsd + pace.perDayUsd * (monthEndsAt - now) / utcDay : null;
  const rate = spendRate(days.map(({ day, creditSpendUsd, spendUsd }) => ({ day, costUsd: creditSpendUsd ?? spendUsd })), now);
  const creditDays = rate.kind === "rate" && amounts.balanceUsd > 0 ? amounts.balanceUsd / rate.perDayUsd : null;
  return { ...amounts, monthEndsAt, pace, projectedUsd, creditDays };
}

export function useCap(now = Date.now()): Read<CapView> {
  const budget = useBudget();
  return { ...budget, unavailable: false, data: budget.data && capView(budget.data, now) };
}
