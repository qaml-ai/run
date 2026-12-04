import * as Effect from "effect/Effect";
import type { AgentDO } from "../agent-do.ts";
import { NotFoundError, runApiEffect } from "../effect/errors.ts";
import type { PiAgentEngine } from "../pi/agent-engine.ts";
import type { MappedHistoryResult } from "../pi/migrate.ts";
import { concreteModelId } from "../pi/models.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { getTenantStub } from "../tenant-do.ts";
import { ApiError, type AgentConfig, type Env, type StoredMessage, type RunRecord } from "../types.ts";
import { isTerminalRunStatus } from "./runs.ts";
import { readRuntimeValue, writeRuntimeValue } from "./storage.ts";

/** runtime_kv `import_source:<sourceAgentId>`: how far `importHistory` got appending that source agent's history. */
interface SourceImportProgress {
  state: "pending" | "done";
  /** The last source seq appended; null before the first chunk. */
  lastSeq: number | null;
  /** The source's compaction summary is in. */
  compacted: boolean;
  /** This agent's message count after the last recorded chunk; null before the append started. */
  count: number | null;
}

/**
 * Splits messages exactly as `PiAgentEngine.importV1Messages` batches them (100 rows or 2 MB, never before a tool
 * result), so each chunk passed to it commits in one transaction.
 */
