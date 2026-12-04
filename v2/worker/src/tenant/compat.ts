import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite } from "../effect/do-sqlite.ts";
import { COMPAT_TIMER_RETRY_MS, COMPAT_TIMERS_PER_ALARM, compatTimerHandler } from "../lib/compat-timers.ts";
import { scheduleJob, TENANT_COMPAT_TIMERS_JOB, type TenantState } from "./runtime.ts";
import { hasScope } from "../lib/scopes.ts";
import { refreshVaultCredential, type VaultOAuthTokenRequest, type VaultOAuthTokenResult } from "../compat/vault-oauth.ts";
import { type AuthContext } from "../types.ts";
import { requireProfile, readProfileOrNull } from "./accounts.ts";
import { emitCmaWebhooks } from "./cma-webhooks.ts";
import type { authorizeAndPrepareRun } from "./agents.ts";
import { BadRequestError, UnauthorizedError, ForbiddenError, PayloadTooLargeError, RateLimitError } from "../effect/errors.ts";

/** One facade document (an agent version, an environment, a session) and how many one namespace may hold. */
const COMPAT_DOC_MAX_BYTES = 512 * 1024;

const COMPAT_DOCS_PER_NAMESPACE = 100_000;

const CompatDocumentRow = Schema.Struct({ doc_json: Schema.String, parent: Schema.NullOr(Schema.String) });
const CompatCreatedAtRow = Schema.Struct({ created_at: Schema.Number });
const CompatCountRow = Schema.Struct({ n: Schema.Number });

// ---- 4a. Compatibility-layer documents (the `/anthropic/v1/*` and `/openai/v1/*` facades' objects) ----
//
// Each tenant's documents live in its own TenantDO, so one tenant can never name another's. A facade owns its
// namespaces (`cma.*` for worker/src/compat/anthropic/, `oai.*` for worker/src/compat/openai/). The Anthropic facade
// drops credentials before it writes; the OpenAI facade seals MCP credentials with VAULT_SECRET (AES-GCM) first, and
// both facades' vault credentials are sealed the same way (worker/src/compat/vaults.ts).

function readCompatRow(runtime: TenantState, namespace: string, id: string) {
  return runtime.queryOne(CompatDocumentRow,
    "SELECT doc_json, parent FROM compat_docs WHERE namespace = ?1 AND id = ?2 LIMIT 1", namespace, id,
  );
}

function parseCompatDocument(row: { doc_json: string }): Record<string, unknown> {
  return JSON.parse(row.doc_json) as Record<string, unknown>;
}

function readCompatDocument(runtime: TenantState, namespace: string, id: string): Record<string, unknown> | null {
  const row = readCompatRow(runtime, namespace, id);
  return row ? parseCompatDocument(row) : null;
}

function deleteCompatDocument(runtime: TenantState, namespace: string, id: string): boolean {
  return runtime.sql.exec("DELETE FROM compat_docs WHERE namespace = ?1 AND id = ?2", namespace, id).rowsWritten > 0;
}

export async function compatPut(
  runtime: TenantState,
  namespace: string,
  id: string,
  doc: Record<string, unknown>,
  parent?: string | null,
  opts?: { ifAbsent?: boolean; createdAt?: number },
): Promise<{ createdAt: number; updatedAt: number; written: boolean }> {
  requireProfile(runtime);
  return compatPutSync(runtime, namespace, id, doc, parent, opts);
}

export function compatPutSync(
  runtime: TenantState,
  namespace: string,
  id: string,
  doc: Record<string, unknown>,
  parent?: string | null,
  opts?: { ifAbsent?: boolean; createdAt?: number },
): { createdAt: number; updatedAt: number; written: boolean } {
  return runtime.runSync(writeCompatDocument(namespace, id, doc, parent, opts));
}

