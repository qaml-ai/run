// TenantDO compat documents, vault credentials and compat timers.
// Moved verbatim from the TenantDO class: each function takes the instance as `t` (see ./context.ts).
import type { Tenant } from "./context.ts";
import { COMPAT_TIMER_RETRY_MS, COMPAT_TIMERS_PER_ALARM, compatTimerHandler } from "../lib/compat-timers.ts";
import { tenantKeyAuth, hasScope } from "../lib/scopes.ts";
import { credentialSealedFields } from "../compat/vault-sealed-fields.ts";
import type { VaultOAuthTokenRequest, VaultOAuthTokenResult } from "../compat/vault-oauth.ts";
import type { VaultWagTokenRequest, VaultWagTokenResult } from "../credentials/wag-exchange.ts";
import { ApiError, type AuthContext } from "../types.ts";
import { TENANT_COMPAT_TIMERS_JOB } from "./shared.ts";
import { readProfileOrNull, requireProfile } from "./accounts.ts";
import type { AuthorizeAndPrepareRunResult } from "./agents.ts";
import { scheduleJob } from "./runtime.ts";
import { refuseTenantBindingPending, tenantBindingPending } from "./transfer-window.ts";

/** One facade document (an agent version, an environment, a session) and how many one namespace may hold. */
export const COMPAT_DOC_MAX_BYTES = 512 * 1024;

/** The facade's documents: a vault or an environment. */
export const COMPAT_DOCS_PER_NAMESPACE = 100_000;

// ---- Facade timers (`lib/compat-timers.ts`): the OpenAI Agents facade's new-session automations ----

/** Sets (or, with null, removes) a facade timer, and arms the alarm for it. A change clears a pending retry. */
export async function compatTimerSet(t: Tenant, namespace: string, id: string, dueAt: number | null): Promise<void> {
  requireProfile(t);
  const sql = t.ctx.storage.sql;
  if (dueAt === null) {
    sql.exec(`DELETE FROM compat_timers WHERE namespace = ?1 AND id = ?2`, namespace, id);
    return;
  }
  if (!Number.isFinite(dueAt)) throw new ApiError(400, "invalid_request", "A timer's due time must be a number");
  sql.exec(
    `INSERT INTO compat_timers (namespace, id, due_at, retry_at) VALUES (?1, ?2, ?3, NULL)
       ON CONFLICT(namespace, id) DO UPDATE SET due_at = excluded.due_at, retry_at = NULL`,
    namespace,
    id,
    Math.floor(dueAt),
  );
  await scheduleJob(t, TENANT_COMPAT_TIMERS_JOB, nextCompatTimerAt(t) ?? Date.now());
}

/** When a facade timer is due next, or null (for tests and ops). */
export async function compatTimerGet(t: Tenant, namespace: string, id: string): Promise<number | null> {
  if (!readProfileOrNull(t)) return null;
  return t.ctx.storage.sql
    .exec<{ due_at: number }>(`SELECT due_at FROM compat_timers WHERE namespace = ?1 AND id = ?2`, namespace, id)
    .toArray()[0]?.due_at ?? null;
}

/** When the facade timers' job is due next (at least 250 ms out), or null when no timer waits. */
export function nextCompatTimerAt(t: Tenant): number | null {
  const next = t.ctx.storage.sql.exec<{ due: number | null }>(`SELECT MIN(COALESCE(retry_at, due_at)) AS due FROM compat_timers`).one().due;
  return next === null ? null : Math.max(next, Date.now() + 250);
}

/**
 * #1445: an OpenAI `existing_session` automation armed by code from before 2026-12-02 fires as a camelRun schedule on
 * its session's agent, which skips the session's spend limit. Each active one gets a facade timer due now; its handler
 * (`fireOpenAIAutomation`) removes that schedule and re-arms the automation on the timer. Runs when the object loads
 * its schema; the namespace is the OpenAI facade's (`oai.automation`).
 */
