import { queryTimestamp } from "../lib/query-time.ts";
import { runPath } from "../../../shared/run-link.ts";
import { normalizeHostedOrigin, type PublicHostsEnv } from "../../../shared/public-hosts.ts";
import { apiError } from "../lib/error-codes.ts";
import type { Env } from "../types.ts";
import { executeBasinSql, type BasinSqlEnv } from "./basin-sql.ts";
import { buildObsCoverage, readTenantObsDelivery, type ObsCoverage } from "./coverage.ts";
import type { ErrorLayer } from "./error-normalizer.ts";
import { SQL_TABLE_SPECS, tenantLeaf } from "./sql-tables.ts";

export const ISSUES_DEFAULT_LIMIT = 50;
export const ISSUES_MAX_LIMIT = 200;
export const ISSUES_MAX_OFFSET = 10_000;
export const ISSUES_DEFAULT_WINDOW_DAYS = 7;

type IssueFilters = {
  layer?: ErrorLayer;
  category?: string;
  tool?: string;
  model?: string;
  agentId?: string;
  actor?: string;
  userId?: string;
};
type Recovery = "true" | "false" | "all";
export type IssuesQueryInput = IssueFilters & {
  recovered?: Recovery;
  since?: string | number;
  until?: string | number;
  limit?: number;
  offset?: number;
};
export type ParsedIssuesQuery = IssueFilters & {
  recovered: Recovery;
  since: number;
  until: number;
  limit: number;
  offset: number;
};
export type IssueExampleRun = {
  runId: string; agentId: string; callId?: string; ts: string; recovered: boolean; runStatus: string; consoleUrl: string;
};
export type IssueItem = {
  issueKey: string; layer: string; category: string; toolName: string; rawCodes: string[];
  count: number; failedRunCount: number; recoveredCount: number;
  firstSeen: string; lastSeen: string; affectedUsers: number;
  exampleRuns: IssueExampleRun[]; consoleUrl: string; sampleSummary?: string;
};
export type IssuesCoverage = ObsCoverage;
export type IssuesResponse = {
  countName: "issues";
  count: number;
  totalErrors: number;
  scope: {
    tenantId: string; since: string; until: string; halfOpen: true;
    groupBy: ["issueKey", "layer", "category", "tool"]; filters: Record<string, string>;
  };
  limit: number; offset: number; truncated: boolean; cut: boolean;
  issues: IssueItem[];
  coverage: IssuesCoverage;
};

type Raw = Record<string, string | number | undefined>;
type IssuesEnv = BasinSqlEnv & PublicHostsEnv & Partial<Pick<Env, "TENANT_DO">>;
const columns = {
  layer: "layer", category: "category", tool: "tool_name", model: "model",
  agentId: "agent_id", actor: "actor", userId: "user_id",
};
const fields = Object.keys(columns) as (keyof IssueFilters)[];
const allowed = [...fields, "recovered", "since", "until", "limit", "offset"];
const layers = new Set<ErrorLayer>(["api", "admission", "model", "tool", "harness", "delivery"]);

function invalid(field: string): never {
  throw apiError("invalid_request", `Invalid issues query parameter: ${field}`);
}

function integer(value: string | number, field: string, min: number, max: number): number {
  if (!/^\d+$/.test(String(value)) || +value < min || +value > max) invalid(field);
  return +value;
}

export function parseIssuesQuery(raw: Raw, now = Date.now()): ParsedIssuesQuery {
  for (const [key, value] of Object.entries(raw)) {
    if (!allowed.includes(key) || (typeof value === "string" && !value.trim())) invalid(key);
  }
  const filters: IssueFilters = {};
  for (const field of fields) {
    const value = raw[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > 512) invalid(field);
    if (/[\\\0]/.test(value)) invalid(field);
    if (field === "layer") {
      if (!layers.has(value as ErrorLayer)) invalid(field);
      filters.layer = value as ErrorLayer;
    } else filters[field] = value;
  }
  const recovered = raw.recovered === undefined ? "all" : raw.recovered;
  if (recovered !== "true" && recovered !== "false" && recovered !== "all") invalid("recovered");
  const since = raw.since === undefined ? now - ISSUES_DEFAULT_WINDOW_DAYS * 86_400_000 : queryTimestamp(raw.since, now) ?? invalid("since");
  const until = raw.until === undefined ? now : queryTimestamp(raw.until, now) ?? invalid("until");
  if (since >= until) invalid("since");
  return {
    ...filters, recovered, since, until,
    limit: integer(raw.limit ?? ISSUES_DEFAULT_LIMIT, "limit", 1, ISSUES_MAX_LIMIT),
    offset: integer(raw.offset ?? 0, "offset", 0, ISSUES_MAX_OFFSET),
  };
}

