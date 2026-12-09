// Durable, fair, FIFO per-tenant admission queue in TenantDO SQLite.
//
// When a tenant reaches its busy-agents concurrency limit (50 Free, 250 Tier 1, ...), runs that opt into
// `admission: "queue"` (and internal swarm callers such as delegate/spawn_agent) wait here instead of
// failing with 429 concurrency_limit_exceeded. When a busy slot frees (in releaseSlot) or expires (via
// TENANT_ADMISSION_QUEUE_JOB alarm), the next queued run is atomically handed a lease in active_leases
// inside the same SQLite transaction, preventing slot stealing and guaranteeing busy <= limit.
import type { Tenant } from "./context.ts";
import { getAgentStub } from "../agent/shared.ts";
import { isMockModel } from "../lib/runtime-env.ts";
import { apiError, logEvent, withTimeout } from "../lib/reliable.ts";
import { concreteModelId, getProviderLookupCandidates } from "../model-ids.ts";
import { assertPlatformFunds, isInternalBilling, requestsDefaultModel } from "../starter-credit.ts";
import { extractApiError, type ProviderCredentials } from "../types.ts";
import { abuseControls, ensureAbuseIdentity } from "./abuse.ts";
import { readProfileOrNull, requireProfile } from "./accounts.ts";
import { countBusyAgents, prefetchProvider, pruneExpiredLeases } from "./agents.ts";
import { findSealedProviderRow } from "./keys.ts";
import { infraCreditRemainingSync, starterModelSettings } from "./ledger.ts";
import { ensureSql } from "./runtime.ts";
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
const ADMISSION_SLOT_TTL_MS = 600_000;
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

