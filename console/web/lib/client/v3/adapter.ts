import { requireWarehouseTime } from "../warehouse-time";
import { ApiError } from "../../api";
import { SQL_MAX_LIMIT, SQL_MAX_QUERY_CHARS } from "../sql-limits";
import { request } from "../adapter-request";
import type { ConsoleApi, UsageQuery } from "../adapter";
import type { UsageBySession, UsageResponse } from "../../usage-export";
import { budgetDays } from "../budget-days";
import { cancelReplay, getReplay, postReplay } from "../replay-view";
import type {
  Admission, AdmissionQuery, AttachedFile, AdmissionSummary, AdmissionSummaryQuery, Agent, Bounds, Budget, Coverage,
  Events, EventsQuery, Experiment, ExperimentDetail, ExperimentResults, Goal, GoalsQuery, History, HistoryQuery, InputAnswer,
  Issue, Issues, IssuesQuery, Limits, Me, Message, Model, ModelsQuery, PendingInput, People, PeopleQuery, PersonDetail,
  RecordedRun, RecordedRuns, RecordedRunsQuery, ReplayPoint, Run, RunErrorsQuery, RunFilters, RunLookup, RunQuery, Runs, RunsQuery, RunsSummary,
  RunStepError, SendMessageOptions, SessionDetail, SessionEvent, SessionHistory, SessionHistoryQuery, SessionQuery, SessionRun, SessionSchedule,
  SlotHistory, SlotHistoryQuery, SqlResult, SqlTable, Step, Steps, StepsQuery, SummaryEntry, SummaryQuery,
} from "../types";
import { admissionDay, admissionDays, literal, runDay, runDays, timeFilter } from "./daily";
import { inQueries } from "../in-queries";
import { issueReads, queueIssueKey } from "./issues";
import { API, cancelPath, detail, experimentResults, replayPath, runPath, sessionPath, withQuery } from "./paths";
import { sessionPage, sessionsPath, sessionState } from "./session-index";
import { consumeEvents, runLimits, sessionEvent, useSessionIndex } from "./sessions";
import type * as Wire from "./wire";

// Raw aggregate queries in the console share these identifiers with the selected adapter.
export const v3Columns = { agent: "agent", sessionId: "session_id", activeMs: "session_ms" } as const;

// Keep v3 read metadata out of product records and session pages.
async function readDetail<T>(path: string, signal?: AbortSignal): Promise<T> {
  const { scope, coverage, nextCursor, ...row } = await request<T & Wire.ReadMetadata>(path, signal);
  return row as T;
}

// SQLite indexes use <= until. Analytics SQL and issues already use < until.
const inclusive = ({ since, until }: Bounds) => ({ since, until: until - 1 });

function tableName(table: Wire.SqlTable): SqlTable {
  return table === "calls" ? "steps" : table;
}

function mapCoverage({ pipelineConfigured, unavailableTables, ...coverage }: Wire.Coverage): Coverage {
  return {
    ...coverage,
    pipelineConfigured: pipelineConfigured && {
      runs: pipelineConfigured.runs, steps: pipelineConfigured.calls, errors: pipelineConfigured.errors,
    },
    ...(unavailableTables && { unavailableTables: unavailableTables.map(row => ({ ...row, table: tableName(row.table) })) }),
  };
}

function runFilters(q: RunFilters): Wire.RunQuery {
  return {
    ...inclusive(q), session: q.session, agent: q.agent, personId: q.personId, actor: q.actor, handedOff: q.handedOff,
    status: Array.isArray(q.status) ? q.status.join(",") : q.status, limit: q.limit, tool: q.tool,
    goal: q.goal, goalHit: q.goalHit, model: q.model, configHash: q.configHash, errorCode: q.errorCode,
    errorLayer: q.errorLayer, errorCategory: q.errorCategory, personFirstSeenSince: q.personFirstSeenSince,
    personFirstSeenUntil: q.personFirstSeenUntil === undefined ? undefined : q.personFirstSeenUntil - 1,
  };
}

function runScope<T extends number | null>({ filters, ...scope }: Wire.RunScope<T>) {
  const { userId, userFirstSeenSince, userFirstSeenUntil, personFirstSeenUntil, ...rest } = filters;
  return {
    ...scope, filters: {
      ...rest, ...(personFirstSeenUntil !== undefined && { personFirstSeenUntil: personFirstSeenUntil + 1 }),
    },
  };
}

function runRow({ runId, userId, agentId, agentName, toolCallCount, agent, ...run }: Wire.RunRow): Run {
  // The product uses an empty slug for unassigned runs.
  return { ...run, agent: agent ?? "", toolStepCount: toolCallCount };
}

async function listRuns(query: RunsQuery, signal?: AbortSignal): Promise<Runs> {
  const path = withQuery(API.runs, { ...runFilters(query), cursor: query.cursor });
  const { runs, scope, coverage, ...page } = await request<Wire.Runs>(path, signal);
  return { ...page, scope: runScope(scope), coverage: coverage && mapCoverage(coverage), runs: runs.map(runRow) };
}

function entry({ distinctUsers, conversion, toolCalls, ...row }: Wire.Entry): SummaryEntry {
  const base = { ...row, toolSteps: toolCalls };
  if (!conversion) return base;
  const { eligibleUsers, convertedUsers, userConversionRate, ...rates } = conversion;
  return { ...base, conversion: rates };
}

