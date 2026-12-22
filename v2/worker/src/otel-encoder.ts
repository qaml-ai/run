import { sha256Hex } from "../../shared/sha256.ts";
import type { RunTrace } from "./lib/traceparent.ts";
import type { RunResponseUsage } from "./types.ts";

type Attributes = Record<string, string | number | boolean | undefined | null>;
function attributes(fields: Attributes) {
  return Object.entries(fields).flatMap(([key, v]) => v == null ? [] : [{
    key, value: typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { boolValue: v } :
      key === "camelrun.cost.usd" ? { doubleValue: v } : { intValue: String(v) },
  }]);
}

type Run = {
  trace_context_json: string | null;
  status: string; started_at: number; ended_at: number; actor: string | null; billing_model: string | null;
  cost: number; error: string | null; retries: number | null; corrections: number | null;
};
type ToolRow = { tool_id: string; name: string; started: number; ended: number | null; ok: number | null };
type Chat = Omit<RunResponseUsage, "index"> & {
  started?: number; ended: number; stopReason: string; attempt?: number; reasoningRetried?: boolean; hasReasoning: boolean;
};
type Call = ToolRow | Chat;

export function encodeRunTrace(sql: SqlStorage, tenantId: string, agentId: string, runId: string): Promise<string> {
  const run = sql.exec<Run>(`SELECT status, started_at, ended_at, actor, billing_model, trace_context_json,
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
  // Legacy runs can still be in flight or awaiting redelivery. Preserve their exact ID sequence.
  let trace: RunTrace;
  if (run?.trace_context_json) {
    trace = JSON.parse(run.trace_context_json);
  } else {
    const digest = await sha256Hex(JSON.stringify([tenantId, agentId, runId ?? crypto.randomUUID()]));
    trace = { traceId: digest.slice(0, 32), rootSpanId: digest.slice(32, 40) + "00000001" };
  }
  const { traceId, rootSpanId } = trace;
  const spans: object[] = [];
  // Number children from the full random root so retries reproduce the same IDs.
  let spanId = rootSpanId;
  function span(name: string, operation: string | undefined, start: number, end: number, fields: Attributes, error?: string) {
    const parentSpanId = spans.length === 0 ? trace.parentSpanId : rootSpanId;
    if (spans.length) {
      do {
        spanId = BigInt.asUintN(64, BigInt("0x" + spanId) + 1n).toString(16).padStart(16, "0");
      } while (spanId === "0000000000000000" || spanId === trace.parentSpanId);
    }
    spans.push({
      traceId, spanId, parentSpanId, name, kind: operation === "chat" ? 3 : 1,
      startTimeUnixNano: String(BigInt(start) * 1_000_000n),
      endTimeUnixNano: String(BigInt(Math.max(start, end)) * 1_000_000n),
      attributes: attributes({
        "camelrun.tenant.id": tenantId, "camelrun.actor": run?.actor, "camelrun.agent.id": agentId,
        "camelrun.run.id": runId, "gen_ai.conversation.id": agentId,
        "gen_ai.operation.name": operation, "error.type": error, ...fields,
      }),
      status: { code: error ? 2 : 1 },
    });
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
