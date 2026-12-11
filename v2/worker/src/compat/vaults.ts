/**
 * Vaults for the compatibility facades (`/anthropic/v1/vaults`, `/openai/v1/vaults`): a vault holds credentials for MCP
 * servers, and a session that names the vault (`vault_ids`) sends each credential to the MCP server it is bound to.
 *
 * camelRun supports four credential types: three bound to one MCP server URL, a static bearer token (`static_bearer`),
 * an OAuth access token that camelRun refreshes (`mcp_oauth`, `compat/vault-oauth.ts`) and a workload authorization
 * grant (`wag`, `credentials/wag.ts`: no stored secret; camelRun signs a grant per connection); and `environment_variable`,
 * a secret the sandbox sees only as a placeholder in an environment variable, which the egress gateway replaces with
 * the secret on requests to the credential's allowed hosts (`lib/egress-secrets.ts`).
 *
 * Storage: facade documents in the caller's own TenantDO (`compat_docs`), so a vault id never resolves in another
 * tenant. `<prefix>.vault` holds a vault, `<prefix>.vault_credential` a credential (parent: its vault), and
 * `<prefix>.vault_key` one row per active credential's (vault, MCP server URL), written `ifAbsent`, so two active
 * credentials of a vault can never share a URL. Every secret (a token, an access token, a refresh token, a client
 * secret) is sealed with VAULT_SECRET (AES-GCM) bound to the tenant, the credential id and the secret's role: the
 * ciphertext opens only for that record and that field. Reads never return one; archiving a credential drops them.
 * An `mcp_oauth` credential is written compare-and-set on its `updated_at` and its sealed fields
 * (`TenantDO.vaultCredentialCas`), so an update and a refresh running at once never overwrite each other's tokens, and
 * an update never writes back a value the vault re-seal sweep replaced meanwhile. An `environment_variable` credential
 * claims `env:<secret_name>` in `<prefix>.vault_key`, so its name is unique among a vault's active credentials.
 *
 * Use: when a session starts (and again before each turn the facade starts, so a rotated, refreshed, archived or
 * deleted credential takes effect at the next turn), the session's MCP servers are matched to the active credentials
 * of its vaults by normalized URL, and a match becomes that server's `Authorization: Bearer <token>` header on the
 * session's camelRun agent (as any MCP header set through /v2: stored with the agent, redacted on read, sent only to
 * that server's URL, never into the sandbox). MCP calls refuse redirects, so the header never follows one elsewhere.
 * An `mcp_oauth` token that expires within `REFRESH_MARGIN_MS` is refreshed before the turn, and the server also gets
 * a `vaultOAuth` reference, with which the agent's MCP client asks for a refresh when the server answers 401.
 *
 * The facades are adapters over the shared credentials core (`credentials/`), which native `/v2/credentials` use as
 * well: sealing and opening values (`credentials/store.ts`, the same AAD as always, so every stored record opens),
 * placeholder bindings (`credentials/bindings.ts`) and the gateway's resolver (`credentials/resolver.ts`). What stays
 * here is the vendors' model: vaults, `vault_key` claims, MCP bearer and OAuth bindings, and the session rules
 * (`first` for Claude, `unique` for OpenAI).
 */
import { sealSecretBound, vaultKeys } from "../crypto.ts";
import { MAX_EGRESS_SECRETS, type CredentialNetworking, type InjectionLocation } from "../lib/egress-secrets.ts";
import { credentialAad, isEnvCredential, isWagCredential, openCredentialValue, parseBearerToken, sealCredentialValue, type CredentialRecord } from "../credentials/store.ts";
import { issuerFor, wagIssuerConfig, WagNotConfiguredError, type WagState } from "../credentials/wag.ts";
import { logEvent } from "../lib/reliable.ts";

// The shared credentials core (credentials/): re-exported for the facades' existing importers.
export { MAX_CREDENTIAL_HOSTS, parseBearerToken, parseCredentialNetworking, parseSecretName, type CredentialRecord } from "../credentials/store.ts";
export { egressBindingsFor, envBindingFingerprint } from "../credentials/bindings.ts";
export { resolveEgressCredentials } from "../credentials/resolver.ts";
import { assertSafeWebhookUrl } from "../lib/webhook-url.ts";
import type { getTenantStub } from "../tenant-do.ts";
import { ApiError, type Env, type McpServerSpec } from "../types.ts";
import {
  askVaultOAuthToken,
  clientSecretAad,
  credentialSealedFields,
  needsRefreshSoon,
  refreshAad,
  type OAuthRefreshConfig,
  type OAuthState,
  type TokenEndpointAuthType,
  type VaultOAuthRef,
} from "./vault-oauth.ts";
import type { VaultWagRef } from "../credentials/wag-exchange.ts";

