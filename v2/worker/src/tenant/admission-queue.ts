// Durable, fair, FIFO per-tenant admission queue in TenantDO SQLite.
//
// A run needs a rate token and a busy-agent slot. Claim both in one transaction on
// immediate admission or FIFO dequeue. Dispatch retries reuse the original claim.
import type { RunLimitsConfig } from "../lib/run-limits.ts";
import type { Tenant } from "./context.ts";
import type { AdmissionOrigin } from "../admission-events.ts";
import { markRefusal, recordQueueAdmissionEventSync, recordRefusalOnThrow, type QueueAdmissionEventFields } from "./admission-events.ts";
import { normalizeActorValue } from "./obs-schema.ts";
import { getAgentStub } from "../agent/shared.ts";
import { isMockModel } from "../lib/runtime-env.ts";
import { API_ERROR_CODES, type ApiErrorCode } from "../lib/error-codes.ts";
import { apiError, logEvent, retry, withTimeout } from "../lib/reliable.ts";
import { concreteModelId, getProviderLookupCandidates } from "../model-ids.ts";
import { assertPlatformFunds, isInternalBilling, requestsDefaultModel } from "../starter-credit.ts";
import { ApiError, extractApiError, type ProviderCredentials } from "../types.ts";
import { abuseControls, ensureAbuseIdentity } from "./abuse.ts";
import { readProfileOrNull } from "./accounts.ts";
import {
  countBusyAgentsUnprunedSync, nextRateTokenAtSync, peekRateBucketSync, prefetchProvider,
  pruneExpiredLeases, releaseSlot, RUNS_RATE_BUCKET_KEY, upsertActiveLeaseSync, writeRateBucketSync,
} from "./agents.ts";
import { findSealedProviderRow } from "./keys.ts";
import { infraCreditRemainingSync, starterModelSettings } from "./ledger.ts";
import { ensureColumns, ensureSql } from "./runtime.ts";
import { platformCreditReserve, TENANT_ADMISSION_QUEUE_JOB, type TenantProfile } from "./shared.ts";

/**
 * Max queued runs waiting for a busy-agent slot per tenant.
 *
 * Our reasons:
 * - Storage: an agent-run entry in `admission_queue` is ~250 bytes (prompts/files stay in AgentDO),
 *   so 2,000 rows use ~500 KiB of TenantDO SQLite — well below the 128 MiB isolate ceiling and
 *   keeping live `queuePosition` B-tree counts sub-millisecond.
 * - Swarm headroom: on Tier 1 (250 busy agents), 2,000 queued runs holds 8 full concurrency waves
 *   (a 1,000–2,000 worker swarm) without rejecting work, while bounding backlog work per TenantDO.
 */
export const DEFAULT_MAX_ADMISSION_QUEUE_DEPTH = 2_000;

/**
 * Max time a run may wait in the per-tenant admission queue before failing with `admission_queue_timeout`.
 *
 * Our reasons:
 * - Alarm cost: while entries wait, TenantDO runs a safety-net alarm at most every 30 s (~120 wakeups/hour,
 *   fractions of a cent). Bounding wait time to 1 hour avoids paying indefinite alarms for abandoned work.
 * - Freshness & run budgets: a single run's wall time is 2 hours and delegate's park timeout is 6 hours,
 *   so 1 hour in queue still leaves room to execute while preventing stale prompts or drained credit from
 *   waking days later.
 */
export const DEFAULT_MAX_ADMISSION_QUEUE_AGE_MS = 60 * 60_000;

/** Default concurrency slot lease TTL when claiming a queued run (matches acquireSlotSync). */
export const ADMISSION_SLOT_TTL_MS = 600_000;
/** Retry a claimed `'dispatching'` row if its AgentDO ACK did not land within this window (e.g. isolate crash). */
export const ADMISSION_QUEUE_DISPATCH_RETRY_MS = 5_000;
/** After this many failed dispatch attempts, release the slot and fail/drop the row so the queue never stalls. */
export const ADMISSION_QUEUE_MAX_DISPATCH_ATTEMPTS = 12;
/** Safety-net alarm interval while entries wait in the queue (handles silent lease expiry or dropped releaseSlot). */
export const ADMISSION_QUEUE_SAFETY_POLL_MS = 30_000;
/** Max rows drained or expired in one TenantDO tick so one call stays fast under DO CPU limits. */
export const ADMISSION_QUEUE_DRAIN_BATCH = 32;
/** Timeout for a single TenantDO -> AgentDO admitQueuedRun / failQueuedRun RPC during queue drain. */
const AGENT_DISPATCH_TIMEOUT_MS = 10_000;

export const KV_MAX_DEPTH = "admission_queue_max_depth";
export const KV_MAX_AGE_MS = "admission_queue_max_age_ms";

export const KV_STATELESS_WAITER_TTL_MS = "admission_queue_stateless_waiter_ttl_ms";
export const DEFAULT_STATELESS_WAITER_TTL_MS = 30_000;

export function codedApiError(code: string, message: string, fallbackStatus = 500): ApiError {
  return new ApiError(API_ERROR_CODES[code as ApiErrorCode]?.status ?? fallbackStatus, code, message);
}

function positiveKvInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

function readStatelessWaiterTtlMsSync(t: Tenant): number {
  const row = t.ctx.storage.sql.exec<{ v: string }>(
    "SELECT v FROM tenant_kv WHERE k = ?1", KV_STATELESS_WAITER_TTL_MS,
  ).toArray()[0];
  return positiveKvInt(row?.v, DEFAULT_STATELESS_WAITER_TTL_MS);
}

