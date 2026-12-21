import { normalizeRunLimitsConfig, type RunLimitsConfig } from "../lib/run-limits.ts";
// TenantDO agent index and definitions, run slots and leases, browser sessions, rate limits and run preparation.
// Moved verbatim from the TenantDO class: each function takes the instance as `t` (see ./context.ts).
import { deleteDestination, isOtelEnabled, isTerminalReport } from "./otel-storage.ts";
import type { AdmissionOrigin } from "../admission-events.ts";
import { markRefusal, recordAdmissionEventSync, recordRefusalOnThrow } from "./admission-events.ts";
import type { Tenant } from "./context.ts";
import { isRunReport, type RunReport } from "../pi/run-report-outbox.ts";
import { normalizeStoredToolLists } from "../lib/agent-tool-lists.ts";
import { headerSealState, needsHeaderSealing, openConfigHeaders, sealConfigHeaders } from "../lib/tool-header-seal.ts";
import { languageInput } from "../lib/language.ts";
import { tenantKeyAuth, assertScope, canReceiveAgentToken, CREDENTIAL_SCOPES } from "../lib/scopes.ts";
import { assertCredentialConfig, referencesMcpCredential } from "../credentials/native-shared.ts";
import { requestsDefaultModel, type PlatformBilling } from "../starter-credit.ts";
import { assertModelNotRetired, concreteModelId, getProviderLookupCandidates } from "../model-ids.ts";
import { foldAgentKey, prefixRangeEnd } from "../lib/agent-key-prefix.ts";
import { BROWSER_TENANT_SESSION_LIMIT_DEFAULT } from "../lib/browser-defaults.ts";
import { ApiError, extractApiError, normalizeCompactOnIdleConfig, type AgentUpsertInput, type AuthContext, type ProviderCredentials } from "../types.ts";
import { referencesGitHubCredential, refuseGitHubRepos } from "../lib/github-repos.ts";
import { type AgentIndexEntry, type AgentListEntry, type AgentListOptions, type AgentListPage, type PrepareAgentParams, type PreparedAgent, type SealedProviderRow, type TenantProfile, type VerifiedApiKey, extractAgentFeatureKeys, parsePaginationCursor } from "./shared.ts";
import { ensureAbuseIdentity } from "./abuse.ts";
import { readProfileOrNull, recordFirstApiKeyRun, requireProfile } from "./accounts.ts";
import {
  assertAdmissionQueueNotFullSync, claimAndScheduleAdmissionDrainSync, executeDrainPlan, hasPendingAdmissionQueueSync,
  admissionHeadSync, holdsAgentLease, refundRunTokenSync, tryAcquireSlotFastPathSync, wakeStatelessWaiter, type DrainPlan,
} from "./admission-queue.ts";
import { compatPutSync } from "./compat.ts";
import { findSealedProviderRow, openProviderCredentials, verifyAgentTokenSync, verifyApiKeySync } from "./keys.ts";
import { starterModelSettings } from "./ledger.ts";
import { readAgentFailures24h, readAgentStatusCounts } from "./ops.ts";
import { ensureSql, neverInitialized } from "./runtime.ts";
import { SLOT_NOW_SQL } from "./slot-ledger.ts";
import { isAgentId, isInlineSession, newAgentId, UNTITLED_AGENT } from "../v3/model.ts";
import { systemKeySql } from "./v3-schema.ts";
import type { V3SessionOptions } from "./v3.ts";
import { assertNoStoredCredentials } from "../v3/credential-guard.ts";
export type { V3AgentOptions, V3SessionOptions, V3ListOptions } from "./v3.ts";

export const MAX_SLOT_RENEW_TTL_MS = 30 * 60_000;

export const SLOT_RELEASE_TOMBSTONE_MS = 15 * 60_000;
const SLOT_SWEEP_PAGE = 500;

export function pruneExpiredLeases(t: Tenant, now = Date.now()): void {
  t.ctx.storage.sql.exec(`DELETE FROM active_leases WHERE expires_at <= ?1`, now);
}

export function countBusyAgentsUnprunedSync(t: Tenant): number {
  const rows = t.ctx.storage.sql
    .exec<{ cnt: number }>(`SELECT COUNT(DISTINCT agent_id) AS cnt FROM active_leases`)
    .toArray();
  return Number(rows[0]?.cnt ?? 0);
}

export function countBusyAgents(t: Tenant, now = Date.now()): number {
  pruneExpiredLeases(t, now);
  return countBusyAgentsUnprunedSync(t);
}

export function upsertActiveLeaseSync(t: Tenant, runId: string, agentId: string, now: number, expiresAt: number): void {
  t.ctx.storage.sql.exec(
    `INSERT INTO active_leases (run_id, agent_id, acquired_at, expires_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(run_id) DO UPDATE SET expires_at = excluded.expires_at,
         acquired_at = CASE WHEN active_leases.expires_at <= excluded.acquired_at
                            THEN excluded.acquired_at ELSE active_leases.acquired_at END`,
    runId,
    agentId,
    now,
    expiresAt,
  );
}

export function acquireSlotSync(
  t: Tenant, profile: TenantProfile | null, runId: string, agentId: string, ttlMs = 600_000,
  opts?: { consumeRateToken?: boolean },
): { acquired: true; balanceUsd: number; active: number; limit: number } {
  const limit = profile?.concurrencyLimit ?? 25;
  const balanceUsd = profile?.balanceUsd ?? 0;
  const now = Date.now();
  const rate = opts?.consumeRateToken ? peekRateBucketSync(t, profile, RUNS_RATE_BUCKET_KEY, now) : null;
  if (rate && rate.tokens < 1) {
    throw markRefusal(new ApiError(429, "rate_limited", "Tenant rate limit exceeded"), {
      kind: "rate_limited", errorCode: "rate_limited", detail: RUNS_RATE_BUCKET_KEY,
      limitValue: rate.capacity, retryAfterMs: Math.max(1, Math.ceil((1 - rate.tokens) / rate.refillPerMs)), runId, agentId,
    });
  }
  pruneExpiredLeases(t, now);

  const existingAgentLease = t.ctx.storage.sql
    .exec<{ run_id: string }>(
      `SELECT run_id FROM active_leases WHERE agent_id = ?1 LIMIT 1`,
      agentId,
    )
    .toArray();

  const currentActive = countBusyAgentsUnprunedSync(t);
  const head = admissionHeadSync(t, now);
  const headCanUseSlot = Boolean(head && (currentActive < limit || holdsAgentLease(t, head.kind, head.agent_id)));
  if (rate && headCanUseSlot && (existingAgentLease.length > 0 || currentActive < limit)) {
    throw markRefusal(new ApiError(429, "rate_limited", "Tenant rate limit exceeded"), {
      kind: "rate_limited", errorCode: "rate_limited", detail: "queued_ahead", limitValue: rate.capacity, runId, agentId,
    });
  }
  if (existingAgentLease.length === 0 && (currentActive >= limit || head)) {
    throw markRefusal(new ApiError(
      429,
      "concurrency_limit_exceeded",
      `Busy agent concurrency limit reached (${currentActive}/${limit})`,
    ), {
      kind: "concurrency_refused", errorCode: "concurrency_limit_exceeded",
      detail: currentActive >= limit ? "at_capacity" : "queued_ahead",
      limitValue: limit, observedValue: currentActive, runId, agentId,
    });
  }

  if (rate) {
    writeRateBucketSync(t, RUNS_RATE_BUCKET_KEY, rate.tokens - 1, now);
  }
  upsertActiveLeaseSync(t, runId, agentId, now, now + ttlMs);

  return {
    acquired: true,
    balanceUsd,
    active: existingAgentLease.length > 0 ? currentActive : currentActive + 1,
    limit,
  };
}