/** The vendors' limit (both document 20). */
export const MAX_CREDENTIALS_PER_VAULT = 20;
/** camelRun's limit of vaults one session names (neither vendor documents one). */
export const MAX_SESSION_VAULTS = 20;

export type TenantStub = ReturnType<typeof getTenantStub>;

/** Vendor-shaped errors: each facade passes its own. */
export interface VaultErrors {
  invalid(message: string, param?: string): Error;
  notFound(kind: "vault" | "credential", id: string): Error;
  conflict(message: string, param?: string): Error;
  /** A retryable refusal (503): the account's object runs older code (deferred updates). */
  unavailable(message: string): Error;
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

const nsVault = (s: VaultScope) => `${s.prefix}.vault`;
const nsCredential = (s: VaultScope) => `${s.prefix}.vault_credential`;
const nsKey = (s: VaultScope) => `${s.prefix}.vault_key`;
const keyId = (vaultId: string, urlKey: string) => `${vaultId} ${urlKey}`;
const aad = (s: VaultScope, credentialId: string) => credentialAad(s.tenantId, s.prefix, credentialId);
export const envKeyOf = (secretName: string) => `env:${secretName}`;
const CAS_ATTEMPTS = 5;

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

type BatchOp = { namespace: string; id: string; doc?: Record<string, unknown> | null; parent?: string | null };

async function getManyDocs(tenant: TenantStub, namespace: string, ids: string[]): Promise<Array<Record<string, unknown> | null>> {
  if (ids.length === 0) return [];
  return typeof tenant.compatGetMany === "function"
    ? tenant.compatGetMany(namespace, ids)
    : Promise.all(ids.map((id) => tenant.compatGet(namespace, id)));
}

async function runBatch(tenant: TenantStub, ops: BatchOp[]): Promise<void> {
  if (ops.length === 0) return;
  if (typeof tenant.compatBatch === "function") {
    for (let i = 0; i < ops.length; i += 500) await tenant.compatBatch(ops.slice(i, i + 500));
    return;
  }
  for (let i = 0; i < ops.length; i += 20) {
    await Promise.all(
      ops.slice(i, i + 20).map((op) => (op.doc ? tenant.compatPut(op.namespace, op.id, op.doc, op.parent) : tenant.compatDelete(op.namespace, op.id))),
    );
  }
}

function archivedCredentialRecord(cred: CredentialRecord, now: number): CredentialRecord {
  return {
    ...cred,
    sealed: null,
    ...(cred.oauth ? { oauth: { ...cred.oauth, sealed_refresh: null, sealed_client_secret: null } } : {}),
    // Anthropic's archived `wag` credential has no scope, aud_tenant or issuer.
    ...(cred.wag ? { wag: { scope: null, aud_tenant: null, issuer: null } } : {}),
    archived_at: now,
    updated_at: now,
  };
}

async function loadActiveVaultCredentials(s: VaultScope, vaultIds: string[]): Promise<CredentialRecord[][]> {
  if (vaultIds.length === 0) return [];
  const vaultDocs = await getManyDocs(s.tenant, nsVault(s), vaultIds);
  const activeByVault = new Map<string, CredentialRecord[]>();
  const activeIds: string[] = [];
  for (let i = 0; i < vaultIds.length; i++) {
    const id = vaultIds[i]!;
    const v = (vaultDocs[i] as { vault?: VaultRecord } | null)?.vault;
    if (v && !v.archived_at && !activeByVault.has(id)) {
      activeByVault.set(id, []);
      activeIds.push(id);
    }
  }
  if (activeIds.length > 0) {
    const lists = await Promise.all(activeIds.map((id) => allCredentials(s, id)));
    for (let i = 0; i < activeIds.length; i++) activeByVault.set(activeIds[i]!, lists[i]!);
  }
  return vaultIds.map((id) => activeByVault.get(id) ?? []);
}

/** Archives the vault and each active credential in it (secrets purged), as Anthropic's archive cascades. */
export async function archiveVault(s: VaultScope, vault: VaultRecord): Promise<VaultRecord> {
  if (vault.archived_at) return vault;
  const creds = await allCredentials(s, vault.id);
  const ops: BatchOp[] = [];
  for (const c of creds) {
    if (c.archived_at) continue;
    const now = Math.max(Date.now(), c.updated_at + 1);
    ops.push(
      { namespace: nsCredential(s), id: c.id, doc: { credential: archivedCredentialRecord(c, now) }, parent: c.vault_id },
      { namespace: nsKey(s), id: keyId(c.vault_id, c.url_key) },
    );
  }
  const next = { ...vault, archived_at: Date.now(), updated_at: Date.now() };
  ops.push({ namespace: nsVault(s), id: vault.id, doc: { vault: next } });
  await runBatch(s.tenant, ops);
  return next;
}

/** Deletes the vault and every credential in it. */
export async function deleteVault(s: VaultScope, vault: VaultRecord): Promise<void> {
  const creds = await allCredentials(s, vault.id);
  const ops: BatchOp[] = [];
  for (const c of creds) {
    ops.push({ namespace: nsCredential(s), id: c.id });
    if (!c.archived_at) ops.push({ namespace: nsKey(s), id: keyId(c.vault_id, c.url_key) });
  }
  ops.push({ namespace: nsVault(s), id: vault.id });
  await runBatch(s.tenant, ops);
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

/** An `mcp_oauth` credential's secrets and settings as given on create. */
export interface OAuthCreateInput {
  accessToken: string;
  /** Unix ms, or null when unknown. */
  expiresAt: number | null;
  refresh: null | { config: OAuthRefreshConfig; refreshToken: string; clientSecret: string | null };
}

/** What an update changes of an `mcp_oauth` credential. `undefined` keeps a field; `expiresAt: null` clears the expiry. */
export interface OAuthPatch {
  accessToken?: string;
  expiresAt?: number | null;
  refreshToken?: string;
  /** null: send no scope. */
  scope?: string | null;
  clientSecret?: string;
}

const MAX_CLIENT_ID_CHARS = 1024;
const MAX_SCOPE_CHARS = 4096;

function optionalString(s: VaultScope, raw: unknown, param: string, max: number): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string" || raw.length > max || /[\r\n\0]/.test(raw)) throw s.errors.invalid(`${param} must be a string of at most ${max} characters without line breaks`, param);
  return raw;
}

/** An RFC 3339 time (Unix ms). `future`: it must be later than now (Anthropic). */
export function parseExpiresAt(s: VaultScope, raw: unknown, param: string, future: boolean): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const ms = typeof raw === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(raw) ? Date.parse(raw) : NaN;
  if (!Number.isFinite(ms)) throw s.errors.invalid(`${param} must be an RFC 3339 timestamp`, param);
  if (future && ms <= Date.now()) throw s.errors.invalid(`${param} must be in the future`, param);
  return ms;
}

