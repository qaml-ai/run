import { requireWarehouseTime } from "../warehouse-time";
import { HEAD_LIMIT, useAgentIndex, type AgentIndexState } from "../../agent-index";
import { ApiError, type RunLimitsConfig } from "../../api";
import { SQL_MAX_LIMIT, SQL_MAX_QUERY_CHARS } from "../../../../../v2/shared/observability";
import { request } from "../adapter-request";
import type { ConsoleApi, UsageQuery } from "../adapter";
import type { UsageBySession, UsageResponse } from "../../usage-export";
import { budgetDays } from "../budget-days";
import { cancelReplay, getReplay, postReplay } from "../replay-view";
import type {
  Admission, AdmissionEvent, AdmissionKind, AdmissionQuery, AdmissionSummary, AdmissionSummaryQuery,
  Agent, Bounds, Budget, Coverage, CustomerEvent, Events, EventsQuery, Experiment, ExperimentDetail, ExperimentResults,
  Goal, GoalsQuery, History, HistoryQuery, Issue, Issues, IssuesQuery, Limits, Me, Model, ModelsQuery, People, PeopleQuery, Person, PersonDetail, Poll,
  AttachedFile, InputAnswer, Message, PendingInput, SendMessageOptions, SessionEvent, SessionHistory, SessionHistoryQuery, SessionSchedule,
  RecordedRun, RecordedRuns, RecordedRunsQuery, ReplayPoint, Run, RunErrorsQuery, RunFilters, RunGroup, RunQuery, Runs, RunsQuery,
  RunsSummary, RunStepError, Session, SessionDetail, SessionQuery, SessionRun,
  Sessions, SqlResult, SqlTable, Step, Steps, StepsQuery, SummaryEntry, SummaryQuery,
} from "../types";
import { admissionDay, admissionDays, literal, runDay, runDays, timeFilter } from "./daily";
import { issueReads, queueIssueKey } from "./issues";
import { API, agentHistory, agentPath, agentRun, cancelPath, detail, experimentResults, replayPath, withQuery } from "./paths";
import type * as Wire from "./wire";

const sqlLimit = SQL_MAX_LIMIT;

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

const runGroups: Record<RunGroup, Wire.Group> = {
  session: "agent", personId: "userId", model: "model", configHash: "configHash", errorCode: "errorCode", day: "day", actor: "actor",
};
function runFilters(q: RunFilters): Wire.RunQuery {
  if (q.handedOff !== undefined) throw new ApiError(0, "Filtering by handoff needs the v3 API");
  return {
    ...inclusive(q), agent: q.session, definitionSlug: q.agent, userId: q.personId, actor: q.actor,
    status: Array.isArray(q.status) ? q.status.join(",") : q.status, limit: q.limit, tool: q.tool,
    goal: q.goal, goalHit: q.goalHit, model: q.model, configHash: q.configHash, errorCode: q.errorCode,
    errorLayer: q.errorLayer, errorCategory: q.errorCategory, userFirstSeenSince: q.personFirstSeenSince,
    userFirstSeenUntil: q.personFirstSeenUntil === undefined ? undefined : q.personFirstSeenUntil - 1,
  };
}

function runScope<T extends number | null>({ filters, ...scope }: Wire.RunScope<T>) {
  const { agent, definitionSlug, userId, userFirstSeenSince, userFirstSeenUntil, ...rest } = filters;
  return {
    ...scope,
    filters: {
      ...rest,
      ...(agent !== undefined && { session: agent }),
      ...(definitionSlug !== undefined && { agent: definitionSlug }),
      ...(userId !== undefined && { personId: userId }),
      ...(userFirstSeenSince !== undefined && { personFirstSeenSince: userFirstSeenSince }),
      ...(userFirstSeenUntil !== undefined && { personFirstSeenUntil: userFirstSeenUntil + 1 }),
    },
  };
}

async function listRuns(query: RunsQuery, signal?: AbortSignal): Promise<Runs> {
  const params: Wire.ListRunsQuery = { ...runFilters(query), cursor: query.cursor };
  const path = withQuery(API.runs, params);
  const { runs, scope, coverage, ...page } = await request<Wire.Runs>(path, signal);
  return {
    ...page, scope: runScope(scope), coverage: coverage && mapCoverage(coverage),
    runs: runs.map((r): Run => ({
      id: r.runId, sessionId: r.agentId, sessionKey: r.agentKey, sessionDeleted: r.agentDeleted,
      agent: r.definitionSlug, personId: r.userId, actor: r.actor, goals: r.goals, status: r.status,
      startedAt: r.startedAt, endedAt: r.endedAt, durationMs: r.durationMs, model: r.model,
      configHash: r.configHash, billingMode: r.billingMode, errorCode: r.errorCode, providerError: r.providerError,
      error: r.error, failedTools: r.failedTools, vmMs: r.vmMs, activeMs: r.agentMs, firstTokenMs: r.firstTokenMs,
      firstToolMs: r.firstToolMs, toolStepCount: r.toolCallCount, toolErrorCount: r.toolErrorCount,
      filesChangedCount: r.filesChangedCount, consoleUrl: r.consoleUrl, experimentId: r.experimentId,
      experimentArm: r.experimentArm, costUsd: r.costUsd, inputTokens: r.inputTokens, outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens, cacheWriteTokens: r.cacheWriteTokens,
    })),
  };
}

