/**
 * Vaults for the compatibility facades (`/anthropic/v1/vaults`, `/openai/v1/vaults`): a vault holds credentials for MCP
 * servers, and a session that names the vault (`vault_ids`) sends each credential to the MCP server it is bound to.
 *
 * camelRun supports one credential type: a static bearer token bound to one MCP server URL. Each facade refuses the
 * others with an explicit 400 (OAuth credentials need a refresh flow camelRun does not run; environment-variable
 * credentials need an egress proxy that substitutes secrets, which camelRun's sandbox does not have).
 *
 * Storage: facade documents in the caller's own TenantDO (`compat_docs`), so a vault id never resolves in another
 * tenant. `<prefix>.vault` holds a vault, `<prefix>.vault_credential` a credential (parent: its vault), and
 * `<prefix>.vault_key` one row per active credential's (vault, MCP server URL), written `ifAbsent`, so two active
 * credentials of a vault can never share a URL. The token is sealed with VAULT_SECRET (AES-GCM) bound to the tenant and
 * the credential id: the ciphertext opens only for that record. Reads never return it; archiving a credential drops it.
 *
 * Use: when a session starts (and again before each turn the facade starts, so a rotated, archived or deleted
 * credential takes effect at the next turn), the session's MCP servers are matched to the active credentials of its
 * vaults by normalized URL, and a match becomes that server's `Authorization: Bearer <token>` header on the session's
 * camelRun agent (as any MCP header set through /v2: stored with the agent, redacted on read, sent only to that
 * server's URL, never into the sandbox). MCP calls refuse redirects, so the header never follows one elsewhere.
 */
import { openSecretBound, sealSecretBound, vaultSecret } from "../crypto.ts";
import { assertSafeWebhookUrl } from "../lib/webhook-url.ts";
import type { getTenantStub } from "../tenant-do.ts";
import type { Env, McpServerSpec } from "../types.ts";

/** The vendors' limit (both document 20). */
export const MAX_CREDENTIALS_PER_VAULT = 20;
/** camelRun's limit of vaults one session names (neither vendor documents one). */
export const MAX_SESSION_VAULTS = 20;
const MAX_TOKEN_CHARS = 8192;

export type TenantStub = ReturnType<typeof getTenantStub>;

/** Vendor-shaped errors: each facade passes its own. */
export interface VaultErrors {
  invalid(message: string, param?: string): Error;
  notFound(kind: "vault" | "credential", id: string): Error;
  conflict(message: string, param?: string): Error;
}

export interface VaultScope {
  env: Env;
  tenantId: string;
  tenant: TenantStub;
  /** The facade's namespace prefix: `cma` (Claude) or `oai` (OpenAI). Vaults of one facade are not seen by the other. */
  prefix: "cma" | "oai";
  errors: VaultErrors;
}

export interface VaultRecord {
  id: string;
  name: string | null;
  metadata: Record<string, string>;
  /** Unix ms. */
  created_at: number;
  updated_at: number;
  archived_at: number | null;
}

export interface CredentialRecord {
  id: string;
  vault_id: string;
  name: string | null;
  metadata: Record<string, string>;
  auth_type: "static_bearer";
  /** As the caller wrote it (after the SSRF check). */
  mcp_server_url: string;
  /** The URL as matched (`mcpUrlKey`). */
  url_key: string;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  /** The sealed token; null once archived. Never rendered. */
  sealed: string | null;
}

const nsVault = (s: VaultScope) => `${s.prefix}.vault`;
const nsCredential = (s: VaultScope) => `${s.prefix}.vault_credential`;
const nsKey = (s: VaultScope) => `${s.prefix}.vault_key`;
const keyId = (vaultId: string, urlKey: string) => `${vaultId} ${urlKey}`;
const aad = (s: VaultScope, credentialId: string) => `vault-credential:${s.tenantId}:${s.prefix}:${credentialId}`;

/**
 * The form two MCP URLs are compared in, as Anthropic documents its matching: scheme and host lowercased, a default
 * port and trailing slashes dropped; path and query compared exactly; a fragment ignored. Null when it does not parse.
 */
