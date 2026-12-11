// AgentDO ops stats, run overviews, health stats and transcripts.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import type { Agent } from "./context.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { concreteModelId } from "../model-ids.ts";
import type { RunRecord } from "../types.ts";
import type { OpsHealthRun } from "./shared.ts";
import type { getHistory } from "./history.ts";
import { materializeRunRecord } from "./runs.ts";

export async function getOpsRunStats(t: Agent, fromMs: number, untilMs: number): Promise<{
    responses: number;
    endUsers: number;
    lastAt: number | null;
  }> {
  t.ensureSql();
  const row = t.ctx.storage.sql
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
}

/**
 * Operator triage (`ops-transcripts.ts`): run counts by status and the newest runs' outcomes, without prompts,
 * answers or tool output. Read-only; the caller has already scoped the agent to its tenant.
 */
export async function getOpsRunsOverview(t: Agent, limit = 20): Promise<{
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
  }> {
  t.ensureSql();
  const cfg = t.requireConfig();
  const sql = t.ctx.storage.sql;
  const counts: Record<string, number> = {};
  for (const row of sql.exec<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM runs GROUP BY status")) {
    counts[row.status] = Number(row.n);
  }
  const rows = sql
    .exec<{
      id: string;
      status: string;
      started_at: number;
      ended_at: number | null;
      batched_into: string | null;
      error_json: string | null;
      tool_calls_json: string;
      files_changed_count: number;
      usage_json: string;
    }>(
      `SELECT id, status, started_at, ended_at, batched_into, error_json, tool_calls_json,
              json_array_length(files_changed_json) AS files_changed_count, usage_json
         FROM runs ORDER BY started_at DESC, rowid DESC LIMIT ?1`,
      Math.max(1, Math.min(100, Math.floor(limit))),
    )
    .toArray();
  const recent = rows.map((row) => {
    const liveOverlay =
      row.status === "running" || row.status === "input_required"
        ? t.piEngine?.getActiveRunOverlay(row.id) ?? null
        : null;
    const rawError = row.error_json ? (JSON.parse(row.error_json) as { code: string; providerError?: string }) : null;
    const toolCalls = liveOverlay
      ? liveOverlay.toolCalls
      : (JSON.parse(row.tool_calls_json) as Array<{ ok?: boolean }>);
    let toolErrors = 0;
    for (const call of toolCalls) {
      if (!call.ok) toolErrors++;
    }
    return {
      id: row.id,
      status: row.status,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      batchedInto: row.batched_into,
      error: rawError ? { code: rawError.code, ...(rawError.providerError ? { providerError: rawError.providerError } : {}) } : null,
      toolCalls: toolCalls.length,
      toolErrors,
      filesChanged: liveOverlay ? liveOverlay.filesChanged.length : Number(row.files_changed_count ?? 0),
      costUsd: liveOverlay ? liveOverlay.usage.costUsd : (JSON.parse(row.usage_json) as { costUsd: number }).costUsd,
    };
  });
  return { tenantId: cfg.tenantId, counts, recent };
}

/**
 * Customer health (`customer-health.ts`): this agent's runs since `since` as counts only, from the stored run rows.
 * Status counts, failed runs by error code, tool calls and failed tool calls per tool name (a shell command's
 * nonzero exit is a failed call), runs whose last tool call failed, cost, active UTC days, and the agent's first and
 * newest runs as status and error code. No prompts, answers, arguments or tool output. Followers (`batched_into`)
 * mirror another run and are not counted.
 */
