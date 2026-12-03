import * as Effect from "effect/Effect";
import type { MappedHistoryResult } from "../pi/migrate.ts";
import { concreteModelId } from "../pi/models.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import type { AgentConfig, Env, RunRecord } from "../types.ts";

type MaterializeRunRecord = (runId: string) => RunRecord;

interface TranscriptHost {
  materializeRunRecord: MaterializeRunRecord;
  getHistory(opts: { after: number; limit: number }): Promise<MappedHistoryResult>;
}

export interface OpsHealthOptions {
  since: number;
  sequence?: number;
}

export interface OpsTranscriptOptions {
  runId?: string | null;
  after?: number;
  limit?: number;
}

/** One run in `getOpsHealthStats`: when, how it ended and its error code. No content. */
export interface OpsHealthRun {
  id: string;
  startedAt: number;
  status: string;
  errorCode: string | null;
  /** The run's last tool call failed. */
  lastToolFailed: boolean;
}

export interface OpsRunStats {
  responses: number;
  endUsers: number;
  lastAt: number | null;
}

export const getOpsRunStats = Effect.fn("AgentOps.getOpsRunStats")(function*(
  sql: SqlStorage, fromMs: number, untilMs: number,
): Effect.fn.Return<OpsRunStats> {
  const row = sql
    .exec<{ responses: number; end_users: number; last_at: number | null }>(
      `SELECT COUNT(*) AS responses,
              COUNT(DISTINCT CASE WHEN actor IS NOT NULL AND actor != '' THEN actor END) AS end_users,
              MAX(started_at) AS last_at
       FROM runs
       WHERE started_at >= ?1
         AND started_at < ?2
         AND (
           status IN ('completed', 'input_required')
           OR (
             status != 'cancelled'
             AND (
               COALESCE(CAST(json_extract(usage_json, '$.inputTokens') AS INTEGER), 0) > 0
               OR COALESCE(CAST(json_extract(usage_json, '$.outputTokens') AS INTEGER), 0) > 0
             )
           )
         )`,
      fromMs,
      untilMs,
    )
    .one();
  return {
    responses: Number(row.responses ?? 0),
    endUsers: Number(row.end_users ?? 0),
    lastAt: row.last_at !== null ? Number(row.last_at) : null,
  };
});

export interface OpsRunsOverview {
  tenantId: string;
  counts: Record<string, number>;
  recent: Array<{
    id: string;
    status: string;
    startedAt: number;
    endedAt: number | null;
    batchedInto: string | null;
    error: { code: string; providerError?: string } | null;
    toolCalls: number;
    toolErrors: number;
    filesChanged: number;
    costUsd: number;
  }>;
}

export const getOpsRunsOverview = Effect.fn("AgentOps.getOpsRunsOverview")(function*(
  sql: SqlStorage, tenantId: string, materializeRunRecord: MaterializeRunRecord, limit: number,
): Effect.fn.Return<OpsRunsOverview> {
  const counts: Record<string, number> = {};
  for (const row of sql.exec<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM runs GROUP BY status")) {
    counts[row.status] = Number(row.n);
  }
  const ids = sql
    .exec<{ id: string }>("SELECT id FROM runs ORDER BY started_at DESC, rowid DESC LIMIT ?1", Math.max(1, Math.min(100, Math.floor(limit))))
    .toArray();
  const recent = ids.map(({ id }) => {
    const run = materializeRunRecord(id);
    return {
      id: run.id,
      status: run.status,
      startedAt: run.startedAt,
      endedAt: run.endedAt ?? null,
      batchedInto: run.batchedInto,
      error: run.error ? { code: run.error.code, ...(run.error.providerError ? { providerError: run.error.providerError } : {}) } : null,
      toolCalls: run.toolCalls.length,
      toolErrors: run.toolCalls.filter((call) => !call.ok).length,
      filesChanged: run.filesChanged.length,
      costUsd: run.usage.costUsd,
    };
  });
  return { tenantId, counts, recent };
});

export interface OpsHealthStats {
  tenantId: string;
  byStatus: Record<string, number>;
  failedByCode: Record<string, number>;
  tools: Record<string, { calls: number; failed: number }>;
  endedAfterToolFailure: { runs: number; failed: number };
  costUsd: number;
  activeDays: string[];
  /** Runs started per UTC day in the window. */
  runsByDay: Record<string, number>;
  /** Runs, failed runs and cost per model in the window (the model billed, else the agent's, default resolved). */
  models: Record<string, { runs: number; failed: number; costUsd: number }>;
  /** Any run of this agent ever completed. */
  everCompleted: boolean;
  firstRunAt: number | null;
  lastRunAt: number | null;
  first: OpsHealthRun[];
  recent: OpsHealthRun[];
}