export async function acquireSlot(
  t: Tenant, runId: string, agentId: string, ttlMs = 600_000,
  prefetchDefaultFor?: { keyScope: string | null }, opts?: { consumeRateToken?: boolean; origin?: AdmissionOrigin; actor?: string },
): Promise<{
    acquired: true; balanceUsd: number; active: number; limit: number; defaultModel?: string; runLimits?: RunLimitsConfig | null;
    prefetchedProvider?: { model: string; keyScope: string | null; credentials: ProviderCredentials | null };
  }> {
  try {
    (await ensureAbuseIdentity(t)).assertAdmission();
  } catch(error) {
    const api=extractApiError(error);
    if(api && api.status>=400 && api.status<500) throw error;
    console.warn({event:"abuse_admission_fail_open",tenantId:readProfileOrNull(t)?.id,method:"acquireSlot"});
  }
  const profile = readProfileOrNull(t);
  const defaultModel = profile ? starterModelSettings(t, profile).defaultModel : concreteModelId("camelrun/default", t.env);
  // A delayed turn needs the credential for its scope at execution time. Read it with the lease.
  const prefetchedProvider = prefetchDefaultFor && await prefetchProvider(t, defaultModel, prefetchDefaultFor.keyScope);
  const acquire = () => acquireSlotSync(t, profile, runId, agentId, ttlMs, opts);
  try {
    return {
      ...(opts?.consumeRateToken ? t.ctx.storage.transactionSync(acquire) : acquire()),
      defaultModel,
      runLimits: t.ctx.storage.kv.get<RunLimitsConfig>("runLimits") ?? null,
      ...(prefetchedProvider && { prefetchedProvider }),
    };
  } catch (err) {
    recordRefusalOnThrow(t, err, { origin: opts?.origin, actor: opts?.actor, runId, agentId });
  }
}

/**
 * Extends an admitted run's concurrency lease. The 600 s TTL used to be the whole budget: a run
 * past 10 minutes stopped counting towards concurrency_limit and the /ops busy count exactly when
 * it was expensive. An active lease renews without re-checking the limit. A lease the pruner has
 * already dropped is a new slot claim: it obeys the limit and FIFO queue, so a late renewal cannot
 * push busy agents over the concurrency limit after the slot was reassigned.
 */
export async function renewSlot(t: Tenant, runId: string, agentId: string, ttlMs = 600_000): Promise<{ expiresAt: number }> {
  ensureSql(t);
  const now = Date.now();
  const tomb = t.ctx.storage.kv.get<number>(`slot_released:${runId}`);
  if (tomb !== undefined && tomb > now) return { expiresAt: now }; // released: a late renew must not resurrect it
  pruneExpiredLeases(t, now);
  const existingRunLease = t.ctx.storage.sql
    .exec<{ run_id: string }>(`SELECT run_id FROM active_leases WHERE run_id = ?1 LIMIT 1`, runId)
    .toArray();
  if (existingRunLease.length === 0) {
    const existingAgentLease = t.ctx.storage.sql
      .exec<{ run_id: string }>(`SELECT run_id FROM active_leases WHERE agent_id = ?1 LIMIT 1`, agentId)
      .toArray();
    const profile = readProfileOrNull(t);
    const limit = profile?.concurrencyLimit ?? 25;
    const currentActive = countBusyAgentsUnprunedSync(t);
    const head = admissionHeadSync(t, now);
    if (existingAgentLease.length === 0 && (currentActive >= limit || head)) {
      throw new ApiError(429, "concurrency_limit_exceeded", `Busy agent concurrency limit reached (${currentActive}/${limit})`);
    }
  }
  const expiresAt = now + Math.min(Math.max(ttlMs, 0), MAX_SLOT_RENEW_TTL_MS);
  upsertActiveLeaseSync(t, runId, agentId, now, expiresAt);
  return { expiresAt };
}

export interface ReleaseSlotReportOpts {
  agentId: string;
  report: RunReport;
}

export interface ReleaseSlotResult {
  released: true;
  reportAckSeq?: number;
}

export async function releaseSlot(
  t: Tenant,
  runId: string,
  reportOpts?: ReleaseSlotReportOpts,
): Promise<ReleaseSlotResult> {
  // Load before reading any state. Slot release and report indexing must commit together.
  const writer = reportOpts ? await import("./index-run-report.ts") : null;
  ensureSql(t);
  const outbox = reportOpts && isTerminalReport(reportOpts.report) && isOtelEnabled(t.ctx.storage.sql, reportOpts.agentId)
    ? await loadTraceOutbox() : undefined;
  const now = Date.now();
  const sweep = now >= (t.nextSlotSweepAt ?? 0);
  let resumeAfter: string | undefined;
  const reportProfile = reportOpts && !neverInitialized(t) ? readProfileOrNull(t) : null;
  let afterCommit: (() => void) | undefined;
  let reportAckSeq: number | undefined;
  let drainPlan: DrainPlan | null = null;
  t.ctx.storage.transactionSync(() => {
    // The trigger and RETURNING share SQLite's statement clock. Use that
    // instant for a FIFO handoff even if the transaction crosses a millisecond.
    const sql = t.ctx.storage.sql;
    const released = sql.exec<{ at: number }>(
      `DELETE FROM active_leases WHERE run_id = ?1 RETURNING ${SLOT_NOW_SQL} AS at`, runId).toArray()[0];
    const cancelled = sql.exec<{ at: number }>(
      `DELETE FROM admission_queue WHERE run_id = ?1 RETURNING ${SLOT_NOW_SQL} AS at`, runId).toArray()[0];
    t.ctx.storage.kv.put(`slot_released:${runId}`, now + SLOT_RELEASE_TOMBSTONE_MS);
    // V2-L71, V2-L75. Admission checks expiry itself. Scan one page per
    // release until the end, even if an entire page still has live leases.
    if (sweep) {
      const page = t.ctx.storage.kv.list<number>({ prefix: "slot_released:", startAfter: t.slotSweepAfter, limit: SLOT_SWEEP_PAGE });
      let visited = 0;
      for (const [k, v] of page) {
        if (v <= now) t.ctx.storage.kv.delete(k);
        if (++visited === SLOT_SWEEP_PAGE) resumeAfter = k;
      }
    }
    if (writer && reportProfile && reportOpts) {
      afterCommit = writer.applyRunReportsSync(t, reportProfile.id, reportOpts.agentId, [reportOpts.report], outbox, now);
      reportAckSeq = reportOpts.report.seq;
    }
    if (hasPendingAdmissionQueueSync(t)) {
      drainPlan = claimAndScheduleAdmissionDrainSync(t, released?.at ?? cancelled?.at ?? now);
    }
  });
  if (sweep) {
    t.slotSweepAfter = resumeAfter;
    t.nextSlotSweepAt = resumeAfter ? 0 : now + SLOT_RELEASE_TOMBSTONE_MS;
  }
  afterCommit?.();
  wakeStatelessWaiter(t, runId, { status: "cancelled" });
  if (drainPlan) {
    t.ctx.waitUntil(executeDrainPlan(t, drainPlan));
  }
  return {
    released: true,
    ...(reportAckSeq !== undefined ? { reportAckSeq } : {}),
  };
}

/**
 * A lease on one open Chromium (Browser Run) session of `agentId`, counted against the tenant's
 * `browserSessionLimit` across all its agents. Answers `ok: false` (nothing taken) at the cap; the same session
 * asking again refreshes its lease. A lease lapses at `ttlMs` (the session's maximum lifetime plus a grace) if its
 * release never arrives; every close releases it, and deleting the agent drops all of its leases.
 */
export async function acquireBrowserSessionLease(t: Tenant, agentId: string, sessionId: string, ttlMs: number): Promise<{ ok: boolean; open: number; limit: number }> {
  ensureSql(t);
  const profile = readProfileOrNull(t);
  const limit = profile?.browserSessionLimit ?? BROWSER_TENANT_SESSION_LIMIT_DEFAULT;
  const now = Date.now();
  t.ctx.storage.sql.exec(`DELETE FROM browser_session_leases WHERE expires_at <= ?1`, now);
  const held = t.ctx.storage.sql
    .exec(`SELECT 1 FROM browser_session_leases WHERE agent_id = ?1 AND session_id = ?2`, agentId, sessionId)
    .toArray().length > 0;
  const open = openBrowserSessionCount(t);
  if (!held && open >= limit) {
    console.info(JSON.stringify({ event: "browser_session_limit", tenantId: profile?.id, agentId, open, limit }));
    return { ok: false, open, limit };
  }
  t.ctx.storage.sql.exec(
    `INSERT INTO browser_session_leases (agent_id, session_id, opened_at, expires_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(agent_id, session_id) DO UPDATE SET expires_at = excluded.expires_at`,
    agentId, sessionId, now, now + Math.max(0, ttlMs),
  );
  return { ok: true, open: held ? open : open + 1, limit };
}

