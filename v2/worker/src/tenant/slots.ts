import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite } from "../effect/do-sqlite.ts";
import type { TenantState } from "./runtime.ts";
import { concreteModelId } from "../pi/models.ts";
import { BROWSER_TENANT_SESSION_LIMIT_DEFAULT } from "../browser.ts";
import { extractApiError, type ProviderCredentials } from "../types.ts";
import { type TenantProfile, readProfileOrNull } from "./profile.ts";
import { prefetchProvider } from "./agents.ts";
import { starterModelSettings } from "./ledger.ts";
import { ensureSql } from "./schema.ts";
import { ensureAbuseIdentity } from "./abuse.ts";
import { ConflictError, RateLimitError, isDomainError, toApiError } from "../effect/errors.ts";

const MAX_SLOT_RENEW_TTL_MS = 30 * 60_000;

const SLOT_RELEASE_TOMBSTONE_MS = 15 * 60_000;

export function pruneExpiredLeases(runtime: TenantState, now = runtime.now()): void {
  runtime.sql.exec(`DELETE FROM active_leases WHERE expires_at <= ?1`, now);
}

export function countBusyAgents(runtime: TenantState, now = runtime.now()): number {
  pruneExpiredLeases(runtime, now);
  const rows = runtime.sql
    .exec<{ cnt: number }>(`SELECT COUNT(DISTINCT agent_id) AS cnt FROM active_leases`)
    .toArray();
  return Number(rows[0]?.cnt ?? 0);
}

export function acquireSlotSync(
  runtime: TenantState,
  profile: TenantProfile | null,
  runId: string,
  agentId: string,
  ttlMs = 600_000,
): { acquired: true; balanceUsd: number; active: number; limit: number } {
  const limit = profile?.concurrencyLimit ?? 25;
  const balanceUsd = profile?.balanceUsd ?? 0;
  const now = runtime.now();
  pruneExpiredLeases(runtime, now);

  const existingAgentLease = runtime.sql
    .exec<{ run_id: string }>(
      `SELECT run_id FROM active_leases WHERE agent_id = ?1 LIMIT 1`,
      agentId,
    )
    .toArray();

  const currentActive = countBusyAgents(runtime, now);
  if (existingAgentLease.length === 0 && currentActive >= limit) {
    throw new RateLimitError({ code: "concurrency_limit_exceeded", message: `Busy agent concurrency limit reached (${currentActive}/${limit})` });
  }

  const expiresAt = now + ttlMs;
  runtime.sql.exec(
    `INSERT INTO active_leases (run_id, agent_id, acquired_at, expires_at)
     VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(run_id) DO UPDATE SET expires_at = excluded.expires_at`,
    runId,
    agentId,
    now,
    expiresAt,
  );

  return {
    acquired: true,
    balanceUsd,
    active: countBusyAgents(runtime, now),
    limit,
  };
}

export async function acquireSlot(
  runtime: TenantState,
  runId: string,
  agentId: string,
  ttlMs = 600_000,
  prefetchDefaultFor?: { keyScope: string | null },
): Promise<{
  acquired: true; balanceUsd: number; active: number; limit: number; defaultModel?: string;
  prefetchedProvider?: { model: string; keyScope: string | null; credentials: ProviderCredentials | null };
}> {
  try {
    (await ensureAbuseIdentity(runtime)).assertAdmission();
  } catch(error) {
    const api=extractApiError(isDomainError(error) ? toApiError(error) : error);
    if(api && api.status>=400 && api.status<500) throw error;
    console.warn({event:"abuse_admission_fail_open",tenantId:readProfileOrNull(runtime)?.id,method:"acquireSlot"});
  }
  const profile = readProfileOrNull(runtime);
  const defaultModel = profile ? starterModelSettings(runtime, profile).defaultModel : concreteModelId("camelrun/default", runtime.env);
  // A delayed turn needs the credential for its scope at execution time. Read it with the lease.
  const prefetchedProvider = prefetchDefaultFor && await prefetchProvider(runtime, defaultModel, prefetchDefaultFor.keyScope);
  return {
    ...acquireSlotSync(runtime, profile, runId, agentId, ttlMs),
    defaultModel,
    ...(prefetchedProvider && { prefetchedProvider }),
  };
}

/**
 * Extends an admitted run's concurrency lease. The 600 s TTL used to be the whole budget: a run
 * past 10 minutes stopped counting towards concurrency_limit and the /ops busy count exactly when
 * it was expensive. Renewal never re-checks the limit (the run was admitted; refusing now would
 * not stop it) and re-inserts a lease the pruner already dropped.
 */
export async function renewSlot(runtime: TenantState, runId: string, agentId: string, ttlMs = 600_000): Promise<{ expiresAt: number }> {
  ensureSql(runtime);
  const now = runtime.now();
  const tomb = runtime.ctx.storage.kv.get<number>(`slot_released:${runId}`);
  if (tomb !== undefined && tomb > now) return { expiresAt: now }; // released: a late renew must not resurrect it
  const expiresAt = now + Math.min(Math.max(ttlMs, 0), MAX_SLOT_RENEW_TTL_MS);
  runtime.sql.exec(
    `INSERT INTO active_leases (run_id, agent_id, acquired_at, expires_at)
     VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(run_id) DO UPDATE SET expires_at = excluded.expires_at`,
    runId,
    agentId,
    now,
    expiresAt,
  );
  return { expiresAt };
}