export const getOpsHealthStats = Effect.fn("AgentOps.getOpsHealthStats")(function*(
  sql: SqlStorage, cfg: AgentConfig, env: Env, opts: OpsHealthOptions,
): Effect.fn.Return<OpsHealthStats> {
  const since = Math.max(0, Math.floor(opts.since));
  const take = Math.max(1, Math.min(50, Math.floor(opts.sequence ?? 10)));
  const byStatus: Record<string, number> = {};
  for (const row of sql.exec<{ status: string; n: number }>(
    "SELECT status, COUNT(*) AS n FROM runs WHERE batched_into IS NULL AND started_at >= ?1 GROUP BY status", since,
  )) byStatus[row.status] = Number(row.n);
  const failedByCode: Record<string, number> = {};
  for (const row of sql.exec<{ code: string | null; n: number }>(
    `SELECT json_extract(error_json, '$.code') AS code, COUNT(*) AS n FROM runs
     WHERE batched_into IS NULL AND started_at >= ?1 AND status = 'failed' GROUP BY code`, since,
  )) failedByCode[row.code || "unknown"] = (failedByCode[row.code || "unknown"] ?? 0) + Number(row.n);
  const tools: Record<string, { calls: number; failed: number }> = {};
  for (const row of sql.exec<{ name: string | null; calls: number; failed: number }>(
    `SELECT json_extract(tc.value, '$.name') AS name, COUNT(*) AS calls,
            SUM(CASE WHEN json_extract(tc.value, '$.ok') THEN 0 ELSE 1 END) AS failed
     FROM runs, json_each(runs.tool_calls_json) AS tc
     WHERE runs.batched_into IS NULL AND runs.started_at >= ?1 GROUP BY name`, since,
  )) {
    const name = row.name || "unknown";
    const entry = tools[name] ?? { calls: 0, failed: 0 };
    entry.calls += Number(row.calls);
    entry.failed += Number(row.failed);
    tools[name] = entry;
  }
  const after = sql.exec<{ runs: number; failed: number }>(
    `SELECT COUNT(*) AS runs, COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed FROM runs
     WHERE batched_into IS NULL AND started_at >= ?1 AND status IN ('completed', 'failed', 'cancelled')
       AND json_array_length(tool_calls_json) > 0 AND NOT json_extract(tool_calls_json, '$[#-1].ok')`, since,
  ).one();
  const totals = sql.exec<{ cost: number | null; first_at: number | null; last_at: number | null }>(
    `SELECT SUM(COALESCE(json_extract(usage_json, '$.costUsd'), 0)) AS cost, MIN(started_at) AS first_at,
            MAX(COALESCE(ended_at, started_at)) AS last_at
     FROM runs WHERE batched_into IS NULL AND started_at >= ?1`, since,
  ).one();
  const firstEver = sql.exec<{ first_at: number | null }>("SELECT MIN(started_at) AS first_at FROM runs WHERE batched_into IS NULL").one();
  const activeDays = sql.exec<{ day: string }>(
    `SELECT DISTINCT strftime('%Y-%m-%d', started_at / 1000, 'unixepoch') AS day FROM runs
     WHERE batched_into IS NULL AND started_at >= ?1 ORDER BY day LIMIT 400`, since,
  ).toArray().map((row) => row.day);
  const runsByDay: Record<string, number> = {};
  for (const row of sql.exec<{ day: string; n: number }>(
    `SELECT strftime('%Y-%m-%d', started_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM runs
     WHERE batched_into IS NULL AND started_at >= ?1 GROUP BY day ORDER BY day LIMIT 400`, since,
  )) runsByDay[row.day] = Number(row.n);
  const models: Record<string, { runs: number; failed: number; costUsd: number }> = {};
  const agentModel = !requestsDefaultModel(cfg.model) ? cfg.model : null;
  for (const row of sql.exec<{ model: string | null; runs: number; failed: number; cost: number | null }>(
    `SELECT billing_model AS model, COUNT(*) AS runs, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
            SUM(COALESCE(json_extract(usage_json, '$.costUsd'), 0)) AS cost
     FROM runs WHERE batched_into IS NULL AND started_at >= ?1 GROUP BY billing_model`, since,
  )) {
    const known = !requestsDefaultModel(row.model) ? row.model! : agentModel;
    const name = known ? concreteModelId(known, env) : "camelrun/default";
    const entry = models[name] ?? { runs: 0, failed: 0, costUsd: 0 };
    entry.runs += Number(row.runs);
    entry.failed += Number(row.failed ?? 0);
    entry.costUsd += Number(row.cost ?? 0);
    models[name] = entry;
  }
  const everCompleted = sql.exec<{ n: number }>(
    "SELECT COUNT(*) AS n FROM (SELECT 1 FROM runs WHERE batched_into IS NULL AND status = 'completed' LIMIT 1)",
  ).one().n > 0;
  const sequence = (order: "ASC" | "DESC", from: number) => sql.exec<{ id: string; started_at: number; status: string; code: string | null; last_tool_failed: number }>(
    `SELECT id, started_at, status, json_extract(error_json, '$.code') AS code,
            CASE WHEN json_array_length(tool_calls_json) > 0 AND NOT json_extract(tool_calls_json, '$[#-1].ok') THEN 1 ELSE 0 END AS last_tool_failed
     FROM runs WHERE batched_into IS NULL AND started_at >= ?1 ORDER BY started_at ${order}, rowid ${order} LIMIT ?2`, from, take,
  ).toArray().map((row) => ({
    id: row.id, startedAt: Number(row.started_at), status: row.status, errorCode: row.code ?? null, lastToolFailed: Number(row.last_tool_failed) === 1,
  }));
  return {
    tenantId: cfg.tenantId,
    byStatus,
    failedByCode,
    tools,
    endedAfterToolFailure: { runs: Number(after.runs), failed: Number(after.failed) },
    costUsd: Number(totals.cost ?? 0),
    activeDays,
    runsByDay,
    models,
    everCompleted,
    firstRunAt: firstEver.first_at === null ? null : Number(firstEver.first_at),
    lastRunAt: totals.last_at === null ? null : Number(totals.last_at),
    first: sequence("ASC", 0),
    recent: sequence("DESC", since).reverse(),
  };
});