/** `token_endpoint`: the runtime's SSRF guard (https, public host, no credentials), as for MCP server URLs. */
export function parseTokenEndpoint(s: VaultScope, raw: unknown, param: string): string {
  try {
    return assertSafeWebhookUrl(raw, s.env).toString();
  } catch (err) {
    throw s.errors.invalid(`${param}: ${err instanceof Error ? err.message.replace(/^Webhook URLs?/, "The token endpoint") : "invalid URL"}`, param);
  }
}

/**
 * `auth` of an `mcp_oauth` create (both vendors' shapes): `access_token`, optional `expires_at` and an optional
 * `refresh` block (`client_id`, `refresh_token`, `token_endpoint`, `token_endpoint_auth`, `scope`, `resource`).
 */
export function parseOAuthCreate(s: VaultScope, auth: Record<string, unknown>, opts: { futureExpiry: boolean }): OAuthCreateInput {
  const accessToken = parseBearerToken(s, auth.access_token, "auth.access_token");
  const expiresAt = parseExpiresAt(s, auth.expires_at, "auth.expires_at", opts.futureExpiry) ?? null;
  const r = auth.refresh;
  if (r === undefined || r === null) return { accessToken, expiresAt, refresh: null };
  if (typeof r !== "object" || Array.isArray(r)) throw s.errors.invalid("auth.refresh must be an object", "auth.refresh");
  const refresh = r as Record<string, unknown>;
  const clientId = refresh.client_id;
  if (typeof clientId !== "string" || !clientId || clientId.length > MAX_CLIENT_ID_CHARS || /[\r\n\0]/.test(clientId)) {
    throw s.errors.invalid(`auth.refresh.client_id must be a string of 1 to ${MAX_CLIENT_ID_CHARS} characters`, "auth.refresh.client_id");
  }
  const refreshToken = parseBearerToken(s, refresh.refresh_token, "auth.refresh.refresh_token");
  const tokenEndpoint = parseTokenEndpoint(s, refresh.token_endpoint, "auth.refresh.token_endpoint");
  const tea = refresh.token_endpoint_auth as Record<string, unknown> | undefined;
  if (!tea || typeof tea !== "object" || Array.isArray(tea)) throw s.errors.invalid("auth.refresh.token_endpoint_auth is required", "auth.refresh.token_endpoint_auth");
  let type: TokenEndpointAuthType;
  let clientSecret: string | null = null;
  if (tea.type === "none") type = "none";
  else if (tea.type === "client_secret_basic" || tea.type === "client_secret_post") {
    type = tea.type;
    clientSecret = parseBearerToken(s, tea.client_secret, "auth.refresh.token_endpoint_auth.client_secret");
  } else {
    throw s.errors.invalid("auth.refresh.token_endpoint_auth.type must be none, client_secret_basic or client_secret_post", "auth.refresh.token_endpoint_auth.type");
  }
  const scope = optionalString(s, refresh.scope, "auth.refresh.scope", MAX_SCOPE_CHARS) || null;
  const resourceRaw = optionalString(s, refresh.resource, "auth.refresh.resource", 2048) || null;
  if (resourceRaw !== null) {
    let u: URL | null = null;
    try {
      u = new URL(resourceRaw);
    } catch {}
    // RFC 8707: an absolute URI without a fragment.
    if (!u || u.hash) throw s.errors.invalid("auth.refresh.resource must be an absolute URI without a fragment", "auth.refresh.resource");
  }
  return {
    accessToken,
    expiresAt,
    refresh: { config: { client_id: clientId, token_endpoint: tokenEndpoint, token_endpoint_auth: type, scope, resource: resourceRaw }, refreshToken, clientSecret },
  };
}

