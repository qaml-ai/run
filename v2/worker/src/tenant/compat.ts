import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite } from "../effect/do-sqlite.ts";
import type { TenantState } from "./runtime.ts";
import { hasScope } from "../lib/scopes.ts";
import { refreshVaultCredential, type VaultOAuthTokenRequest, type VaultOAuthTokenResult } from "../compat/vault-oauth.ts";
import { type AuthContext } from "../types.ts";
import { requireProfile, readProfileOrNull } from "./profile.ts";
import type { authorizeAndPrepareRun } from "./agents.ts";
import { BadRequestError, UnauthorizedError, ForbiddenError, PayloadTooLargeError, RateLimitError } from "../effect/errors.ts";

/** One facade document (an agent version, an environment, a session) and how many one namespace may hold. */
const COMPAT_DOC_MAX_BYTES = 512 * 1024;

const COMPAT_DOCS_PER_NAMESPACE = 100_000;

const CompatDocumentRow = Schema.Struct({ doc_json: Schema.String });
const CompatCreatedAtRow = Schema.Struct({ created_at: Schema.Number });
const CompatCountRow = Schema.Struct({ n: Schema.Number });

// ---- 4a. Compatibility-layer documents (the `/anthropic/v1/*` and `/openai/v1/*` facades' objects) ----
//
// Each tenant's documents live in its own TenantDO, so one tenant can never name another's. A facade owns its
// namespaces (`cma.*` for worker/src/compat/anthropic/, `oai.*` for worker/src/compat/openai/). The Anthropic facade
// drops credentials before it writes; the OpenAI facade seals MCP credentials with VAULT_SECRET (AES-GCM) first, and
// both facades' vault credentials are sealed the same way (worker/src/compat/vaults.ts).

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
  const row = runtime.sql
    .exec<{ doc_json: string; parent: string | null }>(`SELECT doc_json, parent FROM compat_docs WHERE namespace = ?1 AND id = ?2`, namespace, id)
    .toArray()[0];
  if (!row) return false;
  const stored = (JSON.parse(row.doc_json) as { credential?: { updated_at?: unknown } }).credential;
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
      get: (ns, id) => {
        const row = runtime.sql.exec<{ doc_json: string }>(`SELECT doc_json FROM compat_docs WHERE namespace = ?1 AND id = ?2`, ns, id).toArray()[0];
        return row ? (JSON.parse(row.doc_json) as Record<string, unknown>) : null;
      },
      cas: (ns, id, expected, credential) => vaultCredentialCasSync(runtime, ns, id, expected, credential, null),
    },
    req,
  ).finally(() => runtime.vaultOAuthInFlight.delete(key));
  runtime.vaultOAuthInFlight.set(key, task);
  return task;
}

export async function compatGet(runtime: TenantState, namespace: string, id: string): Promise<Record<string, unknown> | null> {
  if (!readProfileOrNull(runtime)) return null;
  return runtime.runSync(readCompatDocument(namespace, id));
}

const readCompatDocument = Effect.fn("TenantCompat.readDocument")(function*(namespace: string, id: string) {
  const db = yield* DoSqlite;
  const [row] = yield* db.queryDecoded(CompatDocumentRow, "SELECT doc_json FROM compat_docs WHERE namespace = ?1 AND id = ?2 LIMIT 1", namespace, id);
  return row ? (JSON.parse(row.doc_json) as Record<string, unknown>) : null;
});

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
    const row = runtime.sql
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
    docs: page.map((r) => JSON.parse(r.doc_json) as Record<string, unknown>),
    next: rows.length > limit && last ? `${last.created_at}:${last.id}` : null,
  };
}

export async function compatDelete(runtime: TenantState, namespace: string, id: string): Promise<boolean> {
  requireProfile(runtime);
  // A document's timer goes with it.
  runtime.sql.exec(`DELETE FROM compat_timers WHERE namespace = ?1 AND id = ?2`, namespace, id);
  return runtime.sql.exec(`DELETE FROM compat_docs WHERE namespace = ?1 AND id = ?2`, namespace, id).rowsWritten > 0;
}

/** Several documents of one namespace in one call, in the order of `ids` (null where absent). At most 1000. */
export async function compatGetMany(runtime: TenantState, namespace: string, ids: string[]): Promise<Array<Record<string, unknown> | null>> {
  if (!readProfileOrNull(runtime)) return ids.map(() => null);
  if (ids.length > 1000) throw new BadRequestError({ code: "invalid_request", message: "compatGetMany: at most 1000 ids" });
  return runtime.runSync(Effect.forEach(ids, (id) => readCompatDocument(namespace, id)));
}

/** Writes and deletes documents in one transaction (a memory store's index after one camelFS commit). */
export async function compatBatch(runtime: TenantState, ops: Array<{ namespace: string; id: string; doc?: Record<string, unknown> | null; parent?: string | null }>): Promise<void> {
  requireProfile(runtime);
  runtime.transactionSync(() => {
    for (const op of ops) {
      if (op.doc) compatPutSync(runtime, op.namespace, op.id, op.doc, op.parent);
      else runtime.sql.exec(`DELETE FROM compat_docs WHERE namespace = ?1 AND id = ?2`, op.namespace, op.id);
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
  const read = (namespace: string, id: string) => {
    const row = sql.exec<{ doc_json: string }>(`SELECT doc_json FROM compat_docs WHERE namespace = ?1 AND id = ?2 LIMIT 1`, namespace, id).toArray()[0];
    return row ? (JSON.parse(row.doc_json) as Record<string, unknown>) : null;
  };
  return runtime.transactionSync(() => {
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
    const sql = runtime.sql;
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
