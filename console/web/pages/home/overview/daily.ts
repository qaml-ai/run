import { requireWarehouseTime } from "@/lib/client/warehouse-time";
import { columns, literal, sql, timeFilter } from "@/lib/client/analytics";
import type { Bounds } from "@/lib/client/types";
import { midnight, ymd } from "@/lib/local-day";
import { usualRange } from "@/lib/usual-range";
import { SQL_MAX_QUERY_CHARS } from "../../../../../v2/shared/observability";

type DailyQuery = Bounds & { length: number; agent?: string; sessions?: string[] };
type Numeric = number | string;
type Row = {
  idx: Numeric; runs: Numeric; failed: Numeric; spend: Numeric; failed_spend: Numeric; goal_runs: Numeric; eligible?: Numeric;
};

export function goalRate(hits: number, eligible?: number) {
  return eligible && hits <= eligible ? hits / eligible : undefined;
}

const historyDays = 28;
const noRuns = { runs: 0, failed: 0, spend: 0, failed_spend: 0, goal_runs: 0, eligible: 0 };

function numeric(value: Numeric | undefined) {
  const n = Number(value);
  if (!Number.isFinite(n) || value == null || (typeof value === "string" && !value.trim())) {
    throw new Error("Invalid daily value");
  }
  return n;
}

export async function readDaily({ since, until, length, agent, sessions }: DailyQuery, signal?: AbortSignal) {
  const first = midnight(new Date(since), -historyDays);
  const dates = Array.from({ length: historyDays + length }, (_, i) => midnight(first, i));
  const buckets = dates.map((date, i) => `WHEN ts < '${midnight(date, 1).toISOString()}' THEN ${i}`);
  const eligibleColumn = sessions?.length
    ? `, COUNT(CASE WHEN ${columns.sessionId} IN (${sessions.map(literal).join(", ")}) THEN 1 END) AS eligible` : "";
  const filter = agent ? ` AND ${columns.agent} = ${literal(agent)}` : "";
  // Collapse outcomes before joining so a run that reaches several goals only counts once.
  const join = sessions ? "LEFT JOIN (SELECT run_id AS hit_run FROM outcomes GROUP BY 1) AS goals ON run_id = hit_run" : "";
  const statement = `SELECT CASE ${buckets.join(" ")} END AS idx, COUNT(*) AS runs,
    COUNT(CASE WHEN status = 'failed' THEN 1 END) AS failed,
    SUM(cost_usd) AS spend,
    SUM(CASE WHEN status = 'failed' THEN cost_usd ELSE 0 END) AS failed_spend,
    ${sessions ? "COUNT(hit_run)" : "0"} AS goal_runs${eligibleColumn}
    FROM runs ${join}
    WHERE ${timeFilter({ since: +first, until })}${filter} GROUP BY 1`;
  if (statement.length > SQL_MAX_QUERY_CHARS) throw new Error("Daily query exceeds the SQL length limit");
  const { rows, cut, truncated, coverage } = await sql<Row>(statement, dates.length, signal);
  if (cut || truncated || coverage.truncated || coverage.unavailableTables?.length) {
    throw new Error("Incomplete daily results");
  }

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
    const goalRuns = numeric(row.goal_runs);
    const eligible = !sessions ? undefined : sessions.length ? numeric(row.eligible) : runs;
    return {
      date: ymd(date), runs, failed, spend, failedSpend, other: Math.max(0, spend - failedSpend),
      goalRuns, eligible, rate: goalRate(goalRuns, eligible) ?? null,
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