const writeCompatDocument = Effect.fn("TenantCompat.writeDocument")(function*(
  namespace: string, id: string, doc: Record<string, unknown>, parent?: string | null,
  opts?: { ifAbsent?: boolean; createdAt?: number },
) {
  const json = JSON.stringify(doc);
  if (json.length > COMPAT_DOC_MAX_BYTES) {
    return yield* new PayloadTooLargeError({ code: "compat_doc_too_large", message: `Compatibility object exceeds ${COMPAT_DOC_MAX_BYTES} bytes` });
  }
  const db = yield* DoSqlite;
  const [existing] = yield* db.queryDecoded(CompatCreatedAtRow, "SELECT created_at FROM compat_docs WHERE namespace = ?1 AND id = ?2", namespace, id);
  if (existing && opts?.ifAbsent) return { createdAt: existing.created_at, updatedAt: existing.created_at, written: false };
  if (!existing) {
    const [count] = yield* db.queryDecoded(CompatCountRow, "SELECT COUNT(*) AS n FROM compat_docs WHERE namespace = ?1", namespace);
    if (count!.n >= COMPAT_DOCS_PER_NAMESPACE) {
      return yield* new RateLimitError({ code: "compat_doc_limit", message: `This account has reached ${COMPAT_DOCS_PER_NAMESPACE} ${namespace} objects` });
    }
  }
  const now = yield* Clock.currentTimeMillis;
  // `createdAt` sets the list order of a new document (an imported object keeps its source's); an update keeps it.
  const createdAt = existing?.created_at ?? opts?.createdAt ?? now;
  yield* db.exec(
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
});

/**
 * Replaces a vault credential document only when the stored credential still has `expectedUpdatedAt` (`compat/vaults.ts`
 * and the OAuth refresh write through this, so neither overwrites the other's tokens). False when it changed or is gone.
 */
export async function vaultCredentialCas(runtime: TenantState, namespace: string, id: string, expectedUpdatedAt: number, credential: Record<string, unknown>, parent: string): Promise<boolean> {
  requireProfile(runtime);
  return vaultCredentialCasSync(runtime, namespace, id, expectedUpdatedAt, credential, parent);
}

function vaultCredentialCasSync(runtime: TenantState, namespace: string, id: string, expectedUpdatedAt: number, credential: Record<string, unknown>, parent: string | null): boolean {
  if (!/^(cma|oai)\.vault_credential$/.test(namespace)) throw new BadRequestError({ code: "invalid_request", message: "vaultCredentialCas: not a vault credential namespace" });
  const row = readCompatRow(runtime, namespace, id);
  if (!row) return false;
  const stored = parseCompatDocument(row).credential as { updated_at?: unknown } | undefined;
  if (!stored || stored.updated_at !== expectedUpdatedAt) return false;
  compatPutSync(runtime, namespace, id, { credential }, parent ?? row.parent);
  return true;
}

/** Vault OAuth refresh in this code (`compat/vault-oauth.ts`); code from before it has no such method. */
export async function vaultOAuthSupport(runtime: TenantState): Promise<{ version: number }> {
  return { version: 1 };
}

/**
 * A vault `mcp_oauth` credential's access token, refreshed first when `req` calls for it. Concurrent requests for one
 * credential share one refresh, so a rotating refresh token is spent once.
 */
export async function vaultOAuthToken(runtime: TenantState, req: VaultOAuthTokenRequest): Promise<VaultOAuthTokenResult> {
  const profile = requireProfile(runtime);
  if (req.tenantId !== profile.id) throw new ForbiddenError({ code: "forbidden", message: "vaultOAuthToken: another account's credential" });
  const key = `${req.facade}:${req.credentialId}`;
  const running = runtime.vaultOAuthInFlight.get(key);
  if (running) return running;
  const task = refreshVaultCredential(
    {
      env: runtime.env,
      get: (ns, id) => readCompatDocument(runtime, ns, id),
      cas: (ns, id, expected, credential) => vaultCredentialCasSync(runtime, ns, id, expected, credential, null),
      // Managed Agents vaults only (`cma`): `vault_credential.refresh_failed`.
      onRefreshRefused: req.facade === "cma"
        ? (cred) => runtime.ctx.waitUntil(emitCmaWebhooks(runtime, [
          { type: "vault_credential.refresh_failed", id: cred.id, extra: { vault_id: cred.vault_id } },
        ]).catch(() => 0))
        : undefined,
    },
    req,
  ).finally(() => runtime.vaultOAuthInFlight.delete(key));
  runtime.vaultOAuthInFlight.set(key, task);
  return task;
}

export async function compatGet(runtime: TenantState, namespace: string, id: string): Promise<Record<string, unknown> | null> {
  if (!readProfileOrNull(runtime)) return null;
  return readCompatDocument(runtime, namespace, id);
}

/**
 * Lists by creation order. `after` is an opaque `${createdAt}:${id}` cursor from a previous page; `afterId` is the id
 * of the last document of the previous page (OpenAI's cursor pages), and an unknown one is an empty page.
 */
export async function compatList(
  runtime: TenantState,
  namespace: string,
  opts?: { parent?: string | null; limit?: number; after?: string; afterId?: string | null; order?: "asc" | "desc" },
): Promise<{ docs: Array<Record<string, unknown>>; next: string | null }> {
  requireProfile(runtime);
  const limit = Math.min(Math.max(Math.floor(opts?.limit ?? 20), 1), 1000);
  const desc = opts?.order === "desc";
  let afterTs = NaN;
  let afterId = "";
  if (opts?.afterId) {
    const row = runtime.queryOne(CompatCreatedAtRow,
      "SELECT created_at FROM compat_docs WHERE namespace = ?1 AND id = ?2", namespace, opts.afterId,
    );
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
  const rows = runtime.sql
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
    docs: page.map(parseCompatDocument),
    next: rows.length > limit && last ? `${last.created_at}:${last.id}` : null,
  };
}

export async function compatDelete(runtime: TenantState, namespace: string, id: string): Promise<boolean> {
  requireProfile(runtime);
  // A document's timer goes with it.
  runtime.sql.exec(`DELETE FROM compat_timers WHERE namespace = ?1 AND id = ?2`, namespace, id);
  return deleteCompatDocument(runtime, namespace, id);
}

/** Several documents of one namespace in one call, in the order of `ids` (null where absent). At most 1000. */
export async function compatGetMany(runtime: TenantState, namespace: string, ids: string[]): Promise<Array<Record<string, unknown> | null>> {
  if (!readProfileOrNull(runtime)) return ids.map(() => null);
  if (ids.length > 1000) throw new BadRequestError({ code: "invalid_request", message: "compatGetMany: at most 1000 ids" });
  return Array.from(ids, (id) => readCompatDocument(runtime, namespace, id));
}

/** Writes and deletes documents in one transaction (a memory store's index after one camelFS commit). */
export async function compatBatch(runtime: TenantState, ops: Array<{ namespace: string; id: string; doc?: Record<string, unknown> | null; parent?: string | null }>): Promise<void> {
  requireProfile(runtime);
  runtime.transactionSync(() => {
    for (const op of ops) {
      if (op.doc) compatPutSync(runtime, op.namespace, op.id, op.doc, op.parent);
      else deleteCompatDocument(runtime, op.namespace, op.id);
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
export async function compatDeleteSkillVersion(runtime: TenantState, params: {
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
  requireProfile(runtime);
  const sql = runtime.sql;
  return runtime.transactionSync(() => {
    const skillDoc = readCompatDocument(runtime, params.skillNamespace, params.skillId);
    const versionDoc = readCompatDocument(runtime, params.versionNamespace, params.versionId);
    const skill = skillDoc?.skill as Record<string, unknown> | undefined;
    if (!skillDoc || !skill || !versionDoc || (versionDoc.version as Record<string, unknown> | undefined)?.skill_id !== params.skillId) {
      return { status: "not_found" as const };
    }
    const count = sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM compat_docs WHERE namespace = ?1 AND parent = ?2`, params.versionNamespace, params.skillId)
      .one().n;
    if (count < 2) return { status: "last_version" as const };
    deleteCompatDocument(runtime, params.versionNamespace, params.versionId);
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
      compatPutSync(runtime, params.skillNamespace, params.skillId, nextSkill);
    }
    return { status: "deleted" as const, version: versionDoc, skill: nextSkill };
  });
}

/** Deletes every document of `namespace` whose parent is `parent` (a deleted memory store's memories). */
export async function compatDeleteByParent(runtime: TenantState, namespace: string, parent: string): Promise<number> {
  requireProfile(runtime);
  return runtime.sql.exec(`DELETE FROM compat_docs WHERE namespace = ?1 AND parent = ?2`, namespace, parent).rowsWritten;
}

/**
 * One round trip for a facade request (`compat/anthropic/routes.ts`) instead of one per read: verifies the tenant
 * API key exactly as `authenticateRequest` does (`verifyApiKey`), then, only when its scopes allow `scope`, reads the
 * named documents, the provider list, claims a document (read and delete, for a spare id), and prepares a run with
 * `authorizeAndPrepareRun` once per operation, in order, as the facade's internal `/v2` calls did. The run is
 * prepared only when the document at `run.requireDoc` exists, so a missing session never takes a slot.
 */
export async function compatAuthorize(runtime: TenantState, params: {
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
}): Promise<{
  auth: AuthContext;
  scopeDenied?: true;
  docs: Array<Record<string, unknown> | null>;
  providers?: Array<{ provider: string }>;
  providersFailed?: true;
  claimed?: Record<string, unknown> | null;
  run?: Awaited<ReturnType<typeof authorizeAndPrepareRun>>;
}> {
  const verified = await runtime.rpc.verifyApiKey(params.tokenHash);
  if (!verified) throw new UnauthorizedError({ code: "unauthorized", message: "Invalid API key" });
  const auth: AuthContext = { kind: "tenant", tenantId: verified.tenantId, keyId: verified.keyId, scopes: verified.scopes };
  if (!hasScope(auth, params.scope)) return { auth, scopeDenied: true, docs: [] };
  const docs: Array<Record<string, unknown> | null> = [];
  for (const d of params.docs ?? []) docs.push(await runtime.rpc.compatGet(d.namespace, d.id));
  const out: Awaited<ReturnType<typeof compatAuthorize>> = { auth, docs };
  if (params.providers) {
    try {
      out.providers = (await runtime.rpc.listProviders()).map((p) => ({ provider: p.provider }));
    } catch (error) {
      // A failed lookup is not "no key": the caller refuses rather than route a BYOK tenant onto the platform's key.
      console.error(JSON.stringify({ event: "provider_key_lookup_failed", source: "compat:authorize", error: error instanceof Error ? error.message : String(error) }));
      out.providersFailed = true;
    }
  }
  if (params.claim) {
    const { namespace, id } = params.claim;
    const row = readCompatRow(runtime, namespace, id);
    if (row) deleteCompatDocument(runtime, namespace, id);
    out.claimed = row ? parseCompatDocument(row) : null;
  }
  const run = params.run;
  if (run && docs[run.requireDoc]) {
    for (let i = 0; i < run.operations.length; i++) {
      const last = i === run.operations.length - 1;
      out.run = await runtime.rpc.authorizeAndPrepareRun({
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

// ---- Facade timers (`lib/compat-timers.ts`): the OpenAI Agents facade's new-session automations ----

/**
 * What this object's facade timers do (its own code's handlers): version 2 fires `existing_session` automations and
 * keeps an occurrence's `due_at` across retries (#1445). A caller on newer code than a deferred object checks this
 * before moving work onto a timer; an object on older code has no such method.
 */
export async function compatTimerFeatures(runtime: TenantState): Promise<{ version: number }> {
  return { version: 2 };
}

/** Sets (or, with null, removes) a facade timer, and arms the alarm for it. A change clears a pending retry. */
export async function compatTimerSet(runtime: TenantState, namespace: string, id: string, dueAt: number | null): Promise<void> {
  requireProfile(runtime);
  const sql = runtime.sql;
  if (dueAt === null) {
    sql.exec(`DELETE FROM compat_timers WHERE namespace = ?1 AND id = ?2`, namespace, id);
    return;
  }
  if (!Number.isFinite(dueAt)) throw new BadRequestError({ code: "invalid_request", message: "A timer's due time must be a number" });
  sql.exec(
    `INSERT INTO compat_timers (namespace, id, due_at, retry_at) VALUES (?1, ?2, ?3, NULL)
     ON CONFLICT(namespace, id) DO UPDATE SET due_at = excluded.due_at, retry_at = NULL`,
    namespace,
    id,
    Math.floor(dueAt),
  );
  await scheduleJob(runtime, TENANT_COMPAT_TIMERS_JOB, nextCompatTimerAt(runtime) ?? runtime.now());
}

const TimerDue = Schema.Struct({ due_at: Schema.Number });

/** When a facade timer is due next, or null (for tests and ops). */
export async function compatTimerGet(runtime: TenantState, namespace: string, id: string): Promise<number | null> {
  if (!readProfileOrNull(runtime)) return null;
  const row = runtime.queryOne(TimerDue,
    "SELECT due_at FROM compat_timers WHERE namespace = ?1 AND id = ?2", namespace, id,
  );
  return row?.due_at ?? null;
}

/** When the facade timers' job is due next (at least 250 ms out), or null when no timer waits. */
function nextCompatTimerAt(runtime: TenantState): number | null {
  const next = runtime.sql.exec<{ due: number | null }>(`SELECT MIN(COALESCE(retry_at, due_at)) AS due FROM compat_timers`).one().due;
  return next === null ? null : Math.max(next, runtime.now() + 250);
}

/**
 * #1445: an OpenAI `existing_session` automation armed by code from before 2026-12-02 fires as a camelRun schedule on
 * its session's agent, which skips the session's spend limit. Each active one gets a facade timer due now; its handler
 * (`fireOpenAIAutomation`) removes that schedule and re-arms the automation on the timer. Runs when the object loads
 * its schema; the namespace is the OpenAI facade's (`oai.automation`).
 */
export function adoptLegacyAutomationSchedules(runtime: TenantState): void {
  const sql = runtime.sql;
  const adopted = sql.exec(
    `INSERT OR IGNORE INTO compat_timers (namespace, id, due_at)
     SELECT namespace, id, ?1 FROM compat_docs
      WHERE namespace = 'oai.automation'
        AND json_extract(doc_json, '$.automation.target.type') = 'existing_session'
        AND json_extract(doc_json, '$.automation.status') = 'active'
        AND json_extract(doc_json, '$.camel.scheduleId') IS NOT NULL`,
    runtime.now(),
  ).rowsWritten;
  if (adopted > 0) runtime.ctx.waitUntil(scheduleJob(runtime, TENANT_COMPAT_TIMERS_JOB, runtime.now()).catch(() => {}));
}

/**
 * Fires the facade timers that are due, oldest first, each through the handler its facade registered. A timer
 * moves to the time its handler returns only if nothing changed it meanwhile (an update, pause or delete during the
 * fire wins), so a fire never undoes a change made while it ran. A handler that throws is retried at `retry_at` with
 * the same `due_at`: the occurrence keeps its time (and its durable task id), however often its start is retried.
 * Returns when the job is due next, or null.
 */
export async function fireCompatTimers(runtime: TenantState): Promise<number | null> {
  const profile = readProfileOrNull(runtime);
  if (!profile) return null;
  const sql = runtime.sql;
  const due = sql
    .exec<{ namespace: string; id: string; due_at: number }>(
      `SELECT namespace, id, due_at FROM compat_timers WHERE COALESCE(retry_at, due_at) <= ?1
        ORDER BY COALESCE(retry_at, due_at) LIMIT ?2`,
      runtime.now(),
      COMPAT_TIMERS_PER_ALARM,
    )
    .toArray();
  const exec = { waitUntil: (p: Promise<unknown>) => runtime.ctx.waitUntil(p), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
  for (const row of due) {
    const handler = compatTimerHandler(row.namespace);
    let next: number | null = null;
    let failed = false;
    if (!handler) {
      console.error(JSON.stringify({ event: "compat_timer_no_handler", namespace: row.namespace, id: row.id }));
      failed = true;
    } else {
      try {
        next = await handler(runtime.env, exec, profile.id, row.id, row.due_at);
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
        runtime.now() + COMPAT_TIMER_RETRY_MS,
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
  return nextCompatTimerAt(runtime);
}
