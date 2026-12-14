import { ensureAliasesSchema, resolveUserIdSync } from "./obs-schema.ts";
import { recordCamelRunAnalytics, sanitizeAnalyticsError } from "../analytics.ts";
import { outboxBackoffMs } from "../lib/sql-outbox.ts";
import type { ObsOutboxEnvelope, ObsPipelineStream } from "../observability/records.ts";
import type { Tenant } from "./context.ts";
import { scheduleJob } from "./runtime.ts";
import { TENANT_OBS_OUTBOX_JOB } from "./shared.ts";

export const OBS_OUTBOX_MAX_ROWS = 5_000;
export const OBS_OUTBOX_BATCH_SIZE = 200;
export const OBS_OUTBOX_MAX_ATTEMPTS = 12;

export type ObsStreamDeliveryStats = {
  stream: ObsPipelineStream;
  sentCount: number;
  failedCount: number;
  droppedCount: number;
  queueDepth: number;
  oldestQueuedAt: number | null;
  lastSentAt: number | null;
  lastFailedAt: number | null;
  lastError: string | null;
};

export type ObsDeliveryCoverage = {
  dataStartAt: string | null;
  latestRunAt: number | null;
  freshnessLagMs: number | null;
  queueDepth: number;
  oldestQueuedAt: string | null;
  failedCount: number;
  droppedCount: number;
  sentCount: number;
  pendingCostsCount: number;
  unresolvedCostsCount: number;
  pipelineConfigured: Record<ObsPipelineStream, boolean>;
  streams: Record<ObsPipelineStream, ObsStreamDeliveryStats>;
};

type OutboxRow = { id: number; stream: ObsPipelineStream; payload_json: string; attempts: number };

// SqlStorage is stable per DO. Only fall back to lazy setup if initialization hasn't succeeded.
const initialized = new WeakSet<SqlStorage>();

