import { requireWarehouseTime } from "@/lib/client/warehouse-time";
import { columns, literal, sql, timeFilter } from "@/lib/client/analytics";
import type { Bounds } from "@/lib/client/types";
import { midnight, ymd } from "@/lib/local-day";
import { usualRange } from "@/lib/usual-range";
import { SQL_MAX_QUERY_CHARS } from "../../../../../v2/shared/observability";

type GoalQuery = Bounds & { agent?: string; sessions?: string[] };
type DailyQuery = GoalQuery & { length: number; hasGoals?: boolean };
type Numeric = number | string;
type GoalRow = { people: Numeric; reached: Numeric; eligible?: Numeric };
type Row = GoalRow & {
  idx: Numeric; runs: Numeric; failed: Numeric; spend: Numeric; failed_spend: Numeric;
};

// The same share as Outcomes' people.ts, so "Goals reached" means one thing on both screens.
export function goalRate(reached: number, eligible?: number) {
  return eligible ? reached / eligible : undefined;
}

const historyDays = 28;
const noRuns = { runs: 0, failed: 0, spend: 0, failed_spend: 0, people: 0, reached: 0, eligible: 0 };

function numeric(value: Numeric | undefined) {
  const n = Number(value);
  if (!Number.isFinite(n) || value == null || (typeof value === "string" && !value.trim())) {
    throw new Error("Invalid daily value");
  }
  return n;
}

function count(value: Numeric | undefined) {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new Error("Invalid person count");
  return n;
}

function goalStats(row: GoalRow, sessions?: string[]) {
  const people = count(row.people);
  const reached = count(row.reached);
  const eligible = !sessions ? undefined : sessions.length ? count(row.eligible) : people;
  return { reached, eligible, rate: goalRate(reached, eligible) };
}

// Collapse outcomes before joining so a run that reaches several goals only counts once.
function goalSql(query: GoalQuery, hasGoals = true) {
  const { agent, sessions } = query;
  const filter = agent ? ` AND ${columns.agent} = ${literal(agent)}` : "";
  const eligible = sessions?.length
    ? `, COUNT(DISTINCT CASE WHEN ${columns.sessionId} IN (${sessions.map(literal).join(", ")}) THEN NULLIF(user_id, '') END) AS eligible` : "";
  const reached = hasGoals ? "COUNT(DISTINCT CASE WHEN hit_run IS NOT NULL THEN NULLIF(user_id, '') END)" : "0";
  const join = hasGoals ? " LEFT JOIN (SELECT run_id AS hit_run FROM outcomes GROUP BY 1) AS goals ON run_id = hit_run" : "";
  return `COUNT(DISTINCT NULLIF(user_id, '')) AS people, ${reached} AS reached${eligible}
    FROM runs${join} WHERE ${timeFilter(query)}${filter}`;
}

async function readComplete<T>(statement: string, limit: number, signal?: AbortSignal) {
  if (statement.length > SQL_MAX_QUERY_CHARS) throw new Error("Overview query exceeds the SQL length limit");
  const { rows, cut, truncated, coverage } = await sql<T>(statement, limit, signal);
  if (cut || truncated || coverage.truncated || coverage.unavailableTables?.length) {
    throw new Error("Incomplete overview results");
  }
  return { rows, coverage };
}

export async function readGoalWindow(query: GoalQuery, signal?: AbortSignal) {
  const { rows } = await readComplete<GoalRow>(`SELECT ${goalSql(query)}`, 1, signal);
  if (rows.length !== 1) throw new Error("Invalid goal totals");
  return goalStats(rows[0], query.sessions);
}

export async function readDaily({ since, until, length, agent, sessions, hasGoals }: DailyQuery, signal?: AbortSignal) {
  const first = midnight(new Date(since), -historyDays);
  const dates = Array.from({ length: historyDays + length }, (_, i) => midnight(first, i));
  const buckets = dates.map((date, i) => `WHEN ts < '${midnight(date, 1).toISOString()}' THEN ${i}`);
  const statement = `SELECT CASE ${buckets.join(" ")} END AS idx, COUNT(*) AS runs,
    COUNT(CASE WHEN status = 'failed' THEN 1 END) AS failed,
    SUM(cost_usd) AS spend,
    SUM(CASE WHEN status = 'failed' THEN cost_usd ELSE 0 END) AS failed_spend,
    ${goalSql({ since: +first, until, agent, sessions }, hasGoals)} GROUP BY 1`;
  const { rows, coverage } = await readComplete<Row>(statement, dates.length, signal);

  // Only an absent bucket in a complete result means zero runs.
  const byIndex = new Map<number, Row>();
  for (const row of rows) {
    const i = numeric(row.idx);
    if (!dates[i] || byIndex.has(i)) throw new Error("Invalid daily bucket");
    byIndex.set(i, row);
  }
  const days = dates.map((date, i) => {
    const row = byIndex.get(i) ?? noRuns;
    const runs = numeric(row.runs);
    const failed = numeric(row.failed);
    const spend = numeric(row.spend);
    const failedSpend = numeric(row.failed_spend);
    const { reached, eligible, rate } = goalStats(row, sessions);
    return {
      date: ymd(date), runs, failed, spend, failedSpend, other: Math.max(0, spend - failedSpend),
      reachedPeople: reached, eligiblePeople: eligible, rate: rate ?? null,
    };
  });
  const start = coverage.dataStartAt ? requireWarehouseTime(coverage.dataStartAt) : -Infinity;
  const history = days.slice(0, historyDays).filter((_, i) => +dates[i + 1] > start);
  return {
    days: days.slice(historyDays),
    usual: {
      runs: usualRange(history.map(day => day.runs)),
      failed: usualRange(history.map(day => day.failed)),
      spend: usualRange(history.map(day => day.spend)),
      rate: usualRange(history.flatMap(day => day.rate ?? [])),
    },
  };
}

export type Daily = Awaited<ReturnType<typeof readDaily>>;
