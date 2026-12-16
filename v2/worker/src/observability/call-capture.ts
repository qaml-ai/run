import type { AssistantMessage } from "@earendil-works/pi-ai";
import { defineExtension, GenerationTask, hook, ToolTask, type Extension, type ToolExecutionResult, type ToolHookCall } from "@earendil-works/pi-durable";
import { createKeyedSerializer, logEvent } from "../lib/reliable.ts";
import { outboxBackoffMs } from "../lib/sql-outbox.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import type { Env } from "../types.ts";
import { buildIssueKey, extractToolErrorCode, normalizeError, type NormalizedCause } from "./error-normalizer.ts";
import { buildCallRecord, buildErrorRecord, callRecordId, type CallAnalyticsRecord, type CostStatus, type ErrorAnalyticsRecord, type ObsOutboxEnvelope } from "./records.ts";

export const OBS_PENDING_MAX_ROWS = 1_000;
export const OBS_FLUSH_BATCH_SIZE = 100;
export const OBS_FLUSH_JOB = "agent:obs-flush";
export const OBS_FLUSH_FN = "camelrun_obs_flush";
const SKIPPED_RETRY_MS = 10 * 60_000;
const SKIPPED_RETENTION_MS = 7 * 86_400_000;

type CaptureEnv = Pick<Env, "ANALYTICS_PIPELINE_ENABLED" | "ANALYTICS_CALLS_PIPELINE" | "ANALYTICS_ERRORS_PIPELINE">;

// V2-L74: the runs stream can be enabled without either per-call stream.
export function hasObsCapture(env: CaptureEnv): boolean {
  return env.ANALYTICS_PIPELINE_ENABLED === "true" && !!(env.ANALYTICS_CALLS_PIPELINE || env.ANALYTICS_ERRORS_PIPELINE);
}