export function ensureAdmissionQueueSchema(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS admission_queue (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL UNIQUE,
      agent_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'agent',
      state TEXT NOT NULL DEFAULT 'queued',
      enqueued_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      key_scope TEXT,
      model TEXT,
      payload_json TEXT,
      reason TEXT,
      dispatch_attempts INTEGER NOT NULL DEFAULT 0,
      last_dispatch_at INTEGER,
      fail_code TEXT,
      fail_message TEXT,
      waiter_expires_at INTEGER,
      origin TEXT, actor TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_admission_queue_agent ON admission_queue(agent_id, seq ASC);
    CREATE INDEX IF NOT EXISTS idx_admission_queue_state_seq ON admission_queue(state, seq ASC);
    CREATE INDEX IF NOT EXISTS idx_admission_queue_expires ON admission_queue(expires_at ASC);
  `);
  ensureColumns(sql, "admission_queue", [
    ["reason", "TEXT"], ["fail_code", "TEXT"], ["fail_message", "TEXT"], ["waiter_expires_at", "INTEGER"], ["origin", "TEXT"], ["actor", "TEXT"],
  ]);
}

export type AdmissionQueueReason = "concurrency" | "rate_limit";
export type AdmissionQueueKind = "agent" | "stateless";
export type StatelessWaitOutcome =
  | { status: "admitted"; defaultModel: string; balanceUsd: number; runLimits?: RunLimitsConfig | null }
  | { status: "failed"; code: string; message: string }
  | { status: "cancelled" };

export interface AdmissionQueueLimits {
  maxDepth: number;
  maxAgeMs: number;
}

export function readAdmissionQueueLimitsSync(t: Tenant): AdmissionQueueLimits {
  const rows = t.ctx.storage.sql
    .exec<{ k: string; v: string }>(`SELECT k, v FROM tenant_kv WHERE k IN (?1, ?2)`, KV_MAX_DEPTH, KV_MAX_AGE_MS)
    .toArray();
  let maxDepth = DEFAULT_MAX_ADMISSION_QUEUE_DEPTH;
  let maxAgeMs = DEFAULT_MAX_ADMISSION_QUEUE_AGE_MS;
  for (const row of rows) {
    if (row.k === KV_MAX_DEPTH) maxDepth = positiveKvInt(row.v, maxDepth);
    if (row.k === KV_MAX_AGE_MS) maxAgeMs = positiveKvInt(row.v, maxAgeMs);
  }
  return { maxDepth, maxAgeMs };
}

/** Fast-path check for whether `admission_queue` may hold any row (including pending dispatches and failures). */
export function hasPendingAdmissionQueueSync(t: Tenant): boolean {
  if (!t.mayHaveAdmissionQueue) return false;
  const found = t.ctx.storage.sql.exec(`SELECT 1 FROM admission_queue LIMIT 1`).toArray().length > 0;
  t.mayHaveAdmissionQueue = found;
  return found;
}

/** Number of runs waiting for a busy-agent slot in this tenant's admission queue (`busyAgents.queued`). */
export function countQueuedRuns(t: Tenant, now = Date.now()): number {
  ensureSql(t);
  if (!t.mayHaveAdmissionQueue) return 0;
  const sql = t.ctx.storage.sql;
  const row = sql
    .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM admission_queue WHERE state = 'queued' AND expires_at > ?1`, now)
    .one();
  const cnt = Number(row.cnt ?? 0);
  if (cnt === 0) {
    // Also check if any dispatching or failing rows remain before flipping the fast-path cache off.
    if (sql.exec(`SELECT 1 FROM admission_queue LIMIT 1`).toArray().length === 0) {
      t.mayHaveAdmissionQueue = false;
    }
  }
  return cnt;
}

export interface AdmissionQueuePosition {
  queuedAt: number;
  queuePosition: number;
  expiresAt: number;
}

