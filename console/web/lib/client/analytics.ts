import { API } from "./paths";
import { request, useRead } from "./request";
import type { Bounds, Poll, SqlResult, Step } from "./types";
import type { CallRow, Sql, SqlQuery } from "./wire";

export { isAnalyticsUnavailable } from "./request";

export async function sql<Row>(query: string, limit: number, signal?: AbortSignal): Promise<SqlResult<Row>> {
  const body: SqlQuery = { sql: query, limit };
  return request<Sql<Row>>(API.sql, signal, body);
}
function readSql<Row>({ query, limit }: { query: string; limit: number }, signal?: AbortSignal) {
  return sql<Row>(query, limit, signal);
}
export function useSql<Row>(query: string, limit: number, options?: Poll) {
  return useRead(readSql<Row>, { query, limit }, options);
}

// The SQL guard accepts single-quoted strings with doubled quotes. Keep identifiers static.
export const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
export const timeFilter = ({ since, until }: Bounds) =>
  `ts >= '${new Date(since).toISOString()}' AND ts < '${new Date(until).toISOString()}'`;

type StepsQuery = Bounds & { runId: string; limit: number };
export async function listSteps(query: StepsQuery, signal?: AbortSignal) {
  const statement = `SELECT * FROM calls WHERE ${timeFilter(query)} AND run_id = ${literal(query.runId)} ORDER BY started_at, call_id`;
  const { rows, ...page } = await sql<CallRow>(statement, query.limit, signal);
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
  return { ...page, steps };
}
export const useSteps = (query: StepsQuery, options?: Poll) => useRead(listSteps, query, options);