const table = `CREATE TABLE IF NOT EXISTS obs_pending_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stream TEXT NOT NULL,
  record_id TEXT NOT NULL,
  run_id TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL,
  ready INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL
);`;
const indexesAndBackoff = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_obs_pending_record_id ON obs_pending_records(stream, record_id);
CREATE INDEX IF NOT EXISTS idx_obs_pending_due ON obs_pending_records(ready, next_attempt_at, id);
CREATE INDEX IF NOT EXISTS idx_obs_pending_run ON obs_pending_records(run_id, stream);
CREATE TABLE IF NOT EXISTS obs_stream_backoff (
  stream TEXT PRIMARY KEY,
  retry_at INTEGER NOT NULL
) WITHOUT ROWID;`;
export const OBS_PENDING_RECORDS_SCHEMA = table + indexesAndBackoff;

// SqlStorage is stable per DO. Only fall back to lazy setup if initialization hasn't succeeded.
const initialized = new WeakSet<SqlStorage>();

export function ensureObsPendingSchema(sql: SqlStorage): void {
  try {
    sql.exec(table);
    if (!sql.exec("PRAGMA table_info(obs_pending_records)").toArray().some(row => row.name === "ready")) {
      sql.exec("ALTER TABLE obs_pending_records ADD COLUMN ready INTEGER NOT NULL DEFAULT 1");
    }
    sql.exec(indexesAndBackoff);
    initialized.add(sql);
  } catch { /* Capture is best effort. */ }
}

export interface ObsRunContext {
  runId: string; tenantId: string; agentId: string; actor: string;
  definitionSlug: string; configHash: string; billingMode: string; byok: boolean;
}
export interface ModelRetryAttemptEvent {
  reason: "reasoning_required" | "origin_unreachable" | "poisoned_image";
  provider: string; model: string; attempt: number; startedAt: number; endedAt: number;
  errorMessage: string; errorCode?: string;
  inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number;
  costUsd?: number; costEstimateUsd?: number; costStatus?: CostStatus;
}
export interface ObsModelBillingPatch {
  costUsd: number; costEstimateUsd: number; costStatus: CostStatus; responseId?: string; providerError?: string;
}

class RunState {
  pendingReq: { startedAt: number; taskId: number } | null = null;
  innerRetry: { rootCallId: string; failedAttempts: number; carriedInput: number; carriedOutput: number;
    carriedCacheRead: number; carriedCacheWrite: number; carriedCostUsd: number } | null = null;
  pendingOuterRetry: { rootCallId: string; attempt: number } | null = null;
  lastModelCallId: string | null = null;
  lastModelCarriedCostUsd = 0;
  pendingBilling: ObsModelBillingPatch | null = null;
  toolStarts = new Map<string, number>();
  toolCosts = new Map<string, number>();
  modelSeq: number;
  constructor(sql: SqlStorage, runId: string) {
    this.modelSeq = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM obs_pending_records WHERE run_id = ? AND stream = 'calls'", runId).one().n;
    // Once a drain has removed rows, the count alone can reuse an already delivered ID.
    try {
      const high = sql.exec<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'obs_pending_records'").toArray()[0];
      if (high && high.seq > this.modelSeq) this.modelSeq = high.seq;
    } catch { /* Some storage adapters expose only application tables. */ }
  }
  nextSeq() { return ++this.modelSeq; }
}

function insertPending(sql: SqlStorage, stream: "calls" | "errors", recordId: string, runId: string, payload: unknown, ready: 0 | 1, now: number) {
  try {
    if (sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM obs_pending_records").one().n >= OBS_PENDING_MAX_ROWS) return;
    sql.exec(`INSERT OR IGNORE INTO obs_pending_records
      (stream, record_id, run_id, payload_json, ready, created_at, attempts, next_attempt_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?)`, stream, recordId, runId, JSON.stringify(payload), ready, now, now);
  } catch {}
}

function identity(ctx: { tenantId: string; agentId: string; runId: string; actor?: string; configHash?: string; definitionSlug?: string }) {
  return { tenant_id: ctx.tenantId, agent_id: ctx.agentId, run_id: ctx.runId, actor: ctx.actor,
    config_hash: ctx.configHash, definition_slug: ctx.definitionSlug };
}
function causeFields(cause: NormalizedCause, tool?: string) {
  return { issue_key: buildIssueKey(cause, tool), layer: cause.layer, category: cause.category,
    retryable: cause.retryable, raw_code: cause.rawCode, provider_error: cause.providerError };
}
function cost(cost_usd: number, cost_estimate_usd: number, cost_status: CostStatus) {
  return { cost_usd, cost_estimate_usd, cost_status };
}

export class ObsCaptureCoordinator {
  private runs = new Map<string, RunState>();
  private readonly sql: SqlStorage;
  private readonly env: CaptureEnv;
  private readonly getRunContext: () => ObsRunContext | null;

  constructor(opts: { sql: SqlStorage; env: CaptureEnv; getRunContext: () => ObsRunContext | null }) {
    this.sql = opts.sql;
    this.env = opts.env;
    this.getRunContext = opts.getRunContext;
  }
  clearRun(runId: string): void { this.runs.delete(runId); }

  private capture(fn: (ctx: ObsRunContext, state: RunState) => void, override?: ObsRunContext | null) {
    try {
      if (!hasObsCapture(this.env)) return;
      const ctx = override ?? this.getRunContext();
      if (!ctx) return;
      let state = this.runs.get(ctx.runId);
      if (!state) {
        if (!initialized.has(this.sql)) ensureObsPendingSchema(this.sql);
        state = new RunState(this.sql, ctx.runId);
        this.runs.set(ctx.runId, state);
      }
      fn(ctx, state);
    } catch { /* Neither hook failures nor storage errors should affect the run. */ }
  }

  private write(ctx: ObsRunContext, started: number, now: number, fields: Parameters<typeof buildCallRecord>[0], cause?: NormalizedCause) {
    if (!this.env.ANALYTICS_CALLS_PIPELINE && !cause) return;
    const call = buildCallRecord({ ...identity(ctx), ...fields, billing_mode: ctx.billingMode, ok: !cause,
      started_at: new Date(started).toISOString(), ended_at: new Date(now).toISOString(), duration_ms: Math.max(0, now - started),
      error_layer: cause?.layer, error_category: cause?.category, error_retryable: cause?.retryable, error_raw_code: cause?.rawCode });
    if (this.env.ANALYTICS_CALLS_PIPELINE) insertPending(this.sql, "calls", call.record_id, ctx.runId, call, 1, now);
    if (!cause || !this.env.ANALYTICS_ERRORS_PIPELINE) return;
    const error = buildErrorRecord({ ...identity(ctx), ...causeFields(cause, call.tool_name), ts: call.ts,
      source: "call", source_id: call.call_id, call_id: call.call_id, provider: call.provider, model: call.model,
      tool_name: call.tool_name, error_summary: call.error_summary, run_status: "running", recovered: false });
    insertPending(this.sql, "errors", error.record_id, ctx.runId, error, 0, now);
  }

  recordModelRetryAttempt(event: ModelRetryAttemptEvent, ctxOverride?: ObsRunContext | null): void {
    this.capture((ctx, state) => {
      const callId = `${ctx.runId}:m:${state.nextSeq()}`;
      const inner = state.innerRetry, outer = state.pendingOuterRetry;
      const retryOf = inner?.rootCallId ?? outer?.rootCallId ?? "";
      const attempt = inner ? inner.failedAttempts + 1 : outer ? outer.attempt + 1 : Math.max(1, event.attempt);
      const usd = event.costUsd ?? 0;
      state.innerRetry = { rootCallId: retryOf || callId, failedAttempts: attempt,
        carriedInput: (inner?.carriedInput ?? 0) + (event.inputTokens ?? 0),
        carriedOutput: (inner?.carriedOutput ?? 0) + (event.outputTokens ?? 0),
        carriedCacheRead: (inner?.carriedCacheRead ?? 0) + (event.cacheReadTokens ?? 0),
        carriedCacheWrite: (inner?.carriedCacheWrite ?? 0) + (event.cacheWriteTokens ?? 0),
        carriedCostUsd: (inner?.carriedCostUsd ?? 0) + usd };
      this.write(ctx, event.startedAt, event.endedAt, {
        call_kind: "model", call_id: callId, attempt, retry_of: retryOf, provider: event.provider, model: event.model,
        input_tokens: event.inputTokens, output_tokens: event.outputTokens, cache_read_tokens: event.cacheReadTokens,
        cache_write_tokens: event.cacheWriteTokens, stop_reason: "error", error_summary: event.errorMessage,
        ...cost(ctx.byok ? 0 : usd, event.costEstimateUsd ?? usd, ctx.byok ? "free" : event.costStatus ?? (usd > 0 ? "billed" : "free")),
      }, normalizeError({ source: "model", code: event.errorCode ?? "model_error", message: event.errorMessage }));
    }, ctxOverride);
  }

  onBeforeRequest(taskId: number, now = Date.now()): void {
    this.capture((_, state) => {
      state.pendingReq = { startedAt: now, taskId };
      state.pendingBilling = null;
    });
  }

  onAfterResponse(message: AssistantMessage, _taskId: number, now = Date.now()): void {
    this.capture((ctx, state) => {
      const started = state.pendingReq?.startedAt ?? now;
      const inner = state.innerRetry, outer = state.pendingOuterRetry, patch = state.pendingBilling;
      state.pendingReq = state.innerRetry = state.pendingOuterRetry = state.pendingBilling = null;
      const attempt = (inner?.failedAttempts ?? outer?.attempt ?? 0) + 1;
      const retryOf = inner?.rootCallId ?? outer?.rootCallId ?? "";
      const { usage, stopReason, provider, model, errorMessage } = message;
      const input = Math.max(0, (usage?.input ?? 0) - (inner?.carriedInput ?? 0));
      const output = Math.max(0, (usage?.output ?? 0) - (inner?.carriedOutput ?? 0));
      const carriedCost = inner?.carriedCostUsd ?? 0;
      const usd = Math.max(0, (usage?.cost?.total ?? 0) - carriedCost);
      const billing = ctx.byok ? cost(0, usd, "free")
        : patch ? cost(
            patch.costStatus === "pending" ? 0 : Math.max(0, patch.costUsd - carriedCost),
            Math.max(0, patch.costEstimateUsd - carriedCost),
            patch.costStatus,
          )
        : usd > 0 ? cost(usd, usd, provider === "openrouter" ? "estimated" : "billed")
        : cost(0, 0, input + output > 0 ? "unpriced" : "free");
      const cause = stopReason === "error" || stopReason === "aborted" ? normalizeError({
        source: "model", message: errorMessage, providerError: (message as { providerError?: string }).providerError,
        code: stopReason === "aborted" ? "cancelled" : message.rawStopReason === "content_filter" ? "content_filter" : "model_error",
      }) : undefined;
      const callId = `${ctx.runId}:m:${state.nextSeq()}`;
      state.lastModelCallId = callId;
      state.lastModelCarriedCostUsd = carriedCost;
      if (cause) state.pendingOuterRetry = { rootCallId: retryOf || callId, attempt };
      this.write(ctx, started, now, { call_kind: "model", call_id: callId, attempt, retry_of: retryOf, provider, model,
        input_tokens: input, output_tokens: output, stop_reason: stopReason, error_summary: cause && errorMessage,
        cache_read_tokens: Math.max(0, (usage?.cacheRead ?? 0) - (inner?.carriedCacheRead ?? 0)),
        cache_write_tokens: Math.max(0, (usage?.cacheWrite ?? 0) - (inner?.carriedCacheWrite ?? 0)), ...billing }, cause);
    });
  }

  private patchCost(tenantId: string, runId: string, callId: string, billing: ReturnType<typeof cost>): boolean {
    const recId = callRecordId(tenantId, runId, callId);
    const row = this.sql.exec<{ payload_json: string }>("SELECT payload_json FROM obs_pending_records WHERE stream = 'calls' AND record_id = ?", recId).toArray()[0];
    if (!row) return false;
    const record: CallAnalyticsRecord = JSON.parse(row.payload_json);
    this.sql.exec("UPDATE obs_pending_records SET payload_json = ? WHERE stream = 'calls' AND record_id = ?",
      JSON.stringify({ ...record, ...billing }), recId);
    return true;
  }

  recordModelBilling(patch: ObsModelBillingPatch): void {
    if (!this.env.ANALYTICS_CALLS_PIPELINE) return;
    this.capture((ctx, state) => {
      if (!state.pendingReq && state.lastModelCallId) {
        const carried = state.lastModelCarriedCostUsd;
        this.patchCost(ctx.tenantId, ctx.runId, state.lastModelCallId, cost(
          ctx.byok || patch.costStatus === "pending" ? 0 : Math.max(0, patch.costUsd - carried),
          Math.max(0, patch.costEstimateUsd - carried),
          ctx.byok ? "free" : patch.costStatus,
        ));
      } else state.pendingBilling = patch;
    });
  }

  onBeforeTool(call: ToolHookCall, now = Date.now()): void {
    this.capture((_, state) => state.toolStarts.set(call.id, now));
  }

  onToolCost(callId: string | undefined, costUsd: number): void {
    if (!this.env.ANALYTICS_CALLS_PIPELINE || !callId || !Number.isFinite(costUsd) || costUsd <= 0) return;
    this.capture((ctx, state) => {
      if (!this.patchCost(ctx.tenantId, ctx.runId, callId, cost(costUsd, costUsd, "billed"))) state.toolCosts.set(callId, costUsd);
    });
  }

  onAfterTool(call: ToolHookCall, result: ToolExecutionResult, now = Date.now()): void {
    this.capture((ctx, state) => {
      const started = state.toolStarts.get(call.id) ?? now;
      const usd = state.toolCosts.get(call.id) ?? 0;
      state.toolStarts.delete(call.id);
      state.toolCosts.delete(call.id);
      const message = result.isError ? result.output?.filter(b => b.type === "text").map(b => b.text).join("\n").trim() || "tool_execution failed" : undefined;
      this.write(ctx, started, now, { call_kind: "tool", call_id: call.id, parent_call_id: call.parent?.callId ?? "",
        tool_name: call.name, attempt: 1, error_summary: message, ...cost(usd, usd, usd > 0 ? "billed" : "free") },
        result.isError ? normalizeError({ source: "tool", toolName: call.name, message }) : undefined);
    });
  }
}

export function createCamelRunObservabilityExtension(coordinator: ObsCaptureCoordinator): Extension {
  return defineExtension({ name: "camelrun-observability", hooks: [
    hook(GenerationTask, {
      beforeRequest(_req, api) { coordinator.onBeforeRequest(api.taskId); return undefined; },
      afterResponse(message, api) { coordinator.onAfterResponse(message, api.taskId); },
    }),
    hook(ToolTask, {
      beforeTool(call) { coordinator.onBeforeTool(call); return undefined; },
      afterTool(call, result) { coordinator.onAfterTool(call, result); return undefined; },
    }),
  ] });
}

function normalizeRunFailure(code?: string | null, message?: string | null, providerError?: string | null): NormalizedCause {
  const inferred = normalizeError({ code, message, providerError });
  if (inferred.layer !== "api") return inferred;
  return normalizeError({ code, message, providerError, source: "harness" });
}

export function finalizeRunObsRecords(sql: SqlStorage, env: CaptureEnv, input: {
  tenantId: string; agentId: string; runId: string; status: "completed" | "failed" | "cancelled";
  errorCode?: string | null; errorMessage?: string | null; providerError?: string | null;
  model?: string; actor?: string; configHash?: string; definitionSlug?: string; ts?: string;
}): void {
  if (env.ANALYTICS_PIPELINE_ENABLED !== "true" || !env.ANALYTICS_ERRORS_PIPELINE) return;
  try {
    if (!initialized.has(sql)) ensureObsPendingSchema(sql);
    const cause = input.status === "failed" ? normalizeRunFailure(input.errorCode, input.errorMessage, input.providerError) : undefined;
    const toolCode = extractToolErrorCode(input.errorMessage ?? undefined);
    let matched = false;
    const rows = sql.exec<{ id: number; payload_json: string }>(
      "SELECT id, payload_json FROM obs_pending_records WHERE run_id = ? AND stream = 'errors'", input.runId).toArray();
    for (const row of rows) {
      try {
        const error: ErrorAnalyticsRecord = JSON.parse(row.payload_json);
        error.recovered = input.status === "completed";
        error.run_status = input.status;
        if (cause && (!error.tool_name || toolCode === cause.rawCode) && error.layer === cause.layer &&
          (error.category === cause.category || (cause.layer === "model" && error.layer === "model")) &&
          (error.raw_code === cause.rawCode || cause.rawCode === "run_failed" || cause.rawCode === "model_error")) {
          matched = true;
        }
        sql.exec("UPDATE obs_pending_records SET payload_json = ?, ready = 1 WHERE id = ?", JSON.stringify(error), row.id);
      } catch { /* Keep releasing other errors. */ }
    }
    if (!cause || matched) return;
    const error = buildErrorRecord({ ...identity(input), ...causeFields(cause), ts: input.ts, model: input.model,
      source: "run", source_id: input.runId, recovered: false, run_status: "failed",
      error_summary: input.errorMessage || cause.rawCode });
    insertPending(sql, "errors", error.record_id, input.runId, error, 1, Date.now());
  } catch {}
}

// A run completion and an alarm can overlap while TenantDO accepts the first stream.
const drains = createKeyedSerializer<SqlStorage>();
type DrainOptions = { sql: SqlStorage; env: Env; tenantId: string; now?: number };
export function drainAgentObsRecords(opts: DrainOptions): Promise<number | null> {
  return drains.run(opts.sql, () => drainBatch(opts));
}

async function drainBatch(opts: DrainOptions): Promise<number | null> {
  const { sql, env, tenantId, now = Date.now() } = opts;
  if (env.ANALYTICS_PIPELINE_ENABLED !== "true" || !env.TENANT_DO) return null;
  try {
    if (!initialized.has(sql)) ensureObsPendingSchema(sql);
    sql.exec("UPDATE obs_pending_records SET ready = 1 WHERE stream = 'errors' AND ready = 0 AND created_at <= ?", now - 3 * 3600_000);
    const due = sql.exec<{ id: number; stream: "calls" | "errors"; payload_json: string; attempts: number }>(
      `SELECT id, stream, payload_json, attempts FROM obs_pending_records WHERE ready = 1 AND next_attempt_at <= ?
       AND stream NOT IN (SELECT stream FROM obs_stream_backoff WHERE retry_at > ?)
       ORDER BY next_attempt_at ASC, id ASC LIMIT ?`, now, now, OBS_FLUSH_BATCH_SIZE).toArray();
    for (const [stream, rows] of Map.groupBy(due, row => row.stream)) {
      let skipped = false;
      try {
        const envelopes: ObsOutboxEnvelope[] = rows.map(row => ({ stream: row.stream, record: JSON.parse(row.payload_json) }));
        const { enqueued, deduplicated, dropped } = await getTenantStub(env, tenantId).enqueueObsRecords(envelopes);
        // V2-L79: an older TenantDO without this binding returns three zeroes.
        // Share one retry deadline across the backlog and new arrivals. Neither
        // the send attempts nor the per-record due index change while we wait.
        skipped = enqueued === 0 && deduplicated === 0 && dropped === 0;
        if (skipped) {
          sql.exec(`INSERT INTO obs_stream_backoff (stream, retry_at) VALUES (?, ?)
            ON CONFLICT(stream) DO UPDATE SET retry_at = excluded.retry_at`, stream, now + SKIPPED_RETRY_MS);
          const expired = sql.exec(`DELETE FROM obs_pending_records
            WHERE stream = ? AND ready = 1 AND created_at <= ? RETURNING id`, stream, now - SKIPPED_RETENTION_MS).toArray();
          if (expired.length) logEvent("obs_pending_expired", { stream, count: expired.length }, { level: "warn" });
          continue;
        }
        if (enqueued + deduplicated + dropped !== rows.length) throw new Error("Incomplete observation acknowledgement");
        sql.exec(`DELETE FROM obs_pending_records WHERE id IN (${rows.map(() => "?").join(",")})`, ...rows.map(row => row.id));
      } catch {
        // Even a local storage failure after a skip must not charge a send.
        if (skipped) return now + SKIPPED_RETRY_MS;
        for (const row of rows) {
          const attempts = row.attempts + 1;
          if (attempts >= 12) sql.exec("DELETE FROM obs_pending_records WHERE id = ?", row.id);
          else sql.exec("UPDATE obs_pending_records SET attempts = ?, next_attempt_at = ? WHERE id = ?",
            attempts, now + outboxBackoffMs(attempts), row.id);
        }
      }
    }
    return sql.exec<{ due: number | null }>(`SELECT MIN(MAX(next_attempt_at, COALESCE(retry_at, 0))) AS due
      FROM obs_pending_records LEFT JOIN obs_stream_backoff USING (stream) WHERE ready = 1`).one().due;
  } catch { return null; }
}