// Fetch all local days before ranking. The index's UTC group count and order don't apply.
async function localDays<Row, T extends { key: string }>(
  table: "runs" | "admission_events", statement: string | undefined, map: (row: Row) => T, count: (row: T) => number,
  limit = 50, signal?: AbortSignal,
) {
  const unavailable = (reason: string) => ({
    groups: [] as T[], total: 0, cut: true,
    unavailableTables: [{ table, status: "not_available_yet" as const, reason }],
  });
  if (!statement || statement.length > SQL_MAX_QUERY_CHARS || /[\\\0]/.test(statement)) {
    return unavailable("Analytics SQL cannot represent these filters or this window.");
  }
  let page: SqlResult<Row>;
  try {
    page = await sql<Row>(statement, SQL_MAX_LIMIT, signal);
  } catch (error) {
    if (error instanceof ApiError && error.status === 503) return unavailable(error.message);
    throw error;
  }
  const { unavailableTables } = page.coverage;
  if (unavailableTables?.length) return { groups: [], total: 0, cut: true, unavailableTables };
  const rows = page.rows.map(map);
  rows.sort((a, b) => count(b) - count(a) || a.key.localeCompare(b.key));
  const cut = page.cut || page.truncated || page.coverage.truncated || rows.length > limit;
  return { groups: rows.slice(0, limit), total: rows.length, cut };
}

async function summarizeRuns(query: SummaryQuery, signal?: AbortSignal): Promise<RunsSummary> {
  const params = { ...runFilters(query), groupBy: query.groupBy };
  const { scope, groups, counts: { distinctUsers, ...counts }, totals, coverage, ...summary } =
    await request<Wire.Summary>(withQuery(API.runsSummary, params), signal);
  const result: RunsSummary = {
    ...summary, counts, coverage: coverage && mapCoverage(coverage),
    scope: { ...runScope(scope), groupBy: query.groupBy },
    window: { since: summary.window.since, until: summary.window.until + 1 },
    scannedWindow: { since: summary.scannedWindow.since, until: summary.scannedWindow.until + 1 },
    totals: entry(totals), groups: query.groupBy === "day" ? [] : groups.map(entry),
  };
  if (query.groupBy === "day") {
    const days = await localDays("runs", runDays(params), runDay, row => row.runs, query.limit, signal);
    result.groups = days.groups;
    result.counts.groupsTotal = days.total;
    result.counts.groupsReturned = days.groups.length;
    // `truncated` stays the index scan's own flag: it says the totals cover only part of the window.
    // The series is cut only when its SQL was (or the totals were), never because the two disagree.
    result.cut = !!(summary.truncated || summary.cut || coverage?.truncated || days.cut);
    if (result.coverage) {
      result.coverage.truncated = result.cut;
      if (days.unavailableTables) result.coverage.unavailableTables = days.unavailableTables;
    }
  }
  return result;
}

async function listIssues(q: IssuesQuery, signal?: AbortSignal): Promise<Issues> {
  const { since, until, layer, category, tool, model, session, actor, personId, recovered, limit, offset, state, agent } = q;
  const path = withQuery(API.issues, {
    since, until, layer, category, tool, model, session, actor, personId, recovered, limit, offset, state, agent,
  });
  const { coverage, ...page } = await request<Wire.Issues>(path, signal);
  return { ...page, coverage: mapCoverage(coverage) };
}

function setIssueState(id: string, state: "open" | "resolved" | "ignored", signal?: AbortSignal): Promise<Issue> {
  return request<Wire.IssueRow>(detail(API.issues, id), signal, { body: { state }, method: "PATCH" });
}

function getIssue(id: string, signal?: AbortSignal): Promise<Issue> {
  return readDetail<Wire.IssueRow>(detail(API.issues, id), signal);
}

function isAnalyticsUnavailable(error: unknown) {
  return error instanceof ApiError && error.status === 503 && error.code === "analytics_backend_unavailable";
}

async function sql<Row>(query: string, limit: number, signal?: AbortSignal): Promise<SqlResult<Row>> {
  const body: Wire.SqlQuery = { sql: query, limit, schemaVersion: "v3" };
  const { scope, coverage, ...page } = await request<Wire.Sql<Row>>(API.sql, signal, { body });
  return { ...page, scope: { ...scope, tables: scope.tables.map(tableName) }, coverage: mapCoverage(coverage) };
}

// Warehouse lookups may leave either bound open (a pasted run ID has no window).
function partialTime({ since, until }: Partial<Bounds>) {
  const filters = [];
  if (since !== undefined) filters.push(`ts >= ${literal(new Date(since).toISOString())}`);
  if (until !== undefined) filters.push(`ts < ${literal(new Date(until).toISOString())}`);
  return filters.join(" AND ");
}

const where = (filters: string[]) => filters.length ? " WHERE " + filters.join(" AND ") : "";
const inList = (column: string, values: string[]) =>
  values.length ? `${column} IN (${values.map(literal).join(", ")})` : "1 = 0";

const handoffLimit = 2_000;