export async function releaseBrowserSessionLease(t: Tenant, agentId: string, sessionId: string): Promise<void> {
  ensureSql(t);
  t.ctx.storage.sql.exec(`DELETE FROM browser_session_leases WHERE agent_id = ?1 AND session_id = ?2`, agentId, sessionId);
}

/** The tenant's open Chromium sessions (unexpired leases), across its agents. */
export async function openBrowserSessions(t: Tenant): Promise<{ open: number; limit: number }> {
  ensureSql(t);
  t.ctx.storage.sql.exec(`DELETE FROM browser_session_leases WHERE expires_at <= ?1`, Date.now());
  return { open: openBrowserSessionCount(t), limit: readProfileOrNull(t)?.browserSessionLimit ?? BROWSER_TENANT_SESSION_LIMIT_DEFAULT };
}

function openBrowserSessionCount(t: Tenant): number {
  return Number(t.ctx.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM browser_session_leases`).one().n);
}

export async function claimTextRun(t: Tenant, key: string): Promise<void> {
  if (!t.textRunSchemaReady) {
    t.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS text_run_starts (
          request_key TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL
        );
      `);
    t.textRunSchemaReady = true;
  }
  const now = Date.now();
  // Keep only opaque keys. Expire them after 60s of work plus 60s of replay protection and prune on the next call.
  t.ctx.storage.sql.exec(`DELETE FROM text_run_starts WHERE expires_at <= ?1`, now);
  const rows = t.ctx.storage.sql.exec(
    `INSERT INTO text_run_starts (request_key, expires_at) VALUES (?1, ?2)
       ON CONFLICT DO NOTHING RETURNING request_key`,
    key, now + 120_000,
  ).toArray();
  if (rows.length === 0) throw new ApiError(409, "duplicate_request", "This text run has already been requested");
}

export const RUNS_RATE_BUCKET_KEY = "runs";

export function rateLimitCapacity(profile: Pick<TenantProfile, "rateLimitRpm"> | null): number {
  return Math.max(10, profile?.rateLimitRpm ?? 600);
}

export function peekRateBucketSync(t: Tenant, profile: TenantProfile | null, bucketKey = "api", now = Date.now()) {
  const capacity = rateLimitCapacity(profile);
  const refillPerMs = capacity / 60_000;
  const row = t.ctx.storage.sql
    .exec<{ tokens: number; updated_at: number }>(
      `SELECT tokens, updated_at FROM rate_buckets WHERE bucket_key = ?1`,
      bucketKey,
    )
    .toArray()[0];

  const tokens = row ? Math.min(capacity, row.tokens + Math.max(0, now - row.updated_at) * refillPerMs) : capacity;
  return { tokens, capacity, refillPerMs };
}

export function writeRateBucketSync(t: Tenant, bucketKey: string, tokens: number, now: number): void {
  t.ctx.storage.sql.exec(
    `INSERT INTO rate_buckets (bucket_key, tokens, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(bucket_key) DO UPDATE SET tokens = excluded.tokens, updated_at = excluded.updated_at`,
    bucketKey,
    Math.max(0, tokens),
    now,
  );
}

export function nextRateTokenAtSync(t: Tenant, profile: TenantProfile | null, bucketKey = RUNS_RATE_BUCKET_KEY, cost = 1, now = Date.now()): number {
  const { tokens, refillPerMs } = peekRateBucketSync(t, profile, bucketKey, now);
  return tokens >= cost ? now : now + Math.ceil((cost - tokens) / refillPerMs);
}

export async function checkRateLimit(t: Tenant, bucketKey = "api", cost = 1, origin?: AdmissionOrigin): Promise<void> {
  const profile = readProfileOrNull(t);
  const now = Date.now();
  const { tokens, capacity, refillPerMs } = peekRateBucketSync(t, profile, bucketKey, now);
  if (tokens < cost) {
    recordAdmissionEventSync(t, {
      kind: "rate_limited", errorCode: "rate_limited", detail: bucketKey,
      limitValue: capacity, retryAfterMs: Math.max(1, Math.ceil((cost - tokens) / refillPerMs)), origin,
    });
    throw new ApiError(429, "rate_limited", "Tenant rate limit exceeded");
  }
  writeRateBucketSync(t, bucketKey, tokens - cost, now);
}

// ---- 4. Definitions ----

export function normalizeDefinitionConfig(t: Tenant, config: AgentUpsertInput): AgentUpsertInput {
  refuseGitHubRepos(config, "definitions");
  const normalizedConfig: AgentUpsertInput = { ...config };
  if (config.runLimits !== undefined) normalizedConfig.runLimits = normalizeRunLimitsConfig(config.runLimits);
  if (normalizedConfig.language !== undefined) {
    const normalizedLanguage = languageInput(normalizedConfig.language);
    if (normalizedLanguage === null) {
      delete normalizedConfig.language;
    } else {
      normalizedConfig.language = normalizedLanguage;
    }
  }
  if (normalizedConfig.compactOnIdle !== undefined) {
    const normalized = normalizeCompactOnIdleConfig(normalizedConfig.compactOnIdle);
    if (normalized === null || normalized === undefined) {
      delete normalizedConfig.compactOnIdle;
    } else {
      normalizedConfig.compactOnIdle = normalized;
    }
  }
  // A definition's model is every new agent's default: a retired one is refused here, not at each agent's first run.
  assertModelNotRetired(normalizedConfig.model, t.env);
  return normalizedConfig;
}

export async function upsertDefinition(t: Tenant, slug: string, config: AgentUpsertInput): Promise<{ slug: string; config: AgentUpsertInput; updatedAt: number }> {
  const tenantId = requireProfile(t).id;
  const normalizedConfig = normalizeDefinitionConfig(t, config);
  // Stored with its header values sealed; the result carries them as given.
  const stored = await sealConfigHeaders(t.env, tenantId, normalizedConfig);
  const now = Date.now();
  const saved = t.ctx.storage.sql.exec(
    `INSERT INTO definitions (slug, config_json, created_at, updated_at, headers_sealed_by, v3_id)
       VALUES (?1, ?2, ?3, ?3, ?4, ?5)
       ON CONFLICT(slug) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at,
         headers_sealed_by = excluded.headers_sealed_by WHERE definitions.v3_inline_session IS NULL
       RETURNING slug`,
    slug,
    JSON.stringify(stored),
    now,
    headerSealState(stored),
    newAgentId(),
  ).toArray();
  if (!saved.length) throw new ApiError(412, "definition_exists", `Definition '${slug}' already exists`);
  return { slug, config: await openConfigHeaders(t.env, tenantId, stored), updatedAt: now };
}

/**
 * A stored definition as an RPC result carries it: header values opened, so no sealed value leaves this object (an
 * AgentDO still on code from before sealing could not open one). A row from before sealing is sealed in place
 * first (lazy migration, V2-L16), unless a write changed it meanwhile.
 */
export async function definitionForRpc(t: Tenant, tenantId: string, row: { slug: string; config_json: string; updated_at: number }): Promise<AgentUpsertInput> {
  const config = JSON.parse(row.config_json) as AgentUpsertInput;
  normalizeStoredToolLists(config);
  if (needsHeaderSealing(t.env, config)) {
    const sealed = await sealConfigHeaders(t.env, tenantId, config);
    t.ctx.storage.sql.exec(
      `UPDATE definitions SET config_json = ?2, headers_sealed_by = ?3 WHERE slug = ?1 AND config_json = ?4`,
      row.slug,
      JSON.stringify(sealed),
      headerSealState(sealed),
      row.config_json,
    );
  }
  return openConfigHeaders(t.env, tenantId, config);
}