function entry({ agentKey, agentDeleted, distinctUsers, conversion, toolCalls, ...row }: Wire.Entry): SummaryEntry {
  const base = { ...row, toolSteps: toolCalls, sessionKey: agentKey, sessionDeleted: agentDeleted, distinctPeople: distinctUsers };
  if (!conversion) return base;
  const { eligibleUsers, convertedUsers, userConversionRate, ...rates } = conversion;
  return { ...base, conversion: {
    ...rates, eligiblePeople: eligibleUsers, convertedPeople: convertedUsers, personConversionRate: userConversionRate,
  } };
}

// Fetch all local days before ranking. The index's UTC group count and order don't apply.
async function localDays<Row, T extends { key: string }>(
  table: "runs" | "admission_events", statement: string | undefined, map: (row: Row) => T, count: (row: T) => number,
  total: number, limit = 50, signal?: AbortSignal,
) {
  const unavailable = (reason: string) => ({
    groups: [] as T[], total: 0, cut: true,
    unavailableTables: [{ table, status: "not_available_yet" as const, reason }],
  });
  if (!total) return { groups: [], total: 0, cut: false };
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
  const sum = rows.reduce((sum, row) => sum + count(row), 0);
  // These sources can lag each other. A capped scan can also split a timestamp tie.
  // Don't guess which day to subtract from or present more observations than the whole window.
  if (sum > total) return { groups: [], total: 0, cut: true };
  rows.sort((a, b) => count(b) - count(a) || a.key.localeCompare(b.key));
  const cut = page.cut || page.truncated || page.coverage.truncated || sum !== total || rows.length > limit;
  return { groups: rows.slice(0, limit), total: rows.length, cut };
}

async function summarizeRuns(query: SummaryQuery, signal?: AbortSignal): Promise<RunsSummary> {
  const params: Wire.SummaryQuery = { ...runFilters(query), groupBy: runGroups[query.groupBy] };
  const { scope, groups: rows, counts, totals, coverage, ...summary } =
    await request<Wire.Summary>(withQuery(API.runsSummary, params), signal);
  const { distinctUsers, ...rest } = counts;
  const result: RunsSummary = {
    ...summary, coverage: coverage && mapCoverage(coverage),
    groupBy: query.groupBy, scope: { ...runScope(scope), groupBy: query.groupBy },
    counts: { ...rest, distinctPeople: distinctUsers },
    window: { since: summary.window.since, until: summary.window.until + 1 },
    scannedWindow: { since: summary.scannedWindow.since, until: summary.scannedWindow.until + 1 },
    totals: entry(totals), groups: query.groupBy === "day" ? [] : rows.map(entry),
  };
  if (query.groupBy === "day") {
    const days = await localDays("runs", runDays(params, totals), runDay, row => row.runs, totals.runs, query.limit, signal);
    result.groups = days.groups;
    result.counts.groupsTotal = days.total;
    result.counts.groupsReturned = days.groups.length;
    result.cut = !!(result.truncated || result.cut || coverage?.truncated || days.cut);
    if (result.coverage) {
      result.coverage.truncated = result.cut;
      if (days.unavailableTables) result.coverage.unavailableTables = days.unavailableTables;
    }
  }
  return result;
}

async function listIssues(q: IssuesQuery, signal?: AbortSignal): Promise<Issues> {
  const params: Wire.IssuesQuery = {
    since: q.since, until: q.until, layer: q.layer, category: q.category, tool: q.tool, model: q.model,
    agentId: q.session, actor: q.actor, userId: q.personId, limit: q.limit, offset: q.offset,
    recovered: typeof q.recovered === "boolean" ? (q.recovered ? "true" : "false") : q.recovered,
  };
  const { scope, issues, coverage, ...page } = await request<Wire.Issues>(withQuery(API.issues, params), signal);
  const { agentId, userId, recovered, ...filters } = scope.filters;
  return {
    ...page, coverage: mapCoverage(coverage),
    scope: {
      ...scope, groupBy: ["key", "layer", "category", "tool"],
      filters: {
        ...filters,
        ...(agentId !== undefined && { session: agentId }),
        ...(userId !== undefined && { personId: userId }),
        ...(recovered !== undefined && { recovered: recovered === "all" ? "all" : recovered === "true" }),
      },
    },
    issues: issues.map(({ issueKey, affectedUsers, exampleRuns, ...row }): Issue => ({
      ...row, key: issueKey, affectedPeople: affectedUsers,
      exampleRuns: exampleRuns.map(({ agentId, callId, ...example }) => ({ ...example, sessionId: agentId, stepId: callId })),
    })),
  };
}

