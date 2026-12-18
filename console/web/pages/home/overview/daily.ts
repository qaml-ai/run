import { requireWarehouseTime } from "@/lib/client/warehouse-time";
import { sql } from "@/lib/client/analytics";
import type { Bounds } from "@/lib/client/types";
import { midnight, ymd } from "@/lib/local-day";
import { usualRange } from "@/lib/usual-range";
import { SQL_MAX_QUERY_CHARS } from "../../../../../v2/shared/observability";
import { goalPeopleSql, parseGoalHeadline, readGoalPeople } from "../outcomes/people";
import { failedRun, requireComplete } from "../usage/queries";

type GoalQuery = Bounds & { agent?: string; sessions?: string[] };
type DailyQuery = GoalQuery & { length: number; hasGoals?: boolean };
type Numeric = number | string;
type Row = {
  people: Numeric; reached: Numeric; eligible?: Numeric;
  idx: Numeric; runs: Numeric; failed: Numeric; spend: Numeric; failed_spend: Numeric;
};

const historyDays = 28;
const noRuns = { runs: 0, failed: 0, spend: 0, failed_spend: 0, people: 0, reached: 0, eligible: 0 };

function numeric(value: Numeric | undefined) {
  const n = Number(value);
  if (!Number.isFinite(n) || value == null || (typeof value === "string" && !value.trim())) {
    throw new Error("Invalid daily value");
  }
  return n;
}

export async function readGoalWindow({ since, until, agent, sessions }: GoalQuery, signal?: AbortSignal) {
  const { reached, eligible, rate } = await readGoalPeople({ since, until, agent, sessions }, signal);
  return { reached, eligible, rate };
}

export async function readDaily({ since, until, length, agent, sessions, hasGoals }: DailyQuery, signal?: AbortSignal) {
  const first = midnight(new Date(since), -historyDays);
  const dates = Array.from({ length: historyDays + length }, (_, i) => midnight(first, i));
  const buckets = dates.map((date, i) => `WHEN ts < '${midnight(date, 1).toISOString()}' THEN ${i}`);
  const statement = `SELECT CASE ${buckets.join(" ")} END AS idx, COUNT(*) AS runs,
    COUNT(CASE WHEN ${failedRun} THEN 1 END) AS failed,
    SUM(cost_usd) AS spend,
    SUM(CASE WHEN ${failedRun} THEN cost_usd ELSE 0 END) AS failed_spend,
    ${goalPeopleSql({ since: +first, until, agent, sessions, hasGoals })} GROUP BY 1`;
  if (statement.length > SQL_MAX_QUERY_CHARS) throw new Error("Overview query exceeds the SQL length limit");
  const page = await sql<Row>(statement, dates.length, signal);
  requireComplete(page);
  const { rows, coverage } = page;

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
    const { reached, eligible, rate } = parseGoalHeadline(row, sessions);
    return {
      date: ymd(date), runs, failed, spend, failedSpend, other: Math.max(0, spend - failedSpend),
      reachedPeople: reached, eligiblePeople: eligible, rate: rate ?? null,
    };
  });
  const start = coverage.dataStartAt ? requireWarehouseTime(coverage.dataStartAt) : -Infinity;
  const history = days.slice(0, historyDays).filter((_, i) => +dates[i + 1] > start);
  return {
    // When recording began (ms), or undefined when the warehouse reports no start.
    dataStart: coverage.dataStartAt ? start : undefined,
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
