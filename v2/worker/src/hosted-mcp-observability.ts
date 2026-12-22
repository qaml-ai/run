import * as z from "zod";
import { boundJsonReply } from "./hosted-mcp-integrations.ts";
import type { RegisterFn } from "./lib/hosted-tool.ts";
import { jsonBytes } from "./lib/mcp-reply.ts";
import * as obs from "./runs-observability.ts";
import { apiError } from "./lib/error-codes.ts";
import { queryIssues, type IssuesResponse } from "./observability/issues.ts";
import { executeAnalyticsSql, SQL_MCP_MAX_BYTES } from "./observability/sql-query.ts";
import { SQL_MAX_LIMIT, SQL_MAX_QUERY_CHARS } from "./observability/sql-guard.ts";
import { MAX_RUN_REPLY_BYTES } from "./run-poll.ts";
import {
  encodeRunsCursor, groupings, queryRuns, summarizeRuns, type RunsListResponse, type RunsSummaryResponse,
} from "./runs-observability.ts";
import type { AuthContext, Env } from "./types.ts";

export const OBSERVABILITY_MCP_INSTRUCTIONS =
  "- Use query_runs for tenant run metadata and summarize_runs for failure rates, spend, latency and goal conversion. Use query_issues for normalized errors grouped by issue key. Use query_sql for custom counts. Check coverage before reporting totals. See observability for users, goals and customer events.";
export const OBSERVABILITY_MCP_DOC = `# Run observability
query_runs lists tenant runs newest first. Pass nextCursor back as cursor to continue.
summarize_runs groups by model, agent, configHash, errorCode, UTC day, actor or userId. The default window is 30 days.
Both accept agent, status (comma-separated), model, errorCode, errorLayer, errorCategory, tool, configHash, definitionSlug, actor, userId, userFirstSeenSince, userFirstSeenUntil, goal, goalHit, since, until and limit.
A goal alone filters query_runs to hits and gives conversion rates in summarize_runs. Set goalHit to filter either.
query_issues groups Iceberg errors by issueKey, layer, category and tool (default 7d). A completed run can contain recovered errors.
Issue filters include layer, category, tool, model, agentId, actor, userId, recovered, since, until, limit and offset.
Times accept ISO dates, epoch milliseconds or lookbacks like -15m, 24h and -7d.
Use goals_read and events_list to inspect goals and customer events. Tenant keys can also use users_read, users_write, goals_write and events_record.
Goal matcher kinds are run_status, tool_call, rubric_outcome and customer_event.
query_sql({sql: "SELECT tool_name, COUNT(*) AS failures FROM calls WHERE call_kind = 'tool' AND ok = FALSE GROUP BY 1 ORDER BY failures DESC"})
SELECT * with JOIN returns keys like "runs.status" or "r.status" for runs AS r. Qualify shared columns in ON and WHERE.
Use ts >= '2026-01-01T00:00:00Z' AND ts < '2026-02-01T00:00:00Z' for a UTC month. runs contains terminal run events only.
OAuth includes tenant spend. Use query_sql to sum cost_usd by definition_slug on runs or by tool_name on calls where call_kind = 'tool'.
Read tools require agent:read. Check cut and coverage. Replies fit 40 KB.
With an admin API key, use get_otel_export for OTLP status, set_otel_export to replace the endpoint and headers,
test_otel_export to send a test span and delete_otel_export to remove it. Pass agentId for an override.
Set confirm to true for writes and test sends. Header values are masked on reads.
Use traceparent on start_agent, run_agent or send_message to continue a W3C trace (version 00).
Run IDs for tracing survive restarts. gen_ai.conversation.id is the agent or session ID.`;