async function recordedHandoffs(
  q: RecordedRunsQuery, filters: string[], page: Promise<SqlResult<Wire.RecordedRunRow>>,
  counts: Promise<SqlResult<Wire.RunCount>>, signal?: AbortSignal,
) {
  const { agent, session, personId, since, until } = q;
  const ids = new Set<string>();
  let read = 0;
  async function collect(since: number, until: number) {
    let cursor: string | undefined;
    do {
      const result = await listRuns({
        since, until, agent, session, personId, handedOff: true, limit: Math.min(200, handoffLimit - read), cursor,
      }, signal);
      read += result.runs.length;
      if (read >= handoffLimit) return false;
      for (const row of result.runs) {
        if (!row.id || row.handedOff === false) return false;
        ids.add(row.id);
      }
      if (result.nextCursor === null) return !(result.truncated || result.cut || result.coverage?.truncated);
      if (!result.runs.length || !result.nextCursor || result.nextCursor === cursor) return false;
      cursor = result.nextCursor;
    } while (true);
  }

  // Only completed runs can end in a handoff. One empty filtered page also rules out
  // handoffs without relying on a summary that may have stopped at its scan limit.
  if (q.status && !q.status.includes("completed")) return { ids, count: 0 };
  const bounded = since !== undefined && until !== undefined;
  if (bounded && !await collect(since, until)) return;
  const groups = await counts;
  if (groups.cut || groups.truncated || groups.coverage.truncated || groups.coverage.unavailableTables?.length) return;
  const completed = groups.rows.filter(r => r.status === "completed" && (agent === undefined || agent === r.agent));
  if (!completed.length) return { ids, count: 0 };

  // The index selects by start time. Bound all possible starts using the matching
  // runs' end times and durations. Missing durations require looking back to epoch.
  const first = Math.max(0, Math.min(...completed.map(r =>
    r.longest_ms === null ? 0 : Date.parse(r.first_end) - Number(r.longest_ms))));
  const last = Math.max(...completed.map(r => Date.parse(r.last_end))) + 1;
  if (!Number.isFinite(first) || !Number.isFinite(last)) return;
  if (!bounded) {
    if (!await collect(first, last)) return;
  } else {
    if (first < since && !await collect(first, since)) return;
    // A queued admission can be in the window even if the run starts after it.
    if (last > until && !await collect(until, last)) return;
  }
  if (!ids.size) return { ids, count: 0 };

  const rows = (await page).rows;
  const total = completed.reduce((sum, r) => sum + Number(r.runs), 0);
  if (rows.filter(r => r.status === "completed").length === total) {
    return { ids, count: rows.filter(r => ids.has(r.run_id)).length };
  }
  // The SQL page and menu counts start immediately. For off-page matches, intersect
  // the index with the exact page predicates, without LIMIT/OFFSET, in disjoint batches.
  const candidates = q.ids ? q.ids.filter(id => ids.has(id)) : [...ids];
  const queries = inQueries("SELECT COUNT(*) AS matches FROM runs WHERE run_id IN (", candidates,
    ")" + (filters.length ? " AND " + filters.join(" AND ") : ""));
  let count = 0;
  for (const query of queries) {
    const result = await sql<{ matches: number }>(query, 1, signal);
    if (result.cut || result.truncated || result.coverage.truncated || result.rows.length !== 1 || result.rows[0].matches == null) return;
    const matches = Number(result.rows[0].matches);
    if (!Number.isSafeInteger(matches) || matches < 0) return;
    count += matches;
  }
  return { ids, count };
}