export function adoptLegacyAutomationSchedules(t: Tenant): void {
  const sql = t.ctx.storage.sql;
  const adopted = sql.exec(
    `INSERT OR IGNORE INTO compat_timers (namespace, id, due_at)
       SELECT namespace, id, ?1 FROM compat_docs
        WHERE namespace = 'oai.automation'
          AND json_extract(doc_json, '$.automation.target.type') = 'existing_session'
          AND json_extract(doc_json, '$.automation.status') = 'active'
          AND json_extract(doc_json, '$.camel.scheduleId') IS NOT NULL`,
    Date.now(),
  ).rowsWritten;
  if (adopted > 0) {
    t.ctx.waitUntil(
      scheduleJob(t, TENANT_COMPAT_TIMERS_JOB, Date.now()).catch((error: unknown) => {
        console.error("tenant compat: schedule legacy automation timers failed", error);
      }),
    );
  }
}

/**
 * Fires the facade timers that are due, oldest first, each through the handler its facade registered. A timer
 * moves to the time its handler returns only if nothing changed it meanwhile (an update, pause or delete during the
 * fire wins), so a fire never undoes a change made while it ran. A handler that throws is retried at `retry_at` with
 * the same `due_at`: the occurrence keeps its time (and its durable task id), however often its start is retried.
 * Returns when the job is due next, or null.
 */