export function ensureObsOutboxSchema(sql: SqlStorage): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS obs_pipeline_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    stream TEXT NOT NULL,
    record_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    enqueued_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    last_error TEXT NOT NULL DEFAULT ''
  )`);
  sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_obs_outbox_record_id ON obs_pipeline_outbox(stream, record_id)");
  sql.exec("CREATE INDEX IF NOT EXISTS idx_obs_outbox_due ON obs_pipeline_outbox(next_attempt_at, id)");
  sql.exec(`CREATE TABLE IF NOT EXISTS obs_delivery_stats (
    stream TEXT PRIMARY KEY,
    sent_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    dropped_count INTEGER NOT NULL DEFAULT 0,
    last_sent_at INTEGER,
    last_failed_at INTEGER,
    last_error TEXT
  ) WITHOUT ROWID`);
  ensureAliasesSchema(sql);
  initialized.add(sql);
}

export function resolveActorUserIdSync(sql: SqlStorage, actor: string | null | undefined): string {
  const key = actor?.trim();
  if (!key) return "";
  return resolveUserIdSync(sql, key);
}

function recordDrop(sql: SqlStorage, stream: ObsPipelineStream, reason: string): void {
  sql.exec(`INSERT INTO obs_delivery_stats (stream, dropped_count, last_error) VALUES (?, 1, ?)
    ON CONFLICT(stream) DO UPDATE SET dropped_count = dropped_count + 1, last_error = excluded.last_error`, stream, reason);
}

function streamPipeline(env: Tenant["env"], stream: ObsPipelineStream) {
  return stream === "runs"
    ? env.ANALYTICS_PIPELINE
    : stream === "calls"
      ? env.ANALYTICS_CALLS_PIPELINE
      : env.ANALYTICS_ERRORS_PIPELINE;
}

export async function enqueueObsRecords(
  t: Tenant, envelopes: ObsOutboxEnvelope[], options?: { now?: number; flushNow?: boolean; force?: boolean },
): Promise<{ enqueued: number; deduplicated: number; dropped: number }> {
  const sql = t.ctx.storage.sql;
  if (!initialized.has(sql)) ensureObsOutboxSchema(sql);
  const result = { enqueued: 0, deduplicated: 0, dropped: 0 };
  if (!envelopes.length || (t.env.ANALYTICS_PIPELINE_ENABLED !== "true" && !options?.force)) return result;

  const now = options?.now ?? Date.now();
  const resolvedUsers = new Map<string, string>();
  let queueCount = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM obs_pipeline_outbox").one().n;
  for (const { stream, record } of envelopes) {
    if (!options?.force && !streamPipeline(t.env, stream)) continue;
    const id = record.record_id?.trim() ? record.record_id : stream === "runs"
      ? JSON.stringify(["run", record.tenant_id, record.run_id, record.event, record.ts]) : "";
    if (!id) {
      recordDrop(sql, stream, "missing_record_id");
      result.dropped++;
      continue;
    }
    if (sql.exec("SELECT 1 FROM obs_pipeline_outbox WHERE stream = ? AND record_id = ? LIMIT 1", stream, id).toArray().length) {
      result.deduplicated++;
      continue;
    }
    if (queueCount >= OBS_OUTBOX_MAX_ROWS) {
      recordDrop(sql, stream, "outbox_capacity_exceeded");
      result.dropped++;
      continue;
    }

    let userId = "user_id" in record ? record.user_id : "";
    if (stream !== "runs" && !userId && record.actor) {
      const actor = record.actor.trim();
      userId = resolvedUsers.get(actor) ?? resolveActorUserIdSync(sql, actor);
      resolvedUsers.set(actor, userId);
    }
    // The runs pipeline schema has no record_id. Keep its dedupe key only in SQLite.
    const payload = stream === "runs"
      ? { ...record, record_id: undefined }
      : { ...record, user_id: userId };
    sql.exec(`INSERT INTO obs_pipeline_outbox (stream, record_id, payload_json, enqueued_at, attempts, next_attempt_at)
      VALUES (?, ?, ?, ?, 0, ?)`, stream, id, JSON.stringify(payload), now, now);
    queueCount++;
    result.enqueued++;
  }
  if (result.enqueued) {
    const next = options?.flushNow ? await drainObsOutbox(t, { now }) : now;
    if (next != null) await scheduleJob(t, TENANT_OBS_OUTBOX_JOB, next);
  }
  return result;
}

function recordSent(sql: SqlStorage, stream: ObsPipelineStream, count: number, now: number): void {
  sql.exec(`INSERT INTO obs_delivery_stats (stream, sent_count, last_sent_at) VALUES (?, ?, ?)
    ON CONFLICT(stream) DO UPDATE SET sent_count = sent_count + excluded.sent_count, last_sent_at = excluded.last_sent_at`,
    stream, count, now);
}

export function recordObsSentDirect(t: Tenant, stream: ObsPipelineStream, count: number, now = Date.now()): void {
  const sql = t.ctx.storage.sql;
  if (!initialized.has(sql)) ensureObsOutboxSchema(sql);
  if (count > 0) recordSent(sql, stream, count, now);
}

function deleteRows(sql: SqlStorage, ids: number[]): void {
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    sql.exec(`DELETE FROM obs_pipeline_outbox WHERE id IN (${chunk.map(() => "?").join(",")})`, ...chunk);
  }
}

// Key by SqlStorage (stable per DO instance) because `tenant(this)` allocates fresh wrapper objects.
const draining = new WeakMap<SqlStorage, Promise<number | null>>();

function nextAttempt(sql: SqlStorage): number | null {
  return sql.exec<{ next_at: number | null }>("SELECT MIN(next_attempt_at) AS next_at FROM obs_pipeline_outbox").one().next_at;
}

export async function drainObsOutbox(t: Tenant, options?: { now?: number }): Promise<number | null> {
  const sql = t.ctx.storage.sql;
  const active = draining.get(sql);
  if (active) {
    await active;
    return nextAttempt(sql);
  }
  const batch = drainBatch(t, options?.now ?? Date.now());
  draining.set(sql, batch);
  try {
    return await batch;
  } finally {
    draining.delete(sql);
  }
}

async function drainBatch(t: Tenant, now: number): Promise<number | null> {
  const sql = t.ctx.storage.sql;
  if (!initialized.has(sql)) ensureObsOutboxSchema(sql);
  const due = sql.exec<OutboxRow>(`SELECT id, stream, payload_json, attempts FROM obs_pipeline_outbox
    WHERE next_attempt_at <= ? ORDER BY next_attempt_at ASC, id ASC LIMIT ?`, now, OBS_OUTBOX_BATCH_SIZE).toArray();

  for (const [stream, rows] of Map.groupBy(due, row => row.stream)) {
    const pipeline = streamPipeline(t.env, stream);
    let tenantId = "";
    try {
      const parsed = rows.map(row => JSON.parse(row.payload_json));
      tenantId = parsed[0]?.tenant_id ?? "";
      if (!pipeline) throw new Error(`pipeline_binding_missing:${stream}`);
      await pipeline.send(parsed);
    } catch (error) {
      const msg = sanitizeAnalyticsError(error instanceof Error ? error.message : String(error));
      const dropped: number[] = [];
      for (const row of rows) {
        const attempts = row.attempts + 1;
        if (attempts >= OBS_OUTBOX_MAX_ATTEMPTS) dropped.push(row.id);
        else sql.exec("UPDATE obs_pipeline_outbox SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?",
          attempts, now + outboxBackoffMs(attempts), msg, row.id);
      }
      if (dropped.length) {
        deleteRows(sql, dropped);
        console.warn(JSON.stringify({ event: "obs_outbox_dropped", stream, count: dropped.length, error: msg }));
      }
      sql.exec(`INSERT INTO obs_delivery_stats (stream, failed_count, dropped_count, last_failed_at, last_error)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(stream) DO UPDATE SET failed_count = failed_count + excluded.failed_count,
        dropped_count = dropped_count + excluded.dropped_count, last_failed_at = excluded.last_failed_at,
        last_error = excluded.last_error`, stream, rows.length, dropped.length, now, msg);
      try {
        recordCamelRunAnalytics(t.env, {
          event: "analytics_pipeline_failed", tenantId, agentId: "", errorCode: `obs_outbox_${stream}`, errorSummary: msg,
        });
      } catch { /* Best effort. The retry is already durable. */ }
      continue;
    }
    deleteRows(sql, rows.map(row => row.id));
    recordSent(sql, stream, rows.length, now);
  }
  return nextAttempt(sql);
}

export function readObsDeliveryCoverage(t: Tenant, options?: { now?: number }): ObsDeliveryCoverage {
  const sql = t.ctx.storage.sql;
  if (!initialized.has(sql)) ensureObsOutboxSchema(sql);
  const now = options?.now ?? Date.now();
  const stats = sql.exec<Omit<ObsStreamDeliveryStats, "queueDepth" | "oldestQueuedAt">>(`
    SELECT stream, sent_count AS sentCount, failed_count AS failedCount, dropped_count AS droppedCount,
      last_sent_at AS lastSentAt, last_failed_at AS lastFailedAt, last_error AS lastError FROM obs_delivery_stats`).toArray();
  const queued = sql.exec<Pick<ObsStreamDeliveryStats, "stream" | "queueDepth" | "oldestQueuedAt">>(`
    SELECT stream, COUNT(*) AS queueDepth, MIN(enqueued_at) AS oldestQueuedAt
    FROM obs_pipeline_outbox GROUP BY stream`).toArray();
  function readStream(stream: ObsPipelineStream): ObsStreamDeliveryStats {
    return {
      stream, sentCount: 0, failedCount: 0, droppedCount: 0, lastSentAt: null, lastFailedAt: null, lastError: null,
      queueDepth: 0, oldestQueuedAt: null,
      ...stats.find(row => row.stream === stream), ...queued.find(row => row.stream === stream),
    };
  }
  const streams = { runs: readStream("runs"), calls: readStream("calls"), errors: readStream("errors") };
  let queueDepth = 0, sentCount = 0, failedCount = 0, droppedCount = 0;
  let oldest: number | null = null;
  for (const row of Object.values(streams)) {
    queueDepth += row.queueDepth;
    sentCount += row.sentCount;
    failedCount += row.failedCount;
    droppedCount += row.droppedCount;
    if (row.oldestQueuedAt != null && (oldest == null || row.oldestQueuedAt < oldest)) oldest = row.oldestQueuedAt;
  }

  let earliest: number | null = null, latestRunAt: number | null = null;
  let pendingCostsCount = 0, unresolvedCostsCount = 0;
  try {
    earliest = sql.exec<{ earliest_run: number | null }>("SELECT MIN(started_at) AS earliest_run FROM runs_index").one().earliest_run;
    latestRunAt = sql.exec<{ latest: number | null }>("SELECT MAX(started_at) AS latest FROM runs_index").one().latest;
  } catch { /* runs_index may not exist yet. */ }
  try {
    const costs = sql.exec<{ pending_cnt: number; unresolved_cnt: number | null }>(`
      SELECT COUNT(*) AS pending_cnt, SUM(CASE WHEN unresolved_at IS NOT NULL THEN 1 ELSE 0 END) AS unresolved_cnt
      FROM pending_costs`).one();
    pendingCostsCount = costs.pending_cnt;
    unresolvedCostsCount = costs.unresolved_cnt ?? 0;
  } catch { /* pending_costs may not exist yet. */ }

  const enabled = t.env.ANALYTICS_PIPELINE_ENABLED === "true";
  return {
    latestRunAt,
    dataStartAt: earliest == null ? null : new Date(earliest).toISOString(),
    freshnessLagMs: oldest != null ? Math.max(0, now - oldest) : sentCount > 0 ? 0 : null,
    oldestQueuedAt: oldest == null ? null : new Date(oldest).toISOString(),
    queueDepth, failedCount, droppedCount, sentCount, pendingCostsCount, unresolvedCostsCount,
    pipelineConfigured: {
      runs: enabled && Boolean(t.env.ANALYTICS_PIPELINE),
      calls: enabled && Boolean(t.env.ANALYTICS_CALLS_PIPELINE),
      errors: enabled && Boolean(t.env.ANALYTICS_ERRORS_PIPELINE),
    },
    streams,
  };
}