async function findRuns(q: RecordedRunsQuery, signal?: AbortSignal): Promise<RecordedRuns> {
  const time = partialTime(q);
  const andTime = time ? " AND " + time : "";
  // Tool and issue windows select events. Their runs may finish after the window.
  const common = time && q.calledTool === undefined && q.issue === undefined ? [time] : [];
  if (q.ids) common.push(inList("run_id", q.ids));
  if (q.issue !== undefined) {
    const source = q.issue === queueIssueKey ? "admission_events WHERE status = 'queued'" : `errors WHERE issue_key = ${literal(q.issue)}`;
    common.push(`run_id IN (SELECT run_id FROM ${source}${andTime})`);
  }
  if (q.calledTool !== undefined) {
    common.push(`run_id IN (SELECT run_id FROM calls WHERE call_kind = 'tool' AND tool_name = ${literal(q.calledTool)}${andTime})`);
  }
  if (q.session !== undefined) common.push(`session_id = ${literal(q.session)}`);
  if (q.personId !== undefined) common.push(`user_id = ${literal(q.personId)}`);
  const filters = [...common];
  if (q.agent !== undefined) filters.push(`agent = ${literal(q.agent)}`);
  if (q.status) filters.push(inList("status", q.status));

  const limit = Math.min(SQL_MAX_LIMIT, Math.trunc(q.limit));
  const offset = Math.trunc(q.offset ?? 0);
  const pageScope = `FROM runs${where(filters)} ORDER BY ts DESC, run_id DESC LIMIT ${limit} OFFSET ${offset}`;
  const pageRead = sql<Wire.RecordedRunRow>(
    "SELECT run_id, session_id, agent, user_id, actor, status, ts, duration_ms, cost_usd, model, " +
    `config_hash, error_code, error_summary ${pageScope}`, limit, signal);
  const countRead = sql<Wire.RunCount>(
    "SELECT status, agent, COUNT(*) AS runs, MIN(ts) AS first_end, MAX(ts) AS last_end, " +
    "CASE WHEN COUNT(duration_ms) = COUNT(*) THEN MAX(duration_ms) END AS longest_ms " +
    `FROM runs${where(common)} GROUP BY 1, 2`, SQL_MAX_LIMIT, signal);
  const handoffs = recordedHandoffs(q, filters, pageRead, countRead, signal).catch(() => undefined);
  const [page, counts] = await Promise.all([pageRead, countRead]);

  const failures = new Map<string, { tools: Set<string>; category: string | null }>();
  if (page.rows.length) {
    const failedCalls = (filter: string) =>
      "SELECT run_id, tool_name, error_category, started_at FROM calls WHERE call_kind = 'tool' AND ok = FALSE " +
      `AND ${filter}${andTime} ORDER BY started_at`;
    // Large pages can exceed the SQL guard's character limit. Reuse the page selection in that case.
    const statement = failedCalls(inList("run_id", page.rows.map(r => r.run_id)));
    const { rows } = await sql<Pick<Wire.CallRow, "run_id" | "tool_name" | "error_category" | "started_at">>(
      statement.length <= SQL_MAX_QUERY_CHARS ? statement : failedCalls(`run_id IN (SELECT run_id ${pageScope})`), SQL_MAX_LIMIT, signal);
    for (const { run_id, tool_name, error_category } of rows) {
      const failure = failures.get(run_id);
      if (failure) failure.tools.add(tool_name);
      else failures.set(run_id, { tools: new Set([tool_name]), category: error_category || null });
    }
  }

  let total = 0;
  const byStatus = { completed: 0, failed: 0, cancelled: 0 };
  const byAgent = new Map<string, number>();
  for (const { status, agent, runs } of counts.rows) {
    const matchesAgent = q.agent === undefined || agent === q.agent;
    const matchesStatus = !q.status || q.status.includes(status);
    if (matchesAgent) byStatus[status] += runs;
    if (matchesStatus) byAgent.set(agent, (byAgent.get(agent) ?? 0) + runs);
    if (matchesAgent && matchesStatus) total += runs;
  }
  const handed = await handoffs;
  signal?.throwIfAborted();
  const runs = page.rows.map((r): RecordedRun => {
    const endedAt = requireWarehouseTime(r.ts);
    const failure = failures.get(r.run_id);
    return {
      handedOff: handed?.ids.has(r.run_id),
      id: r.run_id, sessionId: r.session_id, agent: r.agent, personId: r.user_id ?? "", actor: r.actor,
      status: r.status, startedAt: endedAt - (r.duration_ms ?? 0), endedAt, durationMs: r.duration_ms,
      costUsd: r.cost_usd, model: r.model, configHash: r.config_hash, errorCode: r.error_code || null,
      errorSummary: r.error_summary || null, failedTools: failure ? [...failure.tools] : [], errorCategory: failure?.category ?? null,
    };
  });
  return {
    runs, total, handedOff: handed?.count, byStatus, byAgent: Object.fromEntries(byAgent), coverage: page.coverage,
    // The page stops at its limit by design; only the counts decide whether the totals are whole.
    truncated: counts.cut || counts.truncated,
  };
}

async function listRunErrors(query: RunErrorsQuery, signal?: AbortSignal): Promise<RunStepError[]> {
  const filters = [`run_id = ${literal(query.runId)}`, partialTime(query)].filter(Boolean);
  const statement = "SELECT issue_key, layer, category, tool_name, error_summary, recovered, call_id, ts " +
    `FROM errors${where(filters)} ORDER BY ts`;
  const { rows } = await sql<Wire.ErrorRow>(statement, SQL_MAX_LIMIT, signal);
  return rows.map(r => ({
    issueKey: r.issue_key, layer: r.layer, category: r.category, toolName: r.tool_name,
    summary: r.error_summary, recovered: r.recovered, stepId: r.call_id, at: requireWarehouseTime(r.ts),
  }));
}

// Keep the step column labels in sync with the row keys, even for an empty result.
const stepNames: Record<string, keyof Step> = {
  call_id: "id", parent_call_id: "parentId",
  user_id: "personId", call_kind: "kind",
};
const stepColumn = (name: string) => stepNames[name] ?? name.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

async function listSteps(query: StepsQuery, signal?: AbortSignal): Promise<Steps> {
  const statement = `SELECT * FROM calls WHERE ${timeFilter(query)} AND run_id = ${literal(query.runId)} ORDER BY started_at, call_id`;
  const { rows, columns, scope: { sql: _, ...scope }, ...page } = await sql<Wire.CallRow>(statement, query.limit, signal);
  const steps = rows.map((r): Step => ({
    schemaVersion: r.schema_version, recordId: r.record_id, ts: r.ts, tenantId: r.tenant_id, consoleUrl: r.consoleUrl,
    id: r.call_id, parentId: r.parent_call_id, retryOf: r.retry_of, attempt: r.attempt, runId: r.run_id, sessionId: r.session_id,
    agent: r.agent, actor: r.actor, personId: r.user_id, configHash: r.config_hash, kind: r.call_kind,
    provider: r.provider, model: r.model, toolName: r.tool_name, startedAt: r.started_at, endedAt: r.ended_at,
    durationMs: r.duration_ms, ok: r.ok, errorLayer: r.error_layer, errorCategory: r.error_category,
    errorRetryable: r.error_retryable, errorRawCode: r.error_raw_code, errorSummary: r.error_summary, stopReason: r.stop_reason,
    costUsd: r.cost_usd, costEstimateUsd: r.cost_estimate_usd, costStatus: r.cost_status, billingMode: r.billing_mode,
    inputTokens: r.input_tokens, outputTokens: r.output_tokens, cacheReadTokens: r.cache_read_tokens, cacheWriteTokens: r.cache_write_tokens,
  }));
  return { ...page, steps, scope: { ...scope, query }, columns: columns.map(c => ({ ...c, name: stepColumn(c.name) })) };
}