export function getAdmissionQueuePositionSync(t: Tenant, runId: string, now = Date.now()): AdmissionQueuePosition | null {
  if (!t.mayHaveAdmissionQueue) return null;
  const sql = t.ctx.storage.sql;
  const row = sql
    .exec<{ seq: number; enqueued_at: number; expires_at: number }>(
      `SELECT seq, enqueued_at, expires_at FROM admission_queue WHERE run_id = ?1 AND state = 'queued' AND expires_at > ?2 LIMIT 1`,
      runId,
      now,
    )
    .toArray()[0];
  if (!row) return null;
  const pos = sql
    .exec<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM admission_queue WHERE state = 'queued' AND expires_at > ?1 AND seq <= ?2`,
      now,
      row.seq,
    )
    .one();
  return {
    queuedAt: Number(row.enqueued_at),
    queuePosition: Math.max(1, Number(pos.cnt ?? 1)),
    expiresAt: Number(row.expires_at),
  };
}

export async function getAdmissionQueuePosition(t: Tenant, runId: string): Promise<AdmissionQueuePosition | null> {
  ensureSql(t);
  return getAdmissionQueuePositionSync(t, runId);
}

export function admissionHeadSync(t: Tenant, now: number) {
  if (!t.mayHaveAdmissionQueue) return undefined;
  return t.ctx.storage.sql.exec<Pick<QueueRow, "kind" | "agent_id">>(
    `SELECT agent_id, kind FROM admission_queue WHERE state = 'queued' AND expires_at > ?1 ORDER BY seq ASC LIMIT 1`,
    now,
  ).toArray()[0];
}

export function assertAdmissionQueueNotFullSync(t: Tenant, now = Date.now()) {
  const { maxDepth, maxAgeMs } = readAdmissionQueueLimitsSync(t);
  const queued = countQueuedRuns(t, now);
  if (queued >= maxDepth) {
    throw markRefusal(apiError(
      "admission_queue_full",
      `Tenant admission queue is full (${queued}/${maxDepth} queued runs). Retry after running work finishes or cancel queued runs.`,
    ), { kind: "queue_full", errorCode: "admission_queue_full", detail: "at_capacity", limitValue: maxDepth, observedValue: queued });
  }
  return { maxDepth, maxAgeMs, queued };
}

export function holdsAgentLease(t: Tenant, kind: AdmissionQueueKind, agentId: string): boolean {
  return kind === "agent" &&
    t.ctx.storage.sql.exec("SELECT 1 FROM active_leases WHERE agent_id = ?1 LIMIT 1", agentId).toArray().length > 0;
}

function evaluateImmediateAdmissionSync(
  t: Tenant, profile: TenantProfile | null, agentId: string, kind: AdmissionQueueKind, now: number,
) {
  const limit = profile?.concurrencyLimit ?? 25;
  pruneExpiredLeases(t, now);
  const existingAgentLease = holdsAgentLease(t, kind, agentId);
  const currentActive = countBusyAgentsUnprunedSync(t);
  const rate = peekRateBucketSync(t, profile, RUNS_RATE_BUCKET_KEY, now);
  const hasToken = rate.tokens >= 1;
  // The enqueue reason is historical. Reserve the next token for a head that can use it now.
  const head = admissionHeadSync(t, now);
  const headCanUseSlot = Boolean(head && (currentActive < limit || holdsAgentLease(t, head.kind, head.agent_id)));
  const hasSlot = existingAgentLease || currentActive < limit;
  const canBypassQueue = existingAgentLease && !headCanUseSlot;
  const canAdmit = hasToken && hasSlot && (!head || canBypassQueue);
  const reason: AdmissionQueueReason = !hasToken || (hasSlot && headCanUseSlot) ? "rate_limit" : "concurrency";
  const retryAfterMs = hasToken ? undefined : Math.max(1, Math.ceil((1 - rate.tokens) / rate.refillPerMs));
  return { canAdmit, reason, retryAfterMs, rate, limit, currentActive, existingAgentLease };
}

function claimImmediateSync(
  t: Tenant, runId: string, agentId: string, now: number, ttlMs: number,
  decision: ReturnType<typeof evaluateImmediateAdmissionSync>,
): number {
  writeRateBucketSync(t, RUNS_RATE_BUCKET_KEY, decision.rate.tokens - 1, now);
  upsertActiveLeaseSync(t, runId, agentId, now, now + ttlMs);
  return decision.currentActive + (decision.existingAgentLease ? 0 : 1);
}

/** Claim both resources now or let AgentDO persist the run before calling acquireOrEnqueueRun. */
export function tryAcquireSlotFastPathSync(
  t: Tenant,
  profile: TenantProfile | null,
  runId: string,
  agentId: string,
  ttlMs = ADMISSION_SLOT_TTL_MS,
  now = Date.now(),
): { acquired: true; active: number } | { acquired: false } {
  const decision = evaluateImmediateAdmissionSync(t, profile, agentId, "agent", now);
  if (decision.canAdmit) {
    return { acquired: true, active: claimImmediateSync(t, runId, agentId, now, ttlMs, decision) };
  }
  assertAdmissionQueueNotFullSync(t, now);
  return { acquired: false };
}

export type AcquireOrEnqueueResult =
  | {
      status: "admitted";
      balanceUsd: number;
      active: number;
      limit: number;
      defaultModel: string;
      runLimits?: RunLimitsConfig | null;
      prefetchedProvider?: { model: string; keyScope: string | null; credentials: ProviderCredentials | null };
    }
  | {
      status: "queued";
      reason: AdmissionQueueReason;
      queuedAt: number;
      queuePosition: number;
      expiresAt: number;
    }
  | {
      status: "cancelled";
    };

interface AdmissionInput {
  runId: string;
  model?: string | null;
  ttlMs?: number;
  allowQueue?: boolean;
  maxWaitMs?: number;
  origin?: AdmissionOrigin;
}

interface AgentAdmissionInput extends AdmissionInput {
  actor?: string;
  agentId: string;
  keyScope?: string | null;
  skipAbuseAdmit?: boolean;
  includeProviderCredentials?: boolean;
}

export function acquireOrEnqueueRun(t: Tenant, input: AgentAdmissionInput) {
  return acquireOrEnqueueInternal(t, { ...input, kind: "agent" });
}

export function acquireOrEnqueueStatelessRun(t: Tenant, input: AdmissionInput) {
  // executeStatelessRun admits daily usage once under its execution ID, never the lease ID.
  return acquireOrEnqueueInternal(t, { ...input, kind: "stateless", agentId: input.runId, skipAbuseAdmit: true });
}

async function acquireOrEnqueueInternal(
  t: Tenant, input: AgentAdmissionInput & { kind: AdmissionQueueKind },
): Promise<AcquireOrEnqueueResult> {
  const { kind } = input;
  ensureSql(t);
  const sql = t.ctx.storage.sql;
  if (!input.skipAbuseAdmit) {
    try {
      const abuse = await ensureAbuseIdentity(t);
      // Direct AgentDO starts also need the depth check before daily quota. Replays
      // of an existing lease or queue entry must still work when the queue is full.
      if (input.allowQueue !== false && t.mayHaveAdmissionQueue && !sql.exec(
        `SELECT 1 FROM admission_queue WHERE run_id = ?1
         UNION ALL SELECT 1 FROM active_leases WHERE run_id = ?1 AND expires_at > ?2 LIMIT 1`,
        input.runId, Date.now(),
      ).toArray().length) {
        assertAdmissionQueueNotFullSync(t);
      }
      abuse.admitRun(input.runId);
    } catch (error) {
      const api = extractApiError(error);
      if (api && api.status >= 400 && api.status < 500) {
        recordRefusalOnThrow(t, error, { origin: input.origin, actor: input.actor, runId: input.runId, agentId: input.agentId, entryKind: kind });
      }
      console.warn({ event: "abuse_admission_fail_open", tenantId: readProfileOrNull(t)?.id, method: "acquireOrEnqueueRun" });
    }
  }
  const profile = readProfileOrNull(t);
  const runLimits = t.ctx.storage.kv.get<RunLimitsConfig>("runLimits") ?? null;
  const defaultModel = profile ? starterModelSettings(t, profile).defaultModel : concreteModelId("camelrun/default", t.env);
  const requestedModel = typeof input.model === "string" ? input.model.trim() || null : null;
  const effectiveModel = requestsDefaultModel(requestedModel) ? defaultModel : concreteModelId(requestedModel!, t.env);
  const keyScope = input.keyScope?.trim() || null;
  const ttlMs = input.ttlMs ?? ADMISSION_SLOT_TTL_MS;

  let drainPlan: DrainPlan | null = null;
  let txConsumedToken = false;
  let insertedNewRow = false;
  let needRearm = false;
  let enqueuedEvent: QueueAdmissionEventFields | null = null;
  let ackedEvent: QueueAdmissionEventFields | null = null;
  const txResult = await (async () => {
    try {
      const res = t.ctx.storage.transactionSync((): AcquireOrEnqueueResult => {
        const now = Date.now();
        const limit = profile?.concurrencyLimit ?? 25;
        const balanceUsd = profile?.balanceUsd ?? 0;

        // If cancelRun/abortRuns already released this runId while the enqueue was in flight, never resurrect a lease or queue entry.
        const tomb = t.ctx.storage.kv.get<number>(`slot_released:${input.runId}`);
        if (tomb !== undefined && tomb > now) {
          return { status: "cancelled" };
        }

        // Idempotency: already holding a lease for this runId?
        const existingRunLease = sql
          .exec(`SELECT 1 FROM active_leases WHERE run_id = ?1 AND expires_at > ?2 LIMIT 1`, input.runId, now)
          .toArray();
        if (existingRunLease.length > 0) {
          pruneExpiredLeases(t, now);
          sql.exec(`UPDATE active_leases SET expires_at = ?1 WHERE run_id = ?2`, now + ttlMs, input.runId);
          const dispatching = sql.exec<QueueRow>(
            `SELECT * FROM admission_queue WHERE run_id = ?1 AND state = 'dispatching' LIMIT 1`, input.runId,
          ).toArray()[0];
          sql.exec(`DELETE FROM admission_queue WHERE run_id = ?1`, input.runId);
          if (dispatching) ackedEvent = queueEventFields(profile, dispatching, now);
          return { status: "admitted", balanceUsd, active: countBusyAgentsUnprunedSync(t), limit, defaultModel, runLimits };
        }

        // Idempotency: already present in admission_queue?
        const existingQueueRow = sql
          .exec<QueueRow>(
            `SELECT * FROM admission_queue WHERE run_id = ?1 LIMIT 1`,
            input.runId,
          )
          .toArray()[0];
        if (existingQueueRow) {
          if (existingQueueRow.state === "failing") {
            const code = existingQueueRow.fail_code ?? "admission_queue_timeout";
            throw codedApiError(code, existingQueueRow.fail_message ?? "Queued run failed.", 408);
          }
          if (existingQueueRow.state === "dispatching") {
            pruneExpiredLeases(t, now);
            upsertActiveLeaseSync(t, input.runId, input.agentId, now, now + ttlMs);
            sql.exec(`DELETE FROM admission_queue WHERE run_id = ?1`, input.runId);
            needRearm = scheduleAdmissionAlarmSync(t, now);
            ackedEvent = queueEventFields(profile, existingQueueRow, now);
            return { status: "admitted", balanceUsd, active: countBusyAgentsUnprunedSync(t), limit, defaultModel, runLimits };
          }
          needRearm = scheduleAdmissionAlarmSync(t, now);
          const pos = getAdmissionQueuePositionSync(t, input.runId, now);
          return {
            status: "queued",
            reason: existingQueueRow.reason ?? "concurrency",
            queuedAt: pos?.queuedAt ?? existingQueueRow.enqueued_at,
            queuePosition: pos?.queuePosition ?? 1,
            expiresAt: pos?.expiresAt ?? existingQueueRow.expires_at,
          };
        }

        if (kind === "stateless") abuseControls(t).assertAdmission();
        const decision = evaluateImmediateAdmissionSync(t, profile, input.agentId, kind, now);
        const { currentActive, reason, retryAfterMs } = decision;
        if (decision.canAdmit) {
          txConsumedToken = true;
          const active = claimImmediateSync(t, input.runId, input.agentId, now, ttlMs, decision);
          return { status: "admitted", balanceUsd, active, limit, defaultModel, runLimits };
        }
        if (input.allowQueue === false) {
          if (reason === "rate_limit") {
            throw markRefusal(apiError("rate_limited", "Tenant rate limit exceeded"), {
              kind: "rate_limited", errorCode: "rate_limited",
              detail: decision.rate.tokens < 1 ? RUNS_RATE_BUCKET_KEY : "queued_ahead",
              limitValue: decision.rate.capacity, retryAfterMs,
            });
          }
          throw markRefusal(apiError("concurrency_limit_exceeded", `Busy agent concurrency limit reached (${currentActive}/${limit})`), {
            kind: "concurrency_refused", errorCode: "concurrency_limit_exceeded",
            detail: currentActive >= limit ? "at_capacity" : "queued_ahead",
            limitValue: limit, observedValue: currentActive,
          });
        }

        // Immediate runs already check funding in executeStatelessRun, including its
        // funding report and model validation. Refuse unfunded waits before insertion.
        if (kind === "stateless") {
          const funding = checkQueuedEntryFundingSync(
            t, profile ? newDrainFundingContext(t, profile) : null, { model: effectiveModel, key_scope: keyScope }, now,
          );
          if (funding) throw apiError(funding.code as ApiErrorCode, funding.message, funding);
        }
        const { maxAgeMs, queued: queuedCount } = assertAdmissionQueueNotFullSync(t, now);
        const effectiveMaxAgeMs = input.maxWaitMs !== undefined
          ? Math.min(maxAgeMs, Math.max(1, Math.floor(input.maxWaitMs))) : maxAgeMs;
        const expiresAt = now + effectiveMaxAgeMs;
        sql.exec(
          `INSERT INTO admission_queue (run_id, agent_id, kind, state, enqueued_at, expires_at, key_scope, model, payload_json, reason, waiter_expires_at, origin, actor)
             VALUES (?1, ?2, ?3, 'queued', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
          input.runId, input.agentId, kind, now, expiresAt, keyScope, effectiveModel,
          kind === "stateless" || input.ttlMs !== undefined ? JSON.stringify({ ttlMs }) : null, reason,
          kind === "stateless" ? Math.min(expiresAt, now + readStatelessWaiterTtlMsSync(t)) : null,
          input.origin ?? null, normalizeActorValue(input.actor),
        );
        insertedNewRow = true;
        t.statelessAdmissionFailures.delete(input.runId);
        t.mayHaveAdmissionQueue = true;

        // If slots freed because a lease expired while entries were waiting ahead, drain ahead entries in FIFO order now.
        if (currentActive < limit && decision.rate.tokens >= 1) {
          drainPlan = claimAndScheduleAdmissionDrainSync(t, now);
          needRearm = drainPlan.needRearm;
        } else {
          needRearm = scheduleAdmissionAlarmSync(t, now);
        }

        const pos = getAdmissionQueuePositionSync(t, input.runId, now);
        // If the drain immediately claimed this very run, report it as admitted so AgentDO starts it immediately.
        if (!pos) {
          const claimed = sql
            .exec<{ run_id: string }>(`SELECT run_id FROM active_leases WHERE run_id = ?1 LIMIT 1`, input.runId)
            .toArray();
          if (claimed.length > 0) {
            txConsumedToken = true;
            // Remove it from drainPlan.toDispatch so TenantDO doesn't also RPC AgentDO while AgentDO is starting it now.
            if (drainPlan) {
              drainPlan.toWakeStateless = drainPlan.toWakeStateless.filter((d) => d.row.run_id !== input.runId);
              drainPlan.toDispatch = drainPlan.toDispatch.filter((d) => d.run_id !== input.runId);
            }
            sql.exec(`DELETE FROM admission_queue WHERE run_id = ?1`, input.runId);
            needRearm = scheduleAdmissionAlarmSync(t, now) || needRearm;
            if (drainPlan) drainPlan.needRearm = needRearm;
            return { status: "admitted", balanceUsd, active: countBusyAgentsUnprunedSync(t), limit, defaultModel, runLimits };
          }
        }

        // This caller must await the alarm write before acknowledging the enqueue.
        if (drainPlan) drainPlan.needRearm = false;
        const queuePosition = pos?.queuePosition ?? queuedCount + 1;
        enqueuedEvent = {
          tenantId: profile?.id, runId: input.runId, agentId: input.agentId, kind, reason, queuePosition,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          origin: input.origin, actor: input.actor,
          limitValue: reason === "rate_limit" ? decision.rate.capacity : limit,
          ...(reason === "concurrency" ? { observedValue: currentActive } : {}),
        };
        logEvent("admission_queue_enqueued", {
          tenantId: profile?.id, runId: input.runId, agentId: input.agentId, kind, reason, queuePosition,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
        return {
          status: "queued",
          reason,
          queuedAt: pos?.queuedAt ?? now,
          queuePosition,
          expiresAt: pos?.expiresAt ?? expiresAt,
        };
      });

      if (needRearm && res.status === "queued") {
        try {
          await rearmAdmissionAlarm(t, { throwOnFailure: true });
        } catch (err) {
          if (insertedNewRow) sql.exec("DELETE FROM admission_queue WHERE run_id = ?1 AND state = 'queued'", input.runId);
          throw err;
        } finally {
          // Other claims in the same transaction still need delivery even if this enqueue failed.
          if (drainPlan) t.ctx.waitUntil(executeDrainPlan(t, drainPlan));
        }
      } else if (drainPlan) {
        t.ctx.waitUntil(executeDrainPlan(t, drainPlan));
      } else if (needRearm) {
        await rearmAdmissionAlarm(t);
      }
      return res;
    } catch (err) {
      recordRefusalOnThrow(t, err, { origin: input.origin, actor: input.actor, runId: input.runId, agentId: input.agentId, entryKind: kind }, effectiveModel);
    }
  })();

  if (enqueuedEvent) recordQueueAdmissionEventSync(t, "enqueued", enqueuedEvent);
  if (ackedEvent) recordQueueAdmissionEventSync(t, "dequeued", ackedEvent);

  if (txResult.status === "admitted" && input.includeProviderCredentials) {
    try {
      const prefetchedProvider = await prefetchProvider(t, effectiveModel, keyScope);
      return { ...txResult, prefetchedProvider };
    } catch (err) {
      // Refund before release so the drain can use the returned token.
      if (txConsumedToken) refundRunTokenSync(t);
      await releaseSlot(t, input.runId).catch(() => {});
      throw err;
    }
  }
  return txResult;
}