function isAnalyticsUnavailable(error: unknown) {
  return error instanceof ApiError && error.status === 503 && error.code === "analytics_backend_unavailable";
}

async function sql<Row>(query: string, limit: number, signal?: AbortSignal): Promise<SqlResult<Row>> {
  const body: Wire.SqlQuery = { sql: query, limit };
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

async function findRuns(q: RecordedRunsQuery, signal?: AbortSignal): Promise<RecordedRuns> {
  const time = partialTime(q);
  const andTime = time ? " AND " + time : "";
  // Issues are dated by the event. Its run can finish after the window closes.
  const common = time && q.issue === undefined && q.calledTool === undefined ? [time] : [];
  if (q.ids) common.push(inList("run_id", q.ids));
  if (q.issue !== undefined) {
    // Runs that waited for a free slot are an issue from admission events; every other issue is in errors.
    const source = q.issue === queueIssueKey ? "admission_events WHERE status = 'queued'" : `errors WHERE issue_key = ${literal(q.issue)}`;
    common.push(`run_id IN (SELECT run_id FROM ${source}${andTime})`);
  }
  if (q.calledTool !== undefined) {
    common.push(`run_id IN (SELECT run_id FROM calls WHERE call_kind = 'tool' AND tool_name = ${literal(q.calledTool)}${andTime})`);
  }
  if (q.session !== undefined) common.push(`agent_id = ${literal(q.session)}`);
  if (q.personId !== undefined) common.push(`user_id = ${literal(q.personId)}`);
  const filters = [...common];
  if (q.agent !== undefined) filters.push(`definition_slug = ${literal(q.agent)}`);
  if (q.status) filters.push(inList("status", q.status));

  const limit = Math.min(sqlLimit, Math.trunc(q.limit));
  const offset = Math.trunc(q.offset ?? 0);
  const pageScope = `FROM runs${where(filters)} ORDER BY ts DESC, run_id DESC LIMIT ${limit} OFFSET ${offset}`;
  const [page, counts] = await Promise.all([
    sql<Wire.RecordedRunRow>(
      "SELECT run_id, agent_id, definition_slug, user_id, actor, status, ts, duration_ms, cost_usd, model, " +
      `config_hash, error_code, error_summary ${pageScope}`, limit, signal),
    sql<Wire.RunCount>(
      `SELECT status, definition_slug, COUNT(*) AS runs FROM runs${where(common)} GROUP BY 1, 2`, sqlLimit, signal),
  ]);

  const failures = new Map<string, { tools: Set<string>; category: string | null }>();
  if (page.rows.length) {
    const failedCalls = (filter: string) =>
      "SELECT run_id, tool_name, error_category, started_at FROM calls WHERE call_kind = 'tool' AND ok = FALSE " +
      `AND ${filter}${andTime} ORDER BY started_at`;
    // Large pages can exceed the SQL guard's character limit. Reuse the page selection in that case.
    const statement = failedCalls(inList("run_id", page.rows.map(r => r.run_id)));
    const { rows } = await sql<Pick<Wire.CallRow, "run_id" | "tool_name" | "error_category" | "started_at">>(
      statement.length <= SQL_MAX_QUERY_CHARS ? statement : failedCalls(`run_id IN (SELECT run_id ${pageScope})`), sqlLimit, signal);
    for (const { run_id, tool_name, error_category } of rows) {
      const failure = failures.get(run_id);
      if (failure) failure.tools.add(tool_name);
      else failures.set(run_id, { tools: new Set([tool_name]), category: error_category || null });
    }
  }

  let total = 0;
  const byStatus = { completed: 0, failed: 0, cancelled: 0 };
  const byAgent = new Map<string, number>();
  for (const { status, definition_slug: agent, runs } of counts.rows) {
    const matchesAgent = q.agent === undefined || agent === q.agent;
    const matchesStatus = !q.status || q.status.includes(status);
    if (matchesAgent) byStatus[status] += runs;
    if (matchesStatus) byAgent.set(agent, (byAgent.get(agent) ?? 0) + runs);
    if (matchesAgent && matchesStatus) total += runs;
  }
  const runs = page.rows.map((r): RecordedRun => {
    const endedAt = requireWarehouseTime(r.ts);
    const failure = failures.get(r.run_id);
    return {
      id: r.run_id, sessionId: r.agent_id, agent: r.definition_slug, personId: r.user_id ?? "", actor: r.actor,
      status: r.status, startedAt: endedAt - (r.duration_ms ?? 0), endedAt, durationMs: r.duration_ms,
      costUsd: r.cost_usd, model: r.model, configHash: r.config_hash, errorCode: r.error_code || null,
      errorSummary: r.error_summary || null, failedTools: failure ? [...failure.tools] : [], errorCategory: failure?.category ?? null,
    };
  });
  return {
    runs, total, byStatus, byAgent: Object.fromEntries(byAgent), coverage: page.coverage,
    // The page stops at its limit by design; only the counts decide whether the totals are whole.
    truncated: counts.cut || counts.truncated,
  };
}

async function listRunErrors(query: RunErrorsQuery, signal?: AbortSignal): Promise<RunStepError[]> {
  const filters = [`run_id = ${literal(query.runId)}`, partialTime(query)].filter(Boolean);
  const statement = "SELECT issue_key, layer, category, tool_name, error_summary, recovered, call_id, ts " +
    `FROM errors${where(filters)} ORDER BY ts`;
  const { rows } = await sql<Wire.ErrorRow>(statement, sqlLimit, signal);
  return rows.map(r => ({
    issueKey: r.issue_key, layer: r.layer, category: r.category, toolName: r.tool_name,
    summary: r.error_summary, recovered: r.recovered, stepId: r.call_id, at: requireWarehouseTime(r.ts),
  }));
}

// Keep the step column labels in sync with the row keys, even for an empty result.
const stepNames: Record<string, keyof Step> = {
  call_id: "id", parent_call_id: "parentId", agent_id: "sessionId", definition_slug: "agent",
  user_id: "personId", call_kind: "kind",
};
const stepColumn = (name: string) => stepNames[name] ?? name.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

async function listSteps(query: StepsQuery, signal?: AbortSignal): Promise<Steps> {
  const statement = `SELECT * FROM calls WHERE ${timeFilter(query)} AND run_id = ${literal(query.runId)} ORDER BY started_at, call_id`;
  const { rows, columns, scope: { sql: _, ...scope }, ...page } = await sql<Wire.CallRow>(statement, query.limit, signal);
  const steps = rows.map((r): Step => ({
    schemaVersion: r.schema_version, recordId: r.record_id, ts: r.ts, tenantId: r.tenant_id, consoleUrl: r.consoleUrl,
    id: r.call_id, parentId: r.parent_call_id, retryOf: r.retry_of, attempt: r.attempt, runId: r.run_id, sessionId: r.agent_id,
    agent: r.definition_slug, actor: r.actor, personId: r.user_id, configHash: r.config_hash, kind: r.call_kind,
    provider: r.provider, model: r.model, toolName: r.tool_name, startedAt: r.started_at, endedAt: r.ended_at,
    durationMs: r.duration_ms, ok: r.ok, errorLayer: r.error_layer, errorCategory: r.error_category,
    errorRetryable: r.error_retryable, errorRawCode: r.error_raw_code, errorSummary: r.error_summary, stopReason: r.stop_reason,
    costUsd: r.cost_usd, costEstimateUsd: r.cost_estimate_usd, costStatus: r.cost_status, billingMode: r.billing_mode,
    inputTokens: r.input_tokens, outputTokens: r.output_tokens, cacheReadTokens: r.cache_read_tokens, cacheWriteTokens: r.cache_write_tokens,
  }));
  return { ...page, steps, scope: { ...scope, query }, columns: columns.map(c => ({ ...c, name: stepColumn(c.name) })) };
}

const wireKind = (kind: AdmissionKind) => kind === "session_busy" ? "agent_busy" : kind;
const admissionKind = (kind: Wire.AdmissionKind) => kind === "agent_busy" ? "session_busy" : kind;

function admissionFilters(q: AdmissionQuery): Wire.AdmissionQuery {
  return {
    ...inclusive(q), agent: q.session, actor: q.actor, limit: q.limit,
    origin: q.origin === "session" ? "agent" : q.origin,
    kind: Array.isArray(q.kind) ? q.kind.map(wireKind).join(",") : q.kind && wireKind(q.kind),
  };
}

function admissionScope({ filters: { agent, kind, origin, ...filters }, ...scope }: Wire.AdmissionScope): Admission["scope"] {
  return {
    ...scope, filters: {
      ...filters, session: agent, kind: kind?.map(admissionKind), origin: origin === "agent" ? "session" : origin,
    },
  };
}

async function listAdmissionEvents(q: AdmissionQuery, signal?: AbortSignal): Promise<Admission> {
  const params: Wire.AdmissionListQuery = { ...admissionFilters(q), cursor: q.cursor, errorCode: q.errorCode };
  const path = withQuery(API.admission, params);
  const { scope, events, ...page } = await request<Wire.Admission>(path, signal);
  return {
    ...page, scope: admissionScope(scope),
    events: events.map(({ agentId, userId, entryKind, ...row }): AdmissionEvent => ({
      ...row, kind: admissionKind(row.kind), origin: row.origin === "agent" ? "session" : row.origin,
      sessionId: agentId, personId: userId, entryKind: entryKind === "agent" ? "session" : entryKind,
    })),
  };
}

async function summarizeAdmission(q: AdmissionSummaryQuery, signal?: AbortSignal): Promise<AdmissionSummary> {
  const groupBy = q.groupBy === "session" ? "agent" : q.groupBy;
  const params: Wire.AdmissionSummaryQuery = { ...admissionFilters(q), groupBy };
  const { scope, window, ...summary } = await request<Wire.AdmissionSummary>(withQuery(API.admissionSummary, params), signal);
  if (q.groupBy === "day") {
    const days = await localDays("admission_events", admissionDays(params), admissionDay, row => row.events,
      summary.totals.events, q.limit, signal);
    summary.groups = days.groups;
    summary.cut = summary.truncated || summary.cut || summary.coverage.truncated || days.cut;
    summary.truncated = summary.cut;
    summary.coverage.truncated = summary.cut;
    if (days.unavailableTables) summary.coverage.unavailableTables = days.unavailableTables;
  }
  return {
    ...summary, groupBy: q.groupBy, scope: { ...admissionScope(scope), groupBy: q.groupBy },
    groups: summary.groups.map(row => q.groupBy === "kind" && row.key === "agent_busy" ? { ...row, key: "session_busy" } : row),
    window: { since: window.since, until: window.until + 1 },
  };
}

async function listPeople(q: PeopleQuery, signal?: AbortSignal): Promise<People> {
  const { since, until } = inclusive(q);
  const query: Wire.UsersQuery = {
    ...(q.seen === "first" ? { firstSeenSince: since, firstSeenUntil: until } : { lastSeenSince: since, lastSeenUntil: until }),
    goal: q.goal, goalHit: q.goalHit, cursor: q.cursor, limit: q.limit,
  };
  const { users, scope, ...page } = await request<Wire.Users>(withQuery(API.users, query), signal);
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
    people: users.map(({ userId, ...row }): Person => ({ ...row, id: userId })),
  };
}

