import { Buffer } from "node:buffer";
import { normalizeHostedOrigin, type PublicHostsEnv } from "../../../shared/public-hosts.ts";
import { apiError } from "../lib/error-codes.ts";
import type { Env } from "../types.ts";
import { executeBasinSql, type BasinSqlColumn, type BasinSqlEnv } from "./basin-sql.ts";
import { buildObsCoverage, readIcebergCoverage, readTenantObsDelivery, type ObsCoverage, type ObsUnavailableTableNote } from "./coverage.ts";
import { guardAndRewriteSql, type GuardedSqlOptions, type GuardedSqlResult, SQL_MAX_LIMIT, SQL_MAX_QUERY_CHARS } from "./sql-guard.ts";
import { SESSION_ID_PREFIX, SQL_TABLE_SPECS, type LogicalSqlTableName, type SqlSchemaVersion } from "./sql-tables.ts";

export const SQL_MCP_MAX_BYTES = 40_000;
export const SQL_HTTP_MAX_BYTES = 256 * 1024;

export type SqlQueryInput = {
  sql: string;
  limit?: number;
  schemaVersion?: SqlSchemaVersion;
};

export type SqlQueryResponse = {
  countName: "rows";
  count: number;
  scope: {
    tenantId: string;
    tables: LogicalSqlTableName[];
    limit: number;
    sql: string;
    oauthTotalsOnly: boolean;
  };
  columns: BasinSqlColumn[];
  rows: Array<Record<string, unknown>>;
  limit: number;
  truncated: boolean;
  cut: boolean;
  coverage: ObsCoverage;
};

type SqlQueryEnv = BasinSqlEnv & PublicHostsEnv & Partial<Pick<Env, "TENANT_DO">>;

/** Validate and rewrite without reading any data. Ops must audit the resulting scope before execution. */
export function prepareAnalyticsSql(raw: unknown, tenantId: GuardedSqlOptions["tenantId"], oauth = false, defaultSchemaVersion?: SqlSchemaVersion) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError("invalid_request", "Expected a JSON object with sql");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "sql" && key !== "limit" && !(defaultSchemaVersion && key === "schemaVersion")) {
      const versioned = defaultSchemaVersion === "v3" || (defaultSchemaVersion && Object.hasOwn(obj, "schemaVersion"));
      throw apiError("invalid_request", versioned ? "Only sql, limit and schemaVersion are supported" : "Only sql and limit are supported");
    }
  }
  if (typeof obj.sql !== "string" || !obj.sql.trim() || obj.sql.length > SQL_MAX_QUERY_CHARS) {
    throw apiError("sql_query_rejected", `sql must be a non-empty string up to ${SQL_MAX_QUERY_CHARS} chars`);
  }
  let limit: number | undefined;
  if (obj.limit !== undefined) {
    if (typeof obj.limit !== "number" || !Number.isSafeInteger(obj.limit) || obj.limit < 1 || obj.limit > SQL_MAX_LIMIT) {
      throw apiError("invalid_request", `limit must be an integer between 1 and ${SQL_MAX_LIMIT}`);
    }
    limit = obj.limit;
  }
  const schemaVersion = obj.schemaVersion === undefined ? defaultSchemaVersion : obj.schemaVersion;
  if (schemaVersion !== undefined && schemaVersion !== "v2" && schemaVersion !== "v3") {
    throw apiError("invalid_request", "schemaVersion must be v2 or v3");
  }
  const guarded = guardAndRewriteSql(obj.sql, { tenantId, defaultLimit: limit, maxLimit: limit, oauth, schemaVersion });
  return { sql: obj.sql, guarded, schemaVersion } as const;
}

function attachConsoleUrls(rows: Array<Record<string, unknown>>, origin: string, version?: SqlSchemaVersion): Array<Record<string, unknown>> {
  const agents = `${origin}/console/agents`;
  return rows.map((row) => {
    const id = version === "v3" ? row.session_id : row.agent_id;
    const agentId = typeof id === "string" && (version !== "v3" || (id.startsWith(SESSION_ID_PREFIX) && id.length > SESSION_ID_PREFIX.length)) ? id : "";
    const runId = typeof row.run_id === "string" && row.run_id ? row.run_id : "";
    if (!agentId && !runId && !row.user_id && !row.actor && !row.issue_key) return row;
    const consoleUrl = agentId && runId
      ? `${agents}/${encodeURIComponent(agentId)}/runs?run=${encodeURIComponent(runId)}`
      : agentId
        ? `${agents}/${encodeURIComponent(agentId)}`
        : agents;
    return { ...row, consoleUrl };
  });
}