/** `PUT /v2/definitions/:slug` with `If-None-Match: *` (V2-L22): an existing slug is `412 definition_exists`. */
export async function createDefinition(t: Tenant, slug: string, config: AgentUpsertInput): Promise<{ slug: string; config: AgentUpsertInput; updatedAt: number }> {
  const tenantId = requireProfile(t).id;
  const normalizedConfig = normalizeDefinitionConfig(t, config);
  const stored = await sealConfigHeaders(t.env, tenantId, normalizedConfig);
  // The check and the insert run with no await between them, so two create-only PUTs for one slug get one 412.
  const existing = t.ctx.storage.sql.exec(`SELECT 1 FROM definitions WHERE slug = ?1 LIMIT 1`, slug).toArray();
  if (existing.length) throw new ApiError(412, "definition_exists", `Definition '${slug}' already exists`);
  const now = Date.now();
  t.ctx.storage.sql.exec(
    `INSERT INTO definitions (slug, config_json, created_at, updated_at, headers_sealed_by, v3_id) VALUES (?1, ?2, ?3, ?3, ?4, ?5)`,
    slug,
    JSON.stringify(stored),
    now,
    headerSealState(stored),
    newAgentId(),
  );
  return { slug, config: await openConfigHeaders(t.env, tenantId, stored), updatedAt: now };
}

export type DefinitionBinding = { id: string; slug: string; name: string; revision: number };