/** The vendors' rendering of an `mcp_oauth` refresh block (no secret). */
export function renderRefresh(c: CredentialRecord): Record<string, unknown> | null {
  const r = c.oauth?.refresh;
  if (!r) return null;
  return { client_id: r.client_id, resource: r.resource, scope: r.scope, token_endpoint: r.token_endpoint, token_endpoint_auth: { type: r.token_endpoint_auth } };
}

/** Creates a credential: the vault must be active, under 20 active credentials, and its URL free. */
export async function createCredential(
  s: VaultScope,
  vault: VaultRecord,
  input: { id: string; name: string | null; metadata: Record<string, string>; url: { url: string; key: string }; token: string } |
    { id: string; name: string | null; metadata: Record<string, string>; url: { url: string; key: string }; oauth: OAuthCreateInput } |
    {
      id: string;
      name: string | null;
      metadata: Record<string, string>;
      token: string;
      /** `environment_variable`: keyed by `secret_name` (unique per vault), no URL. */
      env: { secretName: string; networking: CredentialNetworking; injection: InjectionLocation };
    } |
    /** `wag`: bound to its URL like a bearer; no secret. The issuer is the tenant's (`credentials/wag.ts`). */
    { id: string; name: string | null; metadata: Record<string, string>; url: { url: string; key: string }; wag: Omit<WagState, "issuer"> },
): Promise<CredentialRecord> {
  if (vault.archived_at) throw s.errors.invalid(`Vault '${vault.id}' is archived`);
  const active = (await allCredentials(s, vault.id)).filter((c) => !c.archived_at);
  if (active.length >= MAX_CREDENTIALS_PER_VAULT) {
    throw s.errors.invalid(`A vault holds at most ${MAX_CREDENTIALS_PER_VAULT} active credentials`);
  }
  const key = "env" in input ? envKeyOf(input.env.secretName) : input.url.key;
  // A `wag` credential on a deployment without (or with broken) issuer settings is refused before anything is written.
  if ("wag" in input) checkWagConfig(s);
  const claimed = await s.tenant.compatPut(nsKey(s), keyId(vault.id, key), { credential_id: input.id }, vault.id, { ifAbsent: true });
  if (!claimed.written) {
    throw "env" in input
      ? s.errors.conflict(`The vault already has an active credential with secret_name '${input.env.secretName}'; archive it to replace it`, "secret_name")
      : s.errors.conflict(`The vault already has an active credential for ${input.url.url}; archive it to replace it`, "mcp_server_url");
  }
  // From here on the URL is claimed: any failure releases the claim, so a retry is not refused as a duplicate.
  try {
    // The tenant's issuer is named (minted once) only now that this request holds the URL: every `wag` credential
    // written has one, whatever another request archived or created meanwhile.
    const wag: WagState | null = "wag" in input ? { ...input.wag, issuer: await wagIssuer(s) } : null;
    const now = Date.now();
    const cred: CredentialRecord = {
      id: input.id,
      vault_id: vault.id,
      name: input.name,
      metadata: input.metadata,
      auth_type: "oauth" in input ? "mcp_oauth" : "env" in input ? "environment_variable" : "wag" in input ? "wag" : "static_bearer",
      mcp_server_url: "env" in input ? "" : input.url.url,
      url_key: key,
      ...("env" in input ? { secret_name: input.env.secretName, networking: input.env.networking, injection_location: input.env.injection } : {}),
      created_at: now,
      updated_at: now,
      archived_at: null,
      // A `wag` credential seals nothing, so it never needs VAULT_SECRET.
      sealed: "wag" in input ? null : await sealCredentialValue(s.env, s.tenantId, s.prefix, input.id, "oauth" in input ? input.oauth.accessToken : input.token),
      ...(wag ? { wag } : {}),
    };
    if ("oauth" in input) {
      const secret = vaultKeys(s.env);
      const bound = aad(s, input.id);
      const r = input.oauth.refresh;
      cred.oauth = {
        expires_at: input.oauth.expiresAt,
        refresh: r ? r.config : null,
        sealed_refresh: r ? await sealSecretBound(r.refreshToken, secret, refreshAad(bound)) : null,
        sealed_client_secret: r?.clientSecret ? await sealSecretBound(r.clientSecret, secret, clientSecretAad(bound)) : null,
        reauth_required_at: null,
        last_refresh: null,
      };
    }
    await putCredential(s, cred);
    return cred;
  } catch (err) {
    await s.tenant.compatDelete(nsKey(s), keyId(vault.id, key)).catch(() => false);
    throw err;
  }
}