const time = z.union([z.string(), z.number().int()]).optional();
const text = z.string().optional();
const bool = z.boolean().optional();
const paging = { limit: z.number().int().min(1).max(200).optional(), cursor: text };
const identity = { actor: text, userId: text };
const goal = { goal: text, goalHit: bool };
const filters = {
  agent: z.string().optional().describe("Agent ID or key, including deleted agents"),
  status: z.string().optional().describe("Comma-separated run statuses"),
  model: z.string().optional(),
  errorCode: z.string().optional(),
  errorLayer: z.enum(["api", "admission", "model", "tool", "harness", "delivery"]).optional(),
  errorCategory: z.string().optional(),
  tool: z.string().optional().describe("Failed tool name"),
  configHash: z.string().optional(),
  definitionSlug: z.string().optional(),
  ...identity, ...goal, userFirstSeenSince: time, userFirstSeenUntil: time,
  since: time,
  until: time,
  limit: paging.limit,
};
export const observabilityToolSchemas = {
  query_runs: z.strictObject({ ...filters, cursor: z.string().optional() }),
  summarize_runs: z.strictObject({
    ...filters, groupBy: z.enum(groupings).optional(), days: z.number().int().min(1).max(365).optional(),
  }),
  query_issues: z.strictObject({
    layer: z.enum(["api", "admission", "model", "tool", "harness", "delivery"]).optional(),
    category: z.string().optional(),
    tool: z.string().optional(),
    model: z.string().optional(),
    agentId: z.string().optional(),
    actor: z.string().optional(),
    userId: z.string().optional(),
    recovered: z.enum(["true", "false", "all"]).optional(),
    since: time,
    until: time,
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).max(10_000).optional(),
  }),
  query_sql: z.strictObject({
    schemaVersion: z.enum(["v2", "v3"]).optional().describe("Default v2. v3 uses session_id, agent (slug) and session_ms."),
    sql: z.string().min(1).max(SQL_MAX_QUERY_CHARS).describe("SELECT or WITH over runs, calls, errors, admission_events, outcomes or events."),
    limit: z.number().int().min(1).max(SQL_MAX_LIMIT).optional(),
  }),
};

export const observabilityDescriptions = {
  query_runs: "List tenant runs newest first with status, configuration, usage and timing. Continue with nextCursor.",
  summarize_runs: "Summarize tenant runs by model, agent, configHash, errorCode, UTC day, actor or userId over the last 30 days by default.",
  query_issues: "Group tenant errors across api, admission, model, tool, harness and delivery layers with recovered counts and example runs.",
  query_sql: "Run a read-only SELECT on tenant Iceberg tables. Aggregate in SQL and check coverage. Default 100 rows, max 1000.",
};

const utf8 = new TextEncoder();
function boundPage<T>(page: T, length: number, prefix: (n: number) => T): T {
  const fits = (value: T) => utf8.encode(JSON.stringify(value, null, 2)).length <= MAX_RUN_REPLY_BYTES;
  if (fits(page)) return page;
  let lo = 1;
  let hi = length - 1;
  if (hi < lo || !fits(prefix(lo))) throw apiError("invalid_request", "Entry exceeds MCP reply size");
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(prefix(mid))) lo = mid;
    else hi = mid - 1;
  }
  return prefix(lo);
}

export function boundRunsReply<T extends Pick<RunsListResponse, "runs" | "nextCursor" | "coverage"> | RunsSummaryResponse>(page: T): T {
  const length = "runs" in page ? page.runs.length : page.groups.length;
  return boundPage(page, length, n => ({
    ...page,
    cut: true,
    ...(page.coverage && { coverage: { ...page.coverage, truncated: true } }),
    ...("runs" in page
      ? { count: n, truncated: true, runs: page.runs.slice(0, n), nextCursor: encodeRunsCursor(page.runs[n - 1]!) }
      : { groups: page.groups.slice(0, n), truncated: true, counts: { ...page.counts, groupsReturned: n } }),
  }));
}

export function boundIssuesReply(page: IssuesResponse): IssuesResponse {
  return boundPage(page, page.issues.length, n => {
    const issues = page.issues.slice(0, n);
    return {
      ...page, issues, count: n, totalErrors: issues.reduce((sum, issue) => sum + issue.count, 0),
      truncated: true, cut: true, coverage: { ...page.coverage, truncated: true },
    };
  });
}

const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const options = { scope: "agent:read", skipCap: true };
const get = z.enum(["list", "get"]);
const object = z.record(z.string(), z.unknown()).optional();
export const usersGoalsToolSchemas = {
  users_read: z.strictObject({ action: get, userId: text, firstSeenSince: time, firstSeenUntil: time,
    lastSeenSince: time, lastSeenUntil: time, ...goal, ...paging }),
  users_write: z.strictObject({ action: z.enum(["link", "unlink", "purge"]), userId: z.string(),
    aliases: z.array(z.string()).optional(), alias: text, confirm: bool }),
  goals_read: z.strictObject({ action: get, slug: text, agent: text, enabled: bool }),
  goals_write: z.strictObject({ action: z.enum(["set", "delete"]), slug: z.string(), name: text,
    description: text, agent: text, enabled: bool, matcher: object }),
  events_list: z.strictObject({ name: text, ...identity, agent: text, runId: text, since: time, until: time, ...paging }),
  events_record: z.strictObject({ name: z.string(), actor: z.string(), agent: text, runId: text,
    timestamp: z.number().int().optional(), properties: object, dedupeId: text }),
};