export async function getDefinition(t: Tenant, slug: string, includeBinding = false): Promise<{
    slug: string;
    config: AgentUpsertInput;
    createdAt: number;
    updatedAt: number;
    binding?: DefinitionBinding;
  } | null> {
  const profile = readProfileOrNull(t);
  if (!profile) return null;
  const row = t.ctx.storage.sql
    .exec<{ slug: string; config_json: string; created_at: number; updated_at: number; v3_id: string; v3_name: string | null }>(
      `SELECT slug, config_json, created_at, updated_at, v3_id, v3_name FROM definitions WHERE slug = ?1 AND v3_inline_session IS NULL LIMIT 1`,
      slug,
    )
    .toArray()[0];
  if (!row) return null;
  return {
    slug: row.slug,
    config: await definitionForRpc(t, profile.id, row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(includeBinding ? { binding: { id: row.v3_id, slug: row.slug, name: row.v3_name ?? row.slug, revision: row.updated_at } } : {}),
  };
}

export async function listDefinitions(t: Tenant): Promise<
    Array<{ slug: string; config: AgentUpsertInput; createdAt: number; updatedAt: number }>
  > {
  const tenantId = requireProfile(t).id;
  const rows = t.ctx.storage.sql
    .exec<{ slug: string; config_json: string; created_at: number; updated_at: number }>(
      `SELECT slug, config_json, created_at, updated_at FROM definitions WHERE v3_inline_session IS NULL ORDER BY slug ASC`,
    )
    .toArray();
  return Promise.all(rows.map(async (r) => ({
    slug: r.slug,
    config: await definitionForRpc(t, tenantId, r),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  })));
}

export async function deleteDefinition(t: Tenant, slug: string): Promise<boolean> {
  requireProfile(t);
  return t.ctx.storage.sql
    .exec<{ slug: string }>(`DELETE FROM definitions WHERE slug = ?1 AND v3_inline_session IS NULL RETURNING slug`, slug)
    .toArray().length > 0;
}

export function resolveAgentSync(t: Tenant, profile: TenantProfile, idOrKey: string, rejectPending = false): AgentIndexEntry | null {
  const row = t.ctx.storage.sql
    .exec<{
      id: string;
      agent_key: string;
      token_hash: string;
      sealed_token: string;
      v3_pending: number | null;
      model: string;
      key_scope: string | null;
      repo_id: string | null;
      branch: string;
      definition_slug: string | null;
      created_at: number;
      updated_at: number;
    }>(
      `SELECT * FROM agents_index WHERE id = ?1 OR agent_key = ?1 LIMIT 1`,
      idOrKey,
    )
    .toArray()[0];
  if (!row) return null;
  if (rejectPending && row.v3_pending) throw new ApiError(409, "session_creation_pending", "Session creation is still in progress");
  return {
    id: row.id,
    tenantId: profile.id,
    key: row.agent_key,
    tokenHash: row.token_hash,
    sealedToken: row.sealed_token,
    model: row.model,
    keyScope: row.key_scope ?? null,
    repoId: row.repo_id,
    branch: row.branch,
    definition: row.definition_slug,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function resolveAgent(t: Tenant, idOrKey: string): Promise<AgentIndexEntry | null> {
  const profile = readProfileOrNull(t);
  if (!profile) return null;
  return resolveAgentSync(t, profile, idOrKey);
}

/**
 * Single-RPC fast path for `PUT /v2/agents/:key`:
 * verifies tenant API key + loads optional definition & repo + upserts `agents_index`
 * inside one `transactionSync()`, plus pre-reads the provider secret for prompted runs.
 */
export async function authorizeAndPrepareAgent(t: Tenant, params: PrepareAgentParams): Promise<PreparedAgent> {
  return prepareAgentUpsert(t, params, false);
}

/**
 * The create-only form of `authorizeAndPrepareAgent`, for `If-None-Match: *` (V2-L22): an existing key or id is
 * `412 agent_exists`, checked in the same transaction that claims the key, so nothing is written. A separate name,
 * so a Worker never asks an older TenantDO for create-only and gets an upsert.
 */
export async function authorizeAndPrepareNewAgent(t: Tenant, params: PrepareAgentParams): Promise<PreparedAgent> {
  return prepareAgentUpsert(t, params, true);
}

export async function prepareAgentUpsert(t: Tenant, params: PrepareAgentParams, createOnly: boolean, v3?: V3SessionOptions): Promise<PreparedAgent> {
  const profile = neverInitialized(t) ? null : readProfileOrNull(t);
  if (!profile) {
    throw new ApiError(401, "unauthorized", "Invalid API key");
  }

  if (params.credKind === "agent") {
    const ok = verifyAgentTokenSync(t, 
      profile,
      params.agentIdFromToken ?? "",
      params.tokenHash ?? "",
    );
    if (!ok) throw new ApiError(401, "unauthorized", "Invalid agent token");
    throw new ApiError(
      403,
      "forbidden",
      "Agent-scoped tokens cannot access tenant management routes",
    );
  }

  // The HTTP boundary verifies admin and OAuth before this RPC. Never export a token to OAuth.
  let allowAgentToken = params.credKind !== "oauth";
  let verifiedKey: VerifiedApiKey | null = null;
  if (params.credKind !== "admin" && params.credKind !== "oauth") {
    verifiedKey = verifyApiKeySync(t, profile, params.tokenHash ?? "");
    if (!verifiedKey) {
      throw new ApiError(401, "unauthorized", "Invalid API key");
    }
    const callerAuth: AuthContext = tenantKeyAuth(verifiedKey.auth);
    assertScope(callerAuth, "agent:admin");
    if (v3 && isInlineSession(v3.agentId)) assertScope(callerAuth, "*");
    if (params.preacquireRunId || typeof params.input.prompt === "string") {
      assertScope(callerAuth, "agent:run");
    }
    // Attaching a native credential wields it: a credential scope too (a member's session key holds none).
    assertCredentialConfig(callerAuth, params.input);
    // A repository whose token is a stored credential (`githubRepos[].credential`) wields it the same way.
    if (params.githubCredentialRefs === true || referencesGitHubCredential(params.input.githubRepos)) {
      assertScope(callerAuth, CREDENTIAL_SCOPES, "Using a stored credential as a GitHub token needs the credential:read or credential:write scope");
    }
    allowAgentToken = canReceiveAgentToken(callerAuth);
  }

  // Seal the inline defaults before claiming the key. The actual insert shares the index transaction.
  const sessions = v3 ? await import("./v3.ts") : null;
  const inline = v3 && isInlineSession(v3.agentId) ? sessions : null;
  const defaults = inline ? await inline.inlineDefaults(t, profile.id, params.input) : null;
  if (v3 && sessions) await sessions.reclaimPreparation(t, params.key, v3.requestHash);
  const settings = starterModelSettings(t, profile, params.defaultModel);
  let resolvedAgentId: string | undefined;
  const txResult = (() => {
    try {
      return t.ctx.storage.transactionSync(() => {
    let defCfg: AgentUpsertInput | null = null;
    let parent: { v3_id: string; slug: string; v3_name: string | null; updated_at: number } | undefined;
    if (params.input.definition || v3?.agentId) {
      const defRow = t.ctx.storage.sql
        .exec<{ config_json: string; v3_id: string; slug: string; v3_name: string | null; updated_at: number; v3_inline_session: string | null }>(
          `SELECT config_json, v3_id, slug, v3_name, updated_at, v3_inline_session FROM definitions WHERE slug = ?1 LIMIT 1`,
          params.input.definition ?? null,
        )
        .toArray()[0];
      if (!defRow || (v3 ? defRow.v3_id !== v3.agentId : defRow.v3_inline_session)) {
        throw new ApiError(
          404,
          "definition_not_found",
          `Definition '${params.input.definition}' not found`,
        );
      }
      parent = defRow;
      defCfg = JSON.parse(defRow.config_json) as AgentUpsertInput;
      normalizeStoredToolLists(defCfg);
      if (v3?.withoutCredentials) assertNoStoredCredentials(defCfg);
      if (verifiedKey && (v3 || referencesMcpCredential(defCfg))) assertCredentialConfig(tenantKeyAuth(verifiedKey.auth), defCfg);
    }

    const existing = resolveAgentSync(t, profile, params.key, !createOnly);
    if (createOnly && existing) throw new ApiError(412, "agent_exists", `Agent '${params.key}' already exists`);
    const created = !existing;
    if (created && !params.input.model && defCfg?.modelNeedsChoosing) {
      throw new ApiError(
        409,
        "model_required",
        `Definition '${params.input.definition}' came from camelRun v1 with model '${defCfg.modelNeedsChoosing}', which v2 does not offer. Choose a model for the definition or pass \`model\`.`,
      );
    }
    const agentId = existing?.id ?? params.candidateAgentId;
    const tokenHash = existing?.tokenHash ?? params.candidateTokenHash;
    const sealedToken = existing?.sealedToken ?? params.candidateSealedToken;

    const requestedModel = params.input.model ?? defCfg?.model ?? existing?.model;
    const followsDefault = requestsDefaultModel(requestedModel);
    const model = followsDefault ? settings.defaultModel : requestedModel!;
    const concrete = concreteModelId(model, { DEFAULT_MODEL: params.defaultModel });
    // A create, or an update that names a model (itself or through its definition), on a model its provider retired
    // is refused before anything is written. An update that leaves a retired model alone (to change its model
    // elsewhere, or anything else) goes through; that agent's runs fail with model_retired until its model changes.
    if (created || params.input.model !== undefined || defCfg?.model !== undefined) assertModelNotRetired(concrete);
    const keyScope =
      params.input.keyScope !== undefined
        ? (params.input.keyScope?.trim() || null)
        : (defCfg?.keyScope !== undefined ? (defCfg.keyScope?.trim() || null) : (existing?.keyScope ?? null));
    const repoId =
      params.input.repoId !== undefined
        ? params.input.repoId
        : (defCfg?.repoId ?? existing?.repoId ?? null);
    const branch = params.input.branch ?? defCfg?.branch ?? existing?.branch ?? "refs/heads/main";
    const definitionSlug = params.input.definition ?? existing?.definition ?? null;

    let lineage: string | null = null;
    if (repoId) {
      const repoRow = t.ctx.storage.sql
        .exec<{ lineage: string }>(`SELECT lineage FROM repos WHERE id = ?1 LIMIT 1`, repoId)
        .toArray()[0];
      if (!repoRow) {
        throw new ApiError(404, "repo_not_found", `Repository '${repoId}' not found`);
      }
      lineage = repoRow.lineage;
    }

    const hasExplicitFeatures =
      params.input.builtins !== undefined ||
      params.input.skills !== undefined ||
      params.input.mcpServers !== undefined ||
      params.input.tools !== undefined ||
      defCfg !== null ||
      created;
    const featuresJson = hasExplicitFeatures
      ? JSON.stringify(
          extractAgentFeatureKeys({
            builtins: params.input.builtins ?? defCfg?.builtins,
            skills: params.input.skills ?? defCfg?.skills,
            mcpServers: params.input.mcpServers ?? defCfg?.mcpServers,
            tools: params.input.tools ?? defCfg?.tools,
            repoId,
          }),
        )
      : null;

    const now = Date.now();
    if (inline && defaults) parent = inline.createInlineAgent(t, agentId, defaults, now);
    // The v3 binding is insert-only. A later PUT in v2 may change the applied definition but never ownership.
    t.ctx.storage.sql.exec(
      `INSERT INTO agents_index (id, agent_key, token_hash, sealed_token, model, key_scope, repo_id, branch, definition_slug, features_json, created_at, updated_at, agent_key_lc,
           v3_agent_id, v3_slug, v3_name, v3_revision, v3_system, v3_request_hash, v3_pending, v3_handoff_tools)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12, ?13, ?14, ?15, ?16, COALESCE(?17, ${systemKeySql("?2")}), ?18, CASE WHEN ?18 IS NOT NULL THEN 1 END, ?19)
         ON CONFLICT(id) DO UPDATE SET
           key_scope = excluded.key_scope,
           repo_id = excluded.repo_id,
           branch = excluded.branch,
           definition_slug = COALESCE(excluded.definition_slug, agents_index.definition_slug),
           features_json = COALESCE(excluded.features_json, agents_index.features_json),
           updated_at = excluded.updated_at`,
      agentId,
      params.key,
      tokenHash,
      sealedToken,
      followsDefault ? "camelrun/default" : model,
      keyScope,
      repoId,
      branch,
      definitionSlug,
      featuresJson,
      now,
      foldAgentKey(params.key),
      parent?.v3_id ?? null,
      parent?.slug ?? null,
      parent?.v3_name ?? null,
      parent?.updated_at ?? null,
      v3 ? 0 : params.compatPut ? 1 : null,
      v3?.requestHash ?? null,
      v3 ? JSON.stringify(params.input.handoffTools ?? defCfg?.handoffTools ?? []) : null,
    );

    if (params.compatPut) {
      if (!created) throw new ApiError(409, "agent_exists", `Agent '${params.key}' already exists`);
      const c = params.compatPut;
      compatPutSync(t, c.namespace, c.id, { ...c.doc, [c.agentIdField]: agentId }, c.parent);
    }

    let slotAcquired = false;
    let activeBusyAgents: number | undefined;
    let sealedProviderRow: SealedProviderRow | null = null;

    if (params.preacquireRunId) {
      resolvedAgentId = agentId;
      if (params.allowQueue) {
        const fast = tryAcquireSlotFastPathSync(t, profile, params.preacquireRunId, agentId);
        slotAcquired = fast.acquired;
        if (fast.acquired) activeBusyAgents = fast.active;
      } else {
        const slot = acquireSlotSync(t, profile, params.preacquireRunId, agentId, undefined, { consumeRateToken: true });
        slotAcquired = true;
        activeBusyAgents = slot.active;
      }
    }
    if (params.preacquireRunId || typeof params.input.prompt === "string") {
      const lookup = getProviderLookupCandidates(t.env, concrete, keyScope);
      if (!lookup.isMock) {
        sealedProviderRow = findSealedProviderRow(t, lookup.candidates, keyScope);
      }
    }

    return {
      created,
      agentId,
      sealedToken,
      model,
      followsDefault,
      keyScope,
      repoId,
      lineage,
      branch,
      definitionSlug,
      defCfg,
      slotAcquired,
      activeBusyAgents,
      sealedProviderRow,
      concrete,
    };
  });
    } catch (err) {
      recordRefusalOnThrow(t, err, { origin: params.origin, runId: params.preacquireRunId, agentId: resolvedAgentId, entryKind: "agent" });
    }
  })();
  let openingProvider = false;
  try {
    if (txResult.slotAcquired && verifiedKey) recordFirstApiKeyRun(t, verifiedKey);

    let prefetchedProvider: { model: string; keyScope?: string | null; credentials: ProviderCredentials | null } | undefined;
    if (params.preacquireRunId || typeof params.input.prompt === "string") {
      const row = txResult.sealedProviderRow;
      openingProvider = true;
      prefetchedProvider = {
        model: txResult.concrete,
        keyScope: txResult.keyScope,
        credentials: row && await openProviderCredentials(t, row),
      };
      openingProvider = false;
    }

    return {
      tenantId: profile.id,
      balanceUsd: profile.balanceUsd,
      ...(typeof params.input.prompt === "string" ? { billing: billingSnapshot(t, profile, settings.starterCreditUsd, txResult.agentId) } : {}),
      created: txResult.created,
      agentId: txResult.agentId,
      canReceiveAgentToken: allowAgentToken,
      ...(allowAgentToken ? { sealedToken: txResult.sealedToken } : {}),
      effectiveModel: txResult.concrete,
      defaultModel: settings.defaultModel,
      model: txResult.model,
      ...(txResult.followsDefault && { followsDefault: true }),
      keyScope: txResult.keyScope,
      repoId: txResult.repoId,
      lineage: txResult.lineage,
      branch: txResult.branch,
      definitionSlug: txResult.definitionSlug,
      // Opened for the AgentDO it is copied into, which seals it again.
      definitionConfig: txResult.defCfg && await openConfigHeaders(t.env, profile.id, txResult.defCfg),
      slotAcquired: txResult.slotAcquired,
      ...(txResult.activeBusyAgents !== undefined ? { activeBusyAgents: txResult.activeBusyAgents } : {}),
      prefetchedProvider,
      ...(verifiedKey ? { keyId: verifiedKey.auth.keyId } : {}),
      credentialScopeChecked: true,
      mcpCredentialScopeChecked: true,
      githubCredentialScopeChecked: true,
    };
  } catch (err) {
    // The caller has no claim to clean up until this RPC returns. Only undo this
    // unpublished creation, including its private inline parent, never a replacement.
    if (v3) t.ctx.storage.transactionSync(() => {
      const sql = t.ctx.storage.sql;
      // Archive the initial lease before removing its owner. The release below
      // still sets the tombstone and drains the queue.
      if (txResult.slotAcquired && params.preacquireRunId) {
        sql.exec("DELETE FROM active_leases WHERE run_id=? AND agent_id=?", params.preacquireRunId, txResult.agentId);
      }
      const claim = sql.exec("DELETE FROM agents_index WHERE id=? AND v3_request_hash=? AND v3_pending=1",
        txResult.agentId, v3.requestHash);
      if (claim.rowsWritten) sql.exec("DELETE FROM definitions WHERE v3_inline_session=?", txResult.agentId);
    });
    if ((v3 || openingProvider) && txResult.slotAcquired && params.preacquireRunId) {
      refundRunTokenSync(t);
      await releaseSlot(t, params.preacquireRunId).catch(() => {});
    }
    throw err;
  }
}

/**
 * Single-RPC fast path for agent-scoped routes & `POST /v2/agents/:idOrKey/runs`:
 * verifies credentials, enforces operation ACL, resolves agentId, optionally
 * pre-acquires a concurrency slot, and loads provider credentials in one TenantDO call.
 */
export interface AuthorizeAndPrepareRunParams {
  actor?: string;
  origin?: AdmissionOrigin;
  credKind: "tenant" | "agent" | "admin";
  tokenHash?: string;
  agentIdFromToken?: string;
  idOrKey: string;
  defaultModel: string;
  keyScopeOverride?: string | null;
  operation?: "read" | "run" | "input" | "admin";
  includeProviderCredentials?: boolean;
  preacquireRunId?: string;
  /** When true, over-limit runs defer to TenantDO's admission queue instead of failing with 429 concurrency_limit_exceeded. */
  allowQueue?: boolean;
}

export interface AuthorizeAndPrepareRunResult {
  auth: AuthContext;
  agentId: string;
  balanceUsd: number;
  billing?: PlatformBilling;
  slotAcquired: boolean;
  prefetchedProvider: { model: string; keyScope?: string | null; credentials: ProviderCredentials | null } | undefined;
  /** The run `preacquireRunId` is admitted (abuse controls), so the agent does not call `admitAbuseRun` again. */
  runAdmitted?: true;
  defaultModel?: string;
}

export async function authorizeAndPrepareRun(t: Tenant, params: AuthorizeAndPrepareRunParams): Promise<AuthorizeAndPrepareRunResult> {
  const profile = neverInitialized(t) ? null : readProfileOrNull(t);
  if (!profile) {
    throw new ApiError(
      401,
      "unauthorized",
      params.credKind === "agent" ? "Invalid agent token" : "Invalid API key",
    );
  }

  let auth: AuthContext;
  let verifiedKey: VerifiedApiKey | null = null;
  if (params.credKind === "admin") {
    // The HTTP boundary verifies the admin secret before making this RPC.
    auth = { kind: "admin", tenantId: profile.id, scopes: ["*"] };
  } else if (params.credKind === "tenant") {
    verifiedKey = verifyApiKeySync(t, profile, params.tokenHash ?? "");
    if (!verifiedKey) throw new ApiError(401, "unauthorized", "Invalid API key");
    auth = tenantKeyAuth(verifiedKey.auth);
    if (params.operation) {
      assertScope(auth, `agent:${params.operation}`);
    }
  } else {
    const verified = verifyAgentTokenSync(t, 
      profile,
      params.agentIdFromToken ?? "",
      params.tokenHash ?? "",
    );
    if (!verified) throw new ApiError(401, "unauthorized", "Invalid agent token");
    auth = {
      kind: "agent",
      tenantId: verified.tenantId,
      agentId: verified.agentId,
      ...(params.tokenHash ? { agentTokenHash: params.tokenHash } : {}),
      scopes: ["agent:run", "agent:read", "agent:input"],
    };
    if (params.operation === "admin") {
      throw new ApiError(403, "forbidden", "Agent token cannot perform admin operations");
    }
    if (params.keyScopeOverride !== undefined) {
      throw new ApiError(403, "forbidden", "A tenant credential is required to override keyScope");
    }
  }

  let agentId: string;
  let model: string;
  let keyScope: string | null = null;

  if (auth.kind === "agent" && auth.agentId === params.idOrKey) {
    const row = resolveAgentSync(t, profile, auth.agentId);
    agentId = auth.agentId;
    model = row?.model ?? "camelrun/default";
    keyScope = row?.keyScope ?? null;
  } else {
    const row = resolveAgentSync(t, profile, params.idOrKey);
    if (!row) {
      throw new ApiError(404, "agent_not_found", `Agent '${params.idOrKey}' not found`);
    }
    if (auth.kind === "agent" && auth.agentId !== row.id) {
      throw new ApiError(403, "forbidden", "Agent token is scoped to a different agent");
    }
    agentId = row.id;
    model = row.model;
    keyScope = row.keyScope ?? null;
  }
  const settings = starterModelSettings(t, profile, params.defaultModel);
  if (requestsDefaultModel(model)) model = settings.defaultModel;
  if (params.keyScopeOverride !== undefined) {
    keyScope = params.keyScopeOverride?.trim() || null;
  }

  const wantProvider = params.includeProviderCredentials ?? Boolean(params.preacquireRunId);
  const concrete = concreteModelId(model, { DEFAULT_MODEL: params.defaultModel });
  const prefetchedProvider = wantProvider ? await prefetchProvider(t, concrete, keyScope) : undefined;

  // A run start is admitted here, in the same call, instead of by the agent's own admitAbuseRun round trip. Before
  // the slot: a refused run must not hold one. When allowQueue is true, check queue capacity first so a full queue
  // doesn't consume daily run quota.
  let slotAcquired = false;
  let activeBusyAgents: number | undefined;
  let runAdmitted = false;
  const runId = params.preacquireRunId;
  if (runId) {
    try {
      const abuse = params.operation === "run" ? await ensureAbuseIdentity(t) : null;
      if (params.allowQueue) assertAdmissionQueueNotFullSync(t);
      if (abuse) {
        abuse.admitRun(runId);
        runAdmitted = true;
      }
      const slot = t.ctx.storage.transactionSync(() => params.allowQueue
        ? tryAcquireSlotFastPathSync(t, profile, runId, agentId)
        : acquireSlotSync(t, profile, runId, agentId, undefined, { consumeRateToken: true }));
      slotAcquired = slot.acquired;
      if (slot.acquired) activeBusyAgents = slot.active;
      if (runAdmitted && auth.kind === "agent") recordFirstApiKeyRun(t, "agent_token");
      else if (runAdmitted && verifiedKey) recordFirstApiKeyRun(t, verifiedKey);
    } catch (err) {
      recordRefusalOnThrow(t, err, { origin: params.origin, actor: params.actor, runId, agentId, entryKind: "agent" });
    }
  }

  return {
    auth,
    agentId,
    defaultModel: settings.defaultModel,
    balanceUsd: profile.balanceUsd,
    ...(params.operation === "run" ? { billing: billingSnapshot(t, profile, settings.starterCreditUsd, agentId) } : {}),
    slotAcquired,
    ...(activeBusyAgents !== undefined ? { activeBusyAgents } : {}),
    prefetchedProvider,
    ...(runAdmitted ? { runAdmitted: true as const } : {}),
  };
}

export async function prefetchProvider(t: Tenant, model: string, keyScope: string | null) {
  const lookup = getProviderLookupCandidates(t.env, model, keyScope);
  const row = lookup.isMock ? null : findSealedProviderRow(t, lookup.candidates, keyScope);
  return { model, keyScope, credentials: row && await openProviderCredentials(t, row) };
}

export async function upsertAgentIndex(t: Tenant, entry: {
    system?: boolean;
    binding?: DefinitionBinding;
    id: string;
    key: string;
    tokenHash: string;
    sealedToken: string;
    model: string;
    keyScope?: string | null;
    repoId: string | null;
    branch: string;
    definitionSlug: string | null;
  }): Promise<void> {
  requireProfile(t);
  const now = Date.now();
  // Only trust the identity read with the config. A slug can be reused between the two RPCs.
  // During a deferred rollout old AgentDOs also send untagged forks with the source's slug.
  const binding = entry.system === false && entry.binding && entry.binding.slug === entry.definitionSlug && isAgentId(entry.binding.id)
    ? entry.binding : undefined;
  t.ctx.storage.sql.exec(
    `INSERT INTO agents_index (id, agent_key, token_hash, sealed_token, model, key_scope, repo_id, branch, definition_slug, created_at, updated_at, agent_key_lc,
         v3_agent_id, v3_slug, v3_name, v3_revision, v3_system)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?12, ?13, ?14, ?15, ?16, COALESCE(?17, ${systemKeySql("?2")}))
       ON CONFLICT(id) DO UPDATE SET
         model = excluded.model,
         key_scope = CASE WHEN ?11 THEN excluded.key_scope ELSE agents_index.key_scope END,
         repo_id = excluded.repo_id,
         branch = excluded.branch,
         definition_slug = COALESCE(excluded.definition_slug, agents_index.definition_slug),
         updated_at = excluded.updated_at`,
    entry.id,
    entry.key,
    entry.tokenHash,
    entry.sealedToken,
    entry.model,
    entry.keyScope?.trim() || null,
    entry.repoId,
    entry.branch,
    entry.definitionSlug,
    now,
    entry.keyScope === undefined ? 0 : 1,
    foldAgentKey(entry.key),
    binding?.id ?? null,
    binding?.slug ?? null,
    binding?.name ?? null,
    binding?.revision ?? null,
    entry.system === false ? null : 1,
  );
}

export async function updateAgentModel(t: Tenant, agentId: string, model: string, revision: number, keyScope?: string | null): Promise<void> {
  requireProfile(t);
  if (keyScope !== undefined) {
    t.ctx.storage.sql.exec(
      "UPDATE agents_index SET model = ?1, model_revision = ?2, key_scope = ?3 WHERE id = ?4 AND model_revision <= ?2",
      model,
      revision,
      keyScope?.trim() || null,
      agentId,
    );
    return;
  }
  t.ctx.storage.sql.exec(
    "UPDATE agents_index SET model = ?1, model_revision = ?2 WHERE id = ?3 AND model_revision <= ?2",
    model,
    revision,
    agentId,
  );
}

export async function updateAgentRepo(t: Tenant, agentId: string, repoId: string | null, branch: string): Promise<void> {
  if (!readProfileOrNull(t)) return;
  t.ctx.storage.sql.exec(
    `UPDATE agents_index SET repo_id = ?1, branch = ?2, updated_at = ?3 WHERE id = ?4`,
    repoId,
    branch,
    Date.now(),
    agentId,
  );
}

function billingSnapshot(t: Tenant, profile: TenantProfile, starterCreditUsd: number, agentId: string): PlatformBilling & { runLimits: RunLimitsConfig | null; otel?: boolean } {
  return {
    ...(isOtelEnabled(t.ctx.storage.sql, agentId) ? { otel: true } : {}),
    runLimits: t.ctx.storage.kv.get<RunLimitsConfig>("runLimits") ?? null,
    balanceUsd: profile.balanceUsd,
    monthlyCapUsd: profile.monthlyCapUsd,
    billingMode: profile.billingMode,
    hardMonthlyCap: profile.hardMonthlyCap,
    starterCreditUsd,
    monthSpendUsd: t.getMonthSpendUsd(),
  };
}

// Load before transactionSync. The enqueue itself must still check the current destination
// and commit with the run index, whether the report arrives at slot release or on replay.
async function loadTraceOutbox() {
  try {
    return await import("./otel-outbox.ts");
  } catch {
    console.warn("OTLP outbox load failed");
  }
}

export async function reportRunStates(t: Tenant, agentId: string, reports: RunReport[]): Promise<void> {
  if (!Array.isArray(reports) || !reports.length || reports.length > 50) return;
  const { applyRunReportsSync } = await import("./index-run-report.ts");
  if (neverInitialized(t)) return;
  const validReports = reports.filter(isRunReport);
  if (!validReports.length) return;
  ensureSql(t);
  const outbox = validReports.some(isTerminalReport) && isOtelEnabled(t.ctx.storage.sql, agentId)
    ? await loadTraceOutbox() : undefined;
  const profile = readProfileOrNull(t);
  if (!profile) return;
  const afterCommit = t.ctx.storage.transactionSync(() => applyRunReportsSync(t, profile.id, agentId, validReports, outbox));
  afterCommit();
}

export type AgentIndexRow = {
  id: string;
  agent_key: string;
  model: string;
  key_scope: string | null;
  repo_id: string | null;
  branch: string;
  definition_slug: string | null;
  created_at: number;
  updated_at: number;
  last_run_id: string | null;
  last_run_status: RunReport["status"] | null;
  last_run_at: number | null;
  last_run_error_code: string | null;
  last_run_provider_error: string | null;
};

export function agentListMapper(t: Tenant, defaultModel: string, now: number) {
  const activeRows = t.ctx.storage.sql
    .exec<{ agent_id: string }>(`SELECT DISTINCT agent_id FROM active_leases WHERE expires_at > ?1`, now)
    .toArray();
  const activeIds = new Set(activeRows.map((r) => r.agent_id));

  return (r: AgentIndexRow): AgentListEntry => ({
    id: r.id,
    key: r.agent_key,
    model: r.model,
    effectiveModel: requestsDefaultModel(r.model) ? defaultModel : concreteModelId(r.model, t.env),
    keyScope: r.key_scope ?? null,
    repoId: r.repo_id,
    branch: r.branch,
    definition: r.definition_slug,
    running: activeIds.has(r.id),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    latestRun: r.last_run_id !== null && r.last_run_status !== null && r.last_run_at !== null ? {
      id: r.last_run_id,
      status: r.last_run_status,
      at: r.last_run_at,
      ...((r.last_run_status === "failed" || r.last_run_status === "cancelled") && r.last_run_error_code ? {
        error: { code: r.last_run_error_code, ...(r.last_run_provider_error ? { providerError: r.last_run_provider_error } : {}) },
      } : {}),
    } : null,
    needsInput: r.last_run_status === "input_required",
  });
}

export function agentPrefixFilter(prefix: string, params: string[], alias: "" | "s." = "") {
  // V2-L27: the key ignoring case, through idx_agents_key_lc; the id as given or lowercased, through its primary
  // key. Each is an index range [prefix, the next string after every string starting with it).
  const ranges: string[] = [];
  const range = (column: string, start: string) => {
    params.push(start);
    const end = prefixRangeEnd(start);
    if (end === null) {
      ranges.push(`${column} >= ?${params.length}`);
    } else {
      params.push(end);
      ranges.push(`(${column} >= ?${params.length - 1} AND ${column} < ?${params.length})`);
    }
  };
  const folded = foldAgentKey(prefix);
  range(alias + "agent_key_lc", folded);
  range(alias + "id", prefix);
  if (folded !== prefix) range(alias + "id", folded);
  return `(${ranges.join(" OR ")})`;
}

export async function listAgents(t: Tenant, opts?: AgentListOptions): Promise<AgentListEntry[] | AgentListPage> {
  const { defaultModel } = starterModelSettings(t, requireProfile(t));
  const now = Date.now();
  pruneExpiredLeases(t, now);
  const mapRow = agentListMapper(t, defaultModel, now);

  if (opts === undefined) {
    const rows = t.ctx.storage.sql
      .exec<AgentIndexRow>(`SELECT * FROM agents_index ORDER BY updated_at DESC, id DESC LIMIT 200`)
      .toArray();
    return rows.map(mapRow);
  }

  const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
  const offset = parsePaginationCursor(opts.cursor);
  const prefix = opts.prefix?.trim() || "";
  const definitionId = opts.definitionId?.trim() || "";

  const clauses: string[] = [];
  const params: string[] = [];
  if (prefix) clauses.push(agentPrefixFilter(prefix, params));
  if (definitionId) {
    params.push(definitionId);
    clauses.push(`definition_slug = ?${params.length}`);
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  const totalRow = t.ctx.storage.sql
    .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM agents_index ${whereSql}`, ...params)
    .one();
  const total = Number(totalRow.cnt ?? 0);

  const order = opts.order === "id" ? "id ASC" : "updated_at DESC, id DESC";
  const pageParams = [...params, limit, offset];
  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;
  const rows = t.ctx.storage.sql
    .exec<AgentIndexRow>(
      `SELECT * FROM agents_index ${whereSql} ORDER BY ${order} LIMIT ?${limitIdx} OFFSET ?${offsetIdx}`,
      ...pageParams,
    )
    .toArray();

  // Include the account-wide failure counts even on filtered pages (V2-L19).
  const { counts, failures24h } = readAgentFailures24h(t);
  const agents = rows.map(row => ({ ...mapRow(row), failedRuns24h: counts.get(row.id) ?? 0 }));
  const nextOffset = offset + agents.length;
  return {
    agents,
    ...(nextOffset < total ? { nextCursor: String(nextOffset) } : {}),
    total,
    failures24h,
  };
}

export async function listAgentsView(t: Tenant) {
  const agents = await t.listAgents();
  const { counts, failures24h } = readAgentFailures24h(t);
  return {
    agents: agents.map(agent => ({ ...agent, failedRuns24h: counts.get(agent.id) ?? 0 })),
    failures24h,
    counts: readAgentStatusCounts(t),
  };
}

/**
 * The channels that answer as `agentId` turn off with `agent_deleted` (#1388). Called as the agent's deletion begins
 * (agent-deletion.ts), so no channel sends turns to an agent that refuses them, and again when its index entry goes.
 */
export async function disableAgentChannels(t: Tenant, agentId: string): Promise<void> {
  if (!readProfileOrNull(t)) return;
  // The deletion workflow has durably marked this session and will remove the row on completion.
  t.ctx.storage.sql.exec("UPDATE agents_index SET v3_deleting=1 WHERE id=? AND v3_deleting IS NULL", agentId);
  disableAgentChannelsSync(t, agentId);
}

export function disableAgentChannelsSync(t: Tenant, agentId: string): void {
  t.ctx.storage.sql.exec("UPDATE channels SET status = 'disabled', status_reason = 'agent_deleted' WHERE agent_id = ?1 AND adapter IS NOT NULL", agentId);
}

export function detachAgentHistoryStoresSync(t: Tenant, agentId: string): void {
  t.ctx.storage.sql.exec(
    "DELETE FROM compat_docs WHERE namespace = 'core.histstore_member' AND substr(id, instr(id, ':') + 1) = ?1",
    agentId,
  );
}

export async function detachAgentHistoryStores(t: Tenant, agentId: string): Promise<void> {
  if (!readProfileOrNull(t)) return;
  detachAgentHistoryStoresSync(t, agentId);
}

export async function deleteAgentIndex(t: Tenant, agentId: string, cleanupInline = false): Promise<void> {
  if (!readProfileOrNull(t)) return;
  let drainPlan: DrainPlan | null = null;
  t.ctx.storage.transactionSync(() => {
    const sql = t.ctx.storage.sql;
    // Like usage and ledger records, runs_index (~250 B/row) survives deletion. Tenant purge is deferred to M10.
    // Keep one binding for the remaining runs. Only a user purge can remove the newest
    // indexed run while older ones survive, so check the last run by primary key first.
    sql.exec(`INSERT INTO v3_deleted_sessions (session_id, agent_id, slug, name)
      SELECT id, v3_agent_id, v3_slug, v3_name FROM agents_index a
      WHERE id=? AND v3_agent_id IS NOT NULL AND last_run_id IS NOT NULL
        AND (EXISTS (SELECT 1 FROM runs_index WHERE run_id=a.last_run_id AND agent_id=a.id)
          OR EXISTS (SELECT 1 FROM runs_index WHERE agent_id=a.id))`, agentId);
    // Close occupancy while the immutable v3 binding is still available to the ledger.
    sql.exec("DELETE FROM admission_queue WHERE agent_id = ?", agentId);
    const freed = sql.exec<{ at: number }>(
      `DELETE FROM active_leases WHERE agent_id = ? RETURNING ${SLOT_NOW_SQL} AS at`, agentId).toArray()[0];
    sql.exec("DELETE FROM agents_index WHERE id = ?", agentId);
    // Failed create-only claim. Never remove an inline agent someone has already edited or reused.
    if (cleanupInline) sql.exec(
      `DELETE FROM definitions WHERE v3_inline_session=? AND v3_name=? AND created_at=updated_at
       AND NOT EXISTS (SELECT 1 FROM agents_index WHERE v3_agent_id=definitions.v3_id)`, agentId, UNTITLED_AGENT);
    deleteDestination(sql, agentId);
    // The outbox reads calls from the agent. Its account deliveries can no longer be retried.
    const lost = sql.exec("DELETE FROM otel_outbox WHERE agent_id=?", agentId).rowsWritten;
    if (lost) sql.exec("UPDATE otel_config SET dropped=dropped+?, last_error='agent deleted' WHERE scope=''", lost);
    sql.exec("DELETE FROM agent_run_failures WHERE agent_id = ?", agentId);
    // A channel that answered as this agent stops, and says why (#1388). Its ChannelDO learns it at its next message.
    disableAgentChannelsSync(t, agentId);
    // Detach the deleted agent from all core history stores so no ghost member rows remain.
    detachAgentHistoryStoresSync(t, agentId);
    // The agent's browser sessions were closed. Drop any lease whose release never arrived.
    sql.exec("DELETE FROM browser_session_leases WHERE agent_id = ?", agentId);
    if (freed && hasPendingAdmissionQueueSync(t)) {
      drainPlan = claimAndScheduleAdmissionDrainSync(t, freed.at);
    }
  });
  if (drainPlan) {
    t.ctx.waitUntil(executeDrainPlan(t, drainPlan));
  }
}
