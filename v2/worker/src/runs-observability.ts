import { GOAL_SLUG_RE, type GoalSource, type RunGoalHit } from "./lib/goal-matcher.ts";
import type { UsersListQuery } from "./tenant/users.ts";
import type { EventsListQuery } from "./tenant/goals.ts";
import { Buffer } from "node:buffer";
import { normalizeHostedOrigin } from "../../shared/public-hosts.ts";
import { apiError } from "./lib/error-codes.ts";
import { callTenantRpcOrPending, getTenantStub } from "./tenant-rpc.ts";
import { buildObsCoverage, readTenantObsDelivery, type ObsCoverage } from "./observability/coverage.ts";
import { normalizeError, type ErrorLayer, type NormalizedCause } from "./observability/error-normalizer.ts";
import type { Env, RunStatus } from "./types.ts";

export const SUMMARY_MAX_ROWS = 20_000;
export const groupings = ["model", "agent", "configHash", "errorCode", "day", "actor", "userId"] as const;
export type RunsSummaryGroupBy = typeof groupings[number];
type Filters = {
  actor?: string; userId?: string; goal?: string; goalHit?: boolean | "true" | "false";
  userFirstSeenSince?: string | number; userFirstSeenUntil?: string | number;
  agent?: string;
  status?: string;
  model?: string;
  errorCode?: string;
  errorLayer?: ErrorLayer;
  errorCategory?: string;
  tool?: string;
  configHash?: string;
  definitionSlug?: string;
  since?: string | number;
  until?: string | number;
  limit?: number;
};
// HTTP accepts string flags. Hosted tools take a boolean.
type ToolFilters = Filters & { goalHit?: boolean };
export type QueryRunsInput = ToolFilters & { cursor?: string };
export type SummarizeRunsInput = ToolFilters & { days?: number; groupBy?: RunsSummaryGroupBy };

type Cursor = { startedAt: number; runId: string };
type ParsedFilters = Omit<ToolFilters, "status" | "since" | "until" | "limit"> & {
  userFirstSeenSince?: number; userFirstSeenUntil?: number;
  status?: RunStatus[]; since?: number; until?: number; limit: number;
};
export type RunsListQuery = ParsedFilters & { cursor?: Cursor };
export type RunsSummaryQuery = ParsedFilters & { groupBy: RunsSummaryGroupBy; since: number; until: number };

type Usage = {
  costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
};
export type RunIndexItem = Usage & Cursor & {
  experimentId: string | null; experimentArm: "control" | "candidate" | null;
  actor: string; userId: string; goals: RunGoalHit[]; consoleUrl?: string | null;
  agentId: string; agentKey: string; agentDeleted: boolean; status: RunStatus;
  endedAt: number | null; durationMs: number | null; model: string; definitionSlug: string;
  configHash: string; billingMode: string; errorCode: string | null; providerError: string | null;
  error?: NormalizedCause | null;
  failedTools: string[];
  vmMs: number; agentMs: number; firstTokenMs: number | null; firstToolMs: number | null;
  toolCallCount: number; toolErrorCount: number; filesChangedCount: number;
};

export function normalizeIndexedRunError(
  status: RunStatus,
  errorCode: string | null,
  providerError: string | null,
): NormalizedCause | null {
  if (status !== "failed" && !errorCode && !providerError) return null;
  const inferred = normalizeError({ code: errorCode, providerError });
  if (inferred.layer === "api") {
    return normalizeError({ code: errorCode, providerError, source: "harness" });
  }
  return inferred;
}

type Scope<T = number | null> = { timeRange: { since: T; untilExclusive: T }; filters: Record<string, unknown> };
export type RunsObsScope = {
  tenantId: string;
  since: string | null;
  until: string | null;
  halfOpen: true;
  groupBy?: RunsSummaryGroupBy;
};
// TenantDO reads full usage. OAuth responses can omit spend from individual
// rows, groups and filtered totals.
type Visible<T extends Usage> = Omit<T, "costUsd"> & { costUsd?: number };
export type RunsListResponse<T = Visible<RunIndexItem>> = {
  countName?: "runs";
  count: number;
  truncated: boolean;
  scope: Scope & Partial<RunsObsScope>;
  cut?: boolean;
  runs: T[];
  nextCursor: string | null;
  coverage?: ObsCoverage;
};
type Percentiles = { p50: number | null; p90: number | null };
export type SummaryEntry = Usage & {
  consoleUrl?: string | null;
  distinctUsers: number; distinctActors: number; goalHits: number;
  firstSeen?: number | null; lastSeen?: number | null; aliasCount?: number;
  conversion?: {
    goal: string; eligibleRuns: number; convertedRuns: number; runConversionRate: number;
    eligibleUsers: number; convertedUsers: number; userConversionRate: number; hitsBySource: Record<GoalSource, number>;
  };
  key: string; agentKey?: string; agentDeleted?: boolean;
  runs: number; completed: number; failed: number; cancelled: number; active: number; failureRate: number;
  toolCalls: number; toolErrors: number; durationMs: Percentiles; firstTokenMs: Percentiles;
};
export type RunsSummaryResponse<T = Visible<SummaryEntry>> = {
  scope: Scope<number> & Partial<RunsObsScope> & { groupBy: RunsSummaryGroupBy };
  counts: { matchedRuns: number; failedRuns: number; distinctUsers: number; goalHits: number; groupsReturned: number; groupsTotal: number };
  countName?: "runs";
  cut?: boolean;
  window: { since: number; until: number };
  scannedWindow: { since: number; until: number };
  scannedRows: number;
  groupBy: RunsSummaryGroupBy; truncated: boolean;
  totals: T; groups: T[];
  coverage?: ObsCoverage;
};