export async function fireCompatTimers(t: Tenant): Promise<number | null> {
  if (!readProfileOrNull(t)) return null;
  const sql = t.ctx.storage.sql;
  const due = sql
    .exec<{ namespace: string; id: string; due_at: number }>(
      `SELECT namespace, id, due_at FROM compat_timers WHERE COALESCE(retry_at, due_at) <= ?1
          ORDER BY COALESCE(retry_at, due_at) LIMIT ?2`,
      Date.now(),
      COMPAT_TIMERS_PER_ALARM,
    )
    .toArray();
  if (due.length === 0) return nextCompatTimerAt(t);
  if (tenantBindingPending(t.env)) refuseTenantBindingPending(t.ctx, t.bindingPending, "fireCompatTimers");
  const tenantId = requireProfile(t).id;
  const exec = { waitUntil: (p: Promise<unknown>) => t.ctx.waitUntil(p), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
  for (const row of due) {
    const handler = compatTimerHandler(row.namespace);
    let next: number | null = null;
    let failed = false;
    if (!handler) {
      console.error(JSON.stringify({ event: "compat_timer_no_handler", namespace: row.namespace, id: row.id }));
      failed = true;
    } else {
      try {
        next = await handler(t.env, exec, tenantId, row.id, row.due_at);
      } catch (error) {
        console.error(JSON.stringify({
          event: "compat_timer_failed",
          namespace: row.namespace,
          id: row.id,
          error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
        }));
        failed = true;
      }
    }
    if (failed) {
      sql.exec(
        `UPDATE compat_timers SET retry_at = ?4 WHERE namespace = ?1 AND id = ?2 AND due_at = ?3`,
        row.namespace,
        row.id,
        row.due_at,
        Date.now() + COMPAT_TIMER_RETRY_MS,
      );
    } else if (next === null) {
      sql.exec(`DELETE FROM compat_timers WHERE namespace = ?1 AND id = ?2 AND due_at = ?3`, row.namespace, row.id, row.due_at);
    } else {
      sql.exec(
        `UPDATE compat_timers SET due_at = ?4, retry_at = NULL WHERE namespace = ?1 AND id = ?2 AND due_at = ?3`,
        row.namespace,
        row.id,
        row.due_at,
        Math.floor(next),
      );
    }
  }
  return nextCompatTimerAt(t);
}

// ---- 4a. Compatibility-layer documents (the `/anthropic/v1/*` and `/openai/v1/*` facades' objects) ----
//
// Each tenant's documents live in its own TenantDO, so one tenant can never name another's. A facade owns its
// namespaces (`cma.*` for worker/src/compat/anthropic/, `oai.*` for worker/src/compat/openai/). The Anthropic facade
// drops credentials before it writes; the OpenAI facade seals MCP credentials with VAULT_SECRET (AES-GCM) first, and
// both facades' vault credentials are sealed the same way (worker/src/compat/vaults.ts).

export async function compatPut(t: Tenant, namespace: string, id: string, doc: Record<string, unknown>, parent?: string | null, opts?: { ifAbsent?: boolean; createdAt?: number }): Promise<{ createdAt: number; updatedAt: number; written: boolean }> {
  requireProfile(t);
  return compatPutSync(t, namespace, id, doc, parent, opts);
}

export function compatPutSync(t: Tenant, namespace: string, id: string, doc: Record<string, unknown>, parent?: string | null, opts?: { ifAbsent?: boolean; createdAt?: number }): { createdAt: number; updatedAt: number; written: boolean } {
  const json = JSON.stringify(doc);
  if (json.length > COMPAT_DOC_MAX_BYTES) {
    throw new ApiError(413, "compat_doc_too_large", `Compatibility object exceeds ${COMPAT_DOC_MAX_BYTES} bytes`);
  }
  const sql = t.ctx.storage.sql;
  const existing = sql
    .exec<{ created_at: number }>(`SELECT created_at FROM compat_docs WHERE namespace = ?1 AND id = ?2`, namespace, id)
    .toArray()[0];
  if (existing && opts?.ifAbsent) return { createdAt: existing.created_at, updatedAt: existing.created_at, written: false };
  if (!existing) {
    const count = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM compat_docs WHERE namespace = ?1`, namespace).one().n;
    if (count >= COMPAT_DOCS_PER_NAMESPACE) {
      throw new ApiError(429, "compat_doc_limit", `This account has reached ${COMPAT_DOCS_PER_NAMESPACE} ${namespace} objects`);
    }
  }
  const now = Date.now();
  // `createdAt` sets the list order of a new document (an imported object keeps its source's); an update keeps it.
  const createdAt = existing?.created_at ?? opts?.createdAt ?? now;
  sql.exec(
    `INSERT INTO compat_docs (namespace, id, parent, doc_json, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(namespace, id) DO UPDATE SET doc_json = excluded.doc_json, parent = excluded.parent,
         updated_at = excluded.updated_at`,
    namespace,
    id,
    parent ?? null,
    json,
    createdAt,
    now,
  );
  return { createdAt, updatedAt: now, written: true };
}

/**
 * Replaces a vault credential document only when the stored credential still has `expectedUpdatedAt` (`compat/vaults.ts`
 * and the OAuth refresh write through this, so neither overwrites the other's tokens) and, when `expectedSealed` is
 * given, still holds those sealed fields (`credentialSealedFields`): the vault re-seal sweep rewrites them in place
 * without changing `updated_at`. False when it changed or is gone.
 */
export async function vaultCredentialCas(t: Tenant, namespace: string, id: string, expectedUpdatedAt: number, credential: Record<string, unknown>, parent: string, expectedSealed?: Array<string | null>): Promise<boolean> {
  requireProfile(t);
  return vaultCredentialCasSync(t, namespace, id, expectedUpdatedAt, credential, parent, expectedSealed);
}

export function vaultCredentialCasSync(t: Tenant, namespace: string, id: string, expectedUpdatedAt: number, credential: Record<string, unknown>, parent: string | null, expectedSealed?: Array<string | null>): boolean {
  if (!/^((cma|oai)\.vault_credential|v2\.credential)$/.test(namespace)) throw new ApiError(400, "invalid_request", "vaultCredentialCas: not a vault credential namespace");
  const row = t.ctx.storage.sql
    .exec<{ doc_json: string; parent: string | null }>(`SELECT doc_json, parent FROM compat_docs WHERE namespace = ?1 AND id = ?2`, namespace, id)
    .toArray()[0];
  if (!row) return false;
  const stored = (JSON.parse(row.doc_json) as { credential?: Record<string, unknown> }).credential;
  if (!stored || stored.updated_at !== expectedUpdatedAt) return false;
  if (expectedSealed !== undefined) {
    const sealed = credentialSealedFields(stored);
    if (sealed.length !== expectedSealed.length || sealed.some((v, i) => v !== expectedSealed[i])) return false;
  }
  compatPutSync(t, namespace, id, { credential }, parent ?? row.parent);
  return true;
}

/**
 * Native credentials (`credentials/native.ts`): a key's claim and its record are written, and deleted, together.
 *
 * - Create: claims `key` for `record` and writes the record in one transaction. A claim naming a record that does
 *   not exist (left by code from before this) is taken over; a live one is not (false: another create won).
 * - Delete: only while `key` still names `id` and the record exists, writes the tombstone and removes the record
 *   and the claim in one transaction, so a concurrent re-create of the key is never orphaned (false: changed).
 */
export async function nativeCredentialCreate(t: Tenant, key: string, record: Record<string, unknown> & { id: string }): Promise<boolean> {
  requireProfile(t);
  return t.ctx.storage.transactionSync(() => {
    const claim = compatGetSync(t, "v2.credential_key", key);
    const claimedId = claim && typeof claim.credential_id === "string" ? claim.credential_id : null;
    if (claimedId && compatGetSync(t, "v2.credential", claimedId)) return false;
    compatPutSync(t, "v2.credential_key", key, { credential_id: record.id });
    compatPutSync(t, "v2.credential", record.id, { credential: record });
    return true;
  });
}

export async function nativeCredentialDelete(t: Tenant, key: string, id: string, tombstone: Record<string, unknown>): Promise<boolean> {
  requireProfile(t);
  return t.ctx.storage.transactionSync(() => {
    const claim = compatGetSync(t, "v2.credential_key", key);
    if (!claim || claim.credential_id !== id || !compatGetSync(t, "v2.credential", id)) return false;
    compatPutSync(t, "v2.credential_tombstone", id, { tombstone });
    t.ctx.storage.sql.exec(`DELETE FROM compat_docs WHERE namespace = 'v2.credential' AND id = ?1`, id);
    t.ctx.storage.sql.exec(`DELETE FROM compat_docs WHERE namespace = 'v2.credential_key' AND id = ?1`, key);
    return true;
  });
}

function compatGetSync(t: Tenant, namespace: string, id: string): Record<string, unknown> | null {
  const row = t.ctx.storage.sql
    .exec<{ doc_json: string }>(`SELECT doc_json FROM compat_docs WHERE namespace = ?1 AND id = ?2 LIMIT 1`, namespace, id)
    .toArray()[0];
  return row ? (JSON.parse(row.doc_json) as Record<string, unknown>) : null;
}

/**
 * A vault `mcp_oauth` credential's access token, refreshed first when `req` calls for it. Concurrent requests for one
 * credential share one refresh, so a rotating refresh token is spent once.
 */
export async function vaultOAuthToken(t: Tenant, req: VaultOAuthTokenRequest): Promise<VaultOAuthTokenResult> {
  const profile = requireProfile(t);
  if (req.tenantId !== profile.id) throw new ApiError(403, "forbidden", "vaultOAuthToken: another account's credential");
  const key = `${req.facade}:${req.credentialId}`;
  const running = t.vaultOAuthInFlight.get(key);
  if (running) return running;
  const task = (async () => {
    const { refreshVaultCredential } = await import("../compat/vault-oauth.ts");
    return refreshVaultCredential(
      {
        env: t.env,
        get: (ns, id) => {
          const row = t.ctx.storage.sql.exec<{ doc_json: string }>(`SELECT doc_json FROM compat_docs WHERE namespace = ?1 AND id = ?2`, ns, id).toArray()[0];
          return row ? (JSON.parse(row.doc_json) as Record<string, unknown>) : null;
        },
        cas: (ns, id, expected, credential) => vaultCredentialCasSync(t, ns, id, expected, credential, null),
        // Managed Agents vaults only (`cma`): `vault_credential.refresh_failed`, awaited so it is durably queued before returning.
        onRefreshRefused: req.facade === "cma"
          ? async (cred) => {
              await t.emitCmaWebhooks([{ type: "vault_credential.refresh_failed", id: cred.id, extra: { vault_id: cred.vault_id } }]).catch((error) => {
                console.error({
                  message: "Managed Agents vault_credential.refresh_failed webhook emit failed",
                  credentialId: cred.id,
                  error: error instanceof Error ? error.message : String(error),
                });
              });
            }
          : undefined,
      },
      req,
    );
  })().finally(() => t.vaultOAuthInFlight.delete(key));
  t.vaultOAuthInFlight.set(key, task);
  return task;
}

/**
 * An access token for a vault `wag` credential and the connecting agent (credentials/wag-exchange.ts): cached, or a
 * new grant signed and exchanged at the MCP server's authorization server. Only this account's credentials.
 */
export async function vaultWagToken(t: Tenant, req: VaultWagTokenRequest): Promise<VaultWagTokenResult> {
  const profile = requireProfile(t);
  if (req.tenantId !== profile.id) throw new ApiError(403, "forbidden", "vaultWagToken: another account's credential");
  // Loaded on first use: the exchange (discovery, signing, jose) stays out of the TenantDO's cold-isolate bundle.
  const [{ WagTokenBroker }, { workspaceIdFor }] = await Promise.all([import("../credentials/wag-exchange.ts"), import("../compat/anthropic/identity.ts")]);
  t.wagBroker ??= new WagTokenBroker();
  return t.wagBroker.token({ env: t.env, get: (ns, id) => compatGetSync(t, ns, id), workspace: workspaceIdFor(profile.id) }, req);
}

export async function compatGet(t: Tenant, namespace: string, id: string): Promise<Record<string, unknown> | null> {
  if (!readProfileOrNull(t)) return null;
  const row = t.ctx.storage.sql
    .exec<{ doc_json: string }>(
      `SELECT doc_json FROM compat_docs WHERE namespace = ?1 AND id = ?2 LIMIT 1`,
      namespace,
      id,
    )
    .toArray()[0];
  return row ? (JSON.parse(row.doc_json) as Record<string, unknown>) : null;
}

/**
 * Lists by creation order. `after` is an opaque `${createdAt}:${id}` cursor from a previous page; `afterId` is the id
 * of the last document of the previous page (OpenAI's cursor pages), and an unknown one is an empty page.
 */
export async function compatList(t: Tenant, namespace: string, opts?: { parent?: string | null; limit?: number; after?: string; afterId?: string | null; order?: "asc" | "desc" }): Promise<{ docs: Array<Record<string, unknown>>; next: string | null }> {
  requireProfile(t);
  const limit = Math.min(Math.max(Math.floor(opts?.limit ?? 20), 1), 1000);
  const desc = opts?.order === "desc";
  let afterTs = NaN;
  let afterId = "";
  if (opts?.afterId) {
    const row = t.ctx.storage.sql
      .exec<{ created_at: number }>(
        `SELECT created_at FROM compat_docs WHERE namespace = ?1 AND id = ?2`,
        namespace,
        opts.afterId,
      )
      .toArray()[0];
    if (!row) return { docs: [], next: null };
    afterTs = row.created_at;
    afterId = opts.afterId;
  } else {
    const sep = opts?.after ? opts.after.indexOf(":") : -1;
    afterTs = sep > 0 ? Number(opts!.after!.slice(0, sep)) : NaN;
    afterId = sep > 0 ? opts!.after!.slice(sep + 1) : "";
  }
  const hasAfter = Number.isFinite(afterTs);
  const cmp = desc ? "<" : ">";
  const rows = t.ctx.storage.sql
    .exec<{ id: string; doc_json: string; created_at: number }>(
      `SELECT id, doc_json, created_at FROM compat_docs
         WHERE namespace = ?1
           AND (?2 IS NULL OR parent = ?2)
           AND (?3 = 0 OR (created_at, id) ${cmp} (?4, ?5))
         ORDER BY created_at ${desc ? "DESC" : "ASC"}, id ${desc ? "DESC" : "ASC"}
         LIMIT ?6`,
      namespace,
      opts?.parent ?? null,
      hasAfter ? 1 : 0,
      hasAfter ? afterTs : 0,
      afterId,
      limit + 1,
    )
    .toArray();
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    docs: page.map((r) => JSON.parse(r.doc_json) as Record<string, unknown>),
    next: rows.length > limit && last ? `${last.created_at}:${last.id}` : null,
  };
}

export async function compatDelete(t: Tenant, namespace: string, id: string): Promise<boolean> {
  requireProfile(t);
  // A document's timer goes with it.
  t.ctx.storage.sql.exec(`DELETE FROM compat_timers WHERE namespace = ?1 AND id = ?2`, namespace, id);
  return t.ctx.storage.sql.exec(`DELETE FROM compat_docs WHERE namespace = ?1 AND id = ?2`, namespace, id).rowsWritten > 0;
}

/** Several documents of one namespace in one call, in the order of `ids` (null where absent). At most 1000. */
export async function compatGetMany(t: Tenant, namespace: string, ids: string[]): Promise<Array<Record<string, unknown> | null>> {
  if (!readProfileOrNull(t)) return ids.map(() => null);
  if (ids.length > 1000) throw new ApiError(400, "invalid_request", "compatGetMany: at most 1000 ids");
  const sql = t.ctx.storage.sql;
  return ids.map((id) => {
    const row = sql.exec<{ doc_json: string }>(`SELECT doc_json FROM compat_docs WHERE namespace = ?1 AND id = ?2 LIMIT 1`, namespace, id).toArray()[0];
    return row ? (JSON.parse(row.doc_json) as Record<string, unknown>) : null;
  });
}

/** Writes and deletes documents in one transaction (a memory store's index after one camelFS commit). */
export async function compatBatch(t: Tenant, ops: Array<{ namespace: string; id: string; doc?: Record<string, unknown> | null; parent?: string | null }>): Promise<void> {
  requireProfile(t);
  t.ctx.storage.transactionSync(() => {
    for (const op of ops) {
      if (op.doc) compatPutSync(t, op.namespace, op.id, op.doc, op.parent);
      else t.ctx.storage.sql.exec(`DELETE FROM compat_docs WHERE namespace = ?1 AND id = ?2`, op.namespace, op.id);
    }
  });
}

/**
 * Deletes one version of a facade skill in one transaction (`compat/anthropic/skills.ts`, #1447): the skill must keep
 * at least one other version, and when the deleted version was its `latest_version_id`, the newest remaining version
 * becomes latest. Concurrent deletes are serialized here, so they can never leave a skill without a version. The
 * version's files (its camelRun skill) are removed by the caller after this commits.
 *
 * `skill` documents are `{ skill: { id, latest_version_id, updated_at, … }, … }`; `version` documents are
 * `{ version: { id, skill_id, … }, … }` with the skill id as their parent.
 */
export async function compatDeleteSkillVersion(t: Tenant, params: {
    skillNamespace: string;
    versionNamespace: string;
    skillId: string;
    versionId: string;
    now: string;
  }): Promise<
    | { status: "deleted"; version: Record<string, unknown>; skill: Record<string, unknown> }
    | { status: "not_found" }
    | { status: "last_version" }
  > {
  requireProfile(t);
  const sql = t.ctx.storage.sql;
  const read = (namespace: string, id: string) => {
    const row = sql.exec<{ doc_json: string }>(`SELECT doc_json FROM compat_docs WHERE namespace = ?1 AND id = ?2 LIMIT 1`, namespace, id).toArray()[0];
    return row ? (JSON.parse(row.doc_json) as Record<string, unknown>) : null;
  };
  return t.ctx.storage.transactionSync(() => {
    const skillDoc = read(params.skillNamespace, params.skillId);
    const versionDoc = read(params.versionNamespace, params.versionId);
    const skill = skillDoc?.skill as Record<string, unknown> | undefined;
    if (!skillDoc || !skill || !versionDoc || (versionDoc.version as Record<string, unknown> | undefined)?.skill_id !== params.skillId) {
      return { status: "not_found" as const };
    }
    const count = sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM compat_docs WHERE namespace = ?1 AND parent = ?2`, params.versionNamespace, params.skillId)
      .one().n;
    if (count < 2) return { status: "last_version" as const };
    sql.exec(`DELETE FROM compat_docs WHERE namespace = ?1 AND id = ?2`, params.versionNamespace, params.versionId);
    let nextSkill = skillDoc;
    if (skill.latest_version_id === params.versionId) {
      const newest = sql
        .exec<{ id: string }>(
          `SELECT id FROM compat_docs WHERE namespace = ?1 AND parent = ?2 ORDER BY created_at DESC, id DESC LIMIT 1`,
          params.versionNamespace,
          params.skillId,
        )
        .one();
      nextSkill = { ...skillDoc, skill: { ...skill, latest_version_id: newest.id, updated_at: params.now } };
      compatPutSync(t, params.skillNamespace, params.skillId, nextSkill);
    }
    return { status: "deleted" as const, version: versionDoc, skill: nextSkill };
  });
}