export interface OpsTranscriptPage {
  tenantId: string;
  run: RunRecord | null;
  messages: MappedHistoryResult["messages"];
  nextAfter: number;
  done: boolean;
}

export const getOpsTranscriptPage = Effect.fn("AgentOps.getOpsTranscriptPage")(function*(
  sql: SqlStorage, tenantId: string, host: TranscriptHost, opts: OpsTranscriptOptions,
): Effect.fn.Return<OpsTranscriptPage> {
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
  const after = Math.max(0, Math.floor(opts.after ?? 0));
  if (!opts.runId) {
    const page = yield* Effect.promise(() => host.getHistory({ after, limit }));
    return { tenantId, run: null, messages: page.messages, nextAfter: page.nextAfter, done: page.messages.length < limit };
  }
  const run = host.materializeRunRecord(opts.runId);
  const baseline = sql
    .exec<{ baseline_entry_id: number | null }>("SELECT baseline_entry_id FROM runs WHERE id = ?1", run.id)
    .toArray()[0]?.baseline_entry_id;
  let cursor = Math.max(after, baseline ?? 0);
  const terminal = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
  const messages: MappedHistoryResult["messages"] = [];
  const chunk = 200;
  for (let scanned = 0; scanned < 2000; scanned += chunk) {
    const page = yield* Effect.promise(() => host.getHistory({ after: cursor, limit: chunk }));
    for (const message of page.messages) {
      if (message.runId === run.id) {
        messages.push(message);
        cursor = message.seq;
        if (messages.length >= limit) return { tenantId, run, messages, nextAfter: cursor, done: false };
        continue;
      }
      // A finished run's messages are contiguous: the next run's prompt ends it.
      if (terminal && messages.length > 0 && message.role === "user" && message.runId) {
        return { tenantId, run, messages, nextAfter: cursor, done: true };
      }
      cursor = message.seq;
    }
    if (page.messages.length < chunk) return { tenantId, run, messages, nextAfter: cursor, done: terminal };
  }
  return { tenantId, run, messages, nextAfter: cursor, done: false };
});