/** A `WagNotConfiguredError` as the facade's error: unset is the caller's 400; malformed is the operator's 503. */
function wagConfigError(s: VaultScope, err: WagNotConfiguredError): Error {
  if (err.reason === "unset") return s.errors.invalid(err.message, "auth.type");
  // The reason is logged (a static message), never a setting's value.
  logEvent("wag_issuer_misconfigured", { detail: err.message }, { level: "error" });
  return new ApiError(503, "wag_unavailable", "wag credentials are misconfigured on this deployment (WAG_ISSUER_BASE_URL or WAG_ISSUER_MODE); an operator must fix them");
}

/** Read-only: whether this deployment can name `wag` issuers (no write to the tenant's object). */
function checkWagConfig(s: VaultScope): void {
  try {
    wagIssuerConfig(s.env);
  } catch (err) {
    throw err instanceof WagNotConfiguredError ? wagConfigError(s, err) : err;
  }
}

/** The issuer a new `wag` credential names: the tenant's, minted once (credentials/wag.ts). */
async function wagIssuer(s: VaultScope): Promise<string> {
  try {
    return await issuerFor(s.env, s.tenant);
  } catch (err) {
    if (!(err instanceof WagNotConfiguredError)) throw err;
    throw wagConfigError(s, err);
  }
}