/** Deletes every document of `namespace` whose parent is `parent` (a deleted memory store's memories). */
export async function compatDeleteByParent(t: Tenant, namespace: string, parent: string): Promise<number> {
  requireProfile(t);
  return t.ctx.storage.sql.exec(`DELETE FROM compat_docs WHERE namespace = ?1 AND parent = ?2`, namespace, parent).rowsWritten;
}

/**
 * One round trip for a facade request (`compat/anthropic/routes.ts`) instead of one per read: verifies the tenant
 * API key exactly as `authenticateRequest` does (`verifyApiKey`), then, only when its scopes allow `scope`, reads the
 * named documents, the provider list, claims a document (read and delete, for a spare id), and prepares a run with
 * `authorizeAndPrepareRun` once per operation, in order, as the facade's internal `/v2` calls did. The run is
 * prepared only when the document at `run.requireDoc` exists, so a missing session never takes a slot.
 */
export interface CompatAuthorizeParams {
  tokenHash: string;
  scope: string | readonly string[];
  docs?: Array<{ namespace: string; id: string }>;
  providers?: boolean;
  claim?: { namespace: string; id: string };
  run?: {
    requireDoc: number;
    idOrKey: string;
    defaultModel: string;
    operations: Array<"read" | "run" | "input">;
    includeProviderCredentials?: boolean;
    preacquireRunId?: string;
  };
}