function sqlLit(value: string): string {
  // Reject backslash escapes regardless of the backend's string dialect.
  if (value.length > 512 || /[\\\0]/.test(value)) invalid("SQL literal");
  return `'${value.replaceAll("'", "''")}'`;
}

export function groupKey(row: Record<string, unknown>): string {
  return JSON.stringify([row.issue_key, row.layer, row.category, row.tool_name]);
}

// Measure each tenant table before filtering. Empty inputs yield unknown bounds.
function issueBounds(tenantId: string, v3: boolean) {
  const tables = v3 ? ["errors", "admission_events"] as const : ["errors"] as const;
  return tables.map(table => {
    const leaf = tenantLeaf(SQL_TABLE_SPECS[table], ["ts"], tenantId);
    return `(SELECT MIN(ts) FROM ${leaf} AS observations) AS ${table}_start,
      (SELECT MAX(ts) FROM ${leaf} AS observations) AS ${table}_end`;
  }).join(", ");
}

async function coverage(
  env: IssuesEnv, tenantId: string, truncated: boolean, v3: boolean, first?: Group,
): Promise<IssuesCoverage> {
  const [cov, bounds] = await Promise.all([
    readTenantObsDelivery(env, tenantId),
    first ?? executeBasinSql(env, "SELECT " + issueBounds(tenantId, v3)).then(result => result.rows[0]),
  ]);
  const start = Date.parse(String(bounds?.errors_start));
  const end = Date.parse(String(bounds?.errors_end));
  const missing = cov && (["errors", "runs"] as const).filter(stream =>
    (v3 || stream === "errors") && !cov.pipelineConfigured[stream]);
  return buildObsCoverage({
    source: "iceberg",
    truncated,
    delivery: cov,
    iceberg: {
      dataStartAt: new Date(v3 ? Math.max(start, Date.parse(String(bounds?.admission_events_start))) : start).toJSON(),
      latest: v3 ? Math.min(end, Date.parse(String(bounds?.admission_events_end))) : end,
    },
    note: missing?.length ? missing.map(stream => `camelrun.${stream} stream binding is not configured yet in this environment.`).join(" ") : undefined,
  });
}

type Group = Record<string, unknown>;
type V3Issues = {
  slug?: string;
  sessions?: string[];
  group?: string;
  state?: string;
  select(rows: Group[]): Promise<boolean[]>;
};

