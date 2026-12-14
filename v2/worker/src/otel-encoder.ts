import { sha256Hex } from "../../shared/sha256.ts";
import type { RunResponseUsage } from "./types.ts";

// The analytics pipeline is optional and removes acknowledged records. Retain tool timing
// beside opted-in runs so a later OTLP retry can reproduce the same spans.
export const OTEL_TOOLS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS otel_tools (
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    tool_id TEXT NOT NULL, name TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, ok INTEGER,
    PRIMARY KEY (run_id, tool_id)
  ) WITHOUT ROWID`;

type Tool = { callId: string; name: string; ok?: boolean };

export function captureTool(sql: SqlStorage, runId: string, call: Tool) {
  try {
    const now = Date.now();
    // Progress replay fills gaps for blocked tools but cannot overwrite an observed completion.
    sql.exec(`INSERT INTO otel_tools(run_id, tool_id, name, started, ended, ok)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(run_id, tool_id) DO UPDATE SET
        ended=excluded.ended, ok=excluded.ok
        WHERE otel_tools.ended IS NULL AND excluded.ended IS NOT NULL`,
      runId, call.callId, call.name, now, call.ok === undefined ? null : now,
      call.ok === undefined ? null : Number(call.ok));
  } catch {
    console.warn({ event: "otel_tool_capture_failed", runId });
  }
}

type Attributes = Record<string, string | number | boolean | undefined | null>;
function attributes(fields: Attributes) {
  return Object.entries(fields).flatMap(([key, v]) => v == null ? [] : [{
    key, value: typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { boolValue: v } :
      key === "camelrun.cost.usd" ? { doubleValue: v } : { intValue: String(v) },
  }]);
}

type Run = {
  status: string; started_at: number; ended_at: number; actor: string | null; billing_model: string | null;
  cost: number; error: string | null; retries: number | null; corrections: number | null;
};
type ToolRow = { tool_id: string; name: string; started: number; ended: number | null; ok: number | null };
type Chat = Omit<RunResponseUsage, "index"> & {
  started?: number; ended: number; stopReason: string; attempt?: number; reasoningRetried?: boolean; hasReasoning: boolean;
};
type Call = ToolRow | Chat;

export function encodeRunTrace(sql: SqlStorage, tenantId: string, agentId: string, runId: string): Promise<string> {
  const run = sql.exec<Run>(`SELECT status, started_at, ended_at, actor, billing_model,
      json_extract(usage_json, '$.costUsd') cost, json_extract(error_json, '$.code') error,
      json_extract(usage_json, '$.reasoningRetries') retries, json_extract(output_grade_json, '$.retries') corrections
    FROM runs WHERE id=? AND ended_at IS NOT NULL`, runId).one();
  // Read each billed attempt, including split retries, without the public API's pagination.
  const calls: Call[] = [];
  for (const row of sql.exec<{ usage_json: string; trace_json: string }>(
    "SELECT usage_json, trace_json FROM run_responses WHERE run_id=? AND trace_json IS NOT NULL ORDER BY rowid", runId,
  )) calls.push({ ...JSON.parse(row.usage_json), ...JSON.parse(row.trace_json) });
  for (const tool of sql.exec<ToolRow>("SELECT * FROM otel_tools WHERE run_id=? ORDER BY tool_id", runId)) calls.push(tool);
  calls.sort((a, b) => (a.started ?? run.started_at) - (b.started ?? run.started_at));
  return encode(tenantId, agentId, runId, run, calls);
}

export function encodeTestTrace(tenantId: string, agentId?: string): Promise<string> {
  return encode(tenantId, agentId, undefined, undefined, []);
}

async function encode(tenantId: string, agentId: string | undefined, runId: string | undefined, run: Run | undefined, calls: Call[]) {
  // Stable across outbox retries. A single digest seeds the trace and its span ids.
  const digest = await sha256Hex(JSON.stringify([tenantId, agentId, runId ?? crypto.randomUUID()]));
  const traceId = digest.slice(0, 32);
  const spans: object[] = [];
  let parentSpanId: string | undefined;
  function span(name: string, operation: string | undefined, start: number, end: number, fields: Attributes, error?: string) {
    const spanId = digest.slice(32, 40) + (spans.length + 1).toString(16).padStart(8, "0");
    spans.push({
      traceId, spanId, parentSpanId, name, kind: operation === "chat" ? 3 : 1,
      startTimeUnixNano: String(BigInt(start) * 1_000_000n),
      endTimeUnixNano: String(BigInt(Math.max(start, end)) * 1_000_000n),
      attributes: attributes({
        "camelrun.tenant.id": tenantId, "camelrun.actor": run?.actor, "camelrun.agent.id": agentId,
        "camelrun.run.id": runId, "gen_ai.operation.name": operation, "error.type": error, ...fields,
      }),
      status: { code: error ? 2 : 1 },
    });
    parentSpanId ??= spanId;
  }

  if (!run) {
    const now = Date.now();
    span("camelrun.test", undefined, now, now, { "camelrun.test": true });
  } else {
    const error = run.status === "completed" ? undefined : run.error || run.status;
    span("invoke_agent", "invoke_agent", run.started_at, run.ended_at, {
      "gen_ai.agent.id": agentId, "gen_ai.provider.name": "camelrun",
      "camelrun.run.status": run.status, "camelrun.cost.usd": run.cost,
      "camelrun.retry.reasoning": run.retries, "camelrun.retry.output_schema": run.corrections,
      "camelrun.limit.reason": error && /limit|runaway_output|tool_loop_detected|max_output_tokens/.test(error) ? error : undefined,
    }, error);
    for (const row of calls) {
      const start = Math.max(run.started_at, Math.min(row.started ?? run.started_at, run.ended_at));
      const end = Math.min(row.ended ?? run.ended_at, run.ended_at);
      if ("tool_id" in row) {
        span("execute_tool " + row.name, "execute_tool", start, end, {
          "gen_ai.tool.name": row.name, "gen_ai.tool.call.id": row.tool_id,
        }, row.ok ? undefined : row.ok === 0 ? "tool_error" : "no_result");
      } else {
        const m = row;
        const model = run.billing_model?.replace(/^[^/]+\//, "") || m.model;
        span("chat " + model, "chat", start, end, {
          "gen_ai.provider.name": m.provider, "gen_ai.system": m.provider,
          "gen_ai.request.model": model, "gen_ai.response.model": m.model,
          "gen_ai.usage.input_tokens": m.inputTokens, "gen_ai.usage.output_tokens": m.outputTokens,
          "gen_ai.usage.cache_read.input_tokens": m.cachedInputTokens,
          "gen_ai.usage.cache_creation.input_tokens": m.cacheWriteTokens,
          "gen_ai.usage.reasoning.output_tokens": m.hasReasoning ? m.reasoningTokens : undefined,
          "camelrun.retry.attempt": m.attempt,
          "camelrun.cost.usd": m.costUsd, "camelrun.retry.reasoning": m.reasoningRetried ? 1 : undefined,
        }, m.stopReason === "error" || m.stopReason === "aborted" ? m.stopReason : undefined);
      }
    }
  }
  return JSON.stringify({ resourceSpans: [{
    resource: { attributes: attributes({ "service.name": "camelrun" }) },
    scopeSpans: [{ scope: { name: "camelrun" }, spans }],
  }] });
}