export async function getOpsHealthStats(t: Agent, opts: { since: number; sequence?: number }): Promise<{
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
  }> {
  t.ensureSql();
  const cfg = t.requireConfig();
  const sql = t.ctx.storage.sql;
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
  const afterCond = `status IN ('completed', 'failed', 'cancelled') AND json_array_length(tool_calls_json) > 0 AND NOT json_extract(tool_calls_json, '$[#-1].ok')`;
  const totals = sql.exec<{ cost: number | null; last_at: number | null; after_runs: number; after_failed: number }>(
    `SELECT SUM(COALESCE(json_extract(usage_json, '$.costUsd'), 0)) AS cost,
              MAX(COALESCE(ended_at, started_at)) AS last_at,
              COALESCE(SUM(CASE WHEN ${afterCond} THEN 1 ELSE 0 END), 0) AS after_runs,
              COALESCE(SUM(CASE WHEN status = 'failed' AND ${afterCond} THEN 1 ELSE 0 END), 0) AS after_failed
       FROM runs WHERE batched_into IS NULL AND started_at >= ?1`, since,
  ).one();
  const allTime = sql.exec<{ first_at: number | null; ever_completed: number }>(
    `SELECT (SELECT MIN(started_at) FROM runs WHERE batched_into IS NULL) AS first_at,
              EXISTS (SELECT 1 FROM runs WHERE batched_into IS NULL AND status = 'completed') AS ever_completed`,
  ).one();
  const activeDays: string[] = [];
  const runsByDay: Record<string, number> = {};
  for (const row of sql.exec<{ day: string; n: number }>(
    `SELECT strftime('%Y-%m-%d', started_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM runs
       WHERE batched_into IS NULL AND started_at >= ?1 GROUP BY day ORDER BY day LIMIT 400`, since,
  )) {
    activeDays.push(row.day);
    runsByDay[row.day] = Number(row.n);
  }
  const models: Record<string, { runs: number; failed: number; costUsd: number }> = {};
  const agentModel = !requestsDefaultModel(cfg.model) ? cfg.model : null;
  for (const row of sql.exec<{ model: string | null; runs: number; failed: number; cost: number | null }>(
    `SELECT billing_model AS model, COUNT(*) AS runs, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
              SUM(COALESCE(json_extract(usage_json, '$.costUsd'), 0)) AS cost
       FROM runs WHERE batched_into IS NULL AND started_at >= ?1 GROUP BY billing_model`, since,
  )) {
    const known = !requestsDefaultModel(row.model) ? row.model! : agentModel;
    const name = known ? concreteModelId(known, t.env) : "camelrun/default";
    const entry = models[name] ?? { runs: 0, failed: 0, costUsd: 0 };
    entry.runs += Number(row.runs);
    entry.failed += Number(row.failed ?? 0);
    entry.costUsd += Number(row.cost ?? 0);
    models[name] = entry;
  }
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
    endedAfterToolFailure: { runs: Number(totals.after_runs), failed: Number(totals.after_failed) },
    costUsd: Number(totals.cost ?? 0),
    activeDays,
    runsByDay,
    models,
    everCompleted: Number(allTime.ever_completed) === 1,
    firstRunAt: allTime.first_at === null ? null : Number(allTime.first_at),
    lastRunAt: totals.last_at === null ? null : Number(totals.last_at),
    first: sequence("ASC", 0),
    recent: sequence("DESC", since).reverse(),
  };
}

/**
 * Operator transcript read (`ops-transcripts.ts`, which redacts and audits): one page of history, or of one run's
 * messages. A run's page scans forward from the run's first entry (or `after`) and stops at `limit` messages, at
 * the next run's first message, at the end of history or after scanning a bounded number of entries; `nextAfter`
 * continues it and `done` says nothing of the run is left.
 */
export async function getOpsTranscriptPage(t: Agent, opts: { runId?: string | null; after?: number; limit?: number }): Promise<{
    tenantId: string;
    run: RunRecord | null;
    messages: Awaited<ReturnType<typeof getHistory>>["messages"];
    nextAfter: number;
    done: boolean;
  }> {
  t.ensureSql();
  const cfg = t.requireConfig();
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
  const after = Math.max(0, Math.floor(opts.after ?? 0));
  if (!opts.runId) {
    const page = await t.getHistory({ after, limit });
    return { tenantId: cfg.tenantId, run: null, messages: page.messages, nextAfter: page.nextAfter, done: page.messages.length < limit };
  }
  const run = materializeRunRecord(t, opts.runId);
  const baseline = t.ctx.storage.sql
    .exec<{ baseline_entry_id: number | null }>("SELECT baseline_entry_id FROM runs WHERE id = ?1", run.id)
    .toArray()[0]?.baseline_entry_id;
  let cursor = Math.max(after, baseline ?? 0);
  const terminal = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
  const messages: Awaited<ReturnType<typeof getHistory>>["messages"] = [];
  const chunk = 200;
  for (let scanned = 0; scanned < 2000; scanned += chunk) {
    const page = await t.getHistory({ after: cursor, limit: chunk });
    for (const message of page.messages) {
      if (message.runId === run.id) {
        messages.push(message);
        cursor = message.seq;
        if (messages.length >= limit) return { tenantId: cfg.tenantId, run, messages, nextAfter: cursor, done: false };
        continue;
      }
      // A finished run's messages are contiguous: the next run's prompt ends it.
      if (terminal && messages.length > 0 && message.role === "user" && message.runId) {
        return { tenantId: cfg.tenantId, run, messages, nextAfter: cursor, done: true };
      }
      cursor = message.seq;
    }
    if (page.messages.length < chunk) return { tenantId: cfg.tenantId, run, messages, nextAfter: cursor, done: terminal };
  }
  return { tenantId: cfg.tenantId, run, messages, nextAfter: cursor, done: false };
}