export function mcpUrlKey(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  // URL lowercases the scheme and host and drops the scheme's default port.
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}${u.search}`;
}

/** An MCP server URL for a credential: the runtime's SSRF guard (https, no private hosts, no userinfo), then its key. */
export function parseMcpServerUrl(s: VaultScope, raw: unknown, param: string): { url: string; key: string } {
  let url: URL;
  try {
    url = assertSafeWebhookUrl(raw, s.env);
  } catch (err) {
    throw s.errors.invalid(`${param}: ${err instanceof Error ? err.message.replace(/^Webhook URL/, "The URL") : "invalid URL"}`, param);
  }
  const key = mcpUrlKey(url.toString());
  if (!key) throw s.errors.invalid(`${param}: invalid URL`, param);
  return { url: String(raw).trim(), key };
}

/** A bearer token as stored: 1 to 8192 characters, no line breaks or NUL (it becomes a header value). */
export function parseBearerToken(s: VaultScope, raw: unknown, param: string): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_TOKEN_CHARS || /[\r\n\0]/.test(raw)) {
    throw s.errors.invalid(`${param} must be a string of 1 to ${MAX_TOKEN_CHARS} characters without line breaks`, param);
  }
  return raw;
}

// ---- Vaults ----

export async function putVault(s: VaultScope, vault: VaultRecord): Promise<void> {
  await s.tenant.compatPut(nsVault(s), vault.id, { vault });
}

export async function findVault(s: VaultScope, id: string): Promise<VaultRecord | null> {
  const doc = await s.tenant.compatGet(nsVault(s), id);
  return doc ? (doc.vault as VaultRecord) : null;
}

export async function getVault(s: VaultScope, id: string): Promise<VaultRecord> {
  const vault = await findVault(s, id);
  if (!vault) throw s.errors.notFound("vault", id);
  return vault;
}

export async function listVaults(
  s: VaultScope,
  opts: { limit: number; after?: string; afterId?: string | null; order: "asc" | "desc" },
): Promise<{ vaults: VaultRecord[]; next: string | null }> {
  const page = await s.tenant.compatList(nsVault(s), opts);
  return { vaults: page.docs.map((d) => d.vault as VaultRecord), next: page.next };
}

async function allCredentials(s: VaultScope, vaultId: string): Promise<CredentialRecord[]> {
  const out: CredentialRecord[] = [];
  let after: string | undefined;
  for (let i = 0; i < 50; i++) {
    const page = await s.tenant.compatList(nsCredential(s), { parent: vaultId, limit: 100, after, order: "asc" });
    for (const d of page.docs) out.push(d.credential as CredentialRecord);
    if (!page.next) break;
    after = page.next;
  }
  return out;
}

/** Archives the vault and each active credential in it (secrets purged), as Anthropic's archive cascades. */
export async function archiveVault(s: VaultScope, vault: VaultRecord): Promise<VaultRecord> {
  if (vault.archived_at) return vault;
  for (const c of await allCredentials(s, vault.id)) if (!c.archived_at) await archiveCredential(s, c);
  const next = { ...vault, archived_at: Date.now(), updated_at: Date.now() };
  await putVault(s, next);
  return next;
}

/** Deletes the vault and every credential in it. */
export async function deleteVault(s: VaultScope, vault: VaultRecord): Promise<void> {
  for (const c of await allCredentials(s, vault.id)) await deleteCredential(s, c);
  await s.tenant.compatDelete(nsVault(s), vault.id);
}

// ---- Credentials ----

export async function getCredential(s: VaultScope, vaultId: string, id: string): Promise<CredentialRecord> {
  const doc = await s.tenant.compatGet(nsCredential(s), id);
  const cred = doc ? (doc.credential as CredentialRecord) : null;
  if (!cred || cred.vault_id !== vaultId) throw s.errors.notFound("credential", id);
  return cred;
}

export async function listCredentials(
  s: VaultScope,
  vaultId: string,
  opts: { limit: number; after?: string; afterId?: string | null; order: "asc" | "desc" },
): Promise<{ credentials: CredentialRecord[]; next: string | null }> {
  const page = await s.tenant.compatList(nsCredential(s), { ...opts, parent: vaultId });
  return { credentials: page.docs.map((d) => d.credential as CredentialRecord), next: page.next };
}

async function putCredential(s: VaultScope, cred: CredentialRecord): Promise<void> {
  await s.tenant.compatPut(nsCredential(s), cred.id, { credential: cred }, cred.vault_id);
}

/** Creates a static bearer credential: the vault must be active, under 20 active credentials, and its URL free. */
export async function createCredential(
  s: VaultScope,
  vault: VaultRecord,
  input: { id: string; name: string | null; metadata: Record<string, string>; url: { url: string; key: string }; token: string },
): Promise<CredentialRecord> {
  if (vault.archived_at) throw s.errors.invalid(`Vault '${vault.id}' is archived`);
  const active = (await allCredentials(s, vault.id)).filter((c) => !c.archived_at);
  if (active.length >= MAX_CREDENTIALS_PER_VAULT) {
    throw s.errors.invalid(`A vault holds at most ${MAX_CREDENTIALS_PER_VAULT} active credentials`);
  }
  const claimed = await s.tenant.compatPut(nsKey(s), keyId(vault.id, input.url.key), { credential_id: input.id }, vault.id, { ifAbsent: true });
  if (!claimed.written) {
    throw s.errors.conflict(`The vault already has an active credential for ${input.url.url}; archive it to replace it`, "mcp_server_url");
  }
  const now = Date.now();
  const cred: CredentialRecord = {
    id: input.id,
    vault_id: vault.id,
    name: input.name,
    metadata: input.metadata,
    auth_type: "static_bearer",
    mcp_server_url: input.url.url,
    url_key: input.url.key,
    created_at: now,
    updated_at: now,
    archived_at: null,
    sealed: await sealSecretBound(input.token, vaultSecret(s.env), aad(s, input.id)),
  };
  try {
    await putCredential(s, cred);
  } catch (err) {
    await s.tenant.compatDelete(nsKey(s), keyId(vault.id, input.url.key)).catch(() => false);
    throw err;
  }
  return cred;
}

/** Updates a credential's token, name or metadata. An archived credential cannot be updated. */
export async function updateCredential(
  s: VaultScope,
  cred: CredentialRecord,
  patch: { token?: string; name?: string | null; metadata?: Record<string, string> },
): Promise<CredentialRecord> {
  if (cred.archived_at) throw s.errors.invalid(`Credential '${cred.id}' is archived`);
  const next: CredentialRecord = { ...cred, updated_at: Date.now() };
  if (patch.name !== undefined) next.name = patch.name;
  if (patch.metadata !== undefined) next.metadata = patch.metadata;
  if (patch.token !== undefined) next.sealed = await sealSecretBound(patch.token, vaultSecret(s.env), aad(s, cred.id));
  await putCredential(s, next);
  return next;
}

/** Archives a credential: its secret is purged and its URL freed for a replacement; the record stays. */
export async function archiveCredential(s: VaultScope, cred: CredentialRecord): Promise<CredentialRecord> {
  if (cred.archived_at) return cred;
  const now = Date.now();
  const next: CredentialRecord = { ...cred, sealed: null, archived_at: now, updated_at: now };
  await putCredential(s, next);
  await s.tenant.compatDelete(nsKey(s), keyId(cred.vault_id, cred.url_key));
  return next;
}

export async function deleteCredential(s: VaultScope, cred: CredentialRecord): Promise<void> {
  await s.tenant.compatDelete(nsCredential(s), cred.id);
  if (!cred.archived_at) await s.tenant.compatDelete(nsKey(s), keyId(cred.vault_id, cred.url_key));
}

// ---- Sessions ----

/**
 * A session's `vault_ids` at creation: an array of at most `MAX_SESSION_VAULTS` ids of active vaults of this facade
 * and tenant (an unknown id is a 404, an archived vault a 400). Duplicates are dropped; the order is kept.
 */
export async function resolveSessionVaults(s: VaultScope, raw: unknown, param = "vault_ids"): Promise<string[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) throw s.errors.invalid(`${param} must be an array of vault ids`, param);
  const ids = [...new Set(raw as string[])];
  if (ids.length > MAX_SESSION_VAULTS) throw s.errors.invalid(`${param}: at most ${MAX_SESSION_VAULTS} vaults per session`, param);
  for (const id of ids) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw s.errors.notFound("vault", id);
    const vault = await getVault(s, id);
    if (vault.archived_at) throw s.errors.invalid(`Vault '${id}' is archived`, param);
  }
  return ids;
}

/** One MCP server of a session, and the credential it names, if any (OpenAI's `credential_id`). */
export interface SessionMcpServer {
  name: string;
  url: string;
  credentialId?: string | null;
}

/**
 * Which credential each MCP server of a session uses, from the active credentials of the session's vaults:
 * - a server that names a `credentialId` gets that credential, which must be in one of the vaults and bound to the
 *   server's URL (else a 400, `strict` only; when re-resolving, the server gets none);
 * - `first`: otherwise the first vault (in `vault_ids` order) with a credential for the server's URL wins (Anthropic);
 * - `unique`: otherwise a credential is used only when exactly one matches the URL; several are a 400 asking for a
 *   `credential_id` (OpenAI), `strict` only (when re-resolving, the server gets none).
 * A server with no match connects without a vault credential. A vault deleted after the session started is skipped.
 */
export async function bindSessionCredentials(
  s: VaultScope,
  vaultIds: string[],
  servers: SessionMcpServer[],
  opts: { rule: "first" | "unique"; strict: boolean; param?: string },
): Promise<Map<string, CredentialRecord>> {
  const bound = new Map<string, CredentialRecord>();
  if (vaultIds.length === 0 || servers.length === 0) {
    for (const sv of servers) {
      if (sv.credentialId && opts.strict) throw s.errors.invalid(`MCP server '${sv.name}' names credential '${sv.credentialId}', but the session has no vaults`, opts.param);
    }
    return bound;
  }
  const pools: CredentialRecord[][] = [];
  for (const id of vaultIds) {
    const vault = await findVault(s, id);
    pools.push(vault && !vault.archived_at ? (await allCredentials(s, id)).filter((c) => !c.archived_at && c.sealed) : []);
  }
  const all = pools.flat();
  for (const sv of servers) {
    const key = mcpUrlKey(sv.url);
    if (!key) continue;
    if (sv.credentialId) {
      const named = all.find((c) => c.id === sv.credentialId);
      if (named && named.url_key === key) bound.set(sv.name, named);
      else if (opts.strict) {
        throw s.errors.invalid(
          named
            ? `Credential '${sv.credentialId}' is bound to ${named.mcp_server_url}, not to MCP server '${sv.name}' (${sv.url})`
            : `Credential '${sv.credentialId}' is not an active credential of the session's vaults`,
          opts.param,
        );
      }
      continue;
    }
    if (opts.rule === "first") {
      for (const pool of pools) {
        const hit = pool.find((c) => c.url_key === key);
        if (hit) {
          bound.set(sv.name, hit);
          break;
        }
      }
    } else {
      const hits = all.filter((c) => c.url_key === key);
      if (hits.length === 1) bound.set(sv.name, hits[0]!);
      else if (hits.length > 1 && opts.strict) {
        throw s.errors.invalid(`Several credentials of the session's vaults match MCP server '${sv.name}'; set its credential_id`, opts.param);
      }
    }
  }
  return bound;
}