async function getPerson(id: string, signal?: AbortSignal): Promise<PersonDetail> {
  const { userId, ...row } = await request<Wire.UserDetail>(detail(API.users, id), signal);
  return { ...row, id: userId };
}

const goal = ({ agent, matcher, ...row }: Wire.GoalRow): Goal => ({
  ...row, session: agent, matcher: matcher.kind === "tool_call" ? { ...matcher, kind: "tool_step" } : matcher,
});

async function listGoals({ session, enabled }: GoalsQuery = {}, signal?: AbortSignal) {
  const query: Wire.GoalsQuery = { agent: session, enabled };
  const { goals } = await request<Wire.Goals>(withQuery(API.goals, query), signal);
  return goals.map(goal);
}

async function getGoal(slug: string, signal?: AbortSignal) {
  return goal(await request<Wire.GoalRow>(detail(API.goals, slug), signal));
}

async function listEvents(q: EventsQuery, signal?: AbortSignal): Promise<Events> {
  const query: Wire.EventsQuery = {
    ...inclusive(q), name: q.name, actor: q.actor, agent: q.session, userId: q.personId, runId: q.runId, cursor: q.cursor, limit: q.limit,
  };
  const { scope, events, ...page } = await request<Wire.Events>(withQuery(API.events, query), signal);
  const { agent, userId, ...filters } = scope.filters;
  return {
    ...page,
    scope: {
      ...scope, filters: {
        ...filters,
        ...(agent !== undefined && { session: agent }),
        ...(userId !== undefined && { personId: userId }),
      },
    },
    events: events.map(({ agent, userId, ...row }): CustomerEvent => ({ ...row, session: agent, personId: userId })),
  };
}