export function refundRunTokenSync(t: Tenant): void {
  t.ctx.storage.transactionSync(() => {
    const now = Date.now();
    const rate = peekRateBucketSync(t, readProfileOrNull(t), RUNS_RATE_BUCKET_KEY, now);
    writeRateBucketSync(t, RUNS_RATE_BUCKET_KEY, Math.min(rate.capacity, rate.tokens + 1), now);
  });
}

// ---- Drain state machine (atomic SQLite claim + async dispatch + alarm safety net) ----

type QueueRow = {
  seq: number;
  run_id: string;
  agent_id: string;
  kind: AdmissionQueueKind;
  reason: AdmissionQueueReason | null;
  state: "queued" | "dispatching" | "failing";
  fail_code?: string | null;
  fail_message?: string | null;
  waiter_expires_at?: number | null;
  enqueued_at: number;
  expires_at: number;
  key_scope: string | null;
  model: string | null;
  payload_json: string | null;
  dispatch_attempts: number;
  last_dispatch_at: number | null;
  origin?: AdmissionOrigin | null;
  actor?: string | null;
};

export interface DrainPlan {
  toDispatch: QueueRow[];
  toWakeStateless: Array<{ row: QueueRow; outcome: StatelessWaitOutcome }>;
  toFail: Array<{ row: QueueRow; code: string; message: string }>;
  expiredEvents: QueueAdmissionEventFields[];
  needRearm: boolean;
  hasMoreQueued: boolean;
}

