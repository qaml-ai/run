import { apiError } from "../lib/error-codes.ts";

export type LogicalSqlTableName = "runs" | "calls" | "errors" | "admission_events" | "outcomes" | "events";

export interface SqlTableSpec {
  logicalName: LogicalSqlTableName;
  physicalName: string;
  stream: "runs" | "calls" | "errors";
  event?: string;
  available: boolean;
  columns: readonly string[];
  restricted: readonly string[];
}

function table(logicalName: LogicalSqlTableName, columns: string, event?: string): SqlTableSpec {
  const names = columns.split(",");
  const stream = logicalName === "calls" || logicalName === "errors" ? logicalName : "runs";
  return {
    logicalName, event, columns: names, available: true,
    stream, physicalName: "camelrun." + stream,
    // OAuth can read structured spend, but not free-form diagnostics.
    restricted: names.filter(c => c === "error_summary" || c === "extra"),
  };
}

// Missing or malformed tenant IDs must never opt a caller into cross-tenant reads.
export const ALL_TENANTS = Symbol("ops");

export const SESSION_ID_PREFIX = "agt_";
export type SqlSchemaVersion = "v2" | "v3";

export function sqlColumn(name: string, version: SqlSchemaVersion = "v2") {
  if (version === "v2") return name;
  return name === "agent_id" ? "session_id" : name === "definition_slug" ? "agent" : name === "agent_ms" ? "session_ms" : name;
}

export const indexedColumn = (col: string) => ["user_id", "goal_hits", "title", "handoff"].includes(col);

// The physical runs stream also carries internal telemetry (including credential and billing events).
// Use the same leaf for user queries and server-side coverage.
export function tenantLeaf(spec: SqlTableSpec, columns: readonly string[], tenantId: string | typeof ALL_TENANTS, version?: SqlSchemaVersion) {
  const all = tenantId === ALL_TENANTS;
  if (!all && (!tenantId || /[\\\0]/.test(tenantId))) throw apiError("sql_query_rejected", "Invalid tenant. Sign in again or use a valid tenant API key.");
  const tenant = all ? "TRUE" : "tenant_id = '" + tenantId.replaceAll("'", "''") + "'";
  const filter = spec.logicalName === "runs" ? " AND event IN ('run_completed', 'run_failed', 'run_cancelled')"
    : spec.event ? ` AND event = '${spec.event}'` : "";
  const leaf = (cols: readonly string[]) =>
    `(SELECT ${cols.join(", ")} FROM ${spec.physicalName} WHERE ${tenant}${filter})`;
  // Alias only the final projection so the snapshot join keeps its physical keys.
  function project(c: string, prefix = "") {
    const name = sqlColumn(c, version);
    // Delivery failures copy event-specific labels (e.g. run_followup's live/backfill)
    // into definition_slug even when the session ID is real.
    if (name === "agent" && spec.logicalName === "errors") {
      return "CASE WHEN raw_code = 'analytics_pipeline_failed' THEN NULL ELSE definition_slug END AS agent";
    }
    // Pipeline delivery errors can carry a vendor or funding surface in agent_id.
    // Customer events may supply a key, and admission may precede a session.
    if (name === "session_id" && ["errors", "events", "admission_events"].includes(spec.logicalName)) {
      return `CASE WHEN SUBSTR(agent_id, 1, ${SESSION_ID_PREFIX.length}) = '${SESSION_ID_PREFIX}' AND LENGTH(agent_id) > ${SESSION_ID_PREFIX.length} THEN agent_id END AS session_id`;
    }
    return prefix + c + (name === c ? "" : " AS " + name);
  }
  if (spec.logicalName !== "runs" || !columns.some(indexedColumn)) return leaf(columns.map(c => project(c)));

  // AgentDO emits terminal metrics. TenantDO emits the resolved identity and
  // goals separately. Keep older terminals and never multiply spend on retry.
  const terminal = leaf(columns.filter(c => !indexedColumn(c)));
  // Agent and run IDs can coincide across accounts. Scope both deduplication and the join.
  const keys = all ? "tenant_id, agent_id, run_id" : "agent_id, run_id";
  const snapshots = `(SELECT ${keys}, user_id, goal_hits, event_properties, event_name FROM ${spec.physicalName} WHERE ${tenant} AND event = 'run_indexed')`;
  return `(SELECT ${columns.map(c => project(c, indexedColumn(c) ? "i." : "r.")).join(", ")} FROM ${terminal} AS r
    LEFT JOIN (SELECT ${keys}, MAX(user_id) AS user_id, MAX(goal_hits) AS goal_hits,
                      NULLIF(MAX(event_properties), '') AS title,
                      MAX(CASE WHEN event_name = 'handoff' THEN 1 WHEN event_name = 'standard' THEN 0 END) = 1 AS handoff
               FROM ${snapshots} AS snapshots GROUP BY ${keys}) AS i
    ON ${all ? "r.tenant_id = i.tenant_id AND " : ""}r.agent_id = i.agent_id AND r.run_id = i.run_id)`;
}

const eventFields = "schema_version,ts,event,tenant_id,agent_id,run_id,status,actor,user_id";
const usage = "input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_usd";
const record = "schema_version,record_id,ts,tenant_id,agent_id,run_id,call_id";
const actor = "actor,user_id,config_hash,definition_slug";
export const SQL_TABLE_SPECS: Record<LogicalSqlTableName, SqlTableSpec> = {
  runs: table("runs",
    "schema_version,ts,event,tenant_id,agent_id,run_id,status,model,error_code,error_summary,definition_slug,billing_mode,boot_source,sandbox_size,isolate_first,object_first,config_hash,duration_ms," + usage + ",vm_ms,tool_call_count,files_changed_count,image_count,agent_ms,extra,actor,user_id,goal_hits,title,handoff"),
  calls: table("calls",
    record + ",parent_call_id,retry_of,attempt,call_kind,provider,model,tool_name,started_at,ended_at,duration_ms,ok,error_layer,error_category,error_retryable,error_raw_code,error_summary,stop_reason," + usage + ",cost_estimate_usd,cost_status,billing_mode," + actor),
  errors: table("errors",
    record + ",issue_key,layer,category,retryable,raw_code,provider_error,error_summary,tool_name,provider,model,recovered,run_status," + actor),
  admission_events: table("admission_events", eventFields + ",model,error_code,error_summary,duration_ms,extra", "admission_event"),
  outcomes: table("outcomes", eventFields + ",goal_slug,goal_source,event_id", "goal_hit"),
  events: table("events", eventFields + ",event_name,event_id,event_properties", "customer_event"),
};

export function getSqlTableSpec(name: string): SqlTableSpec | undefined {
  return Object.hasOwn(SQL_TABLE_SPECS, name) ? SQL_TABLE_SPECS[name as LogicalSqlTableName] : undefined;
}