export function encodeRunsCursor({ startedAt, runId }: Cursor): string {
  return Buffer.from(JSON.stringify({ startedAt, runId })).toString("base64url");
}

export function decodeRunsCursor(value: string): Cursor {
  if (/^[\w-]+$/.test(value)) {
    try {
      const c = JSON.parse(Buffer.from(value, "base64url").toString());
      if (Number.isSafeInteger(c.startedAt) && c.startedAt >= 0 && typeof c.runId === "string" && c.runId &&
          Object.keys(c).length === 2) return c;
    } catch { /* invalid cursor */ }
  }
  throw apiError("invalid_request", "Invalid run cursor");
}

type Raw = Record<string, string | number | boolean | undefined>;
function invalid(field: string): never {
  throw apiError("invalid_request", `Invalid query parameter: ${field}`);
}

function positive(value: string | number | boolean, max: number, field: string): number {
  if (!/^\d+$/.test(String(value)) || +value < 1 || +value > max) invalid(field);
  return +value;
}

function timestamp(value: unknown, field: string): number {
  const s = String(value);
  if (/^\d+$/.test(s) && +s <= 8.64e15) return +s;
  const date = /^\d{4}-\d\d-\d\d/.exec(s)?.[0];
  if (date && Number.isFinite(Date.parse(date)) && /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.test(s)
      && Number.isFinite(Date.parse(s)) && new Date(date).toISOString().startsWith(date)) return Date.parse(s);
  return invalid(field);
}

const statuses = new Set<RunStatus>(["queued", "running", "input_required", "completed", "failed", "cancelled"]);
function validate(raw: Raw, keys: string) {
  const allowed = keys.split(" ");
  for (const [key, value] of Object.entries(raw)) {
    if (!allowed.includes(key) || (typeof value === "string" && !value.trim())) invalid(key);
  }
}

function flag(value: unknown, key: string) {
  if (value === undefined) return;
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return invalid(key);
}

function goalFilters({ goal, goalHit }: Raw) {
  if (goal !== undefined && (typeof goal !== "string" || !GOAL_SLUG_RE.test(goal))) invalid("goal");
  return { goal, goalHit: flag(goalHit, "goalHit") };
}

function field(value: unknown, key: string, max = 200) {
  if (value === undefined) return;
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) invalid(key);
  return value.trim();
}

function range(raw: Raw, start = "since", end = "until") {
  const since = raw[start] === undefined ? undefined : timestamp(raw[start], start);
  const until = raw[end] === undefined ? undefined : timestamp(raw[end], end);
  if (since !== undefined && until !== undefined && since > until) invalid(start);
  return { since, until };
}

function filters(raw: Raw, extra: string): ParsedFilters {
  validate(raw, "agent status model errorCode errorLayer errorCategory tool configHash definitionSlug since until limit actor user userId goal goalHit userFirstSeenSince userFirstSeenUntil " + extra);
  if (raw.user !== undefined && raw.userId !== undefined) invalid("user");
  const first = range(raw, "userFirstSeenSince", "userFirstSeenUntil");
  const status = raw.status === undefined ? undefined : String(raw.status).split(",") as RunStatus[];
  if (status?.some(s => !statuses.has(s))) invalid("status");
  const { agent, model, errorCode, errorLayer, errorCategory, tool, configHash, definitionSlug } = raw as Filters;
  if (errorLayer !== undefined && !["api", "admission", "model", "tool", "harness", "delivery"].includes(errorLayer)) {
    invalid("errorLayer");
  }
  return { agent, model, errorCode, errorLayer, errorCategory, tool, configHash, definitionSlug, status, ...range(raw), ...goalFilters(raw),
    actor: field(raw.actor, "actor"), userId: field(raw.userId ?? raw.user, "userId"),
    userFirstSeenSince: first.since, userFirstSeenUntil: first.until,
    limit: positive(raw.limit ?? 50, 200, "limit") };
}