function mapWebTools({ search, ...tools }: Wire.WebTools) {
  if (!search) return tools;
  const { userLocation, ...rules } = search;
  return { ...tools, search: { ...rules, location: userLocation } };
}

function runLimits({ maxIdenticalToolCalls, ...limits }: RunLimitsConfig) {
  return { ...limits, maxIdenticalToolSteps: maxIdenticalToolCalls };
}

const mapRoster = ({ definitions, inline }: Wire.Roster) => ({ agents: definitions, inline });

function mapAgent({ config, ...row }: Wire.Definition): Agent {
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
  const { definitions } = await request<Wire.Definitions>(API.definitions, signal);
  return definitions.map(mapAgent);
}

async function getAgent(slug: string, signal?: AbortSignal): Promise<Agent> {
  return mapAgent(await request<Wire.Definition>(detail(API.definitions, slug), signal));
}

async function deleteAgent(slug: string): Promise<void> {
  await request<unknown>(detail(API.definitions, slug), undefined, { method: "DELETE" });
}

type SessionList = Pick<AgentIndexState, "counts" | "failures24h" | "total"> & {
  agents: NonNullable<AgentIndexState["agents"]>; nextCursor?: string;
};
function sessions({ agents, counts, failures24h, total, nextCursor }: SessionList, complete: boolean): Sessions {
  return {
    sessions: agents.map((row): Session => ({
      id: row.id, key: row.key, agent: row.definition, model: row.model, effectiveModel: row.effectiveModel,
      keyScope: row.keyScope, repoId: row.repoId, branch: row.branch, createdAt: row.createdAt, updatedAt: row.updatedAt,
      isRunning: row.running, waitingForAnswer: row.needsInput, lastRun: row.latestRun, failedRuns24h: row.failedRuns24h,
    })),
    total: total ?? counts?.total ?? (complete ? agents.length : undefined), nextCursor, complete,
    counts: counts && { total: counts.total, waitingForAnswer: counts.needsInput, lastRunFailed: counts.latestFailed },
    failures24h: failures24h && { runs: failures24h.runs, sessions: failures24h.agents },
  };
}