/** The `Authorization` header value of each bound server, opened from the vault. Never log the result. */
export async function bearerHeaders(s: VaultScope, bound: Map<string, CredentialRecord>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [name, cred] of bound) {
    if (!cred.sealed) continue;
    out.set(name, `Bearer ${await openSecretBound(cred.sealed, vaultSecret(s.env), aad(s, cred.id))}`);
  }
  return out;
}

/** What a session records of its binding (no secret): server name → `credential id@updated_at`. */
export function bindingFingerprint(bound: Map<string, CredentialRecord>): Record<string, string> {
  return Object.fromEntries([...bound].map(([name, c]) => [name, `${c.id}@${c.updated_at}`]).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * The MCP servers with vault headers applied: a bound server's `Authorization` is the vault's (any other casing of
 * the header removed); a server that was bound before (`previous`) and is not now loses its `Authorization`. Other
 * headers are kept.
 */
export function applyVaultHeaders(servers: McpServerSpec[], auth: Map<string, string>, previous: Iterable<string> = []): McpServerSpec[] {
  const prev = new Set(previous);
  return servers.map((sv) => {
    const value = auth.get(sv.name);
    if (value === undefined && !prev.has(sv.name)) return sv;
    const headers = Object.fromEntries(Object.entries(sv.headers ?? {}).filter(([k]) => k.toLowerCase() !== "authorization"));
    if (value !== undefined) headers.Authorization = value;
    const { headers: _old, ...rest } = sv;
    return Object.keys(headers).length > 0 ? { ...rest, headers } : rest;
  });
}