export function parseRunsList(raw: Raw): RunsListQuery {
  return { ...filters(raw, "cursor"), cursor: raw.cursor === undefined ? undefined : decodeRunsCursor(String(raw.cursor)) };
}

export function parseRunsSummary(raw: Raw, now = Date.now()): RunsSummaryQuery {
  const q = filters(raw, "days groupBy");
  const groupBy = (raw.groupBy ?? "model") as RunsSummaryGroupBy;
  if (!groupings.includes(groupBy)) invalid("groupBy");
  if (raw.days !== undefined && (q.since !== undefined || q.until !== undefined)) invalid("days");
  const until = q.until ?? now;
  const since = q.since ?? (q.until === undefined ? until - positive(raw.days ?? 30, 365, "days") * 86_400_000 : 0);
  if (since > until) invalid("since");
  return { ...q, groupBy, since, until };
}

function timeRange(since?: number, until?: number) {
  return { since: since ?? null, untilExclusive: until === undefined ? null : until + 1 };
}

export function queryScope(q: (RunsListQuery | EventsListQuery) & { groupBy?: RunsSummaryGroupBy }) {
  const { since, until, groupBy, limit, cursor, ...values } = q;
  const filters: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined) filters[name] = value;
  }
  return { timeRange: timeRange(since, until), filters };
}

function runsScope(tenantId: string, query: RunsListQuery) {
  const { since, until } = query;
  return {
    ...queryScope(query), tenantId,
    since: since === undefined ? null : new Date(since).toISOString(),
    // Preserve the inclusive millisecond inputs and legacy window. A bound at
    // the maximum representable Date leaves no later instant to exclude.
    until: until === undefined || until === 8.64e15 ? null : new Date(until + 1).toISOString(),
    halfOpen: true as const,
  };
}

function stripCost<T extends Usage>({ costUsd, ...rest }: T) {
  return rest;
}

export async function queryRuns(
  env: Env, tenantId: string, raw: Raw, opts: { publicOrigin?: string; oauthTotalsOnly?: boolean } = {},
): Promise<RunsListResponse> {
  const query = parseRunsList(raw);
  const oauth = opts.oauthTotalsOnly === true;
  const [res, delivery] = await Promise.all([
    callTenantRpcOrPending("queryRuns", () => getTenantStub(env, tenantId).queryRuns(query)),
    readTenantObsDelivery(env, tenantId),
  ]);
  const agents = `${normalizeHostedOrigin(opts.publicOrigin ?? "", env)}/console/agents`;
  const runs = res.runs.map((run) => {
    const withUrl: RunIndexItem = {
      ...run,
      consoleUrl: run.agentDeleted ? null : run.agentId ? `${agents}/${encodeURIComponent(run.agentId)}/runs?run=${encodeURIComponent(run.runId)}` : agents,
    };
    return oauth ? stripCost(withUrl) : withUrl;
  });
  const cut = Boolean(res.nextCursor);
  return {
    countName: "runs",
    count: runs.length,
    truncated: cut,
    scope: runsScope(tenantId, query),
    cut,
    runs,
    nextCursor: res.nextCursor,
    coverage: buildObsCoverage({ source: "runs_index", truncated: cut, delivery, oauthTotalsOnly: oauth }),
  };
}

export async function summarizeRuns(
  env: Env, tenantId: string, raw: Raw, opts: { publicOrigin?: string; oauthTotalsOnly?: boolean } = {},
): Promise<RunsSummaryResponse> {
  const query = parseRunsSummary(raw);
  const oauth = opts.oauthTotalsOnly === true;
  const [res, delivery] = await Promise.all([
    callTenantRpcOrPending("summarizeRuns", () => getTenantStub(env, tenantId).summarizeRuns(query)),
    readTenantObsDelivery(env, tenantId),
  ]);
  const agents = `${normalizeHostedOrigin(opts.publicOrigin ?? "", env)}/console/agents`;
  const scope = { ...runsScope(tenantId, query), timeRange: { since: query.since, untilExclusive: query.until + 1 }, groupBy: query.groupBy };
  // Don't let a caller isolate a run by passing its exact start time.
  // Explicit bounds must span UTC days. The index's until is inclusive.
  const narrowed = res.truncated || Object.keys(scope.filters).length > 0
    || (raw.since !== undefined && query.since % 86_400_000 !== 0)
    || (raw.until !== undefined && (query.until + 1) % 86_400_000 !== 0);
  // The index's truncated flag only covers the scan cap. A group limit
  // also cuts the reply, but still leaves complete totals.
  const cut = res.truncated || res.groups.reduce((n, g) => n + g.runs, 0) < res.totals.runs;
  const groups = res.groups.map((entry) => {
    const withUrl: SummaryEntry = query.groupBy === "agent" && entry.key
      ? { ...entry, consoleUrl: entry.agentDeleted ? null : `${agents}/${encodeURIComponent(entry.key)}/runs` }
      : entry;
    return oauth ? stripCost(withUrl) : withUrl;
  });
  const totals = oauth && narrowed ? stripCost(res.totals) : res.totals;
  return {
    countName: "runs",
    ...res,
    scope,
    cut,
    totals,
    groups,
    coverage: buildObsCoverage({ source: "runs_index", truncated: cut, delivery, oauthTotalsOnly: oauth }),
  };
}