export const usersGoalsDescriptions = {
  users_read: "List users by activity or conversion, or get one user by userId.",
  users_write: "Link aliases, unlink one alias or purge a user and their observability data with confirm=true.",
  goals_read: "List goal definitions or get one by slug.",
  goals_write: "Set a goal with a matcher or delete it by slug.",
  events_list: "List customer events newest first. Continue with nextCursor.",
  events_record: "Record a customer event for an actor. Use dedupeId for retries.",
};

// Preserve the storage cursor, including the sort key for users with no activity.
async function boundedPage(load: (limit?: number) => Promise<{ count: number }>) {
  let result = await load();
  while (jsonBytes(result) > MAX_RUN_REPLY_BYTES) {
    if (result.count <= 1) throw apiError("invalid_request", "Entry exceeds MCP reply size");
    result = await load(Math.floor(result.count / 2));
  }
  return result;
}

export function registerRunQueries(env: Env, id: string, register: RegisterFn, publicOrigin?: string, oauth = false) {
  register("query_runs", "Query runs", observabilityDescriptions.query_runs, observabilityToolSchemas.query_runs, read,
    async args => boundRunsReply(await queryRuns(env, id, args, { publicOrigin })), options);
  register("summarize_runs", "Summarize runs", observabilityDescriptions.summarize_runs, observabilityToolSchemas.summarize_runs, read,
    async args => boundRunsReply(await summarizeRuns(env, id, args, { publicOrigin })), options);
  register("query_issues", "Query issues", observabilityDescriptions.query_issues, observabilityToolSchemas.query_issues, read,
    async args => boundIssuesReply(await queryIssues(env, id, args, { publicOrigin, oauth })), options);
}

export function registerObservabilityTools({ env, auth, publicOrigin, register }: {
  env: Env; auth: AuthContext; publicOrigin?: string; register: RegisterFn;
}) {
  const id = auth.tenantId;
  const oauth = auth.kind === "oauth";
  registerRunQueries(env, id, register, publicOrigin, oauth);
  register("query_sql", "Query SQL", observabilityDescriptions.query_sql, observabilityToolSchemas.query_sql, read,
    async args => executeAnalyticsSql(env, id, args, { publicOrigin, oauth, maxBytes: SQL_MCP_MAX_BYTES }), options);

  const s = usersGoalsToolSchemas, d = usersGoalsDescriptions;
  register("goals_read", "Read goals", d.goals_read, s.goals_read, read, async ({ action, slug, ...q }) =>
    boundJsonReply(action === "get" ? await obs.getTenantGoal(env, id, slug ?? "") : await obs.listTenantGoals(env, id, q)), options);
  register("events_list", "List events", d.events_list, s.events_list, read, q =>
    boundedPage((limit = q.limit) => obs.listTenantEvents(env, id, { ...q, limit })), options);

  if (oauth) return;
  const write = { scope: ["agent:write", "agent:admin"], disallowOAuth: true, skipCap: true };
  const destructive = { ...read, readOnlyHint: false, destructiveHint: true };
  register("users_read", "Read users", d.users_read, s.users_read, read, async ({ action, userId, ...q }) =>
    action === "get" ? boundJsonReply(await obs.getTenantUser(env, id, userId ?? "")) :
      boundedPage((limit = q.limit) => obs.listTenantUsers(env, id, { ...q, limit })), { ...options, disallowOAuth: true });
  register("users_write", "Manage users", d.users_write, s.users_write, destructive,
    async ({ action, userId, aliases, alias, confirm }) => {
      if (action === "link") return boundJsonReply(await obs.linkTenantUserAliases(env, id, userId, aliases ?? []));
      if (action === "unlink") return boundJsonReply(await obs.unlinkTenantUserAlias(env, id, userId, alias ?? ""));
      if (confirm !== true) throw apiError("invalid_request", "Purge requires confirm=true");
      return obs.purgeTenantUser(env, id, userId);
    }, write);
  register("goals_write", "Manage goals", d.goals_write, s.goals_write, destructive, async ({ action, slug, ...body }) =>
    action === "set" ? obs.upsertTenantGoal(env, id, slug, body) : obs.deleteTenantGoal(env, id, slug), write);
  register("events_record", "Record event", d.events_record, s.events_record, { ...read, readOnlyHint: false },
    async args => boundJsonReply(await obs.recordTenantEvent(env, id, args)), write);
}
