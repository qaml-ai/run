import { columns, literal, sql, timeFilter } from "@/lib/client/analytics";
import type { Bounds, Goal } from "@/lib/client/types";
import { midnight } from "@/lib/local-day";
import { SQL_MAX_QUERY_CHARS } from "../../../../../v2/shared/observability";
import { incomplete, parseCount, requireComplete } from "../usage/queries";

export type PeopleRate = { reached: number; eligible?: number; rate?: number };
export type GoalPeople = PeopleRate & { people: number; goals: Record<string, PeopleRate> };
export type PeopleDay = { day: string; people: number; reached: number; eligible?: number; rate: number | null };

// [] covers everyone. Beyond ten sessions the denominator is unknown.
export function goalScope(goals: Goal[]): string[] | undefined {
  const sessions = new Set<string>();
  for (const goal of goals) {
    if (!goal.enabled) continue;
    if (goal.session == null) return [];
    sessions.add(goal.session);
  }
  return sessions.size <= 10 ? [...sessions] : undefined;
}

const person = "NULLIF(user_id, '')";
const countWhere = (condition: string, alias: string) =>
  `COUNT(DISTINCT CASE WHEN ${condition} THEN ${person} END) AS ${alias}`;

type GoalWindow = Bounds & { agent?: string };

export function goalPeopleSql(
  { sessions, hasGoals = true, ...window }: GoalWindow & { sessions?: string[]; hasGoals?: boolean },
  enabled: [number, Goal][] = [],
) {
  const fields = [`COUNT(DISTINCT ${person}) AS people`, hasGoals ? countWhere("hit_run IS NOT NULL", "reached") : "0 AS reached"];
  if (sessions?.length) {
    fields.push(countWhere(`${columns.sessionId} IN (${sessions.map(literal).join(", ")})`, "eligible"));
  }
  for (const [i, goal] of enabled) {
    fields.push(countWhere(`goal_slug = ${literal(goal.slug)}`, `reached_${i}`));
    if (goal.session != null) {
      fields.push(countWhere(`${columns.sessionId} = ${literal(goal.session)}`, `eligible_${i}`));
    }
  }
  // Daily totals include spend and runs on Overview. Join at most once per run unless counting individual goals.
  const hits = enabled.length ? "SELECT run_id AS hit_run, goal_slug FROM outcomes GROUP BY 1, 2"
    : "SELECT run_id AS hit_run FROM outcomes GROUP BY 1";
  const join = hasGoals ? ` LEFT JOIN (${hits}) AS goals ON run_id = hit_run` : "";
  const filter = window.agent ? ` AND ${columns.agent} = ${literal(window.agent)}` : "";
  return `${fields.join(", ")} FROM runs${join} WHERE ${timeFilter(window)}${filter}`;
}

type Row = Record<string, unknown>;

async function readPeople(statement: string, limit: number, signal?: AbortSignal) {
  if (statement.length > SQL_MAX_QUERY_CHARS) throw new Error("Goal query exceeds the SQL length limit");
  const page = await sql<Row>(statement, limit, signal);
  requireComplete(page);
  return page.rows;
}

function peopleRate(reached: number, eligible?: number): PeopleRate {
  return { reached, eligible, rate: eligible ? reached / eligible : undefined };
}

export function parseGoalHeadline(row: Row, sessions?: string[]) {
  const people = parseCount(row.people);
  const eligible = !sessions ? undefined : sessions.length ? parseCount(row.eligible) : people;
  return { people, ...peopleRate(parseCount(row.reached), eligible) };
}

// Overview only needs the headline. Its resolved session scope skips the per-goal columns and join fan-out.
export async function readGoalPeople(
  q: GoalWindow & ({ goals: Goal[] } | { sessions: string[] | undefined }), signal?: AbortSignal,
): Promise<GoalPeople> {
  const sessions = "goals" in q ? goalScope(q.goals) : q.sessions;
  const enabled = "goals" in q ? [...q.goals.entries()].filter(([, goal]) => goal.enabled) : [];
  // Fifty scoped goals can exceed the SQL guard. Split only the per-goal
  // columns, keeping their original indices and the whole window's scope.
  async function readBatch(batch: typeof enabled): Promise<Row> {
    const statement = `SELECT ${goalPeopleSql({ ...q, sessions }, batch)}`;
    if (statement.length > SQL_MAX_QUERY_CHARS && batch.length > 1) {
      const mid = Math.ceil(batch.length / 2);
      const [left, right] = await Promise.all([readBatch(batch.slice(0, mid)), readBatch(batch.slice(mid))]);
      return { ...left, ...right };
    }
    const rows = await readPeople(statement, 1, signal);
    if (rows.length !== 1) throw incomplete();
    return rows[0];
  }
  const row = await readBatch(enabled);
  const totals = parseGoalHeadline(row, sessions);
  const goals = Object.fromEntries(enabled.map(([i, goal]) => {
    const eligible = goal.session == null ? totals.people : parseCount(row[`eligible_${i}`]);
    return [goal.slug, peopleRate(parseCount(row[`reached_${i}`]), eligible)];
  }));
  return { ...totals, goals };
}

export async function readGoalPeopleDaily(
  q: { days: string[]; until: number; agent?: string; goals: Goal[] }, signal?: AbortSignal,
): Promise<PeopleDay[]> {
  if (!q.days.length) return [];
  const sessions = goalScope(q.goals);
  const dates = q.days.map(day => midnight(new Date(day + "T00:00:00")));
  const buckets = dates.map((date, i) => `WHEN ts < '${midnight(date, 1).toISOString()}' THEN ${i}`);
  const window = { since: +dates[0], until: q.until, agent: q.agent, sessions };
  const statement = `SELECT CASE ${buckets.join(" ")} END AS idx, ${goalPeopleSql(window)} GROUP BY 1`;
  const rows = await readPeople(statement, dates.length, signal);
  const byIndex = new Map<number, Row>();
  for (const row of rows) {
    const i = parseCount(row.idx);
    if (i >= dates.length || byIndex.has(i)) throw new Error("Invalid daily bucket");
    byIndex.set(i, row);
  }
  return q.days.map((day, i) => {
    const row = byIndex.get(i) ?? { people: 0, reached: 0, eligible: 0 };
    const counts = parseGoalHeadline(row, sessions);
    return { day, ...counts, rate: counts.rate ?? null };
  });
}