/** The OAuth fields of `cred` with `patch` applied (secrets sealed). New secrets clear the re-authorization mark. */
async function applyOAuthPatch(s: VaultScope, cred: CredentialRecord, patch: OAuthPatch): Promise<Pick<CredentialRecord, "sealed" | "oauth">> {
  const oauth: OAuthState = { ...cred.oauth! };
  const secret = vaultKeys(s.env);
  const bound = aad(s, cred.id);
  let sealed = cred.sealed;
  if (patch.accessToken !== undefined) sealed = await sealCredentialValue(s.env, s.tenantId, s.prefix, cred.id, patch.accessToken);
  if (patch.expiresAt !== undefined) oauth.expires_at = patch.expiresAt;
  if (patch.refreshToken !== undefined || patch.scope !== undefined || patch.clientSecret !== undefined) {
    if (!oauth.refresh) throw s.errors.invalid(`Credential '${cred.id}' has no refresh configuration (create a credential with auth.refresh to refresh)`, "auth.refresh");
  }
  if (patch.refreshToken !== undefined) oauth.sealed_refresh = await sealSecretBound(patch.refreshToken, secret, refreshAad(bound));
  if (patch.scope !== undefined) oauth.refresh = { ...oauth.refresh!, scope: patch.scope };
  if (patch.clientSecret !== undefined) {
    if (oauth.refresh!.token_endpoint_auth === "none") {
      throw s.errors.invalid(`Credential '${cred.id}' authenticates to its token endpoint with 'none'; a client secret cannot be set`, "auth.refresh.token_endpoint_auth");
    }
    oauth.sealed_client_secret = await sealSecretBound(patch.clientSecret, secret, clientSecretAad(bound));
  }
  if (patch.accessToken !== undefined || patch.refreshToken !== undefined || patch.clientSecret !== undefined) oauth.reauth_required_at = null;
  return { sealed, oauth };
}

/**
 * Updates a credential's token (or OAuth secrets and settings, or an environment variable's secret, `networking` and
 * `injection_location`), name or metadata. An archived credential cannot be updated. The egress gateway reads an
 * environment variable credential on each request, so a change reaches a running session's next request.
 */
export async function updateCredential(
  s: VaultScope,
  cred: CredentialRecord,
  patch: {
    token?: string;
    oauth?: OAuthPatch;
    name?: string | null;
    metadata?: Record<string, string>;
    networking?: CredentialNetworking;
    injection?: InjectionLocation;
  },
): Promise<CredentialRecord> {
  if (cred.archived_at) throw s.errors.invalid(`Credential '${cred.id}' is archived`);
  if (cred.auth_type === "wag" && (patch.token !== undefined || patch.oauth || patch.networking || patch.injection)) {
    throw s.errors.invalid(`Credential '${cred.id}' is a wag credential: its auth cannot be changed (archive it and create a new one)`, "auth");
  }
  if (cred.auth_type !== "mcp_oauth") {
    const next: CredentialRecord = { ...cred, updated_at: Date.now() };
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.metadata !== undefined) next.metadata = patch.metadata;
    if (patch.networking !== undefined) next.networking = patch.networking;
    if (patch.injection !== undefined) next.injection_location = patch.injection;
    if (patch.token !== undefined) next.sealed = await sealCredentialValue(s.env, s.tenantId, s.prefix, cred.id, patch.token);
    await putCredential(s, next);
    return next;
  }
  // `mcp_oauth`: compare-and-set against a refresh that may be writing the same record.
  let current = cred;
  for (let i = 0; i < CAS_ATTEMPTS; i++) {
    const next: CredentialRecord = { ...current, ...(patch.oauth ? await applyOAuthPatch(s, current, patch.oauth) : {}), updated_at: Math.max(Date.now(), current.updated_at + 1) };
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.metadata !== undefined) next.metadata = patch.metadata;
    if (await casCredential(s, current, next)) return next;
    current = await getCredential(s, cred.vault_id, cred.id);
    if (current.archived_at) throw s.errors.invalid(`Credential '${cred.id}' is archived`);
  }
  throw s.errors.conflict(`Credential '${cred.id}' changed while it was being updated; retry`);
}

async function casCredential(s: VaultScope, expected: CredentialRecord, next: CredentialRecord): Promise<boolean> {
  const tenant = s.tenant as unknown as {
    vaultCredentialCas(ns: string, id: string, expectedUpdatedAt: number, credential: CredentialRecord, parent: string, expectedSealed?: Array<string | null>): Promise<boolean>;
  };
  return tenant.vaultCredentialCas(nsCredential(s), expected.id, expected.updated_at, next, expected.vault_id, credentialSealedFields(expected));
}