// Only the audited ops entry point can omit the tenant predicate. A single aggregate keeps
// sample ids and text from the same event. Generated tenant, agent and run ids contain no slash.
async function issueGroups(env: IssuesEnv, q: ParsedIssuesQuery,
  scope: { ops: false; tenantId: string; oauth?: boolean } | { ops: true; tenantId?: string }, v3?: V3Issues) {
  const since = new Date(q.since).toISOString();
  const until = new Date(q.until).toISOString();
  const filters: Record<string, string> = {};
  let where = `ts >= ${sqlLit(since)} AND ts < ${sqlLit(until)}`;
  const spec = SQL_TABLE_SPECS.errors;
  const hideSummary = !scope.ops && scope.oauth;
  const cols = hideSummary ? spec.columns.filter(c => !spec.restricted.includes(c)) : spec.columns;
  let source = scope.ops ? spec.physicalName : tenantLeaf(spec, cols, scope.tenantId) + " AS errors";
  if (v3 && !scope.ops) {
    // Queue arrivals live in the runs stream. Project them before grouping so filters,
    // examples, pagination and tenant-wide regression detection all see the same events.
    const common = ["ts", "agent_id", "run_id", "actor", "user_id"];
    const queue = tenantLeaf(SQL_TABLE_SPECS.admission_events, [...common, "status"], scope.tenantId);
    const absent = "CAST(NULL AS VARCHAR)";
    source = `(SELECT ${common}, issue_key, layer, category, tool_name, run_status, recovered, raw_code,
      call_id, model, definition_slug${hideSummary ? "" : ", error_summary"} FROM ${source}
      UNION ALL SELECT ${common}, 'admission:queued', 'admission', 'queued', '', status, false,
      ${absent}, ${absent}, ${absent}, ${absent}${hideSummary ? "" : ", " + absent}
      FROM ${queue} AS admissions WHERE status = 'queued' AND run_id <> '') AS issues`;
    if (v3.slug) {
      // Admissions have no slug. Match the console's terminal run lookup without multiplying arrivals.
      const runs = tenantLeaf(SQL_TABLE_SPECS.runs, ["run_id", "definition_slug"], scope.tenantId);
      const slug = sqlLit(v3.slug);
      where += ` AND ((definition_slug = ${slug} AND COALESCE(raw_code, '') <> 'analytics_pipeline_failed')
        OR (issue_key = 'admission:queued' AND run_id <> '' AND run_id IN (SELECT run_id FROM ${runs} AS runs WHERE definition_slug = ${slug})))`;
    }
  }
  if (v3?.sessions) where += v3.sessions.length ? ` AND agent_id IN (${v3.sessions.map(sqlLit).join(",")})` : " AND FALSE";
  if (v3?.group) {
    const tuple = JSON.parse(v3.group);
    for (const [i, col] of ["issue_key", "layer", "category", "tool_name"].entries()) {
      where += ` AND ${col} ` + (tuple[i] == null ? "IS NULL" : "= " + sqlLit(tuple[i]));
    }
  }
  if (scope.ops && scope.tenantId !== undefined) where = `tenant_id = ${sqlLit(scope.tenantId)} AND ${where}`;
  for (const field of fields) {
    const value = q[field];
    if (value === undefined) continue;
    filters[field] = value;
    where += ` AND ${columns[field]} = ${sqlLit(value)}`;
  }
  if (q.recovered !== "all") {
    filters.recovered = q.recovered;
    where += ` AND recovered = ${q.recovered}`;
  }

  // Reuse the first raw page for coverage even when no groups match the state.
  const bounds = scope.ops ? "" : issueBounds(scope.tenantId, !!v3) + ",";
  // State is tenant-wide even when the visible counts cover just one agent or time window.
  const partition = "PARTITION BY issue_key, layer, category, tool_name";
  const groupedSource = v3 ? `(SELECT *, MAX(ts) OVER (${partition}) AS group_latest,
    MIN(ts) OVER (${partition}) AS group_first FROM ${source}) AS observed` : source;
  const { rows } = await executeBasinSql(env, `
    SELECT issue_key, layer, category, tool_name, COUNT(*) AS error_count,${bounds}${v3 ? " MAX(group_latest) AS latest, MIN(group_first) AS earliest," : ""}
      ${scope.ops ? "SUM(CASE WHEN recovered = false THEN 1 ELSE 0 END)"
        : "COUNT(DISTINCT CASE WHEN run_status = 'failed' AND run_id <> '' THEN run_id END)"} AS failed_run_count,
      SUM(CASE WHEN recovered = true THEN 1 ELSE 0 END) AS recovered_count,
      MIN(ts) AS first_seen, MAX(ts) AS last_seen,
      COUNT(DISTINCT CASE WHEN user_id <> '' THEN ${scope.ops ? "tenant_id || '/' || user_id" : "user_id"} END) AS affected_users,
      ${scope.ops ? `COUNT(DISTINCT tenant_id) AS affected_tenants,
        MAX(tenant_id || '/' || COALESCE(agent_id, '') || '/' || COALESCE(run_id, '') || '/' || COALESCE(error_summary, '')) AS sample`
        : "MIN(raw_code) AS min_raw_code, MAX(raw_code) AS max_raw_code" + (hideSummary ? "" : ", MAX(error_summary) AS sample_summary")}
    FROM ${groupedSource} WHERE ${where}
    GROUP BY issue_key, layer, category, tool_name
    ORDER BY error_count DESC, last_seen DESC, issue_key ASC, layer, category, tool_name
    LIMIT ${q.limit + 1} OFFSET ${q.offset}`);
  return { rows, source, where, since, until, filters };
}

/** Fixed SELECTs only. Called after directory audit, with a validated window and pagination. */
export async function queryOpsIssues(env: IssuesEnv, q: ParsedIssuesQuery, tenantId?: string) {
  return (await issueGroups(env, q, { ops: true, tenantId })).rows;
}

export async function queryOpsCalls(env: IssuesEnv, q: ParsedIssuesQuery, tenantId: string, runId: string) {
  return (await executeBasinSql(env, `
    SELECT ts, agent_id, call_id, parent_call_id, call_kind, retry_of, attempt, tool_name, model, duration_ms, ok,
      error_layer, error_category, error_raw_code, error_summary, cost_usd, cost_status
    FROM camelrun.calls
    WHERE tenant_id = ${sqlLit(tenantId)} AND run_id = ${sqlLit(runId)}
      AND ts >= ${sqlLit(new Date(q.since).toISOString())} AND ts < ${sqlLit(new Date(q.until).toISOString())}
    ORDER BY ts, record_id LIMIT ${q.limit + 1} OFFSET ${q.offset}`)).rows;
}

