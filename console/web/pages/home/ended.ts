import { columns, inQueries, literal, sql } from "@/lib/client/analytics";
import { listPeople } from "@/lib/client/people";
import type { Bounds, RunFilters } from "@/lib/client/types";
import { requireWarehouseTime } from "@/lib/client/warehouse-time";
import type { ListRun } from "@/components/obs/drawers/run-list";
import { timeClause } from "./usage/period";
import { agentFilter, incomplete, parseCount, readRows, requireComplete, runStatus } from "./usage/queries";

export type EndedFilter = RunFilters & { calledTool?: string };
const handoff = columns.agent === "agent" ? "r.handoff" : "NULL";

// The outer time predicate always selects terminal records. A goal or charge
// belongs to the whole run, even if its own event was outside the window.
export function endedWhere(q: EndedFilter) {
  const clauses = [timeClause("r.ts", q) + agentFilter(q.agent)];
  if (q.session) clauses.push(`r.${columns.sessionId} = ${literal(q.session)}`);
  if (q.personId) clauses.push(`r.user_id = ${literal(q.personId)}`);
  if (q.actor) clauses.push(`r.actor = ${literal(q.actor)}`);
  if (q.configHash) clauses.push(`r.config_hash = ${literal(q.configHash)}`);
  if (q.errorCode) clauses.push(`r.error_code = ${literal(q.errorCode)}`);
  if (q.errorLayer || q.errorCategory) throw incomplete();
  if (q.status) {
    const statuses = Array.isArray(q.status) ? q.status : [q.status];
    clauses.push(`${runStatus} IN (${statuses.map(literal).join(", ")})`);
  }
  if (q.handedOff !== undefined) clauses.push(q.handedOff ? `${handoff} = TRUE` : `COALESCE(${handoff}, FALSE) = FALSE`);
  if (q.goalHit !== undefined) {
    const goal = q.goal ? ` WHERE goal_slug = ${literal(q.goal)}` : "";
    clauses.push(`r.run_id ${q.goalHit ? "" : "NOT "}IN (SELECT run_id FROM outcomes${goal})`);
  }
  if (q.model !== undefined || q.calledTool !== undefined || q.tool !== undefined) {
    const match = q.model !== undefined ? `call_kind = 'model' AND COALESCE(model, '') = ${literal(q.model)}`
      : `call_kind = 'tool' AND COALESCE(tool_name, '') = ${literal(q.calledTool ?? q.tool!)}${q.tool ? " AND ok = FALSE" : ""}`;
    clauses.push(`r.run_id IN (SELECT run_id FROM calls WHERE ${match})`);
  }
  return clauses.join(" AND ");
}

// First seen is an account property. It cannot be inferred from the first
// terminal row in the warehouse (or from the first run on one agent).
async function firstSeenIds({ since, until }: Bounds, signal?: AbortSignal) {
  const ids = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await listPeople({ since, until, seen: "first", limit: 200, cursor }, signal);
    if (page.nextCursor ? page.nextCursor === cursor || !page.people.length : page.truncated) throw incomplete();
    for (const person of page.people) ids.add(person.id);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return ids;
}

// The first-seen drawer needs the same intersection as the card. Split the
// disjoint sets of people after quoting so even large cohorts fit the SQL guard.
async function statements(q: EndedFilter, select: string, signal?: AbortSignal, suffix = "", reserve = 0) {
  const query = select + " FROM runs r WHERE " + endedWhere(q);
  const { personFirstSeenSince: since, personFirstSeenUntil: until } = q;
  if (since === undefined && until === undefined) return [query + suffix];
  if (since === undefined || until === undefined) throw incomplete();
  const ids = await firstSeenIds({ since, until }, signal);
  return ids.size ? inQueries(query + " AND r.user_id IN (", [...ids], ")" + suffix, reserve)
    : [query + " AND 1 = 0" + suffix];
}

export async function endedAgents(q: EndedFilter, signal?: AbortSignal) {
  const counts: Record<string, number> = Object.create(null);
  for (const query of await statements(q, `SELECT r.${columns.agent} AS name, COUNT(*) AS runs`, signal, " GROUP BY 1 ORDER BY 1", 32)) {
    for (const row of await readRows<{ name: string; runs: number }>(query, signal)) {
      counts[row.name] = (counts[row.name] ?? 0) + parseCount(row.runs);
    }
  }
  return counts;
}

export async function newPeople(q: Bounds & { agent?: string }, signal?: AbortSignal) {
  const [ids, rows] = await Promise.all([
    firstSeenIds(q, signal),
    readRows<{ id: string; hits: number }>(after => `SELECT r.user_id AS id,
      COUNT(CASE WHEN r.run_id IN (SELECT run_id FROM outcomes) THEN 1 END) AS hits
      FROM runs r WHERE ${endedWhere(q)} AND r.user_id <> ''
      ${after ? "AND r.user_id > " + literal(after.id) : ""} GROUP BY 1 ORDER BY 1`, signal),
  ]);
  let people = 0, reached = 0;
  for (const row of rows) if (ids.has(row.id)) {
    people++;
    if (parseCount(row.hits) > 0) reached++;
  }
  return { people, reached, truncated: false };
}