function admissionFilters(q: AdmissionQuery): Wire.AdmissionQuery {
  return {
    ...inclusive(q), session: q.session, actor: q.actor, limit: q.limit, origin: q.origin,
    kind: Array.isArray(q.kind) ? q.kind.join(",") : q.kind,
  };
}

function listAdmissionEvents(q: AdmissionQuery, signal?: AbortSignal): Promise<Admission> {
  const params = { ...admissionFilters(q), cursor: q.cursor, errorCode: q.errorCode };
  return request<Admission>(withQuery(API.admission, params), signal);
}

async function summarizeAdmission(q: AdmissionSummaryQuery, signal?: AbortSignal): Promise<AdmissionSummary> {
  const params = { ...admissionFilters(q), groupBy: q.groupBy };
  const summary = await request<AdmissionSummary>(withQuery(API.admissionSummary, params), signal);
  summary.window = { since: summary.window.since, until: summary.window.until + 1 };
  if (q.groupBy === "day") {
    const days = await localDays("admission_events", admissionDays(params), admissionDay, row => row.events, q.limit, signal);
    summary.groups = days.groups;
    const cut = summary.truncated || summary.cut || summary.coverage.truncated || days.cut;
    summary.truncated = cut;
    summary.cut = cut;
    summary.coverage.truncated = cut;
    if (days.unavailableTables) summary.coverage.unavailableTables = days.unavailableTables;
  }
  return summary;
}

async function listPeople(q: PeopleQuery, signal?: AbortSignal): Promise<People> {
  const { since, until } = inclusive(q);
  const query: Wire.PeopleQuery = {
    ...(q.seen === "first" ? { firstSeenSince: since, firstSeenUntil: until } : { lastSeenSince: since, lastSeenUntil: until }),
    goal: q.goal, goalHit: q.goalHit, cursor: q.cursor, limit: q.limit,
  };
  const { scope, ...page } = await request<People>(withQuery(API.people, query), signal);
  const { firstSeenUntil, lastSeenUntil, ...filters } = scope.filters;
  return {
    ...page,
    scope: {
      ...scope, filters: {
        ...filters,
        ...(firstSeenUntil !== undefined && { firstSeenUntil: firstSeenUntil + 1 }),
        ...(lastSeenUntil !== undefined && { lastSeenUntil: lastSeenUntil + 1 }),
      },
    },
  };
}

function getPerson(id: string, signal?: AbortSignal): Promise<PersonDetail> {
  return readDetail(detail(API.people, id), signal);
}

const goal = ({ matcher, ...row }: Wire.GoalRow): Goal => ({
  ...row, matcher: matcher.kind === "tool_call" ? { ...matcher, kind: "tool_step" } : matcher,
});

async function listGoals({ session, enabled }: GoalsQuery = {}, signal?: AbortSignal) {
  const { goals } = await request<Wire.Goals>(withQuery(API.goals, { session, enabled }), signal);
  return goals.map(goal);
}

async function getGoal(slug: string, signal?: AbortSignal) {
  return goal(await readDetail<Wire.GoalRow>(detail(API.goals, slug), signal));
}

function listEvents(q: EventsQuery, signal?: AbortSignal): Promise<Events> {
  const { name, actor, session, personId, runId, cursor, limit } = q;
  return request<Events>(withQuery(API.events, { ...inclusive(q), name, actor, session, personId, runId, cursor, limit }), signal);
}

function mapWebTools({ search, ...tools }: Wire.WebTools) {
  if (!search) return tools;
  const { userLocation, ...rules } = search;
  return { ...tools, search: { ...rules, location: userLocation } };
}

const mapRoster = ({ definitions, inline }: Wire.Roster) => ({ agents: definitions, inline });

function mapAgent({ config, ...row }: Wire.AgentRow): Agent {
  const { definition, delegateRoster, workflowRoster, runLimits: limits, webTools, ...settings } = config;
  return {
    ...row,
    config: {
      ...settings,
      ...(webTools !== undefined && { webTools: webTools && mapWebTools(webTools) }),
      ...(limits !== undefined && { runLimits: limits && runLimits(limits) }),
      ...(definition !== undefined && { agent: definition }),
      ...(delegateRoster !== undefined && { delegateRoster: delegateRoster && mapRoster(delegateRoster) }),
      ...(workflowRoster !== undefined && { workflowRoster: workflowRoster && mapRoster(workflowRoster) }),
    },
  };
}

async function listAgents(_query?: undefined, signal?: AbortSignal): Promise<Agent[]> {
  const { agents } = await request<Wire.Agents>(API.agents, signal);
  return agents.map(mapAgent);
}

async function getAgent(slug: string, signal?: AbortSignal): Promise<Agent> {
  return mapAgent(await readDetail<Wire.AgentRow>(detail(API.agents, slug), signal));
}

async function deleteAgent(slug: string): Promise<void> {
  await request<unknown>(detail(API.agents, slug), undefined, { method: "DELETE" });
}

async function listSessions(query: SessionQuery = {}, signal?: AbortSignal) {
  const page = await request<Wire.SessionPage>(sessionsPath(query), signal);
  return sessionPage(page, query.cursor);
}