const KV_MAX_DEPTH = "admission_queue_max_depth";
const KV_MAX_AGE_MS = "admission_queue_max_age_ms";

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
      dispatch_attempts INTEGER NOT NULL DEFAULT 0,
      last_dispatch_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_admission_queue_agent ON admission_queue(agent_id, seq ASC);
    CREATE INDEX IF NOT EXISTS idx_admission_queue_state_seq ON admission_queue(state, seq ASC);
    CREATE INDEX IF NOT EXISTS idx_admission_queue_expires ON admission_queue(expires_at ASC);
  `);
}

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
    const n = Number(row.v);
    if (!Number.isFinite(n) || n < 1) continue;
    if (row.k === KV_MAX_DEPTH) maxDepth = Math.floor(n);
    if (row.k === KV_MAX_AGE_MS) maxAgeMs = Math.floor(n);
  }
  return { maxDepth, maxAgeMs };
}

/** Sets per-tenant admission queue bounds (for tests or operator tuning; `null` restores default). */
export async function setAdmissionQueueLimits(
  t: Tenant,
  input: { maxDepth?: number | null; maxAgeMs?: number | null },
): Promise<AdmissionQueueLimits> {
  requireProfile(t);
  t.ctx.storage.transactionSync(() => {
    if (input.maxDepth !== undefined) {
      if (input.maxDepth === null) {
        t.ctx.storage.sql.exec(`DELETE FROM tenant_kv WHERE k = ?1`, KV_MAX_DEPTH);
      } else if (Number.isInteger(input.maxDepth) && input.maxDepth >= 1) {
        t.ctx.storage.sql.exec(`INSERT OR REPLACE INTO tenant_kv (k, v) VALUES (?1, ?2)`, KV_MAX_DEPTH, String(input.maxDepth));
      } else {
        throw apiError("invalid_request", "maxDepth must be a positive integer or null");
      }
    }
    if (input.maxAgeMs !== undefined) {
      if (input.maxAgeMs === null) {
        t.ctx.storage.sql.exec(`DELETE FROM tenant_kv WHERE k = ?1`, KV_MAX_AGE_MS);
      } else if (Number.isInteger(input.maxAgeMs) && input.maxAgeMs >= 1) {
        t.ctx.storage.sql.exec(`INSERT OR REPLACE INTO tenant_kv (k, v) VALUES (?1, ?2)`, KV_MAX_AGE_MS, String(input.maxAgeMs));
      } else {
        throw apiError("invalid_request", "maxAgeMs must be a positive integer or null");
      }
    }
  });
  return readAdmissionQueueLimitsSync(t);
}

/** Fast-path check for whether `admission_queue` may hold any row (`queued` or `dispatching`). */
export function hasPendingAdmissionQueueSync(t: Tenant): boolean {
  if (!t.mayHaveAdmissionQueue) return false;
  const found = t.ctx.storage.sql.exec(`SELECT 1 FROM admission_queue LIMIT 1`).toArray().length > 0;
  t.mayHaveAdmissionQueue = found;
  return found;
}

/** True when at least one unexpired run is waiting in `admission_queue` (not yet claimed into a lease). */
export function hasQueuedAdmissionRowsSync(t: Tenant, now = Date.now()): boolean {
  if (!t.mayHaveAdmissionQueue) return false;
  return (
    t.ctx.storage.sql
      .exec(`SELECT 1 FROM admission_queue WHERE state = 'queued' AND expires_at > ?1 LIMIT 1`, now)
      .toArray().length > 0
  );
}

/** Number of runs waiting for a busy-agent slot in this tenant's admission queue (`busyAgents.queued`). */
export function countQueuedRuns(t: Tenant, now = Date.now()): number {
  ensureSql(t);
  if (!t.mayHaveAdmissionQueue) return 0;
  const row = t.ctx.storage.sql
    .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM admission_queue WHERE state = 'queued' AND expires_at > ?1`, now)
    .one();
  const cnt = Number(row.cnt ?? 0);
  if (cnt === 0) {
    // Also check if any dispatching rows remain before flipping the fast-path cache off.
    if (t.ctx.storage.sql.exec(`SELECT 1 FROM admission_queue LIMIT 1`).toArray().length === 0) {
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
  const row = t.ctx.storage.sql
    .exec<{ seq: number; enqueued_at: number; expires_at: number }>(
      `SELECT seq, enqueued_at, expires_at FROM admission_queue WHERE run_id = ?1 AND state = 'queued' AND expires_at > ?2 LIMIT 1`,
      runId,
      now,
    )
    .toArray()[0];
  if (!row) return null;
  const pos = t.ctx.storage.sql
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

/**
 * Fast-path slot acquisition for `authorizeAndPrepareRun` / `prepareAgentUpsert` when `allowQueue: true`.
 * Acquires a slot immediately ONLY if the agent already holds a lease OR (`busy < limit` AND no queued
 * runs are waiting ahead). Otherwise checks that the queue is not full (failing fast with 429
 * `admission_queue_full`) and returns `false` so `AgentDO` persists the run row first and calls
 * `acquireOrEnqueueRun` race-free.
 */
export function tryAcquireSlotFastPathSync(
  t: Tenant,
  profile: TenantProfile | null,
  runId: string,
  agentId: string,
  ttlMs = ADMISSION_SLOT_TTL_MS,
  now = Date.now(),
): boolean {
  const limit = profile?.concurrencyLimit ?? 25;
  pruneExpiredLeases(t, now);
  const existingAgentLease = t.ctx.storage.sql
    .exec<{ run_id: string }>(`SELECT run_id FROM active_leases WHERE agent_id = ?1 LIMIT 1`, agentId)
    .toArray();
  const currentActive = countBusyAgents(t, now);
  const queuedAhead = hasQueuedAdmissionRowsSync(t, now);
  if (existingAgentLease.length > 0 || (currentActive < limit && !queuedAhead)) {
    const expiresAt = now + ttlMs;
    t.ctx.storage.sql.exec(
      `INSERT INTO active_leases (run_id, agent_id, acquired_at, expires_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(run_id) DO UPDATE SET expires_at = excluded.expires_at`,
      runId,
      agentId,
      now,
      expiresAt,
    );
    return true;
  }
  const { maxDepth } = readAdmissionQueueLimitsSync(t);
  const queued = countQueuedRuns(t, now);
  if (queued >= maxDepth) {
    throw apiError(
      "admission_queue_full",
      `Tenant admission queue is full (${queued}/${maxDepth} queued runs). Retry after running work finishes or cancel queued runs.`,
    );
  }
  return false;
}

export type AcquireOrEnqueueResult =
  | {
      status: "admitted";
      balanceUsd: number;
      active: number;
      limit: number;
      defaultModel: string;
      prefetchedProvider?: { model: string; keyScope: string | null; credentials: ProviderCredentials | null };
    }
  | {
      status: "queued";
      queuedAt: number;
      queuePosition: number;
      expiresAt: number;
    }
  | {
      status: "cancelled";
    };

export async function acquireOrEnqueueRun(
  t: Tenant,
  input: {
    runId: string;
    agentId: string;
    keyScope?: string | null;
    model?: string | null;
    ttlMs?: number;
    skipAbuseAdmit?: boolean;
    includeProviderCredentials?: boolean;
  },
): Promise<AcquireOrEnqueueResult> {
  ensureSql(t);
  if (!input.skipAbuseAdmit) {
    try {
      (await ensureAbuseIdentity(t)).admitRun(input.runId);
    } catch (error) {
      const api = extractApiError(error);
      if (api && api.status >= 400 && api.status < 500) throw error;
      console.warn({ event: "abuse_admission_fail_open", tenantId: readProfileOrNull(t)?.id, method: "acquireOrEnqueueRun" });
    }
  }
  const profile = readProfileOrNull(t);
  const defaultModel = profile ? starterModelSettings(t, profile).defaultModel : concreteModelId("camelrun/default", t.env);
  const requestedModel = input.model?.trim() || null;
  const effectiveModel = requestsDefaultModel(requestedModel) ? defaultModel : concreteModelId(requestedModel!, t.env);
  const keyScope = input.keyScope?.trim() || null;
  const ttlMs = input.ttlMs ?? ADMISSION_SLOT_TTL_MS;

  let drainPlan: DrainPlan | null = null;
  let needRearm = false;
  const txResult = t.ctx.storage.transactionSync((): AcquireOrEnqueueResult => {
    const now = Date.now();
    const limit = profile?.concurrencyLimit ?? 25;
    const balanceUsd = profile?.balanceUsd ?? 0;
    pruneExpiredLeases(t, now);

    // If cancelRun/abortRuns already released this runId while the enqueue was in flight, never resurrect a lease or queue entry.
    const tomb = t.ctx.storage.kv.get<number>(`slot_released:${input.runId}`);
    if (tomb !== undefined && tomb > now) {
      return { status: "cancelled" };
    }

    // Idempotency: already holding a lease for this runId?
    const existingRunLease = t.ctx.storage.sql
      .exec<{ run_id: string }>(`SELECT run_id FROM active_leases WHERE run_id = ?1 LIMIT 1`, input.runId)
      .toArray();
    if (existingRunLease.length > 0) {
      t.ctx.storage.sql.exec(`UPDATE active_leases SET expires_at = ?1 WHERE run_id = ?2`, now + ttlMs, input.runId);
      t.ctx.storage.sql.exec(`DELETE FROM admission_queue WHERE run_id = ?1`, input.runId);
      return { status: "admitted", balanceUsd, active: countBusyAgents(t, now), limit, defaultModel };
    }

    // Idempotency: already present in admission_queue?
    const existingQueueRow = t.ctx.storage.sql
      .exec<{ seq: number; state: string; enqueued_at: number; expires_at: number }>(
        `SELECT seq, state, enqueued_at, expires_at FROM admission_queue WHERE run_id = ?1 LIMIT 1`,
        input.runId,
      )
      .toArray()[0];
    if (existingQueueRow) {
      if (existingQueueRow.state === "dispatching") {
        t.ctx.storage.sql.exec(
          `INSERT INTO active_leases (run_id, agent_id, acquired_at, expires_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(run_id) DO UPDATE SET expires_at = excluded.expires_at`,
          input.runId,
          input.agentId,
          now,
          now + ttlMs,
        );
        t.ctx.storage.sql.exec(`DELETE FROM admission_queue WHERE run_id = ?1`, input.runId);
        needRearm = scheduleAdmissionAlarmSync(t, now);
        return { status: "admitted", balanceUsd, active: countBusyAgents(t, now), limit, defaultModel };
      }
      const pos = getAdmissionQueuePositionSync(t, input.runId, now);
      return {
        status: "queued",
        queuedAt: pos?.queuedAt ?? existingQueueRow.enqueued_at,
        queuePosition: pos?.queuePosition ?? 1,
        expiresAt: pos?.expiresAt ?? existingQueueRow.expires_at,
      };
    }

    const existingAgentLease = t.ctx.storage.sql
      .exec<{ run_id: string }>(`SELECT run_id FROM active_leases WHERE agent_id = ?1 LIMIT 1`, input.agentId)
      .toArray();
    const currentActive = countBusyAgents(t, now);
    const queuedAhead = hasQueuedAdmissionRowsSync(t, now);

    // Admit immediately if this agent already holds a lease, or there is a free slot and nobody is waiting ahead.
    if (existingAgentLease.length > 0 || (currentActive < limit && !queuedAhead)) {
      t.ctx.storage.sql.exec(
        `INSERT INTO active_leases (run_id, agent_id, acquired_at, expires_at) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(run_id) DO UPDATE SET expires_at = excluded.expires_at`,
        input.runId,
        input.agentId,
        now,
        now + ttlMs,
      );
      return { status: "admitted", balanceUsd, active: countBusyAgents(t, now), limit, defaultModel };
    }

    // Over limit (or entries are already waiting in FIFO order): check depth bound and enqueue.
    const { maxDepth, maxAgeMs } = readAdmissionQueueLimitsSync(t);
    const queuedCount = countQueuedRuns(t, now);
    if (queuedCount >= maxDepth) {
      throw apiError(
        "admission_queue_full",
        `Tenant admission queue is full (${queuedCount}/${maxDepth} queued runs). Retry after running work finishes or cancel queued runs.`,
      );
    }

    const expiresAt = now + maxAgeMs;
    t.ctx.storage.sql.exec(
      `INSERT INTO admission_queue (run_id, agent_id, kind, state, enqueued_at, expires_at, key_scope, model)
         VALUES (?1, ?2, 'agent', 'queued', ?3, ?4, ?5, ?6)`,
      input.runId,
      input.agentId,
      now,
      expiresAt,
      keyScope,
      effectiveModel,
    );
    t.mayHaveAdmissionQueue = true;

    // If slots freed because a lease expired while entries were waiting ahead, drain ahead entries in FIFO order now.
    if (currentActive < limit) {
      drainPlan = claimAndScheduleAdmissionDrainSync(t, now);
      needRearm = drainPlan.needRearm;
    } else {
      needRearm = scheduleAdmissionAlarmSync(t, now);
    }

    const pos = getAdmissionQueuePositionSync(t, input.runId, now);
    // If the drain immediately claimed this very run, report it as admitted so AgentDO starts it immediately.
    if (!pos) {
      const claimed = t.ctx.storage.sql
        .exec<{ run_id: string }>(`SELECT run_id FROM active_leases WHERE run_id = ?1 LIMIT 1`, input.runId)
        .toArray();
      if (claimed.length > 0) {
        // Remove it from drainPlan.toDispatch so TenantDO doesn't also RPC AgentDO while AgentDO is starting it now.
        if (drainPlan) {
          drainPlan.toDispatch = drainPlan.toDispatch.filter((d) => d.run_id !== input.runId);
        }
        t.ctx.storage.sql.exec(`DELETE FROM admission_queue WHERE run_id = ?1`, input.runId);
        return { status: "admitted", balanceUsd, active: countBusyAgents(t, now), limit, defaultModel };
      }
    }

    return {
      status: "queued",
      queuedAt: pos?.queuedAt ?? now,
      queuePosition: pos?.queuePosition ?? queuedCount + 1,
      expiresAt: pos?.expiresAt ?? expiresAt,
    };
  });

  if (drainPlan) {
    t.ctx.waitUntil(executeDrainPlan(t, drainPlan));
  } else if (needRearm) {
    await t.alarmJobs.rearm().catch((err: unknown) => {
      logEvent("admission_queue_alarm_rearm_failed", { error: err }, { level: "warn" });
    });
  }

  if (txResult.status === "admitted" && input.includeProviderCredentials) {
    const prefetchedProvider = await prefetchProvider(t, effectiveModel, keyScope);
    return { ...txResult, prefetchedProvider };
  }
  return txResult;
}

// ---- Drain state machine (atomic SQLite claim + async dispatch + alarm safety net) ----

type QueueRow = {
  seq: number;
  run_id: string;
  agent_id: string;
  kind: "agent";
  state: "queued" | "dispatching";
  enqueued_at: number;
  expires_at: number;
  key_scope: string | null;
  model: string | null;
  payload_json: string | null;
  dispatch_attempts: number;
  last_dispatch_at: number | null;
};

export interface DrainPlan {
  toDispatch: QueueRow[];
  toFail: Array<{ row: QueueRow; code: string; message: string }>;
  needRearm: boolean;
  nextAlarmAt: number | null;
  hasMoreQueued: boolean;
}

/**
 * Checks whether a queued entry is allowed to run under the tenant's live funding & monthly cap.
 * Mock models and internal tenants bypass funding checks (matching `engine-runs.ts` & `starter-credit.ts`).
 * Returns `null` if funded, or `{ code, message }` if refused.
 */
function checkQueuedEntryFundingSync(
  t: Tenant,
  profile: TenantProfile | null,
  row: QueueRow,
  now: number,
): { code: string; message: string } | null {
  if (!profile) return null;
  const settings = starterModelSettings(t, profile);
  const concrete = row.model
    ? (requestsDefaultModel(row.model) ? settings.defaultModel : concreteModelId(row.model, t.env))
    : settings.defaultModel;
  if (isMockModel(concrete)) return null;
  const configuredFirstParty = Boolean(platformCreditReserve(t.env, profile.id));
  if (isInternalBilling(profile, configuredFirstParty)) {
    // Internal tenant with hard monthly cap still enforces the cap.
    try {
      assertPlatformFunds(
        {
          balanceUsd: profile.balanceUsd,
          starterCreditUsd: settings.starterCreditUsd,
          monthlyCapUsd: profile.monthlyCapUsd,
          monthSpendUsd: t.getMonthSpendUsd(now),
          billingMode: profile.billingMode,
          hardMonthlyCap: profile.hardMonthlyCap,
        },
        concrete,
        configuredFirstParty,
      );
      return null;
    } catch (err) {
      const api = extractApiError(err);
      return api ? { code: api.code, message: api.message } : null;
    }
  }

  const lookup = getProviderLookupCandidates(t.env, concrete, row.key_scope ?? null);
  const byokRow = lookup.isMock ? null : findSealedProviderRow(t, lookup.candidates, row.key_scope ?? null);
  if (byokRow) {
    // BYOK: tokens cost $0, but agent time and VM compute still require positive balance, starter credit, or infra credit.
    if (profile.balanceUsd > 0 || settings.starterCreditUsd > 0 || infraCreditRemainingSync(t) > 0) {
      return null;
    }
    return {
      code: "insufficient_credits",
      message: "Tenant balance, starter credit and infra credit are exhausted. Runs on your own provider key still pay for agent time and VM compute: top up credits.",
    };
  }

  try {
    assertPlatformFunds(
      {
        balanceUsd: profile.balanceUsd,
        starterCreditUsd: settings.starterCreditUsd,
        monthlyCapUsd: profile.monthlyCapUsd,
        monthSpendUsd: t.getMonthSpendUsd(now),
        billingMode: profile.billingMode,
        hardMonthlyCap: profile.hardMonthlyCap,
      },
      concrete,
      configuredFirstParty,
    );
    return null;
  } catch (err) {
    const api = extractApiError(err);
    return api ? { code: api.code, message: api.message } : null;
  }
}

function computeNextAdmissionAlarmSync(t: Tenant, now: number): number | null {
  const candidates: number[] = [];
  const queueStats = t.ctx.storage.sql
    .exec<{ total: number; dispatching: number; queued: number; min_expires: number | null }>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN state = 'dispatching' THEN 1 ELSE 0 END) AS dispatching,
              SUM(CASE WHEN state = 'queued' THEN 1 ELSE 0 END) AS queued,
              MIN(expires_at) AS min_expires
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
      const minLease = t.ctx.storage.sql
        .exec<{ exp: number | null }>(`SELECT MIN(expires_at) AS exp FROM active_leases WHERE expires_at > ?1`, now)
        .one().exp;
      if (minLease !== null) candidates.push(Math.max(now + 250, Number(minLease) + 50));
    }
    if (queueStats.min_expires !== null) {
      candidates.push(Math.max(now + 250, Number(queueStats.min_expires)));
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
  if (existing !== undefined && existing <= nextAt && existing > now) return false;
  return t.alarmJobs.pushSync({
    id: TENANT_ADMISSION_QUEUE_JOB,
    fn: TENANT_ADMISSION_QUEUE_JOB,
    time: nextAt,
    retry: "retry",
  });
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
  const toFail: Array<{ row: QueueRow; code: string; message: string }> = [];

  pruneExpiredLeases(t, now);

  // 1. Expire queued runs past max queued age (bounded per tick).
  const expiredRows = sql
    .exec<QueueRow>(
      `SELECT * FROM admission_queue WHERE state = 'queued' AND expires_at <= ?1 ORDER BY seq ASC LIMIT ?2`,
      now,
      ADMISSION_QUEUE_DRAIN_BATCH,
    )
    .toArray();
  for (const row of expiredRows) {
    sql.exec(`DELETE FROM admission_queue WHERE run_id = ?1`, row.run_id);
    toFail.push({
      row,
      code: "admission_queue_timeout",
      message: "Run exceeded the maximum wait time in the tenant admission queue before a concurrency slot became available.",
    });
  }

  // 2. Retry stuck `'dispatching'` rows (e.g. isolate restarted mid-RPC before AgentDO ACKed).
  const retryCutoff = now - ADMISSION_QUEUE_DISPATCH_RETRY_MS;
  const stuckRows = sql
    .exec<QueueRow>(
      `SELECT * FROM admission_queue WHERE state = 'dispatching' AND COALESCE(last_dispatch_at, 0) <= ?1 ORDER BY seq ASC LIMIT ?2`,
      retryCutoff,
      ADMISSION_QUEUE_DRAIN_BATCH,
    )
    .toArray();
  for (const row of stuckRows) {
    if (row.dispatch_attempts >= ADMISSION_QUEUE_MAX_DISPATCH_ATTEMPTS || row.expires_at <= now) {
      sql.exec(`DELETE FROM admission_queue WHERE run_id = ?1`, row.run_id);
      sql.exec(`DELETE FROM active_leases WHERE run_id = ?1`, row.run_id);
      toFail.push({
        row,
        code: "admission_queue_timeout",
        message: "Run could not be dispatched from the tenant admission queue before timing out.",
      });
      continue;
    }

    // Refresh lease and retry dispatch.
    sql.exec(
      `INSERT INTO active_leases (run_id, agent_id, acquired_at, expires_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(run_id) DO UPDATE SET expires_at = excluded.expires_at`,
      row.run_id,
      row.agent_id,
      now,
      now + ADMISSION_SLOT_TTL_MS,
    );
    sql.exec(
      `UPDATE admission_queue SET dispatch_attempts = dispatch_attempts + 1, last_dispatch_at = ?1 WHERE run_id = ?2`,
      now,
      row.run_id,
    );
    toDispatch.push({ ...row, dispatch_attempts: row.dispatch_attempts + 1, last_dispatch_at: now });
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
  let busy = countBusyAgents(t, now);
  const candidates = sql
    .exec<QueueRow>(
      `SELECT * FROM admission_queue WHERE state = 'queued' AND expires_at > ?1 ORDER BY seq ASC LIMIT ?2`,
      now,
      ADMISSION_QUEUE_DRAIN_BATCH,
    )
    .toArray();

  for (const row of candidates) {
    if (suspendedError) {
      sql.exec(`DELETE FROM admission_queue WHERE run_id = ?1`, row.run_id);
      toFail.push({ row, code: suspendedError.code, message: suspendedError.message });
      continue;
    }

    const fundingErr = checkQueuedEntryFundingSync(t, profile, row, now);
    if (fundingErr) {
      sql.exec(`DELETE FROM admission_queue WHERE run_id = ?1`, row.run_id);
      toFail.push({ row, code: fundingErr.code, message: fundingErr.message });
      continue;
    }

    const alreadyHeld =
      sql.exec(`SELECT 1 FROM active_leases WHERE agent_id = ?1 LIMIT 1`, row.agent_id).toArray().length > 0;
    if (!alreadyHeld && busy >= limit) {
      // Strict FIFO: stop at the head-of-line entry that needs a slot.
      break;
    }

    sql.exec(
      `INSERT INTO active_leases (run_id, agent_id, acquired_at, expires_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(run_id) DO UPDATE SET expires_at = excluded.expires_at`,
      row.run_id,
      row.agent_id,
      now,
      now + ADMISSION_SLOT_TTL_MS,
    );
    if (!alreadyHeld) busy += 1;
    sql.exec(
      `UPDATE admission_queue SET state = 'dispatching', dispatch_attempts = dispatch_attempts + 1, last_dispatch_at = ?1 WHERE run_id = ?2`,
      now,
      row.run_id,
    );
    toDispatch.push({
      ...row,
      state: "dispatching",
      dispatch_attempts: row.dispatch_attempts + 1,
      last_dispatch_at: now,
    });
  }

  const hasMoreQueued = hasQueuedAdmissionRowsSync(t, now);
  const nextAlarmAt = computeNextAdmissionAlarmSync(t, now);
  const needRearm = scheduleAdmissionAlarmSync(t, now);

  return { toDispatch, toFail, needRearm, nextAlarmAt, hasMoreQueued };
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
        }),
      AGENT_DISPATCH_TIMEOUT_MS,
      "admit queued run",
    );
    if (res.ok) {
      t.ctx.storage.sql.exec(`DELETE FROM admission_queue WHERE run_id = ?1`, row.run_id);
      return "acked";
    }
    // Agent deleted or run already cancelled/terminal: drop queue entry AND release claimed lease!
    t.ctx.storage.transactionSync(() => {
      t.ctx.storage.sql.exec(`DELETE FROM admission_queue WHERE run_id = ?1`, row.run_id);
      t.ctx.storage.sql.exec(`DELETE FROM active_leases WHERE run_id = ?1`, row.run_id);
    });
    return "freed";
  } catch (err) {
    const api = extractApiError(err);
    if (api && (api.status === 404 || api.code === "agent_deleting" || api.code === "agent_deleted")) {
      t.ctx.storage.transactionSync(() => {
        t.ctx.storage.sql.exec(`DELETE FROM admission_queue WHERE run_id = ?1`, row.run_id);
        t.ctx.storage.sql.exec(`DELETE FROM active_leases WHERE run_id = ?1`, row.run_id);
      });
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
    if (plan.needRearm) {
      await t.alarmJobs.rearm().catch((err: unknown) => {
        logEvent("admission_queue_alarm_rearm_failed", { error: err }, { level: "warn" });
      });
    }

    // Notify failed / expired runs.
    if (plan.toFail.length > 0) {
      await Promise.allSettled(
        plan.toFail.map(async ({ row, code, message }) => {
          await withTimeout(
            () => getAgentStub(t.env, row.agent_id).failQueuedRun(row.run_id, code, message),
            AGENT_DISPATCH_TIMEOUT_MS,
            "fail queued run",
          ).catch((err: unknown) => {
            logEvent("admission_queue_fail_notify_error", { runId: row.run_id, agentId: row.agent_id, code, error: err }, { level: "warn" });
          });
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
      if (shouldChain && hasPendingAdmissionQueueSync(t)) {
        nextPlan = claimAndScheduleAdmissionDrainSync(t, Date.now());
      } else {
        rearmAfter = scheduleAdmissionAlarmSync(t, Date.now());
      }
    });
    if (rearmAfter) {
      await t.alarmJobs.rearm().catch(() => {});
    }
    plan = nextPlan;
  }
}

/** Explicit drain entry point (e.g. when `concurrencyLimit` is raised or triggered by a test/admin). */
export async function drainAdmissionQueue(t: Tenant): Promise<void> {
  ensureSql(t);
  let plan: DrainPlan | null = null;
  t.ctx.storage.transactionSync(() => {
    if (hasPendingAdmissionQueueSync(t)) {
      plan = claimAndScheduleAdmissionDrainSync(t, Date.now());
    }
  });
  if (plan) await executeDrainPlan(t, plan);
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
