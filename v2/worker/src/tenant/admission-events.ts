import { normalizeAdmissionEvent, admissionCursor, type AdmissionInput, type AdmissionEvent, type AdmissionParams, type AdmissionCounts } from "../admission-events.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { buildIssueKey, normalizeError } from "../observability/error-normalizer.ts";
import { buildErrorRecord } from "../observability/records.ts";
import { enqueueObsRecords } from "./obs-outbox.ts";
import { normalizeActorValue, resolveUserIdSync } from "./obs-schema.ts";
import { ensureSql } from "./runtime.ts";
import type { Tenant } from "./context.ts";

// 30 days covers billing review. At ~140 B/row before actor, 50k is ~7 MiB,
// bounding retry storms. Physical cleanup can lag by one batch or an idle period.
export const ADMISSION_EVENT_RETENTION_MS = 30 * 86_400_000;
export const ADMISSION_EVENT_MAX_ROWS = 50_000;

type AdmissionErrorContext = { model?: string; message?: string };

export type QueueAdmissionEventFields = {
  errorContext?: AdmissionErrorContext;
  tenantId?: string;
  actor?: string;
  runId: string;
  agentId: string;
  kind: "agent" | "stateless";
  reason: "concurrency" | "rate_limit";
  waitMs?: number;
  queuePosition?: number;
  retryAfterMs?: number;
  code?: string;
  origin?: AdmissionInput["origin"];
  limitValue?: number;
  observedValue?: number;
};

const refusalDetails = new WeakMap<Error, AdmissionInput>();
export function markRefusal<E extends Error>(error: E, input: AdmissionInput): E {
  refusalDetails.set(error, input);
  return error;
}
export function recordRefusalOnThrow(t: Tenant, error: unknown, defaults?: Partial<AdmissionInput>, model?: string): never {
  const detail = error instanceof Error ? refusalDetails.get(error) : undefined;
  if (detail) {
    refusalDetails.delete(error as Error);
    recordAdmissionEventSync(t, { ...defaults, ...detail, origin: detail.origin ?? defaults?.origin },
      { model, message: error instanceof Error ? error.message : undefined });
  }
  throw error;
}

// Pass the queue log fields unchanged after commit. Tenant identity always comes from this object.
export function recordQueueAdmissionEventSync(t: Tenant, event: "enqueued" | "dequeued" | "expired", fields: QueueAdmissionEventFields) {
  recordAdmissionEventSync(t, {
    kind: event === "enqueued" ? "queued" : event === "expired" ? "queue_expired" : "dequeued",
    agentId: fields.agentId, actor: fields.actor, runId: fields.runId, entryKind: fields.kind, detail: fields.reason,
    waitMs: fields.waitMs, queuePosition: fields.queuePosition, retryAfterMs: fields.retryAfterMs,
    errorCode: fields.code, origin: fields.origin, limitValue: fields.limitValue, observedValue: fields.observedValue,
  }, fields.errorContext);
}