type Counts = {
  runs: number; failed: number; cancelled: number; spend: number; people: number; failed_people: number;
  handed: number; known: number; handed_people: number;
};

export class ClippedTotals extends Error {}

export async function endedTotals(q: EndedFilter, signal?: AbortSignal) {
  const queries = await statements(q, `SELECT COUNT(*) AS runs,
    COUNT(CASE WHEN ${runStatus} = 'failed' THEN 1 END) AS failed,
    COUNT(CASE WHEN ${runStatus} = 'cancelled' THEN 1 END) AS cancelled,
    COALESCE(SUM(r.cost_usd), 0) AS spend,
    COUNT(DISTINCT NULLIF(r.user_id, '')) AS people,
    COUNT(DISTINCT CASE WHEN ${runStatus} = 'failed' THEN NULLIF(r.user_id, '') END) AS failed_people,
    COUNT(CASE WHEN ${handoff} = TRUE THEN 1 END) AS handed, COUNT(${handoff}) AS known,
    COUNT(DISTINCT CASE WHEN ${handoff} = TRUE THEN NULLIF(r.user_id, '') END) AS handed_people`, signal);
  const sum = { runs: 0, failed: 0, cancelled: 0, costUsd: 0, people: 0, failedPeople: 0, handedOffPeople: 0 };
  let known = 0, handed = 0;
  for (const query of queries) {
    const page = await sql<Counts>(query, 1, signal);
    if (page.cut || page.truncated || page.coverage.truncated) throw new ClippedTotals();
    requireComplete(page);
    if (page.rows.length !== 1) throw incomplete();
    const row = page.rows[0];
    if (!Number.isFinite(Number(row.spend)) || row.spend == null) throw incomplete();
    sum.runs += parseCount(row.runs);
    sum.failed += parseCount(row.failed);
    sum.cancelled += parseCount(row.cancelled);
    sum.costUsd += Number(row.spend);
    sum.people += parseCount(row.people);
    sum.failedPeople += parseCount(row.failed_people);
    sum.handedOffPeople += parseCount(row.handed_people);
    known += parseCount(row.known);
    handed += parseCount(row.handed);
  }
  const handedOff = columns.agent === "agent" && known === sum.runs ? handed : undefined;
  return { ...sum, completed: sum.runs - sum.failed - sum.cancelled, handedOff };
}

type Row = {
  run_id: string; session_id: string; agent: string; user_id: string; actor: string; status: ListRun["status"];
  ts: string; duration_ms: number | null; cost_usd: number; title: string | null; handed: boolean | null;
  error_code: string; error_summary: string;
};

export async function endedRows(q: EndedFilter, take: number, signal?: AbortSignal): Promise<ListRun[]> {
  const queries = await statements(q, `SELECT r.run_id, r.${columns.sessionId} AS session_id, r.${columns.agent} AS agent, r.user_id, r.actor,
    ${runStatus} AS status, r.ts, r.duration_ms, r.cost_usd, r.title, ${handoff} AS handed, r.error_code, r.error_summary`, signal,
    "", 512); // Leave space for the resume key and pagination.
  const rows: Row[] = [];
  for (const query of queries) {
    const batch = await readRows<Row>(after => {
      const ts = after && literal(new Date(requireWarehouseTime(after.ts)).toISOString());
      const resume = after ? ` AND (r.ts < ${ts} OR (r.ts = ${ts} AND r.run_id < ${literal(after.run_id)}))` : "";
      return query + resume + " ORDER BY r.ts DESC, r.run_id DESC";
    }, signal, take);
    rows.push(...batch);
  }
  if (queries.length > 1) {
    rows.sort((a, b) => requireWarehouseTime(b.ts) - requireWarehouseTime(a.ts) || b.run_id.localeCompare(a.run_id));
    if (rows.length > take) rows.length = take;
  }
  const failed = new Map<string, { tool_name: string; error_category: string }>();
  for (const query of inQueries("SELECT run_id, tool_name, error_category FROM calls WHERE call_kind = 'tool' AND ok = FALSE AND run_id IN (",
    rows.map(row => row.run_id), ") ORDER BY started_at, run_id, call_id", 32)) {
    for (const row of await readRows<{ run_id: string; tool_name: string; error_category: string }>(query, signal)) {
      if (!failed.has(row.run_id)) failed.set(row.run_id, row);
    }
  }
  return rows.map(r => {
    const endedAt = requireWarehouseTime(r.ts);
    const failure = failed.get(r.run_id);
    return {
      id: r.run_id, sessionId: r.session_id, agent: r.agent ?? "", personId: r.user_id ?? "", actor: r.actor ?? "",
      status: r.status, startedAt: endedAt - (r.duration_ms ?? 0), endedAt, durationMs: r.duration_ms,
      costUsd: Number(r.cost_usd), title: r.title, handedOff: r.handed == null ? undefined : !!r.handed,
      errorCode: r.error_code || null, errorSummary: r.error_summary || null,
      errorCategory: failure?.error_category ?? null, failedTools: failure ? [failure.tool_name] : [],
    };
  });
}