async function listSessions(query: SessionQuery = {}, signal?: AbortSignal) {
  if (query.modelDiffers) throw new Error("Filtering by model difference requires v3.");
  // The v2 agents list has no channel filter. Keep the other filters.
  const { agent: definitionId, prefix, order = "recent", limit = HEAD_LIMIT, cursor } = query;
  const params: Wire.AgentQuery = { limit, order, prefix, definitionId, cursor };
  const page = await request<Wire.AgentPage>(withQuery(API.agents, params), signal);
  return sessions(page, !page.nextCursor && !cursor);
}

function useSessionIndex(options: Poll & { enabled: boolean }) {
  const index = useAgentIndex(options);
  const data = index.agents && sessions({ ...index, agents: index.agents }, index.complete);
  return { data, loading: !data && !index.error, error: index.error, reload: index.reload };
}

function responseTotals({ agentTimeUsd, ...totals }: NonNullable<Wire.RunRecord["totals"]>) {
  return { ...totals, activeTimeUsd: agentTimeUsd };
}

function sessionRun(record: Wire.RunRecord): SessionRun {
  const { agentId, runLimits: limits, inputs, toolCalls, usage, totals, ...run } = record;
  const { agentMs, browserCalls, ...metrics } = usage;
  return {
    ...run, sessionId: agentId, runLimits: limits && runLimits(limits),
    inputs: inputs.map(({ toolCallId, ...input }) => ({ ...input, stepId: toolCallId })),
    toolSteps: toolCalls, usage: { ...metrics, activeMs: agentMs, browserSteps: browserCalls },
    totals: totals && responseTotals(totals),
  };
}

async function getRun({ session, run }: RunQuery, signal?: AbortSignal): Promise<SessionRun> {
  const path = withQuery(agentRun(session, run), { include: "responses" });
  return sessionRun(await request<Wire.RunRecord>(path, signal));
}