export function recordAdmissionEventSync(t: Tenant, input: AdmissionInput, context?: AdmissionErrorContext): void {
  try {
    ensureSql(t);
    const sql = t.ctx.storage.sql;
    const { kind, agentId, runId, limitValue, observedValue, waitMs, origin, errorCode, detail } = normalizeAdmissionEvent(input);
    const actor = normalizeActorValue(input.actor);
    const at = Date.now();
    // A lost timeout notification can race AgentDO's orphan recovery. Count one expiration per run.
    if (kind === "queue_expired" && runId &&
        sql.exec("SELECT 1 FROM admission_events WHERE kind = 'queue_expired' AND run_id = ?", runId).toArray().length) return;
    const { id } = sql.exec<{ id: number }>(`INSERT INTO admission_events
      (at,kind,error_code,agent_id,run_id,limit_value,observed_value,wait_ms,origin,detail,entry_kind,queue_position,retry_after_ms,actor)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      RETURNING id`, at, kind, errorCode ?? null, agentId ?? null, runId ?? null,
      limitValue ?? null, observedValue ?? null, waitMs ?? null, origin, detail ?? null,
      input.entryKind ?? null, input.queuePosition ?? null, input.retryAfterMs ?? null, actor).one();
    if (id % 128 === 0) {
      sql.exec(`DELETE FROM admission_events WHERE id IN
        (SELECT id FROM admission_events WHERE at < ? ORDER BY at,id LIMIT 500)`, at - ADMISSION_EVENT_RETENTION_MS);
      sql.exec(`DELETE FROM admission_events WHERE id IN
        (SELECT id FROM admission_events WHERE id <= ? ORDER BY id LIMIT 500)`, id - ADMISSION_EVENT_MAX_ROWS);
    }
    const tenantId = sql.exec<{ tenant_id: string }>("SELECT tenant_id FROM tenant_profile LIMIT 1").toArray()[0]?.tenant_id;
    if (tenantId) recordCamelRunAnalytics(t.env, { event: "admission_event", tenantId, agentId: agentId ?? "", runId,
      status: kind, actor: actor ?? undefined,
      userId: actor && t.env.ANALYTICS_PIPELINE && t.env.ANALYTICS_PIPELINE_ENABLED === "true" ? resolveUserIdSync(sql, actor) : undefined,
      model: origin, errorCode, errorSummary: detail, durationMs: waitMs ?? 0, phaseMs: [limitValue ?? 0, observedValue ?? 0] });

    // Record after the admission transaction has unwound so a refusal cannot roll back its outbox row.
    if (tenantId && errorCode && kind !== "queued" && kind !== "dequeued" && t.env.ANALYTICS_PIPELINE_ENABLED === "true") {
      const cause = normalizeError({ source: "admission", code: errorCode });
      const record = buildErrorRecord({
        source: "admission", source_id: String(id), tenant_id: tenantId, agent_id: agentId, run_id: runId, actor: actor ?? undefined,
        issue_key: buildIssueKey(cause), layer: cause.layer, category: cause.category, retryable: cause.retryable,
        raw_code: cause.rawCode, error_summary: context?.message ?? detail ?? kind, model: context?.model,
      });
      t.ctx.waitUntil(enqueueObsRecords(t, [{ stream: "errors", record }]).catch(() => {}));
    }
  } catch { /* Best effort, including storage pressure. */ }
}

// Use both retention constraints, independent of the caller's filters. Separate
// ordered lookups let SQLite stop at each end of idx_admission_events_at.
function observations(t: Tenant) {
  const at = (dir: "ASC" | "DESC") => t.ctx.storage.sql.exec<{ at: number }>(
    `SELECT at FROM admission_events WHERE at >= ? AND id > (SELECT COALESCE(MAX(id),0) FROM admission_events) - ?
     ORDER BY at ${dir} LIMIT 1`, Date.now() - ADMISSION_EVENT_RETENTION_MS, ADMISSION_EVENT_MAX_ROWS,
  ).toArray()[0]?.at;
  return { first: at("ASC"), last: at("DESC") };
}

function filter(q: Pick<AdmissionParams, "since" | "until"> & Partial<AdmissionParams>) {
  const clauses = ["at BETWEEN ? AND ?", "id > (SELECT COALESCE(MAX(id),0) FROM admission_events) - ?"];
  const args: (string | number)[] = [Math.max(q.since, Date.now() - ADMISSION_EVENT_RETENTION_MS), q.until, ADMISSION_EVENT_MAX_ROWS];
  if (q.kinds?.length) {
    clauses.push("kind IN (" + q.kinds.map(() => "?").join(",") + ")");
    args.push(...q.kinds);
  }
  if (q.origin) { clauses.push("origin = ?"); args.push(q.origin); }
  if (q.actor) { clauses.push("actor = ?"); args.push(q.actor); }
  if (q.agent) {
    clauses.push("agent_id = COALESCE((SELECT id FROM agents_index WHERE agent_key = ?), ?)");
    args.push(q.agent, q.agent);
  }
  if (q.errorCode) { clauses.push("error_code = ?"); args.push(q.errorCode); }
  if (q.cursor) { clauses.push("(at,id) < (?,?)"); args.push(q.cursor.at, q.cursor.id); }
  return { where: clauses.join(" AND "), args };
}