function page(raw: Raw) {
  return { limit: positive(raw.limit ?? 50, 200, "limit"), cursor: raw.cursor as string | undefined };
}

export function parseUsersList(raw: Raw): UsersListQuery {
  validate(raw, "firstSeenSince firstSeenUntil lastSeenSince lastSeenUntil goal goalHit limit cursor");
  const first = range(raw, "firstSeenSince", "firstSeenUntil");
  const last = range(raw, "lastSeenSince", "lastSeenUntil");
  if (raw.goalHit !== undefined && !raw.goal) invalid("goalHit");
  return { firstSeenSince: first.since, firstSeenUntil: first.until, lastSeenSince: last.since,
    lastSeenUntil: last.until, ...goalFilters(raw), ...page(raw) };
}

export function parseEventsList(raw: Raw): EventsListQuery {
  validate(raw, "name actor userId agent runId since until limit cursor");
  return { name: field(raw.name, "name", 128), actor: field(raw.actor, "actor"), userId: field(raw.userId, "userId"),
    agent: field(raw.agent, "agent", 128), runId: field(raw.runId, "runId", 128), ...range(raw), ...page(raw) };
}

export async function listTenantUsers(env: Env, id: string, raw: Raw) {
  const q = parseUsersList(raw);
  const res = await callTenantRpcOrPending("listUsers", () => getTenantStub(env, id).listUsers(q));
  const { limit, cursor, ...filters } = q;
  const first = q.firstSeenSince !== undefined || q.firstSeenUntil !== undefined;
  const bounds = first ? timeRange(q.firstSeenSince, q.firstSeenUntil) : timeRange(q.lastSeenSince, q.lastSeenUntil);
  return { ...res, users: res.users.map(u => ({ ...u, consoleUrl: null })), count: res.users.length,
    truncated: res.nextCursor !== null, scope: { timeRange: bounds, filters } };
}

export async function getTenantUser(env: Env, id: string, userId: string) {
  const user = await callTenantRpcOrPending("getUser", () => getTenantStub(env, id).getUser(userId));
  return { ...user, consoleUrl: null };
}

export function linkTenantUserAliases(env: Env, id: string, userId: string, aliases: string[]) {
  return callTenantRpcOrPending("linkUserAliases", () => getTenantStub(env, id).linkUserAliases(userId, aliases));
}

export function unlinkTenantUserAlias(env: Env, id: string, userId: string, alias: string) {
  return callTenantRpcOrPending("unlinkUserAlias", () => getTenantStub(env, id).unlinkUserAlias(userId, alias));
}

export function purgeTenantUser(env: Env, id: string, userId: string) {
  return callTenantRpcOrPending("purgeUser", () => getTenantStub(env, id).purgeUser(userId));
}

export async function listTenantGoals(env: Env, id: string, raw: Raw) {
  validate(raw, "agent enabled");
  const q = { agent: field(raw.agent, "agent"), enabled: flag(raw.enabled, "enabled") };
  return { goals: await callTenantRpcOrPending("listGoals", () => getTenantStub(env, id).listGoals(q)) };
}

export function getTenantGoal(env: Env, id: string, slug: string) {
  return callTenantRpcOrPending("getGoal", () => getTenantStub(env, id).getGoal(slug));
}

export function upsertTenantGoal(env: Env, id: string, slug: string, body: unknown) {
  return callTenantRpcOrPending("upsertGoal", () => getTenantStub(env, id).upsertGoal(slug, body));
}

export function deleteTenantGoal(env: Env, id: string, slug: string) {
  return callTenantRpcOrPending("deleteGoal", () => getTenantStub(env, id).deleteGoal(slug));
}

export function recordTenantEvent(env: Env, id: string, body: unknown) {
  return callTenantRpcOrPending("recordCustomerEvent", () => getTenantStub(env, id).recordCustomerEvent(body));
}

export async function listTenantEvents(env: Env, id: string, raw: Raw) {
  const q = parseEventsList(raw);
  const res = await callTenantRpcOrPending("listCustomerEvents", () => getTenantStub(env, id).listCustomerEvents(q));
  return { ...res, count: res.events.length, truncated: res.nextCursor !== null, scope: queryScope(q) };
}