/** Archives a credential: its secrets are purged and its URL freed for a replacement; the record stays. */
export async function archiveCredential(s: VaultScope, cred: CredentialRecord): Promise<CredentialRecord> {
  if (cred.archived_at) return cred;
  const now = Math.max(Date.now(), cred.updated_at + 1);
  const next = archivedCredentialRecord(cred, now);
  await runBatch(s.tenant, [
    { namespace: nsCredential(s), id: cred.id, doc: { credential: next }, parent: cred.vault_id },
    { namespace: nsKey(s), id: keyId(cred.vault_id, cred.url_key) },
  ]);
  return next;
}

export async function deleteCredential(s: VaultScope, cred: CredentialRecord): Promise<void> {
  if (cred.archived_at) {
    await s.tenant.compatDelete(nsCredential(s), cred.id);
    return;
  }
  await runBatch(s.tenant, [
    { namespace: nsCredential(s), id: cred.id },
    { namespace: nsKey(s), id: keyId(cred.vault_id, cred.url_key) },
  ]);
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
  const validIds = ids.filter((id) => /^[A-Za-z0-9_-]{1,128}$/.test(id));
  const docs = await getManyDocs(s.tenant, nsVault(s), validIds);
  const byId = new Map<string, VaultRecord | null>();
  for (let i = 0; i < validIds.length; i++) byId.set(validIds[i]!, (docs[i] as { vault?: VaultRecord } | null)?.vault ?? null);
  for (const id of ids) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw s.errors.notFound("vault", id);
    const vault = byId.get(id);
    if (!vault) throw s.errors.notFound("vault", id);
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
  // A `wag` credential has nothing sealed: it wins its URL, and its token is obtained at connect time
  // (credentials/wag-exchange.ts).
  const pools = (await loadActiveVaultCredentials(s, vaultIds)).map((creds) =>
    creds.filter((c) => !c.archived_at && (c.sealed || isWagCredential(c)) && !isEnvCredential(c)),
  );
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
  await refreshExpiring(s, bound);
  return bound;
}

/**
 * Refreshes each bound `mcp_oauth` credential whose access token expires within the margin (`compat/vault-oauth.ts`),
 * through the account's object (one refresh per credential at a time), and binds the refreshed record. A refresh that
 * fails leaves the binding as it was and is logged: the MCP call that then gets a 401 fails with the refresh's named
 * error (`mcp_oauth_reauth_required` or `mcp_oauth_refresh_failed`), so a failure is never silent.
 */
async function refreshExpiring(s: VaultScope, bound: Map<string, CredentialRecord>): Promise<void> {
  const done = new Map<string, CredentialRecord>();
  for (const [name, cred] of bound) {
    if (cred.auth_type !== "mcp_oauth" || !needsRefreshSoon(cred.oauth)) continue;
    const already = done.get(cred.id);
    if (already) {
      bound.set(name, already);
      continue;
    }
    const res = await askVaultOAuthToken(s.tenant as unknown as Parameters<typeof askVaultOAuthToken>[0], {
      facade: s.prefix,
      credentialId: cred.id,
      tenantId: s.tenantId,
      reason: "expiring",
    });
    if (!res.ok) {
      console.warn(JSON.stringify({ event: "vault_oauth_pre_turn_refresh_failed", facade: s.prefix, credentialId: cred.id, code: res.code }));
      continue;
    }
    const doc = await s.tenant.compatGet(nsCredential(s), cred.id);
    const fresh = doc ? (doc.credential as CredentialRecord) : null;
    if (fresh && !fresh.archived_at && fresh.sealed) {
      bound.set(name, fresh);
      done.set(cred.id, fresh);
    }
  }
}

/** The `Authorization` header value of each bound server, opened from the vault. Never log the result. */
export async function bearerHeaders(s: VaultScope, bound: Map<string, CredentialRecord>): Promise<Map<string, string>> {
  const entries = [...bound].filter((entry): entry is [string, CredentialRecord & { sealed: string }] => Boolean(entry[1].sealed));
  const tokens = await Promise.all(entries.map(([, cred]) => openCredentialValue(s.env, s.tenantId, s.prefix, cred.id, cred.sealed)));
  const out = new Map<string, string>();
  for (let i = 0; i < entries.length; i++) out.set(entries[i]![0], `Bearer ${tokens[i]!}`);
  return out;
}