export function queryAdmissionEvents(t: Tenant, q: AdmissionParams) {
  ensureSql(t);
  const { where, args } = filter(q);
  const rows = t.ctx.storage.sql.exec<AdmissionEvent & Record<string, SqlStorageValue>>(`SELECT id,at,kind,origin,(SELECT tenant_id FROM tenant_profile LIMIT 1) AS tenantId,error_code AS errorCode,agent_id AS agentId,
    actor, COALESCE((SELECT user_id FROM obs_user_aliases WHERE actor = admission_events.actor), actor) AS userId,
    run_id AS runId,limit_value AS limitValue,observed_value AS observedValue,wait_ms AS waitMs,detail,
    entry_kind AS entryKind,queue_position AS queuePosition,retry_after_ms AS retryAfterMs
    FROM admission_events WHERE ${where} ORDER BY at DESC,id DESC LIMIT ?`, ...args, q.limit + 1).toArray();
  const events = rows.slice(0, q.limit);
  for (const row of events) {
    for (const field of Object.keys(row)) if (row[field] === null) delete row[field];
  }
  return { ...observations(t), events, nextCursor: rows.length > q.limit ? admissionCursor(events.at(-1)!) : null };
}

function accumulator() {
  return { events: 0, refused: 0, queued: 0, expired: 0, waits: [] as number[] };
}
type Bucket = ReturnType<typeof accumulator>;
function counts({ events, expired, waits, queued, refused }: Bucket): AdmissionCounts {
  waits.sort((a,b) => a-b);
  const n = waits.length;
  return { events, expired, queued, refused,
    avgWaitMs: n ? Math.round(waits.reduce((a,b) => a+b,0) / n) : null,
    p90WaitMs: waits[Math.ceil(n * 0.9)-1] ?? null, maxWaitMs: waits.at(-1) ?? null };
}

export function summarizeAdmissionEvents(t: Tenant, q: AdmissionParams) {
  ensureSql(t);
  const { where, args } = filter(q);
  const key = q.groupBy === "day" ? "date(at/1000,'unixepoch')" : q.groupBy === "agent" ? "COALESCE(agent_id,'')" : "kind";
  const total = accumulator();
  const buckets = new Map<string, Bucket>();
  for (const row of t.ctx.storage.sql.exec<{ k: string; kind: string; wait_ms: number | null }>(
    `SELECT ${key} AS k,kind,wait_ms FROM admission_events WHERE ${where}`, ...args)) {
    let group = buckets.get(row.k);
    if (!group) buckets.set(row.k, group = accumulator());
    for (const b of [total, group]) {
      b.events++;
      if (row.kind === "queue_expired") b.expired++;
      else if (row.kind === "queued") b.queued++;
      else if (row.kind !== "dequeued") b.refused++;
      if (row.wait_ms !== null) b.waits.push(row.wait_ms);
    }
  }
  const groups = [...buckets].sort(([a,x],[b,y]) => y.events-x.events || a.localeCompare(b))
    .slice(0,q.limit).map(([key,b]) => ({ key, ...counts(b) }));
  return { ...observations(t), window: { since: q.since, until: q.until }, groupBy: q.groupBy, truncated: buckets.size > q.limit, totals: counts(total), groups };
}

/** Ops searches use the exact agent id even if another agent has that id as its key. */
export function opsAdmissionCounts(sql: SqlStorage, q: { since: number; until: number; agentId?: string; errorCode?: string }) {
  // The RPC also carries run-only filters such as actor. Keep these counts scoped separately.
  const { since, until, errorCode } = q;
  const { where, args } = filter({ since, until, errorCode });
  const counts = sql.exec<{ kind: string; events: number }>(`
    SELECT kind, COUNT(*) AS events FROM admission_events WHERE ${where}
    ${q.agentId ? "AND agent_id = ?" : ""} GROUP BY kind`, ...args, ...(q.agentId ? [q.agentId] : [])).toArray();
  const oldest = sql.exec<{ at: number }>(
    "SELECT at FROM admission_events WHERE id = (SELECT MAX(id) FROM admission_events) - ? + 1",
    ADMISSION_EVENT_MAX_ROWS,
  ).toArray()[0];
  return { counts, incomplete: q.since < Date.now() - ADMISSION_EVENT_RETENTION_MS || (!!oldest && oldest.at >= q.since) };
}