export interface CompatAuthorizeResult {
  auth: AuthContext;
  scopeDenied?: true;
  docs: Array<Record<string, unknown> | null>;
  providers?: Array<{ provider: string }>;
  providersFailed?: true;
  claimed?: Record<string, unknown> | null;
  run?: AuthorizeAndPrepareRunResult;
}

export async function compatAuthorize(t: Tenant, params: CompatAuthorizeParams): Promise<CompatAuthorizeResult> {
  const verified = await t.verifyApiKey(params.tokenHash);
  if (!verified) throw new ApiError(401, "unauthorized", "Invalid API key");
  const auth: AuthContext = tenantKeyAuth(verified);
  if (!hasScope(auth, params.scope)) return { auth, scopeDenied: true, docs: [] };
  const docs: Array<Record<string, unknown> | null> = [];
  for (const d of params.docs ?? []) docs.push(await t.compatGet(d.namespace, d.id));
  const out: CompatAuthorizeResult = { auth, docs };
  if (params.providers) {
    try {
      out.providers = (await t.listProviders()).map((p) => ({ provider: p.provider }));
    } catch (error) {
      // A failed lookup is not "no key": the caller refuses rather than route a BYOK tenant onto the platform's key.
      console.error(JSON.stringify({ event: "provider_key_lookup_failed", source: "compat:authorize", error: error instanceof Error ? error.message : String(error) }));
      out.providersFailed = true;
    }
  }
  if (params.claim) {
    const sql = t.ctx.storage.sql;
    const row = sql
      .exec<{ doc_json: string }>(`SELECT doc_json FROM compat_docs WHERE namespace = ?1 AND id = ?2 LIMIT 1`, params.claim.namespace, params.claim.id)
      .toArray()[0];
    if (row) sql.exec(`DELETE FROM compat_docs WHERE namespace = ?1 AND id = ?2`, params.claim.namespace, params.claim.id);
    out.claimed = row ? (JSON.parse(row.doc_json) as Record<string, unknown>) : null;
  }
  const run = params.run;
  if (run && docs[run.requireDoc]) {
    for (let i = 0; i < run.operations.length; i++) {
      const last = i === run.operations.length - 1;
      out.run = await t.authorizeAndPrepareRun({
        credKind: "tenant",
        tokenHash: params.tokenHash,
        idOrKey: run.idOrKey,
        defaultModel: run.defaultModel,
        operation: run.operations[i],
        includeProviderCredentials: last ? (run.includeProviderCredentials ?? false) : false,
        ...(last && run.preacquireRunId ? { preacquireRunId: run.preacquireRunId } : {}),
      });
    }
  }
  return out;
}