export function boundSqlReply(res: SqlQueryResponse, maxBytes = SQL_HTTP_MAX_BYTES): SqlQueryResponse {
  const prefix = (n: number): SqlQueryResponse => n === res.rows.length
    ? res
    : {
        ...res,
        count: n,
        rows: res.rows.slice(0, n),
        truncated: true,
        cut: true,
        coverage: { ...res.coverage, truncated: true },
      };
  const fits = (n: number) => Buffer.byteLength(JSON.stringify(prefix(n))) <= maxBytes;
  if (fits(res.rows.length)) return res;
  if (!fits(0)) throw apiError("sql_query_rejected", "SQL metadata exceeds reply size. Select fewer columns.");
  let lo = 0;
  let hi = res.rows.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return prefix(lo);
}

export function executeGuardedSql(env: BasinSqlEnv, { sql, referencedTables }: GuardedSqlResult) {
  return executeBasinSql(env, sql).catch(error => {
    // Warehouse diagnostics can contain physical schema details or values from failed casts.
    if (error?.code !== "sql_query_rejected") throw error;
    const fix = /group by|non-aggregate/i.test(error.message) ? "Add each non-aggregate column to GROUP BY or remove it from SELECT."
      : /cast|convert|type mismatch/i.test(error.message) ? "Check the input types. Remove casts that cannot convert every value."
      : /argument|arity/i.test(error.message) ? "Check the number and types of arguments to each function."
      : `Start with SELECT * FROM ${referencedTables[0]} LIMIT 1 and add one expression or clause at a time.`;
    throw apiError("sql_query_rejected", "Basin SQL rejected the query. " + fix);
  });
}

export async function executeAnalyticsSql(
  env: SqlQueryEnv,
  tenantId: string,
  raw: unknown,
  opts: { publicOrigin?: string; oauth?: boolean; maxBytes?: number; defaultSchemaVersion?: SqlSchemaVersion } = {},
): Promise<SqlQueryResponse> {
  const { sql, guarded, schemaVersion } = prepareAnalyticsSql(raw, tenantId, opts.oauth, opts.defaultSchemaVersion ?? "v2");

  const scope = {
    tenantId,
    tables: guarded.referencedTables,
    limit: guarded.limit,
    sql,
    oauthTotalsOnly: false, // Keep the existing SQL response shape for API keys.
  };

  if (guarded.unavailableTables.length > 0) {
    const delivery = await readTenantObsDelivery(env, tenantId);
    const unavailableTables: ObsUnavailableTableNote[] = guarded.unavailableTables.map((table) => ({
      table,
      status: "not_available_yet",
      reason: `${table} is defined in the SQL catalog but is not materialized in R2 Iceberg yet.`,
    }));
    const note = `Table(s) not available in Iceberg yet: ${guarded.unavailableTables.join(", ")}.`;
    return boundSqlReply({
      countName: "rows",
      count: 0,
      scope,
      columns: [],
      rows: [],
      limit: guarded.limit,
      truncated: false,
      cut: false,
      coverage: buildObsCoverage({
        source: "iceberg",
        truncated: false,
        delivery,
        unavailableTables,
        note,
      }),
    }, opts.maxBytes);
  }

  const [basin, delivery, iceberg] = await Promise.all([
    executeGuardedSql(env, guarded),
    readTenantObsDelivery(env, tenantId),
    readIcebergCoverage(env, tenantId, guarded.referencedTables).catch(error => {
      if (error?.code !== "sql_query_rejected") throw error;
      throw apiError("sql_query_rejected", "Could not read table coverage. Retry later or query one table at a time.");
    }),
  ]);
  const rowTruncated = basin.rows.length > guarded.limit;
  const origin = normalizeHostedOrigin(opts.publicOrigin ?? "", env);
  const rows = attachConsoleUrls(basin.rows.slice(0, guarded.limit), origin, schemaVersion);
  const missingStreams = new Set(guarded.referencedTables.map(t => SQL_TABLE_SPECS[t].stream)
    .filter(stream => delivery && !delivery.pipelineConfigured[stream]));
  const note = missingStreams.size
    ? `Pipeline binding(s) not configured yet for: ${[...missingStreams].map(t => "camelrun." + t).join(", ")}.`
    : undefined;

  return boundSqlReply({
    countName: "rows",
    count: rows.length,
    scope,
    columns: basin.schema,
    rows,
    limit: guarded.limit,
    truncated: rowTruncated,
    cut: rowTruncated,
    coverage: buildObsCoverage({
      source: "iceberg",
      truncated: rowTruncated,
      delivery,
      iceberg,
      note,
    }),
  }, opts.maxBytes);
}