type DrainFundingContext = {
  profile: TenantProfile;
  settings: ReturnType<typeof starterModelSettings>;
  configuredFirstParty: boolean;
  isInternal: boolean;
  monthSpendUsd?: number;
  infraCreditRemaining?: number;
};

function newDrainFundingContext(t: Tenant, profile: TenantProfile): DrainFundingContext {
  const configuredFirstParty = Boolean(platformCreditReserve(t.env, profile.id));
  return {
    profile,
    settings: starterModelSettings(t, profile),
    configuredFirstParty,
    isInternal: isInternalBilling(profile, configuredFirstParty),
  };
}

/**
 * Checks whether a queued entry is allowed to run under the tenant's live funding & monthly cap.
 * Mock models and internal tenants bypass funding checks (matching `engine-runs.ts` & `starter-credit.ts`).
 * Returns `null` if funded, or `{ code, message }` if refused.
 */
function checkQueuedEntryFundingSync(
  t: Tenant,
  ctx: DrainFundingContext | null,
  row: Pick<QueueRow, "model" | "key_scope">,
  now: number,
): { code: string; message: string; starterCreditModel?: string } | null {
  if (!ctx) return null;
  const { profile, settings, configuredFirstParty, isInternal } = ctx;
  const concrete = row.model
    ? (requestsDefaultModel(row.model) ? settings.defaultModel : concreteModelId(row.model, t.env))
    : settings.defaultModel;
  if (isMockModel(concrete)) return null;
  if (!isInternal) {
    const lookup = getProviderLookupCandidates(t.env, concrete, row.key_scope ?? null);
    const byokRow = lookup.isMock ? null : findSealedProviderRow(t, lookup.candidates, row.key_scope ?? null);
    if (byokRow) {
      // BYOK: tokens cost $0, but agent time and VM compute still require positive balance, starter credit, or infra credit.
      if (profile.balanceUsd > 0 || settings.starterCreditUsd > 0) return null;
      ctx.infraCreditRemaining ??= infraCreditRemainingSync(t);
      if (ctx.infraCreditRemaining > 0) return null;
      return {
        code: "insufficient_credits",
        message: "Tenant balance, starter credit and infra credit are exhausted. Runs on your own provider key still pay for agent time and VM compute: top up credits.",
      };
    }
  }
  try {
    ctx.monthSpendUsd ??= t.getMonthSpendUsd(now);
    assertPlatformFunds(
      {
        balanceUsd: profile.balanceUsd,
        starterCreditUsd: settings.starterCreditUsd,
        monthlyCapUsd: profile.monthlyCapUsd,
        monthSpendUsd: ctx.monthSpendUsd,
        billingMode: profile.billingMode,
        hardMonthlyCap: profile.hardMonthlyCap,
      },
      concrete,
      configuredFirstParty,
    );
    return null;
  } catch (err) {
    const api = extractApiError(err);
    return api ? { code: api.code, message: api.message, starterCreditModel: api.starterCreditModel } : null;
  }
}

