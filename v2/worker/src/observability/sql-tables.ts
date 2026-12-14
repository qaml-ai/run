import { apiError } from "../lib/error-codes.ts";

export type LogicalSqlTableName = "runs" | "calls" | "errors" | "admission_events" | "outcomes" | "events";

export interface SqlTableSpec {
  logicalName: LogicalSqlTableName;
  physicalName: string;
  available: boolean;
  columns: readonly string[];
  restricted: readonly string[];
}

function table(logicalName: LogicalSqlTableName, available: boolean, columns: string): SqlTableSpec {
  const names = columns.split(",");
  return {
    logicalName, physicalName: "camelrun." + logicalName, available, columns: names,
    // A failure message can include the actual spend at the time a limit was hit.
    restricted: names.filter(c => c.startsWith("cost_") || c === "error_summary" || c === "extra"),
  };
}

// The physical runs stream also carries internal telemetry (including credential and billing events).
// Use the same leaf for user queries and server-side coverage.
export function tenantLeaf(spec: SqlTableSpec, columns: readonly string[], tenantId: string) {
  if (!tenantId || /[\\\0]/.test(tenantId)) throw apiError("sql_query_rejected", "Invalid tenant");
  const terminal = spec.logicalName === "runs" ? " AND event IN ('run_completed', 'run_failed', 'run_cancelled')" : "";
  return `(SELECT ${columns.join(", ")} FROM ${spec.physicalName} WHERE tenant_id = '${tenantId.replaceAll("'", "''")}'${terminal})`;
}

const usage = "input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_usd";
const record = "schema_version,record_id,ts,tenant_id,agent_id,run_id,call_id";
const actor = "actor,user_id,config_hash,definition_slug";
export const SQL_TABLE_SPECS: Record<LogicalSqlTableName, SqlTableSpec> = {
  runs: table("runs", true,
    "schema_version,ts,event,tenant_id,agent_id,run_id,status,model,error_code,error_summary,definition_slug,billing_mode,boot_source,sandbox_size,isolate_first,object_first,config_hash,duration_ms," + usage + ",vm_ms,tool_call_count,files_changed_count,image_count,agent_ms,extra"),
  calls: table("calls", true,
    record + ",parent_call_id,retry_of,attempt,call_kind,provider,model,tool_name,started_at,ended_at,duration_ms,ok,error_layer,error_category,error_retryable,error_raw_code,error_summary,stop_reason," + usage + ",cost_estimate_usd,cost_status,billing_mode," + actor),
  errors: table("errors", true,
    record + ",issue_key,layer,category,retryable,raw_code,provider_error,error_summary,tool_name,provider,model,recovered,run_status," + actor),
  admission_events: table("admission_events", false,
    "ts,tenant_id,agent_id,run_id,kind,decision,reason,code,actor,user_id,model,queue_depth,wait_ms"),
  outcomes: table("outcomes", false,
    "ts,tenant_id,goal_slug,run_id,agent_id,actor,user_id,source,hit_at,event_id,created_at"),
  events: table("events", false,
    "ts,tenant_id,id,name,actor,user_id,agent,run_id,timestamp,properties_json,dedupe_id,created_at"),
};

export function getSqlTableSpec(name: string): SqlTableSpec | undefined {
  return Object.hasOwn(SQL_TABLE_SPECS, name) ? SQL_TABLE_SPECS[name as LogicalSqlTableName] : undefined;
}