async function listReplayPoints({ session, run }: RunQuery, signal?: AbortSignal): Promise<ReplayPoint[]> {
  const path = withQuery(agentRun(session, run), { include: "replayPoints" });
  const { replayPoints } = await request<{ replayPoints?: ReplayPoint[] }>(path, signal);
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
  const path = withQuery(agentHistory(session), { after, before, limit });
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
  const view = await request<Wire.AgentView>(detail(API.agents, id), signal);
  const { definition, delegateRoster, runLimits: limits, webTools, lastRun, ...row } = view;
  return {
    ...row, agent: definition ?? null, delegateRoster: delegateRoster && mapRoster(delegateRoster),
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
  const path = withQuery(agentHistory(id), { before, limit });
  const { messages, nextBefore, compaction } = await request<Wire.History>(path, signal);
  return { messages: messages.map(message).sort((a, b) => a.seq - b.seq), earlier: nextBefore ?? null, ...(compaction && { compaction }) };
}

// Session lists and action responses preserve absent fields as well as explicit nulls.
function sparseSessionRun(record: Wire.RunRecord): SessionRun {
  const run = sessionRun(record);
  if (run.runLimits === undefined) delete run.runLimits;
  if (run.usage.activeMs === undefined) delete run.usage.activeMs;
  if (run.usage.browserSteps === undefined) delete run.usage.browserSteps;
  if (run.totals === undefined) delete run.totals;
  return run;
}

async function listSessionRuns(id: string, signal?: AbortSignal) {
  const { runs } = await request<Wire.RunState>(agentPath(id, "runs"), signal);
  // The worker groups open runs separately from recent terminal runs.
  return runs.map(sparseSessionRun).sort((a, b) => b.startedAt - a.startedAt);
}

async function listPendingInputs(id: string, signal?: AbortSignal): Promise<PendingInput[]> {
  const { runs } = await request<Wire.RunState>(agentPath(id, "inputs"), signal);
  return runs.flatMap(({ inputs, actor, startedAt }) => inputs.filter(i => i.status === "pending")
    .map(({ id, runId, kind, prompt, expiresAt }) => ({
      id, runId, kind, prompt, expiresAt, runStartedAt: startedAt, ...(actor !== undefined && { actor }),
    }))).sort((a, b) => a.runStartedAt - b.runStartedAt);
}

async function answerInput(sessionId: string, inputId: string, { approved, answer, message, actor }: InputAnswer,
  { keepalive }: { keepalive?: boolean } = {}) {
  const path = detail(agentPath(sessionId, "inputs"), inputId);
  const body: Wire.InputResponse = { approved, answer, actor, ...(!approved && { message }), wait: false };
  return sparseSessionRun(await request<Wire.RunRecord>(path, undefined, { body, keepalive }));
}

async function cancelRun(sessionId: string, runId: string) {
  return sparseSessionRun(await request<Wire.RunRecord>(cancelPath(sessionId, runId), undefined, { method: "POST" }));
}

async function sendMessage(sessionId: string, text: string, files?: AttachedFile[], { whileRunning }: SendMessageOptions = {}) {
  const body: Wire.StartRun = { prompt: text, wait: false, ...(files?.length && { files }), ...(whileRunning && { whileRunning }) };
  return sparseSessionRun(await request<Wire.RunRecord>(agentPath(sessionId, "runs"), undefined, { body }));
}

function sessionEvent({ seq, runId, type, data, createdAt }: Wire.AgentEvent): SessionEvent {
  return { seq, runId, type, data, at: createdAt };
}

async function listSessionEvents({ id, runId, after = 0 }: { id: string; runId: string; after?: number }, signal?: AbortSignal) {
  const result: SessionEvent[] = [];
  // The worker merges live deltas with stored events and caps the combined page at 500.
  for (;;) {
    const path = withQuery(agentPath(id, "events"), { after, runId });
    const { events, nextAfter } = await request<Wire.AgentEvents>(path, signal);
    result.push(...events.map(sessionEvent));
    if (events.length < 500 || nextAfter <= after) return result;
    after = nextAfter;
  }
}

async function consumeEvents(response: Response, onEvent: (event: SessionEvent) => void, signal: AbortSignal) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const emit = (frame: string) => {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n");
    if (!data || signal.aborted) return;
    let event: Wire.AgentEvent;
    try { event = JSON.parse(data); } catch { return; }
    if (typeof event?.type === "string" && typeof event.seq === "number") onEvent(sessionEvent(event));
  };
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel);
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop()!;
      frames.forEach(emit);
      if (done) {
        emit(buffer);
        break;
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

async function followSession(sessionId: string, onEvent: (event: SessionEvent) => void, signal: AbortSignal) {
  const path = agentPath(sessionId, "events");
  const { nextAfter } = await request<Wire.AgentEvents>(withQuery(path, { after: "latest" }), signal);
  signal.throwIfAborted();
  return request<void>(withQuery(path, { after: nextAfter, follow: 1 }), signal, {
    headers: { Accept: "text/event-stream" },
    read: response => consumeEvents(response, onEvent, signal),
  });
}

async function listSessionSchedules(id: string, signal?: AbortSignal): Promise<SessionSchedule[]> {
  const { schedules } = await request<Wire.Schedules>(agentPath(id, "schedules"), signal);
  return schedules.map(({ id, cronExpr, intervalSeconds, timeZone, nextDueAt, enabled, prompt }) => ({
    id, cron: cronExpr, intervalSeconds, nextDueAt, enabled, prompt, ...(timeZone !== undefined && { timeZone }),
  }));
}

async function listExperiments(_query?: undefined, signal?: AbortSignal): Promise<Experiment[]> {
  const { experiments } = await request<Wire.Experiments>(API.experiments, signal);
  return experiments.map(({ agentId, agentKey, ...row }) => ({ ...row, sessionId: agentId, sessionKey: agentKey }));
}

async function getExperiment(id: string, signal?: AbortSignal): Promise<ExperimentDetail> {
  const { agentId, agentKey, ...row } = await request<Wire.Experiment>(detail(API.experiments, id), signal);
  return { ...row, sessionId: agentId, sessionKey: agentKey };
}

async function getExperimentResults(id: string, signal?: AbortSignal): Promise<ExperimentResults> {
  return request<Wire.ExperimentResults>(experimentResults(id), signal);
}

async function getMe(_query?: undefined, signal?: AbortSignal): Promise<Me> {
  const { busyAgents, ...row } = await request<Wire.Me>(API.me, signal);
  return { ...row, busySessions: busyAgents };
}

async function getLimits(_query?: undefined, signal?: AbortSignal): Promise<Limits> {
  const params: Wire.BillingQuery = { detail: false };
  const [{ busySessions }, billing] = await Promise.all([
    getMe(undefined, signal),
    request<Wire.Billing>(withQuery(API.billing, params), signal),
  ]);
  const { tier, rateLimitRpm, busyAgents } = billing;
  // Billing represents an unlimited account as null. Me reports its raw numeric setting.
  const { active: busy, queued, limit } = busySessions;
  return { tier, rateLimitRpm, concurrentSessions: { busy, queued, limit: busyAgents.limit === null ? null : limit } };
}

function getUsage(query: UsageQuery & { by: "session" }, signal?: AbortSignal): Promise<UsageResponse & UsageBySession>;
function getUsage(query: UsageQuery, signal?: AbortSignal): Promise<UsageResponse>;
async function getUsage({ days, by }: UsageQuery, signal?: AbortSignal) {
  if (!by) {
    const data = await request<Wire.Usage>(withQuery(API.usage, { days }), signal);
    return { days: data.days.map(usageFields) };
  }
  const path = withQuery(API.usage, { days, by: "agent", limit: 1000 });
  const data = await request<Wire.AgentUsage>(path, signal);
  return {
    days: data.days.map(usageFields),
    sessions: data.agents.map(({ agentId, agentKey, deleted, models, ...row }) => ({
      ...usageFields(row), sessionId: agentId, sessionKey: agentKey,
      ...(deleted !== undefined && { sessionDeleted: deleted }), models: models.map(usageFields),
    })),
    otherSessions: data.otherAgents && usageFields(data.otherAgents),
    unattributed: usageFields(data.unattributed),
  };
}

function usageFields<T extends { agentMs?: number }>({ agentMs, ...row }: T) {
  return { ...row, ...(agentMs !== undefined && { activeMs: agentMs }) };
}

async function getBudget(_query?: undefined, signal?: AbortSignal): Promise<Budget> {
  const params: Wire.BillingQuery = { detail: true, limit: 1 };
  const { monthSpendUsd, monthlyCapUsd, balanceUsd, starterCreditUsd, starterCreditModel, autoTopUp, usage } =
    await request<Wire.Billing>(withQuery(API.billing, params), signal);
  return {
    monthSpendUsd, monthlyCapUsd: monthlyCapUsd || null, balanceUsd, starterCreditUsd: Math.max(0, starterCreditUsd ?? 0),
    autoTopUp: autoTopUp?.enabled ? { thresholdUsd: autoTopUp.thresholdUsd, amountUsd: autoTopUp.amountUsd } : null,
    days: budgetDays({ balanceUsd, starterCreditUsd, starterCreditModel, usage: usage ?? [] }),
  };
}

async function listModels(query: ModelsQuery = {}, signal?: AbortSignal): Promise<Model[]> {
  // Without `limit` the endpoint answers one array of every match.
  const models = await request<Wire.Model[]>(withQuery(API.models, { q: query.q?.trim() || undefined }), signal);
  return models.map(({ id, provider, aliases }) => ({ id, provider, ...(aliases?.length && { aliases }) }));
}

export const v2Api: ConsoleApi = {
  requiresRunSession: true,
  ...issueReads({ sql, literal, timeFilter }),
  listRuns, summarizeRuns, getRun, listHistory, findRuns, listRunErrors,
  listReplayPoints,
  startReplay: ({ session, run }, body) => postReplay(replayPath(session, run), body),
  getReplay, cancelReplay,
  async getIssue() { throw new ApiError(0, "Issue state needs the v3 API"); },
  async setIssueState() { throw new ApiError(0, "Issue state needs the v3 API"); },
  async getSlotHistory() { throw new ApiError(0, "Slot history needs the v3 API"); },
  listIssues, sql, literal, timeFilter, listSteps, isAnalyticsUnavailable,
  listAdmissionEvents, summarizeAdmission,
  listPeople, getPerson, listGoals, getGoal, listEvents, listAgents, getAgent, deleteAgent, listSessions, getSession, useSessionIndex,
  async resetSessionModels() { throw new ApiError(0, "Resetting session models requires v3."); },
  getSessionHistory, listSessionRuns, listPendingInputs, answerInput, cancelRun, sendMessage,
  followSession, listSessionEvents, listSessionSchedules,
  listExperiments, getExperiment, getExperimentResults, getMe, getLimits, getBudget, getUsage, listModels,
  modelCatalog: (query, signal) => request(withQuery(API.models, query), signal),
};