function sessionRun(record: Wire.RunRecord): SessionRun {
  const { agentId, agentName, indexedOnly, runLimits: limits, inputs, toolCalls, usage, ...run } = record;
  const { browserCalls, ...metrics } = usage;
  return {
    ...run, ...(limits !== undefined && { runLimits: limits && runLimits(limits) }),
    inputs: inputs.map(({ toolCallId, ...input }) => ({ ...input, stepId: toolCallId })),
    toolSteps: toolCalls, usage: { ...metrics, ...(browserCalls !== undefined && { browserSteps: browserCalls }) },
  };
}

function indexedRun(r: Wire.RunRow): SessionRun {
  const code = r.errorCode || r.error?.rawCode || r.error?.category;
  return {
    indexedOnly: true, id: r.id, sessionId: r.sessionId, agent: r.agent, actor: r.actor,
    sessionDeleted: r.sessionDeleted ?? false, failedTools: r.failedTools ?? [],
    status: r.status, startedAt: r.startedAt, endedAt: r.endedAt ?? undefined, title: r.title,
    handedOff: r.handedOff, handoff: r.handoff, configHash: r.configHash,
    experimentId: r.experimentId ?? undefined, experimentArm: r.experimentArm ?? undefined,
    idempotencyKey: null, batchedInto: null, text: "", output: null, inputs: [], toolSteps: [], filesChanged: [],
    filesChangedCount: r.filesChangedCount,
    usage: {
      inputTokens: r.inputTokens ?? 0, outputTokens: r.outputTokens ?? 0, cacheReadTokens: r.cacheReadTokens ?? 0,
      cacheWriteTokens: r.cacheWriteTokens ?? 0, costUsd: r.costUsd ?? 0, vmMs: r.vmMs ?? 0, activeMs: r.activeMs ?? 0,
      firstTokenMs: r.firstTokenMs ?? undefined, firstToolMs: r.firstToolMs ?? undefined,
    },
    error: code ? {
      code, message: "", providerError: r.providerError ?? r.error?.providerError, category: r.error?.category,
    } : null,
  };
}

async function getRun({ session, run }: RunLookup, signal?: AbortSignal): Promise<SessionRun> {
  const path = session === undefined ? detail(API.runs, run) : withQuery(runPath(session, run), { include: "responses" });
  const record = await readDetail<Wire.RunDetail>(path, signal);
  return record.indexedOnly ? indexedRun(record) : sessionRun(record);
}

async function listReplayPoints({ session, run }: RunQuery, signal?: AbortSignal): Promise<ReplayPoint[]> {
  const path = withQuery(runPath(session, run), { include: "replayPoints" });
  const { replayPoints } = await readDetail<{ replayPoints?: ReplayPoint[] }>(path, signal);
  return replayPoints ?? [];
}

function prettyArgs(json?: string, args?: Record<string, unknown>) {
  if (json) {
    try {
      return JSON.stringify(JSON.parse(json), null, 2);
    } catch {
      return json;
    }
  }
  return args && Object.keys(args).length ? JSON.stringify(args, null, 2) : undefined;
}

async function listHistory({ session, after, before, limit }: HistoryQuery, signal?: AbortSignal): Promise<History> {
  const path = withQuery(sessionPath(session, "history"), { after, before, limit });
  const { messages, nextAfter, nextBefore } = await request<Wire.History>(path, signal);
  return {
    nextAfter, nextBefore: nextBefore ?? null,
    messages: messages.map(({ seq, runId, role, createdAt, content }) => ({
      seq, runId, role, at: createdAt, text: content.text,
      ...(content.files?.length && { files: content.files.map(({ path, commit, contentType }) => ({ path, commit, contentType })) }),
      stepCalls: content.toolCalls?.map(({ id, name, argumentsJson, args }) => ({
        id, name, args: prettyArgs(argumentsJson, args),
      })),
      stepId: content.toolCallId, toolName: content.toolName, isError: content.isError,
    })),
  };
}

async function getSession(id: string, signal?: AbortSignal): Promise<SessionDetail> {
  const view = await readDetail<Wire.SessionView>(detail(API.sessions, id), signal);
  const { agentId, agentName, agentRevision, kind, handoffTools, state, delegateRoster, runLimits: limits, webTools, lastRun, ...row } = view;
  return {
    ...row, agent: row.agent ?? null, state: sessionState(state), delegateRoster: delegateRoster && mapRoster(delegateRoster),
    webTools: webTools && mapWebTools(webTools), runLimits: limits && runLimits(limits),
    lastRun: lastRun ? sessionRun(lastRun) : null,
  };
}

function parseArgs(json?: string): Record<string, unknown> | undefined {
  if (!json) return;
  try {
    const value = JSON.parse(json);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // An interrupted call can have incomplete arguments.
  }
}

function message({ seq, runId, role, createdAt, content }: Wire.History["messages"][number]): Message {
  const row: Message = { seq, runId, role, at: createdAt };
  const { text, toolCalls, toolCallId, toolName, files } = content;
  if (text !== undefined) row.text = text;
  if (files) row.files = files.map(({ path }) => ({ path }));
  if (toolCalls) row.toolCalls = toolCalls.map(call => {
    const args = call.args ?? parseArgs(call.argumentsJson);
    return { id: call.id, name: call.name, ...(args && { args }) };
  });
  if (role === "tool" && toolCallId !== undefined) {
    row.toolResult = { callId: toolCallId, ok: !content.isError };
    if (toolName !== undefined) row.toolResult.tool = toolName;
    if (text !== undefined) row.toolResult.text = text;
  }
  return row;
}