/** The `vaultOAuth` reference of each server bound to an `mcp_oauth` credential (its MCP client refreshes on a 401). */
export function vaultOAuthRefs(s: VaultScope, bound: Map<string, CredentialRecord>): Map<string, VaultOAuthRef> {
  const out = new Map<string, VaultOAuthRef>();
  for (const [name, cred] of bound) if (cred.auth_type === "mcp_oauth" && cred.sealed) out.set(name, { facade: s.prefix, credentialId: cred.id });
  return out;
}

/** The `vaultWag` reference of each server bound to a `wag` credential (its MCP client asks for a token at connect). */
export function vaultWagRefs(s: VaultScope, bound: Map<string, CredentialRecord>): Map<string, VaultWagRef> {
  const out = new Map<string, VaultWagRef>();
  if (s.prefix !== "cma") return out;
  for (const [name, cred] of bound) if (isWagCredential(cred) && !cred.archived_at) out.set(name, { facade: "cma", credentialId: cred.id });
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
export function applyVaultHeaders(
  servers: McpServerSpec[],
  auth: Map<string, string>,
  previous: Iterable<string> = [],
  oauth: Map<string, VaultOAuthRef> = new Map(),
  wag: Map<string, VaultWagRef> = new Map(),
): McpServerSpec[] {
  const prev = new Set(previous);
  return servers.map((sv) => {
    const value = auth.get(sv.name);
    const ref = oauth.get(sv.name);
    const wagRef = value === undefined ? wag.get(sv.name) : undefined;
    // Bound now (a bearer, or a `wag` credential whose token comes at connect): the vault owns `Authorization`.
    const bound = value !== undefined || wagRef !== undefined;
    // A server that is not bound now loses a stale `vaultOAuth` or `vaultWag` reference too.
    if (!bound && !prev.has(sv.name) && !sv.vaultOAuth && !sv.vaultWag) return sv;
    const headers = Object.fromEntries(Object.entries(sv.headers ?? {}).filter(([k]) => !bound && !prev.has(sv.name) ? true : k.toLowerCase() !== "authorization"));
    if (value !== undefined) headers.Authorization = value;
    const { headers: _old, vaultOAuth: _ref, vaultWag: _wag, ...rest } = sv;
    return {
      ...rest,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(value !== undefined && ref ? { vaultOAuth: ref } : {}),
      ...(wagRef ? { vaultWag: wagRef } : {}),
    };
  });
}

// ---- Environment variable credentials ----

/**
 * The `environment_variable` credentials a session's sandbox gets, by `secret_name`, from the active credentials of
 * its vaults: `first` (Claude): the first vault in `vault_ids` order with a credential of that name wins; `unique`
 * (OpenAI): each name must be unique among the attached credentials (two are a 400, `strict` only; when re-resolving,
 * that name gets none). A vault deleted or archived after the session started is skipped.
 */
export async function bindSessionEnvCredentials(
  s: VaultScope,
  vaultIds: string[],
  opts: { rule: "first" | "unique"; strict: boolean; param?: string },
): Promise<Map<string, CredentialRecord>> {
  const bound = new Map<string, CredentialRecord>();
  const dup = new Set<string>();
  for (const creds of await loadActiveVaultCredentials(s, vaultIds)) {
    for (const c of creds) {
      if (!isEnvCredential(c) || c.archived_at || !c.sealed || !c.secret_name) continue;
      if (!bound.has(c.secret_name)) bound.set(c.secret_name, c);
      else if (opts.rule === "unique" && bound.get(c.secret_name)!.id !== c.id) dup.add(c.secret_name);
    }
  }
  for (const name of dup) {
    if (opts.strict) {
      throw s.errors.invalid(`Several environment_variable credentials of the session's vaults have secret_name '${name}'; each attached secret_name must be unique`, opts.param);
    }
    bound.delete(name);
  }
  if (bound.size > MAX_EGRESS_SECRETS) {
    throw s.errors.invalid(`A session's vaults hold at most ${MAX_EGRESS_SECRETS} environment_variable credentials (these hold ${bound.size})`, opts.param);
  }
  return bound;
}