export async function releaseSlot(runtime: TenantState, runId: string): Promise<void> {
  ensureSql(runtime);
  runtime.sql.exec(`DELETE FROM active_leases WHERE run_id = ?1`, runId);
  const now = runtime.now();
  runtime.ctx.storage.kv.put(`slot_released:${runId}`, now + SLOT_RELEASE_TOMBSTONE_MS);
  // Drop expired tombstones so the kv doesn't grow without bound.
  for (const [k, v] of runtime.ctx.storage.kv.list<number>({ prefix: "slot_released:" })) {
    if (v <= now) runtime.ctx.storage.kv.delete(k);
  }
}

/**
 * A lease on one open Chromium (Browser Run) session of `agentId`, counted against the tenant's
 * `browserSessionLimit` across all its agents. Answers `ok: false` (nothing taken) at the cap; the same session
 * asking again refreshes its lease. A lease lapses at `ttlMs` (the session's maximum lifetime plus a grace) if its
 * release never arrives; every close releases it, and deleting the agent drops all of its leases.
 */
export async function acquireBrowserSessionLease(runtime: TenantState, agentId: string, sessionId: string, ttlMs: number): Promise<{ ok: boolean; open: number; limit: number }> {
  ensureSql(runtime);
  const limit = readProfileOrNull(runtime)?.browserSessionLimit ?? BROWSER_TENANT_SESSION_LIMIT_DEFAULT;
  const now = runtime.now();
  runtime.sql.exec(`DELETE FROM browser_session_leases WHERE expires_at <= ?1`, now);
  const held = runtime.sql
    .exec(`SELECT 1 FROM browser_session_leases WHERE agent_id = ?1 AND session_id = ?2`, agentId, sessionId)
    .toArray().length > 0;
  const open = openBrowserSessionCount(runtime);
  if (!held && open >= limit) {
    console.info(JSON.stringify({ event: "browser_session_limit", tenantId: readProfileOrNull(runtime)?.id, agentId, open, limit }));
    return { ok: false, open, limit };
  }
  runtime.sql.exec(
    `INSERT INTO browser_session_leases (agent_id, session_id, opened_at, expires_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(agent_id, session_id) DO UPDATE SET expires_at = excluded.expires_at`,
    agentId, sessionId, now, now + Math.max(0, ttlMs),
  );
  return { ok: true, open: openBrowserSessionCount(runtime), limit };
}

export async function releaseBrowserSessionLease(runtime: TenantState, agentId: string, sessionId: string): Promise<void> {
  ensureSql(runtime);
  runtime.sql.exec(`DELETE FROM browser_session_leases WHERE agent_id = ?1 AND session_id = ?2`, agentId, sessionId);
}

/** The tenant's open Chromium sessions (unexpired leases), across its agents. */
export async function openBrowserSessions(runtime: TenantState): Promise<{ open: number; limit: number }> {
  ensureSql(runtime);
  runtime.sql.exec(`DELETE FROM browser_session_leases WHERE expires_at <= ?1`, runtime.now());
  return { open: openBrowserSessionCount(runtime), limit: readProfileOrNull(runtime)?.browserSessionLimit ?? BROWSER_TENANT_SESSION_LIMIT_DEFAULT };
}

function openBrowserSessionCount(runtime: TenantState): number {
  return Number(runtime.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM browser_session_leases`).one().n);
}

export async function claimTextRun(runtime: TenantState, key: string): Promise<void> {
  if (!runtime.textRunSchemaReady) {
    runtime.sql.exec(`
      CREATE TABLE IF NOT EXISTS text_run_starts (
        request_key TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
    `);
    runtime.textRunSchemaReady = true;
  }
  const now = runtime.now();
  // Keep only opaque keys. Expire them after 60s of work plus 60s of replay protection and prune on the next call.
  runtime.sql.exec(`DELETE FROM text_run_starts WHERE expires_at <= ?1`, now);
  const rows = runtime.sql.exec(
    `INSERT INTO text_run_starts (request_key, expires_at) VALUES (?1, ?2)
     ON CONFLICT DO NOTHING RETURNING request_key`,
    key, now + 120_000,
  ).toArray();
  if (rows.length === 0) throw new ConflictError({ code: "duplicate_request", message: "This text run has already been requested" });
}

const RateBucketRow = Schema.Struct({ tokens: Schema.Number, updated_at: Schema.Number });
const checkRateLimitEffect = Effect.fn("TenantSlots.checkRateLimit")(function*(capacity: number, bucketKey: string, cost: number) {
  const db = yield* DoSqlite;
  const refillPerMs = capacity / 60_000;
  const now = yield* Clock.currentTimeMillis;
  const [row] = yield* db.queryDecoded(RateBucketRow, "SELECT tokens, updated_at FROM rate_buckets WHERE bucket_key = ?1", bucketKey);

  let tokens = capacity;
  if (row) {
    const elapsed = Math.max(0, now - row.updated_at);
    tokens = Math.min(capacity, row.tokens + elapsed * refillPerMs);
  }

  if (tokens < cost) {
    return yield* new RateLimitError({ code: "rate_limited", message: "Tenant rate limit exceeded" });
  }

  tokens -= cost;
  yield* db.exec(
    `INSERT INTO rate_buckets (bucket_key, tokens, updated_at)
     VALUES (?1, ?2, ?3)
     ON CONFLICT(bucket_key) DO UPDATE SET tokens = excluded.tokens, updated_at = excluded.updated_at`,
    bucketKey,
    tokens,
    now,
  );
});

export async function checkRateLimit(runtime: TenantState, bucketKey = "api", cost = 1): Promise<void> {
  const profile = readProfileOrNull(runtime);
  const capacity = Math.max(10, profile?.rateLimitRpm ?? 600);
  runtime.runSync(checkRateLimitEffect(capacity, bucketKey, cost));
}