async function getSessionHistory({ id, before = "latest", limit = 100 }: SessionHistoryQuery, signal?: AbortSignal): Promise<SessionHistory> {
  const path = withQuery(sessionPath(id, "history"), { before, limit });
  const { messages, nextBefore, compaction } = await readDetail<Wire.History>(path, signal);
  return { messages: messages.map(message).sort((a, b) => a.seq - b.seq), earlier: nextBefore ?? null, ...(compaction && { compaction }) };
}

async function listSessionRuns(id: string, signal?: AbortSignal) {
  const { runs } = await readDetail<Wire.RunState>(sessionPath(id, "runs"), signal);
  // The worker groups open runs separately from recent terminal runs.
  return runs.map(({ runId, ...record }) => sessionRun(record)).sort((a, b) => b.startedAt - a.startedAt);
}

async function listPendingInputs(id: string, signal?: AbortSignal): Promise<PendingInput[]> {
  const { runs } = await readDetail<Wire.RunState>(sessionPath(id, "inputs"), signal);
  return runs.flatMap(({ inputs, actor, startedAt }) => inputs.filter(i => i.status === "pending")
    .map(({ id, runId, kind, prompt, expiresAt }) => ({
      id, runId, kind, prompt, expiresAt, runStartedAt: startedAt, ...(actor !== undefined && { actor }),
    }))).sort((a, b) => a.runStartedAt - b.runStartedAt);
}

async function answerInput(sessionId: string, inputId: string, { approved, answer, message, actor }: InputAnswer,
  { keepalive }: { keepalive?: boolean } = {}) {
  const path = detail(sessionPath(sessionId, "inputs"), inputId);
  // The actor belongs to the paused run, even when a console member answers.
  const body: Wire.InputResponse = { approved, answer, actor, ...(!approved && { message }), wait: false };
  return sessionRun(await request<Wire.RunRecord>(path, undefined, { body, keepalive }));
}

async function cancelRun(sessionId: string, runId: string) {
  return sessionRun(await request<Wire.RunRecord>(cancelPath(sessionId, runId), undefined, { method: "POST" }));
}

async function sendMessage(sessionId: string, text: string, files?: AttachedFile[], { whileRunning }: SendMessageOptions = {}) {
  const body: Wire.SendMessage = { prompt: text, wait: false, ...(files?.length && { files }), ...(whileRunning && { whileRunning }) };
  return sessionRun(await request<Wire.RunRecord>(sessionPath(sessionId, "messages"), undefined, { body }));
}

async function listSessionEvents({ id, runId, after = 0 }: { id: string; runId: string; after?: number }, signal?: AbortSignal) {
  const result: SessionEvent[] = [];
  // The worker merges live deltas with stored events and caps the combined page at 500.
  for (;;) {
    const path = withQuery(sessionPath(id, "events"), { after, runId });
    const { events, nextAfter } = await readDetail<Wire.SessionEvents>(path, signal);
    result.push(...events.map(sessionEvent));
    if (events.length < 500 || nextAfter <= after) return result;
    after = nextAfter;
  }
}

async function followSession(sessionId: string, onEvent: (event: SessionEvent) => void, signal: AbortSignal) {
  const path = sessionPath(sessionId, "events");
  // Only JSON accepts after=latest. SSE resumes from the numeric sequence.
  const { nextAfter } = await readDetail<Wire.SessionEvents>(withQuery(path, { after: "latest" }), signal);
  signal.throwIfAborted();
  return request<void>(withQuery(path, { after: nextAfter, follow: 1 }), signal, {
    headers: { Accept: "text/event-stream" },
    read: response => consumeEvents(response, onEvent, signal),
  });
}

async function listSessionSchedules(id: string, signal?: AbortSignal): Promise<SessionSchedule[]> {
  const { schedules } = await readDetail<Wire.Schedules>(sessionPath(id, "schedules"), signal);
  return schedules.map(({ id, cronExpr, intervalSeconds, timeZone, nextDueAt, enabled, prompt }) => ({
    id, cron: cronExpr, intervalSeconds, nextDueAt, enabled, prompt, ...(timeZone !== undefined && { timeZone }),
  }));
}

async function listExperiments(_query?: undefined, signal?: AbortSignal): Promise<Experiment[]> {
  const { experiments } = await request<Wire.Experiments>(API.experiments, signal);
  return experiments;
}

function getExperiment(id: string, signal?: AbortSignal): Promise<ExperimentDetail> {
  return readDetail(detail(API.experiments, id), signal);
}

function getExperimentResults(id: string, signal?: AbortSignal): Promise<ExperimentResults> {
  return readDetail(experimentResults(id), signal);
}

function getMe(_query?: undefined, signal?: AbortSignal): Promise<Me> {
  return readDetail(API.me, signal);
}

function getLimits(_query?: undefined, signal?: AbortSignal): Promise<Limits> {
  return readDetail(API.limits, signal);
}