function importChunks(messages: readonly StoredMessage[]): StoredMessage[][] {
  const chunks: StoredMessage[][] = [];
  let current: StoredMessage[] = [];
  let bytes = 0;
  for (const msg of messages) {
    const size = JSON.stringify(msg.content ?? {}).length;
    if (current.length > 0 && msg.role !== "tool" && (current.length >= 100 || bytes + size > 2 * 1024 * 1024)) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(msg);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export interface ImportHistoryInput {
  messages?: StoredMessage[];
  append?: boolean;
  compaction?: { id: string; upToSeq: number; summary: string; createdAt: number } | null;
  appendFromAgentId?: string | null;
}

export interface ImportHistoryResult {
  imported: number;
  appendedFromSource: number;
  alreadyImported: boolean;
  messageCount: number;
  sourceAppend: "appended" | "already_appended" | "skipped_existing_history" | null;
}

interface ImportHost {
  env: Env;
  sql(): SqlStorage;
  engine(): PiAgentEngine;
  source(id: string): Pick<AgentDO, "getHistory">;
}

export class AgentHistoryImport {
  private readonly host: ImportHost;

  constructor(host: ImportHost) {
    this.host = host;
  }

  run(cfg: AgentConfig, body: ImportHistoryInput): Promise<ImportHistoryResult> {
    return runApiEffect(this.importHistory(cfg, body));
  }

  /**
   * The source half of `importHistory` is tracked in runtime_kv under `import_source:<sourceAgentId>`, apart from the
   * supplied messages: `pending` once this agent has committed to appending that source, with the last source seq
   * appended and the destination message count after it; `done` when the whole source is in. A retry finishes a
   * pending append from where it stopped and never appends a done one again.
   */
  private readonly importHistory = Effect.fn("AgentHistory.import")(function*(
    this: AgentHistoryImport, cfg: AgentConfig, body: ImportHistoryInput,
  ): Effect.fn.Return<ImportHistoryResult, NotFoundError> {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const engine = this.host.engine();

    // Resolve the source before anything is written: an unknown source is a 404 with this agent unchanged.
    const sourceRef = body.appendFromAgentId?.trim();
    let sourceId: string | null = null;
    if (sourceRef && sourceRef !== cfg.id && sourceRef !== cfg.key) {
      const sourceEntry = yield* Effect.promise(() => getTenantStub(this.host.env, cfg.tenantId).resolveAgent(sourceRef));
      if (!sourceEntry) {
        return yield* new NotFoundError({ code: "not_found", message: `Source agent '${sourceRef}' not found` });
      }
      if (sourceEntry.id !== cfg.id) sourceId = sourceEntry.id;
    }

    const sourceKey = sourceId ? `import_source:${sourceId}` : null;
    let progress = sourceKey ? this.readSourceImport(sourceKey) : null;
    const sourceOnly = messages.length === 0 && !body.compaction;
    if (sourceKey && !progress) {
      // This call writes fresh history (an empty agent, append: true or a source-only call), so it owns the source
      // append from here on. A non-append import onto existing history leaves it untracked (see below).
      const existing = (yield* Effect.promise(() => engine.getMessageCount())) ?? 0;
      if (sourceOnly || body.append || existing === 0) {
        progress = { state: "pending", lastSeq: null, compacted: false, count: null };
        this.writeSourceImport(sourceKey, progress);
      }
    }

    const first = !sourceOnly || !body.appendFromAgentId
      ? yield* Effect.promise(() => engine.importV1Messages(cfg, messages, {
          append: Boolean(body.append),
          compaction: body.compaction ?? null,
        }))
      : {
          imported: 0,
          alreadyImported: false,
          messageCount: (yield* Effect.promise(() => engine.getMessageCount())) ?? 0,
        };

    let appendedFromSource = 0;
    let messageCount = first.messageCount;
    let sourceAppend: "appended" | "already_appended" | "skipped_existing_history" | null = null;
    if (sourceId && sourceKey) {
      if (!progress) {
        // History was here before this call and nothing records an append from this source: appending now could
        // duplicate one an earlier import made, so it is reported, not done. `append: true` appends it explicitly.
        sourceAppend = "skipped_existing_history";
      } else if (progress.state === "done") {
        sourceAppend = "already_appended";
      } else {
        const out = yield* Effect.promise(() => this.appendSourceHistory(cfg, sourceId, sourceKey, progress, messageCount));
        appendedFromSource = out.imported;
        messageCount = out.messageCount;
        sourceAppend = "appended";
      }
    }

    return {
      imported: first.imported,
      appendedFromSource,
      alreadyImported: first.alreadyImported,
      messageCount,
      sourceAppend,
    };
  });

  private readSourceImport(key: string): SourceImportProgress | null {
    const raw = readRuntimeValue(this.host.sql(), key);
    return raw === undefined ? null : JSON.parse(raw) as SourceImportProgress;
  }

  private writeSourceImport(key: string, progress: SourceImportProgress): void {
    writeRuntimeValue(this.host.sql(), key, JSON.stringify(progress));
  }

  /**
   * Appends the source agent's history after `progress.lastSeq`, one single-commit chunk at a time, recording the
   * progress after each. A retry resumes after the last recorded chunk; if this agent's message count no longer
   * matches the recorded one (a chunk committed but its progress was not recorded, or a run added turns), it stops
   * with 409 rather than risk appending a message twice.
   */
  private async appendSourceHistory(
    cfg: AgentConfig,
    sourceId: string,
    key: string,
    progress: SourceImportProgress,
    currentCount: number,
  ): Promise<{ imported: number; messageCount: number }> {
    if (progress.count !== null && progress.count !== currentCount) {
      throw new ApiError(
        409,
        "import_source_conflict",
        `This agent has ${currentCount} messages but the interrupted append from source agent '${sourceId}' recorded ${progress.count}; it cannot be resumed without duplicating messages`,
      );
    }
    const engine = this.host.engine();
    const sourceStub = this.host.source(sourceId);
    const collected: StoredMessage[] = [];
    let sourceCompaction: { id: string; upToSeq: number; summary: string } | null = null;
    let after = 0;
    for (let pageIdx = 0; pageIdx < 200; pageIdx++) {
      const page = await sourceStub.getHistory({ after, limit: 500 });
      if (page.compaction) sourceCompaction = page.compaction;
      if (!page.messages.length) break;
      for (const m of page.messages) {
        collected.push({
          seq: m.seq,
          // Source run rows live in the source AgentDO's `runs` table; clear runId so readers never 404 looking up source runs on this DO.
          runId: null,
          role: m.role,
          content: m.content as StoredMessage["content"],
          tokensEst: m.tokensEst,
          createdAt: m.createdAt,
        });
      }
      if (page.nextAfter <= after || page.messages.length < 500) break;
      after = page.nextAfter;
    }

    let imported = 0;
    let messageCount = currentCount;
    const state: SourceImportProgress = { ...progress, count: currentCount };
    this.writeSourceImport(key, state);
    const remaining = state.lastSeq === null ? collected : collected.filter((m) => m.seq > state.lastSeq!);
    const commit = async (chunk: StoredMessage[], compaction: { id: string; upToSeq: number; summary: string; createdAt: number } | null) => {
      const res = await engine.importV1Messages(cfg, chunk, { append: true, compaction });
      imported += res.imported;
      messageCount = res.messageCount;
      if (chunk.length) state.lastSeq = chunk[chunk.length - 1]!.seq;
      if (compaction) state.compacted = true;
      state.count = res.messageCount;
      this.writeSourceImport(key, state);
    };
    if (collected.length > 0) {
      const upTo = sourceCompaction?.upToSeq;
      const before = upTo === undefined ? remaining : remaining.filter((m) => m.seq <= upTo);
      for (const chunk of importChunks(before)) await commit(chunk, null);
      if (sourceCompaction) {
        const { id, upToSeq, summary } = sourceCompaction;
        const afterCompaction = remaining.filter((m) => m.seq > upToSeq);
        const chunks = importChunks(afterCompaction);
        if (!state.compacted) {
          const lastBefore = collected.findLast((m) => m.seq <= upToSeq);
          await commit(chunks.shift() ?? [], {
            id, upToSeq, summary,
            createdAt: lastBefore?.createdAt ?? afterCompaction[0]?.createdAt ?? Date.now(),
          });
        }
        for (const chunk of chunks) await commit(chunk, null);
      }
    }
    this.writeSourceImport(key, { ...state, state: "done" });
    return { imported, messageCount };
  }
}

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

export function getOpsRunStats(
  sql: SqlStorage, fromMs: number, untilMs: number,
): OpsRunStats {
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
}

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

export function getOpsRunsOverview(
  sql: SqlStorage, tenantId: string, materializeRunRecord: MaterializeRunRecord, limit: number,
): OpsRunsOverview {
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
}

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

export function getOpsHealthStats(
  sql: SqlStorage, cfg: AgentConfig, env: Env, opts: OpsHealthOptions,
): OpsHealthStats {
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
  const daily = sql.exec<{ day: string; n: number }>(
    `SELECT strftime('%Y-%m-%d', started_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM runs
     WHERE batched_into IS NULL AND started_at >= ?1 GROUP BY day ORDER BY day LIMIT 400`, since,
  ).toArray();
  const activeDays = daily.map(({ day }) => day);
  const runsByDay = Object.fromEntries(daily.map(({ day, n }) => [day, Number(n)]));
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
}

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
  const terminal = isTerminalRunStatus(run.status);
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