export async function queryIssues(
  env: IssuesEnv, tenantId: string, raw: Raw, opts: { publicOrigin?: string; now?: number; oauth?: boolean; v3?: V3Issues } = {},
): Promise<IssuesResponse> {
  const q = parseIssuesQuery(raw, opts.now);
  const scope = { ops: false as const, tenantId, oauth: opts.oauth };
  const v3 = opts.v3;
  const scan = v3?.state ? { ...q, limit: ISSUES_MAX_LIMIT, offset: 0 } : q;
  const result = await issueGroups(env, scan, scope, v3);
  const { source, where, since, until, filters } = result;
  let rows = result.rows;
  if (v3) {
    // Filter before offset/limit and only fetch examples for the returned groups.
    const matches: Group[] = [];
    const skip = v3.state ? q.offset : 0;
    for (;;) {
      const keep = await v3.select(rows);
      matches.push(...rows.filter((_, i) => keep[i]));
      if (matches.length > skip + q.limit || rows.length <= scan.limit) break;
      scan.offset += rows.length;
      rows = (await issueGroups(env, scan, scope, v3)).rows;
    }
    rows = matches.slice(skip);
  }
  const origin = normalizeHostedOrigin(opts.publicOrigin ?? "", env);
  const agents = `${origin}/console/agents`;
  const truncated = rows.length > q.limit;
  const page = rows.slice(0, q.limit);
  const examples = new Map<string, IssueExampleRun[]>();
  if (page.length) {
    const keys = [...new Set(page.map(row => sqlLit(String(row.issue_key))))];
    const runs = await executeBasinSql(env, `
      SELECT issue_key, layer, category, tool_name, run_id, agent_id,
        MAX(ts) AS ts, MAX(ts || '/' || COALESCE(call_id, '')) AS latest_call,
        MAX(CASE WHEN recovered = true THEN 1 ELSE 0 END) AS recovered,
        MAX(run_status) AS run_status
      FROM ${source} WHERE ${where} AND issue_key IN (${keys.join(", ")}) AND run_id <> ''
      GROUP BY issue_key, layer, category, tool_name, run_id, agent_id
      ORDER BY ts DESC LIMIT ${Math.min(1000, page.length * 10)}`);
    for (const row of runs.rows) {
      const key = groupKey(row);
      const list = examples.get(key) ?? [];
      const runId = String(row.run_id);
      if (list.length >= 5 || list.some(run => run.runId === runId)) continue;
      const agentId = String(row.agent_id ?? "");
      // ISO timestamps sort chronologically. Keep the call ID from that same event.
      const ts = String(row.ts);
      const callId = String(row.latest_call ?? "").slice(ts.length + 1);
      const focus = `&issueAt=${Date.parse(ts)}` + (callId ? `&call=${encodeURIComponent(callId)}` : "");
      list.push({
        runId, agentId, ts, ...(callId && { callId }), recovered: row.recovered === true || row.recovered === 1 || row.recovered === "true",
        runStatus: String(row.run_status ?? ""),
        consoleUrl: agentId ? `${origin}/console/${runPath(agentId, runId)}${focus}` : agents,
      });
      examples.set(key, list);
    }
  }

  const issues = page.map((row): IssueItem => {
    const exampleRuns = examples.get(groupKey(row)) ?? [];
    return {
      issueKey: String(row.issue_key), layer: String(row.layer), category: String(row.category), toolName: String(row.tool_name ?? ""),
      rawCodes: [...new Set([row.min_raw_code, row.max_raw_code].filter(Boolean).map(String))],
      count: Number(row.error_count), failedRunCount: Number(row.failed_run_count), recoveredCount: Number(row.recovered_count),
      firstSeen: String(row.first_seen), lastSeen: String(row.last_seen), affectedUsers: Number(row.affected_users),
      exampleRuns, consoleUrl: exampleRuns[0]?.consoleUrl ?? agents,
      ...(!opts.oauth && { sampleSummary: String(row.sample_summary ?? "") }),
    };
  });
  return {
    countName: "issues", count: issues.length, totalErrors: issues.reduce((sum, issue) => sum + (v3 && issue.issueKey === "admission:queued" ? 0 : issue.count), 0),
    scope: { tenantId, since, until, halfOpen: true, groupBy: ["issueKey", "layer", "category", "tool"], filters },
    limit: q.limit, offset: q.offset, truncated, cut: truncated, issues, coverage: await coverage(env, tenantId, truncated, !!v3, result.rows[0]),
  };
}