async function getSlotHistory(query: SlotHistoryQuery, signal?: AbortSignal): Promise<SlotHistory> {
  const { since, until, bucketMs, agent } = query;
  if (!Number.isSafeInteger(bucketMs) || bucketMs < 1) {
    throw new ApiError(0, "Slot history bucketMs must be a positive integer");
  }
  if (!Number.isSafeInteger(since) || !Number.isSafeInteger(until) || since < 0 || until <= since ||
      Math.ceil((until - since) / bucketMs) > 288) {
    throw new ApiError(0, "Slot history needs a range of 1 to 288 buckets at the requested bucketMs");
  }
  // The API rejects team grouping with an agent filter. Both single series fit on one page.
  const groupBy = agent === undefined ? "tenant" : "agent";
  const path = withQuery(API.slotHistory, { ...inclusive(query), bucketMs, groupBy, agent });
  const { buckets, ...page } = await request<Wire.SlotHistory>(path, signal);
  return { ...page, buckets: buckets.map(({ agentId, ...bucket }) => bucket) };
}

function getUsage(query: UsageQuery & { by: "session" }, signal?: AbortSignal): Promise<UsageResponse & UsageBySession>;
function getUsage(query: UsageQuery, signal?: AbortSignal): Promise<UsageResponse>;
async function getUsage({ days, by }: UsageQuery, signal?: AbortSignal) {
  if (!by) return readDetail<UsageResponse>(withQuery(API.usage, { days }), signal);
  const path = withQuery(API.usage, { days, by, limit: 1000 });
  const data = await request<Wire.UsageBySessionResponse>(path, signal);
  return {
    days: data.days, otherSessions: data.otherSessions, unattributed: data.unattributed,
    // The usage ledger calls this field deleted on both versions of the API.
    sessions: data.sessions.map(({ deleted, ...row }) => ({
      ...row, ...(deleted !== undefined && { sessionDeleted: deleted }),
    })),
  };
}

async function getBudget(_query?: undefined, signal?: AbortSignal): Promise<Budget> {
  const params = { detail: true, limit: 1 };
  const { monthSpendUsd, monthlyCapUsd, balanceUsd, starterCreditUsd, starterCreditModel, autoTopUp, usage } =
    await request<Wire.Billing>(withQuery(API.billing, params), signal);
  return {
    monthSpendUsd, monthlyCapUsd: monthlyCapUsd || null, balanceUsd, starterCreditUsd: Math.max(0, starterCreditUsd ?? 0),
    autoTopUp: autoTopUp?.enabled ? { thresholdUsd: autoTopUp.thresholdUsd, amountUsd: autoTopUp.amountUsd } : null,
    days: budgetDays({ balanceUsd, starterCreditUsd, starterCreditModel, usage: usage ?? [] }),
  };
}

async function modelPages<T extends { id: string }>(query: Record<string, string | boolean | undefined>, signal?: AbortSignal): Promise<T[]> {
  const limit = 100;
  const batchSize = 5;
  const load = (offset: number) => {
    signal?.throwIfAborted();
    const path = withQuery(API.models, { ...query, limit, cursor: offset || undefined });
    return request<{ models: T[]; total?: number; nextCursor: string | null }>(path, signal);
  };
  const models = new Map<string, T>();
  const collect = (rows: T[]) => {
    for (const row of rows) if (!models.has(row.id)) models.set(row.id, row);
  };
  let page = await load(0);
  collect(page.models);
  const total = page.total;
  let offset = 0;
  // Catalog cursors are offsets. Promise.all keeps catalog order even when pages finish out of order.
  if (page.nextCursor === String(limit) && total !== undefined && Number.isSafeInteger(total)) {
    while (page.nextCursor && offset + limit < total) {
      const count = Math.min(batchSize, Math.ceil((total - offset) / limit) - 1);
      const pages = await Promise.all(Array.from({ length: count }, (_, i) => load(offset + (i + 1) * limit)));
      for (const result of pages) collect(result.models);
      offset += count * limit;
      page = pages[count - 1];
    }
  }
  // Follow growth past the original total, or walk sequentially without a total.
  while (page.nextCursor) {
    if (!/^\d+$/.test(page.nextCursor)) break;
    const next = Number(page.nextCursor);
    if (!Number.isSafeInteger(next) || next <= offset) break;
    offset = next;
    page = await load(offset);
    collect(page.models);
  }
  return [...models.values()];
}

async function listModels(query: ModelsQuery = {}, signal?: AbortSignal): Promise<Model[]> {
  const models = await modelPages<Wire.Model>({ q: query.q?.trim() || undefined, detail: false }, signal);
  return models.map(({ id, provider, aliases }) => ({ id, provider, ...(aliases?.length && { aliases }) }));
}

export const v3Api: ConsoleApi = {
  ...issueReads({ sql, literal, timeFilter }),
  listRuns, summarizeRuns, getRun, listHistory, findRuns, listRunErrors,
  listReplayPoints,
  startReplay: ({ session, run }, body) => postReplay(replayPath(session, run), body),
  getReplay, // v2 until v3 has an eval-run read
  cancelReplay, // v2 until v3 has an eval-run cancel
  listIssues, getIssue, setIssueState, sql, literal, timeFilter, listSteps, isAnalyticsUnavailable,
  listAdmissionEvents, summarizeAdmission,
  listPeople, getPerson, listGoals, getGoal, listEvents, listAgents, getAgent, deleteAgent, listSessions, getSession, useSessionIndex,
  resetSessionModels: (body, signal) => request(API.sessions + "/reset-models", signal, { method: "POST", body }),
  getSessionHistory, listSessionRuns, listPendingInputs, answerInput, cancelRun, sendMessage,
  followSession, listSessionEvents, listSessionSchedules,
  listExperiments, getExperiment, getExperimentResults, getMe, getLimits, getSlotHistory, getBudget, getUsage, listModels,
  modelCatalog: modelPages,
};