function computeNextAdmissionAlarmSync(t: Tenant, now: number): number | null {
  const sql = t.ctx.storage.sql;
  const candidates: number[] = [];
  const queueStats = sql
    .exec<{ total: number; dispatching: number; queued: number; min_expires: number | null }>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN state IN ('dispatching', 'failing') THEN 1 ELSE 0 END) AS dispatching,
              SUM(CASE WHEN state = 'queued' THEN 1 ELSE 0 END) AS queued,
              MIN(CASE WHEN kind = 'stateless' AND waiter_expires_at IS NOT NULL THEN waiter_expires_at ELSE expires_at END)
                FILTER (WHERE state = 'queued') AS min_expires
         FROM admission_queue`,
    )
    .one();
  const total = Number(queueStats.total ?? 0);
  if (total === 0) {
    t.mayHaveAdmissionQueue = false;
  } else {
    t.mayHaveAdmissionQueue = true;
    if (Number(queueStats.dispatching ?? 0) > 0) {
      candidates.push(now + ADMISSION_QUEUE_DISPATCH_RETRY_MS);
    }
    if (Number(queueStats.queued ?? 0) > 0) {
      candidates.push(now + ADMISSION_QUEUE_SAFETY_POLL_MS);
      const head = admissionHeadSync(t, now);
      const profile = readProfileOrNull(t);
      const busy = countBusyAgentsUnprunedSync(t);
      if (head && (busy < (profile?.concurrencyLimit ?? 25) || holdsAgentLease(t, head.kind, head.agent_id))) {
        candidates.push(Math.max(now + 25, nextRateTokenAtSync(t, profile, RUNS_RATE_BUCKET_KEY, 1, now)));
      } else {
        const minLease = sql
          .exec<{ exp: number | null }>(`SELECT MIN(expires_at) AS exp FROM active_leases WHERE expires_at > ?1`, now)
          .one().exp;
        if (minLease !== null) candidates.push(Math.max(now + 250, Number(minLease) + 50));
      }
    }
    if (queueStats.min_expires !== null) {
      candidates.push(Math.max(now + 100, Number(queueStats.min_expires)));
    }
  }

  return candidates.length > 0 ? Math.min(...candidates) : null;
}

export function scheduleAdmissionAlarmSync(t: Tenant, now = Date.now()): boolean {
  const nextAt = computeNextAdmissionAlarmSync(t, now);
  if (nextAt === null) {
    return t.alarmJobs.cancelSync(TENANT_ADMISSION_QUEUE_JOB);
  }
  const existing = t.alarmJobs.dueAt(TENANT_ADMISSION_QUEUE_JOB);
  if (existing !== undefined && existing <= nextAt && existing > now) return Boolean(t.admissionAlarmDirty);
  return t.alarmJobs.pushSync({
    id: TENANT_ADMISSION_QUEUE_JOB,
    fn: TENANT_ADMISSION_QUEUE_JOB,
    time: nextAt,
    retry: "retry",
  }) || Boolean(t.admissionAlarmDirty);
}

function queueLeaseTtl(row: QueueRow): number {
  if (row.payload_json) {
    try {
      const ttl = JSON.parse(row.payload_json)?.ttlMs;
      if (Number.isFinite(ttl) && ttl > 0) return ttl;
    } catch { /* Legacy payloads use the default lease. */ }
  }
  return ADMISSION_SLOT_TTL_MS;
}

function queueEventFields(profile: TenantProfile | null, row: QueueRow, now: number): QueueAdmissionEventFields {
  return { ...queueLogFields(profile, row, now), actor: row.actor ?? undefined };
}

function queueLogFields(profile: TenantProfile | null, row: QueueRow, now: number): QueueAdmissionEventFields {
  return {
    tenantId: profile?.id, runId: row.run_id, agentId: row.agent_id, kind: row.kind,
    reason: row.reason ?? "concurrency", waitMs: Math.max(0, now - row.enqueued_at),
    ...(row.origin ? { origin: row.origin } : {}),
  };
}

function queueTimeout(profile: TenantProfile | null, row: QueueRow, now: number) {
  const code = "admission_queue_timeout";
  logEvent("admission_queue_expired", { ...queueLogFields(profile, row, now), code }, { level: "warn" });
  const prefix = "Run exceeded the maximum wait time in the tenant admission queue before ";
  const message = row.state === "dispatching"
    ? "Run could not be dispatched from the tenant admission queue before timing out."
    : row.reason === "rate_limit"
      ? prefix + "rate-limit capacity became available."
      : prefix + "a concurrency slot became available.";
  return { code, message };
}

function statelessAdmission(t: Tenant, profile: TenantProfile | null): StatelessWaitOutcome {
  return {
    status: "admitted",
    runLimits: t.ctx.storage.kv.get<RunLimitsConfig>("runLimits") ?? null,
    defaultModel: profile ? starterModelSettings(t, profile).defaultModel : concreteModelId("camelrun/default", t.env),
    balanceUsd: profile?.balanceUsd ?? 0,
  };
}

/**
 * Atomically claims eligible FIFO runs into `active_leases` (marking them `'dispatching'`), expires stale
 * rows, fails entries blocked by funding or suspension, and arms the safety-net alarm.
 * MUST be called inside `t.ctx.storage.transactionSync(...)`.
 */
export function claimAndScheduleAdmissionDrainSync(t: Tenant, now = Date.now()): DrainPlan {
  const sql = t.ctx.storage.sql;
  const profile = readProfileOrNull(t);
  const limit = profile?.concurrencyLimit ?? 25;
  const toDispatch: QueueRow[] = [];
  const toFail: DrainPlan["toFail"] = [];
  const toWakeStateless: DrainPlan["toWakeStateless"] = [];
  const expiredEvents: QueueAdmissionEventFields[] = [];

  function recordQueueTimeout(row: QueueRow) {
    const failure = queueTimeout(profile, row, now);
    expiredEvents.push({
      ...queueEventFields(profile, row, now),
      code: failure.code,
      errorContext: { model: row.model ?? undefined, message: failure.message },
      limitValue: Math.max(0, row.expires_at - row.enqueued_at),
    });
    recordQueueFailure(row, failure);
  }

  function recordQueueFailure(row: QueueRow, failure: { code: string; message: string }) {
    // The delete triggers close intervals at the earlier of expiry and SQLite
    // statement time. End failed work at the same instant we claim its successor.
    if (row.state === "dispatching") {
      sql.exec("UPDATE active_leases SET expires_at = ?1 WHERE run_id = ?2 AND expires_at > ?1", now, row.run_id);
      sql.exec("DELETE FROM active_leases WHERE run_id = ?1", row.run_id);
    }
    if (row.kind === "agent") {
      // Keep the failure durable until AgentDO acknowledges it, even across TenantDO restarts.
      sql.exec(
        `UPDATE admission_queue SET state = 'failing', fail_code = ?1, fail_message = ?2,
           dispatch_attempts = 1, last_dispatch_at = ?3 WHERE run_id = ?4`,
        failure.code, failure.message, now, row.run_id,
      );
      toFail.push({ row, ...failure });
      return;
    }
    if (row.state === "queued" && row.expires_at > now) {
      sql.exec("UPDATE admission_queue SET expires_at = ?1 WHERE run_id = ?2", now, row.run_id);
    }
    sql.exec("DELETE FROM admission_queue WHERE run_id = ?1", row.run_id);
    const failures = t.statelessAdmissionFailures;
    if (failures.size >= 256) failures.delete(failures.keys().next().value!);
    failures.set(row.run_id, failure);
    toWakeStateless.push({ row, outcome: { status: "failed", ...failure } });
  }

  function dispatch(row: QueueRow) {
    if (row.kind === "stateless") {
      toWakeStateless.push({ row, outcome: statelessAdmission(t, profile) });
    } else {
      toDispatch.push(row);
    }
  }

  pruneExpiredLeases(t, now);

  function abandoned(row: QueueRow): boolean {
    return row.kind === "stateless" && row.waiter_expires_at != null && row.waiter_expires_at <= now &&
      !t.statelessAdmissionWaiters.get(row.run_id)?.size;
  }

  // 1. Expire stale runs and abandoned stateless requests (bounded per tick).
  const expiredRows = sql
    .exec<QueueRow>(
      `SELECT * FROM admission_queue WHERE state = 'queued'
         AND (expires_at <= ?1 OR (kind = 'stateless' AND waiter_expires_at <= ?1))
       ORDER BY seq ASC LIMIT ?2`,
      now,
      ADMISSION_QUEUE_DRAIN_BATCH,
    )
    .toArray();
  for (const row of expiredRows) {
    if (row.expires_at > now && !abandoned(row)) continue;
    recordQueueTimeout(row);
  }

  // 2. Retry unacknowledged dispatches and failures.
  const retryCutoff = now - ADMISSION_QUEUE_DISPATCH_RETRY_MS;
  const stuckRows = sql
    .exec<QueueRow>(
      `SELECT * FROM admission_queue WHERE state IN ('dispatching', 'failing') AND COALESCE(last_dispatch_at, 0) <= ?1 ORDER BY seq ASC LIMIT ?2`,
      retryCutoff,
      ADMISSION_QUEUE_DRAIN_BATCH,
    )
    .toArray();
  for (const row of stuckRows) {
    if (row.state === "failing") {
      if (row.dispatch_attempts >= ADMISSION_QUEUE_MAX_DISPATCH_ATTEMPTS) {
        sql.exec("DELETE FROM admission_queue WHERE run_id = ?1", row.run_id);
        continue;
      }
      sql.exec(
        `UPDATE admission_queue SET dispatch_attempts = dispatch_attempts + 1, last_dispatch_at = ?1 WHERE run_id = ?2`,
        now, row.run_id,
      );
      toFail.push({ row, code: row.fail_code ?? "admission_queue_timeout", message: row.fail_message ?? "Queued run failed." });
      continue;
    }
    const maxAttempts = row.kind === "stateless" ? 3 : ADMISSION_QUEUE_MAX_DISPATCH_ATTEMPTS;
    if (row.dispatch_attempts >= maxAttempts || row.expires_at <= now) {
      recordQueueTimeout(row);
      continue;
    }

    // Refresh lease and retry dispatch.
    upsertActiveLeaseSync(t, row.run_id, row.agent_id, now, now + queueLeaseTtl(row));
    sql.exec(
      `UPDATE admission_queue SET dispatch_attempts = dispatch_attempts + 1, last_dispatch_at = ?1 WHERE run_id = ?2`,
      now,
      row.run_id,
    );
    dispatch({ ...row, dispatch_attempts: row.dispatch_attempts + 1, last_dispatch_at: now });
  }

  // 3. Check tenant suspension before admitting new queued runs.
  let suspendedError: { code: string; message: string } | null = null;
  try {
    abuseControls(t).assertAdmission();
  } catch (err) {
    const api = extractApiError(err);
    if (api && api.status >= 400 && api.status < 500) {
      suspendedError = { code: api.code, message: api.message };
    }
  }

  // 4. Claim FIFO queued runs into available busy-agent slots.
  let busy = countBusyAgentsUnprunedSync(t);
  const fundingCtx = profile ? newDrainFundingContext(t, profile) : null;
  const candidates = sql
    .exec<QueueRow>(
      `SELECT * FROM admission_queue WHERE state = 'queued' AND expires_at > ?1 ORDER BY seq ASC LIMIT ?2`,
      now,
      ADMISSION_QUEUE_DRAIN_BATCH,
    )
    .toArray();

  const rate = peekRateBucketSync(t, profile, RUNS_RATE_BUCKET_KEY, now);
  let availableTokens = rate.tokens;
  let tokensConsumed = 0;
  for (const row of candidates) {
    if (abandoned(row)) {
      recordQueueTimeout(row);
      continue;
    }
    const failure = suspendedError ?? checkQueuedEntryFundingSync(t, fundingCtx, row, now);
    if (failure) {
      recordQueueFailure(row, failure);
      continue;
    }

    if (availableTokens < 1) break;
    const alreadyHeld = holdsAgentLease(t, row.kind, row.agent_id);
    if (!alreadyHeld && busy >= limit) {
      // Strict FIFO: stop at the head-of-line entry that needs a slot.
      break;
    }

    upsertActiveLeaseSync(t, row.run_id, row.agent_id, now, now + queueLeaseTtl(row));
    availableTokens -= 1;
    tokensConsumed += 1;
    if (!alreadyHeld) busy += 1;
    sql.exec(
      `UPDATE admission_queue SET state = 'dispatching', dispatch_attempts = dispatch_attempts + 1, last_dispatch_at = ?1 WHERE run_id = ?2`,
      now,
      row.run_id,
    );
    logEvent("admission_queue_dequeued", queueLogFields(profile, row, now));
    dispatch({
      ...row,
      state: "dispatching",
      dispatch_attempts: row.dispatch_attempts + 1,
      last_dispatch_at: now,
    });
  }

  if (tokensConsumed > 0) writeRateBucketSync(t, RUNS_RATE_BUCKET_KEY, availableTokens, now);
  const hasMoreQueued = Boolean(admissionHeadSync(t, now));
  const needRearm = scheduleAdmissionAlarmSync(t, now);

  return { toDispatch, toFail, toWakeStateless, expiredEvents, needRearm, hasMoreQueued };
}

async function rearmAdmissionAlarm(t: Tenant, opts?: { throwOnFailure?: boolean }): Promise<void> {
  // A concurrent enqueue must not mistake a pending alarm write for a successful one.
  t.admissionAlarmDirty = true;
  try {
    await retry(() => t.alarmJobs.rearm(), {
      attempts: 3, baseMs: 25, maxMs: 100, jitter: false, retryOn: () => true, label: "admission alarm rearm",
    });
    t.admissionAlarmDirty = false;
  } catch (error) {
    t.admissionAlarmDirty = true;
    logEvent("admission_queue_alarm_rearm_failed", { error }, { level: "warn" });
    if (opts?.throwOnFailure) throw apiError("admission_alarm_unavailable", "Unable to arm admission queue wake alarm");
  }
}

export function confirmStatelessAdmission(t: Tenant, runId: string): { confirmed: boolean } {
  ensureSql(t);
  const sql = t.ctx.storage.sql;
  let needRearm = false;
  let ackedRow: QueueRow | undefined;
  const confirmed = t.ctx.storage.transactionSync(() => {
    ackedRow = sql.exec<QueueRow>(
      `SELECT * FROM admission_queue WHERE run_id = ?1 AND kind = 'stateless' AND state = 'dispatching' LIMIT 1`, runId,
    ).toArray()[0];
    if (!ackedRow) return false;
    const deleted = sql.exec(
      `DELETE FROM admission_queue WHERE run_id = ?1 AND kind = 'stateless' AND state = 'dispatching'`, runId,
    );
    const removed = deleted.rowsWritten > 0;
    if (removed) needRearm = scheduleAdmissionAlarmSync(t);
    return removed;
  });
  if (confirmed && ackedRow) {
    recordQueueAdmissionEventSync(t, "dequeued", queueEventFields(readProfileOrNull(t), ackedRow, Date.now()));
  }
  if (needRearm) t.ctx.waitUntil(rearmAdmissionAlarm(t));
  return { confirmed };
}

export function wakeStatelessWaiter(t: Tenant, runId: string, outcome: StatelessWaitOutcome): void {
  const waiters = t.statelessAdmissionWaiters.get(runId);
  if (!waiters?.size) return;
  t.statelessAdmissionWaiters.delete(runId);
  t.statelessAdmissionFailures.delete(runId);
  for (const resolve of waiters) resolve(outcome);
}

export async function waitForQueuedStatelessRun(
  t: Tenant, runId: string, waitSliceMs = 15_000,
): Promise<StatelessWaitOutcome | { status: "waiting" }> {
  ensureSql(t);
  const sql = t.ctx.storage.sql;
  let needRearm = false;
  let expiredEvent: QueueAdmissionEventFields | null = null;
  const immediate = t.ctx.storage.transactionSync((): StatelessWaitOutcome | null => {
    const now = Date.now();
    if ((t.ctx.storage.kv.get<number>(`slot_released:${runId}`) ?? 0) > now) return { status: "cancelled" };
    const row = sql.exec<QueueRow>(
      "SELECT * FROM admission_queue WHERE run_id = ?1 AND kind = 'stateless'", runId,
    ).toArray()[0];
    if (row) {
      if (row.state === "dispatching") {
        // A dropped wake reply is recoverable until the caller confirms receipt.
        upsertActiveLeaseSync(t, runId, row.agent_id, now, now + queueLeaseTtl(row));
        return statelessAdmission(t, readProfileOrNull(t));
      }
      if (row.expires_at <= now) {
        sql.exec("DELETE FROM admission_queue WHERE run_id = ?1", runId);
        needRearm = scheduleAdmissionAlarmSync(t, now);
        const profile = readProfileOrNull(t);
        const failure = queueTimeout(profile, row, now);
        expiredEvent = {
          ...queueEventFields(profile, row, now),
          code: failure.code,
          errorContext: { model: row.model ?? undefined, message: failure.message },
          limitValue: Math.max(0, row.expires_at - row.enqueued_at),
        };
        return { status: "failed", ...failure };
      }
      const waiterTtl = readStatelessWaiterTtlMsSync(t);
      const ttl = Math.max(waiterTtl, waitSliceMs + Math.min(10_000, waiterTtl));
      sql.exec(
        "UPDATE admission_queue SET waiter_expires_at = ?1 WHERE run_id = ?2 AND state = 'queued'",
        Math.min(row.expires_at, now + ttl), runId,
      );
      needRearm = scheduleAdmissionAlarmSync(t, now);
      return null;
    }
    if (sql.exec("SELECT 1 FROM active_leases WHERE run_id = ?1 AND expires_at > ?2", runId, now).toArray().length) {
      return statelessAdmission(t, readProfileOrNull(t));
    }
    const failure = t.statelessAdmissionFailures.get(runId);
    t.statelessAdmissionFailures.delete(runId);
    return {
      status: "failed",
      ...(failure ?? { code: "admission_queue_timeout", message: "Run is no longer in the tenant admission queue." }),
    };
  });
  if (expiredEvent) recordQueueAdmissionEventSync(t, "expired", expiredEvent);
  if (immediate) {
    if (needRearm) await rearmAdmissionAlarm(t);
    return immediate;
  }

  // Register before any await so a release or alarm during rearm cannot miss the waiter.
  const waiters = t.statelessAdmissionWaiters.get(runId) ?? new Set<(outcome: StatelessWaitOutcome) => void>();
  t.statelessAdmissionWaiters.set(runId, waiters);
  const { promise, resolve } = Promise.withResolvers<StatelessWaitOutcome | { status: "waiting" }>();
  waiters.add(resolve);
  const timer = setTimeout(() => {
    waiters.delete(resolve);
    resolve({ status: "waiting" });
  }, Math.min(Math.max(50, waitSliceMs), 25_000));
  try {
    if (needRearm) await rearmAdmissionAlarm(t);
    return await promise;
  } finally {
    clearTimeout(timer);
    waiters.delete(resolve);
    if (!waiters.size && t.statelessAdmissionWaiters.get(runId) === waiters) t.statelessAdmissionWaiters.delete(runId);
  }
}

function dropQueuedRunAndLeaseSync(t: Tenant, runId: string): void {
  const sql = t.ctx.storage.sql;
  t.ctx.storage.transactionSync(() => {
    const removed = sql.exec("DELETE FROM admission_queue WHERE run_id = ?1 AND state = 'dispatching'", runId);
    if (removed.rowsWritten) sql.exec("DELETE FROM active_leases WHERE run_id = ?1", runId);
  });
}

async function dispatchSingleAgentEntry(
  t: Tenant,
  row: QueueRow,
  defaultModel: string,
  balanceUsd: number,
): Promise<"acked" | "freed" | "retry"> {
  try {
    const concrete = row.model
      ? (requestsDefaultModel(row.model) ? defaultModel : concreteModelId(row.model, t.env))
      : defaultModel;
    const prefetchedProvider = await prefetchProvider(t, concrete, row.key_scope ?? null);
    const res = await withTimeout(
      () =>
        getAgentStub(t.env, row.agent_id).admitQueuedRun(row.run_id, {
          defaultModel,
          balanceUsd,
          prefetchedProvider,
          queueReason: row.reason ?? "concurrency",
          queueWaitMs: Math.max(0, Date.now() - row.enqueued_at),
        }),
      AGENT_DISPATCH_TIMEOUT_MS,
      "admit queued run",
    );
    if (res.ok) {
      // A late dispatch ACK must not erase a failure awaiting delivery.
      const deleted = t.ctx.storage.sql.exec("DELETE FROM admission_queue WHERE run_id = ?1 AND state = 'dispatching'", row.run_id);
      if (deleted.rowsWritten > 0) {
        recordQueueAdmissionEventSync(t, "dequeued", queueEventFields(readProfileOrNull(t), row, Date.now()));
      }
      return "acked";
    }
    // Agent deleted or run already cancelled/terminal: drop queue entry AND release claimed lease!
    dropQueuedRunAndLeaseSync(t, row.run_id);
    return "freed";
  } catch (err) {
    const api = extractApiError(err);
    if (api && (api.status === 404 || api.code === "agent_deleting" || api.code === "agent_deleted")) {
      dropQueuedRunAndLeaseSync(t, row.run_id);
      return "freed";
    }
    logEvent(
      "admission_queue_dispatch_retry",
      { runId: row.run_id, agentId: row.agent_id, attempts: row.dispatch_attempts, error: err },
      { level: "warn" },
    );
    return "retry";
  }
}

/**
 * Executes a `DrainPlan` produced by `claimAndScheduleAdmissionDrainSync`.
 * Sends `failQueuedRun` for expired/funding-blocked entries and dispatches claimed agent runs
 * (reclaiming and chaining immediately if any target agent is gone).
 */
export async function executeDrainPlan(t: Tenant, initialPlan: DrainPlan): Promise<void> {
  let plan: DrainPlan | null = initialPlan;
  let rounds = 0;

  while (plan && rounds < 4) {
    rounds += 1;
    for (const ev of plan.expiredEvents) {
      recordQueueAdmissionEventSync(t, "expired", ev);
    }
    for (const { row, outcome } of plan.toWakeStateless) {
      wakeStatelessWaiter(t, row.run_id, outcome);
    }
    if (plan.needRearm) {
      await rearmAdmissionAlarm(t);
    }

    // Notify failed / expired runs.
    if (plan.toFail.length > 0) {
      await Promise.allSettled(
        plan.toFail.map(async ({ row, code, message }) => {
          try {
            await withTimeout(
              () => getAgentStub(t.env, row.agent_id).failQueuedRun(row.run_id, code, message),
              AGENT_DISPATCH_TIMEOUT_MS,
              "fail queued run",
            );
          } catch (err) {
            const api = extractApiError(err);
            if (api?.status !== 404 && api?.code !== "agent_deleting" && api?.code !== "agent_deleted") {
              logEvent("admission_queue_fail_notify_error", { runId: row.run_id, agentId: row.agent_id, code, error: err }, { level: "warn" });
              return;
            }
          }
          t.ctx.storage.sql.exec("DELETE FROM admission_queue WHERE run_id = ?1 AND state = 'failing'", row.run_id);
        }),
      );
    }

    let freedSlots = 0;
    if (plan.toDispatch.length > 0) {
      const profile = readProfileOrNull(t);
      const defaultModel = profile ? starterModelSettings(t, profile).defaultModel : concreteModelId("camelrun/default", t.env);
      const balanceUsd = profile?.balanceUsd ?? 0;

      const outcomes = await Promise.all(
        plan.toDispatch.map((row) => dispatchSingleAgentEntry(t, row, defaultModel, balanceUsd)),
      );
      freedSlots = outcomes.filter((o) => o === "freed").length;
    }

    // Re-sync alarm after dispatches remove rows; if slots were freed or a full batch failed/expired, drain again!
    const shouldChain = freedSlots > 0 || (plan.toFail.length >= ADMISSION_QUEUE_DRAIN_BATCH && plan.hasMoreQueued);
    let nextPlan: DrainPlan | null = null;
    let rearmAfter = false;
    t.ctx.storage.transactionSync(() => {
      if (shouldChain && rounds < 4 && hasPendingAdmissionQueueSync(t)) {
        nextPlan = claimAndScheduleAdmissionDrainSync(t, Date.now());
      } else {
        rearmAfter = scheduleAdmissionAlarmSync(t, Date.now());
      }
    });
    if (rearmAfter) {
      await rearmAdmissionAlarm(t);
    }
    plan = nextPlan;
  }
}

/** Alarm handler for `TENANT_ADMISSION_QUEUE_JOB`. */
export async function runAdmissionQueueAlarm(t: Tenant): Promise<number | null> {
  ensureSql(t);
  const now = Date.now();
  let plan: DrainPlan | null = null;
  t.ctx.storage.transactionSync(() => {
    if (hasPendingAdmissionQueueSync(t)) {
      plan = claimAndScheduleAdmissionDrainSync(t, now);
    }
  });
  if (plan) {
    await executeDrainPlan(t, plan);
  }
  return computeNextAdmissionAlarmSync(t, Date.now());
}
