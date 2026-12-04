/**
 * Vaults for the compatibility facades (`/anthropic/v1/vaults`, `/openai/v1/vaults`): a vault holds credentials for MCP
 * servers, and a session that names the vault (`vault_ids`) sends each credential to the MCP server it is bound to.
 *
 * camelRun supports three credential types: two bound to one MCP server URL, a static bearer token (`static_bearer`)
 * and an OAuth access token that camelRun refreshes (`mcp_oauth`, `compat/vault-oauth.ts`); and `environment_variable`,
 * a secret the sandbox sees only as a placeholder in an environment variable, which the egress gateway replaces with
 * the secret on requests to the credential's allowed hosts (`lib/egress-secrets.ts`).
 *
 * Storage: facade documents in the caller's own TenantDO (`compat_docs`), so a vault id never resolves in another
 * tenant. `<prefix>.vault` holds a vault, `<prefix>.vault_credential` a credential (parent: its vault), and
 * `<prefix>.vault_key` one row per active credential's (vault, MCP server URL), written `ifAbsent`, so two active
 * credentials of a vault can never share a URL. Every secret (a token, an access token, a refresh token, a client
 * secret) is sealed with VAULT_SECRET (AES-GCM) bound to the tenant, the credential id and the secret's role: the
 * ciphertext opens only for that record and that field. Reads never return one; archiving a credential drops them.
 * An `mcp_oauth` credential is written compare-and-set on its `updated_at` (`TenantDO.vaultCredentialCas`), so an
 * update and a refresh running at once never overwrite each other's tokens. An `environment_variable` credential
 * claims `env:<secret_name>` in `<prefix>.vault_key`, so its name is unique among a vault's active credentials.
 *
 * Use: when a session starts (and again before each turn the facade starts, so a rotated, refreshed, archived or
 * deleted credential takes effect at the next turn), the session's MCP servers are matched to the active credentials
 * of its vaults by normalized URL, and a match becomes that server's `Authorization: Bearer <token>` header on the
 * session's camelRun agent (as any MCP header set through /v2: stored with the agent, redacted on read, sent only to
 * that server's URL, never into the sandbox). MCP calls refuse redirects, so the header never follows one elsewhere.
 * An `mcp_oauth` token that expires within `REFRESH_MARGIN_MS` is refreshed before the turn, and the server also gets
 * a `vaultOAuth` reference, with which the agent's MCP client asks for a refresh when the server answers 401.
 */
import { openSecretBound, sealSecretBound, vaultSecret } from "../crypto.ts";
import { resolveGitHubTokens } from "./anthropic/github.ts";
import {
  MAX_EGRESS_SECRETS,
  newEgressPlaceholder,
  secretNameProblem,
  type CredentialNetworking,
  type EgressCredentialState,
  type EgressSecretBinding,
  type InjectionLocation,
} from "../lib/egress-secrets.ts";
import { assertSafeWebhookUrl } from "../lib/webhook-url.ts";
import type { getTenantStub } from "../tenant-do.ts";
import type { Env, McpServerSpec } from "../types.ts";
import {
  askVaultOAuthToken,
  clientSecretAad,
  needsRefreshSoon,
  refreshAad,
  type OAuthRefreshConfig,
  type OAuthState,
  type TokenEndpointAuthType,
  type VaultOAuthRef,
} from "./vault-oauth.ts";

/** The vendors' limit (both document 20). */
export const MAX_CREDENTIALS_PER_VAULT = 20;
/** camelRun's limit of vaults one session names (neither vendor documents one). */
export const MAX_SESSION_VAULTS = 20;
const MAX_TOKEN_CHARS = 8192;
/** Both vendors: at most 16 hosts on a credential's `networking.allowed_hosts`. */
export const MAX_CREDENTIAL_HOSTS = 16;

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

export interface CredentialRecord {
  id: string;
  vault_id: string;
  name: string | null;
  metadata: Record<string, string>;
  auth_type: "static_bearer" | "mcp_oauth" | "environment_variable";
  /** As the caller wrote it (after the SSRF check); "" for an `environment_variable` credential. */
  mcp_server_url: string;
  /** The URL as matched (`mcpUrlKey`), or `env:<secret_name>`: the key claimed in `<prefix>.vault_key`. */
  url_key: string;
  /** `environment_variable` only: the sandbox variable, where the secret may go, and where in a request. */
  secret_name?: string;
  networking?: CredentialNetworking;
  injection_location?: InjectionLocation;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  /** The sealed token (an `mcp_oauth` credential's access token); null once archived. Never rendered. */
  sealed: string | null;
  /** `mcp_oauth` only: expiry, refresh configuration and its sealed secrets (`compat/vault-oauth.ts`). */
  oauth?: OAuthState;
}

const nsVault = (s: VaultScope) => `${s.prefix}.vault`;
const nsCredential = (s: VaultScope) => `${s.prefix}.vault_credential`;
const nsKey = (s: VaultScope) => `${s.prefix}.vault_key`;
const keyId = (vaultId: string, urlKey: string) => `${vaultId} ${urlKey}`;
const credentialAad = (tenantId: string, prefix: string, credentialId: string) => `vault-credential:${tenantId}:${prefix}:${credentialId}`;
const aad = (s: VaultScope, credentialId: string) => credentialAad(s.tenantId, s.prefix, credentialId);
export const envKeyOf = (secretName: string) => `env:${secretName}`;
const isEnvCredential = (c: CredentialRecord) => c.auth_type === "environment_variable";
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

/** A bearer token as stored: 1 to 8192 characters, no line breaks or NUL (it becomes a header value). */
export function parseBearerToken(s: VaultScope, raw: unknown, param: string): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_TOKEN_CHARS || /[\r\n\0]/.test(raw)) {
    throw s.errors.invalid(`${param} must be a string of 1 to ${MAX_TOKEN_CHARS} characters without line breaks`, param);
  }
  return raw;
}

/** An `environment_variable` credential's `secret_name` (`lib/egress-secrets.ts` `secretNameProblem`). */
export function parseSecretName(s: VaultScope, raw: unknown, param: string): string {
  const problem = secretNameProblem(raw);
  if (problem) throw s.errors.invalid(`${param} ${problem}`, param);
  return raw as string;
}

const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const CRED_HOST_RE = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})+$`);
const CRED_IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * A credential's `networking`: `{type: "unrestricted"}`, or `{type: "limited", allowed_hosts}` with 1 to 16 distinct
 * entries, each a bare host name or an IPv4 address (lowercased), and with `wildcards` (Claude) `*.example.com` for
 * its subdomains. No scheme, port, path or IPv6.
 */
export function parseCredentialNetworking(s: VaultScope, raw: unknown, param: string, opts: { wildcards: boolean }): CredentialNetworking {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw s.errors.invalid(`${param} is required`, param);
  const r = raw as Record<string, unknown>;
  if (r.type === "unrestricted") return { type: "unrestricted" };
  if (r.type !== "limited") throw s.errors.invalid(`${param}.type must be 'unrestricted' or 'limited'`, `${param}.type`);
  const list = r.allowed_hosts;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_CREDENTIAL_HOSTS) {
    throw s.errors.invalid(`${param}.allowed_hosts must hold 1 to ${MAX_CREDENTIAL_HOSTS} hosts`, `${param}.allowed_hosts`);
  }
  const hosts: string[] = [];
  for (const h of list) {
    const host = typeof h === "string" ? h.trim().toLowerCase() : "";
    const wildcard = host.startsWith("*.");
    const bare = wildcard ? host.slice(2) : host;
    const ok = host.length <= 253 && (
      (!wildcard && CRED_IPV4_RE.test(host)) ||
      ((!wildcard || opts.wildcards) && CRED_HOST_RE.test(bare) && !/^[\d.]+$/.test(bare))
    );
    if (!ok) {
      throw s.errors.invalid(
        `${param}.allowed_hosts: '${String(h).slice(0, 100)}' is not a host (use a bare host name${opts.wildcards ? ", '*.example.com'" : ""} or an IPv4 address; no scheme, port, path or IPv6)`,
        `${param}.allowed_hosts`,
      );
    }
    if (hosts.includes(host)) throw s.errors.invalid(`${param}.allowed_hosts repeats '${host}'`, `${param}.allowed_hosts`);
    hosts.push(host);
  }
  return { type: "limited", allowed_hosts: hosts };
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

/**
 * Before an `mcp_oauth` credential is written: the account's object must run code that refreshes it (deferred
 * updates, 24 h). Older code would store the credential but could never refresh it, so it is refused, retryably.
 */
export async function assertVaultOAuthSupported(s: VaultScope): Promise<void> {
  const tenant = s.tenant as unknown as { vaultOAuthSupport?: () => Promise<{ version: number }> };
  const support = await Promise.resolve()
    .then(() => tenant.vaultOAuthSupport?.())
    .catch(() => null);
  if (support && support.version >= 1) return;
  throw s.errors.unavailable("mcp_oauth credentials cannot be stored yet: the account's object runs code from before vault OAuth refresh (a rollout is in progress); nothing was changed. Retry shortly");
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
    },
): Promise<CredentialRecord> {
  if (vault.archived_at) throw s.errors.invalid(`Vault '${vault.id}' is archived`);
  if ("oauth" in input) await assertVaultOAuthSupported(s);
  const active = (await allCredentials(s, vault.id)).filter((c) => !c.archived_at);
  if (active.length >= MAX_CREDENTIALS_PER_VAULT) {
    throw s.errors.invalid(`A vault holds at most ${MAX_CREDENTIALS_PER_VAULT} active credentials`);
  }
  const key = "env" in input ? envKeyOf(input.env.secretName) : input.url.key;
  const claimed = await s.tenant.compatPut(nsKey(s), keyId(vault.id, key), { credential_id: input.id }, vault.id, { ifAbsent: true });
  if (!claimed.written) {
    throw "env" in input
      ? s.errors.conflict(`The vault already has an active credential with secret_name '${input.env.secretName}'; archive it to replace it`, "secret_name")
      : s.errors.conflict(`The vault already has an active credential for ${input.url.url}; archive it to replace it`, "mcp_server_url");
  }
  const now = Date.now();
  const secret = vaultSecret(s.env);
  const bound = aad(s, input.id);
  const cred: CredentialRecord = {
    id: input.id,
    vault_id: vault.id,
    name: input.name,
    metadata: input.metadata,
    auth_type: "oauth" in input ? "mcp_oauth" : "env" in input ? "environment_variable" : "static_bearer",
    mcp_server_url: "env" in input ? "" : input.url.url,
    url_key: key,
    ...("env" in input ? { secret_name: input.env.secretName, networking: input.env.networking, injection_location: input.env.injection } : {}),
    created_at: now,
    updated_at: now,
    archived_at: null,
    sealed: await sealSecretBound("oauth" in input ? input.oauth.accessToken : input.token, secret, bound),
  };
  if ("oauth" in input) {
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
  try {
    await putCredential(s, cred);
  } catch (err) {
    await s.tenant.compatDelete(nsKey(s), keyId(vault.id, key)).catch(() => false);
    throw err;
  }
  return cred;
}

/** The OAuth fields of `cred` with `patch` applied (secrets sealed). New secrets clear the re-authorization mark. */
async function applyOAuthPatch(s: VaultScope, cred: CredentialRecord, patch: OAuthPatch): Promise<Pick<CredentialRecord, "sealed" | "oauth">> {
  const oauth: OAuthState = { ...cred.oauth! };
  const secret = vaultSecret(s.env);
  const bound = aad(s, cred.id);
  let sealed = cred.sealed;
  if (patch.accessToken !== undefined) sealed = await sealSecretBound(patch.accessToken, secret, bound);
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
  if (cred.auth_type !== "mcp_oauth") {
    const next: CredentialRecord = { ...cred, updated_at: Date.now() };
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.metadata !== undefined) next.metadata = patch.metadata;
    if (patch.networking !== undefined) next.networking = patch.networking;
    if (patch.injection !== undefined) next.injection_location = patch.injection;
    if (patch.token !== undefined) next.sealed = await sealSecretBound(patch.token, vaultSecret(s.env), aad(s, cred.id));
    await putCredential(s, next);
    return next;
  }
  // `mcp_oauth`: compare-and-set against a refresh that may be writing the same record.
  await assertVaultOAuthSupported(s);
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
    vaultCredentialCas(ns: string, id: string, expectedUpdatedAt: number, credential: CredentialRecord, parent: string): Promise<boolean>;
  };
  return tenant.vaultCredentialCas(nsCredential(s), expected.id, expected.updated_at, next, expected.vault_id);
}

/** Archives a credential: its secrets are purged and its URL freed for a replacement; the record stays. */
export async function archiveCredential(s: VaultScope, cred: CredentialRecord): Promise<CredentialRecord> {
  if (cred.archived_at) return cred;
  const now = Math.max(Date.now(), cred.updated_at + 1);
  const next: CredentialRecord = {
    ...cred,
    sealed: null,
    ...(cred.oauth ? { oauth: { ...cred.oauth, sealed_refresh: null, sealed_client_secret: null } } : {}),
    archived_at: now,
    updated_at: now,
  };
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
    pools.push(vault && !vault.archived_at ? (await allCredentials(s, id)).filter((c) => !c.archived_at && c.sealed && !isEnvCredential(c)) : []);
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
  const out = new Map<string, string>();
  for (const [name, cred] of bound) {
    if (!cred.sealed) continue;
    out.set(name, `Bearer ${await openSecretBound(cred.sealed, vaultSecret(s.env), aad(s, cred.id))}`);
  }
  return out;
}

/** The `vaultOAuth` reference of each server bound to an `mcp_oauth` credential (its MCP client refreshes on a 401). */
export function vaultOAuthRefs(s: VaultScope, bound: Map<string, CredentialRecord>): Map<string, VaultOAuthRef> {
  const out = new Map<string, VaultOAuthRef>();
  for (const [name, cred] of bound) if (cred.auth_type === "mcp_oauth" && cred.sealed) out.set(name, { facade: s.prefix, credentialId: cred.id });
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
): McpServerSpec[] {
  const prev = new Set(previous);
  return servers.map((sv) => {
    const value = auth.get(sv.name);
    const ref = oauth.get(sv.name);
    // A server that is not bound now loses a stale `vaultOAuth` reference too.
    if (value === undefined && !prev.has(sv.name) && !sv.vaultOAuth) return sv;
    const headers = Object.fromEntries(Object.entries(sv.headers ?? {}).filter(([k]) => value === undefined && !prev.has(sv.name) ? true : k.toLowerCase() !== "authorization"));
    if (value !== undefined) headers.Authorization = value;
    const { headers: _old, vaultOAuth: _ref, ...rest } = sv;
    return { ...rest, ...(Object.keys(headers).length > 0 ? { headers } : {}), ...(value !== undefined && ref ? { vaultOAuth: ref } : {}) };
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
  for (const id of vaultIds) {
    const vault = await findVault(s, id);
    if (!vault || vault.archived_at) continue;
    for (const c of await allCredentials(s, id)) {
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

/**
 * The agent's `egressSecrets` for `bound`: a credential bound before (in `previous`, same name and credential) keeps
 * its placeholder, so a process that read it keeps working; a new one gets a new placeholder.
 */
export function egressBindingsFor(s: VaultScope, bound: Map<string, CredentialRecord>, previous: readonly EgressSecretBinding[] = []): EgressSecretBinding[] {
  const prev = new Map(previous.filter((b) => b.facade === s.prefix).map((b) => [`${b.name}\n${b.credentialId}`, b.placeholder]));
  return [...bound]
    .map(([name, c]) => ({ name, placeholder: prev.get(`${name}\n${c.id}`) ?? newEgressPlaceholder(), facade: s.prefix, credentialId: c.id }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** What a session records of its environment variable binding (no secret, no placeholder): name → credential id. */
export function envBindingFingerprint(bound: Map<string, CredentialRecord>): Record<string, string> {
  return Object.fromEntries([...bound].map(([name, c]) => [name, c.id]).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * The gateway's view of bound credentials (`lib/egress-secrets.ts` `EgressResolver`), read from the tenant's vaults now:
 * a credential that is gone, archived, not an environment variable or renamed is not usable; `open()` decrypts its
 * secret, bound to the tenant, facade and credential id. Throws when the tenant cannot be read.
 */
export async function resolveEgressCredentials(
  env: Env,
  tenant: TenantStub,
  tenantId: string,
  bindings: readonly EgressSecretBinding[],
): Promise<Map<string, EgressCredentialState>> {
  const out = new Map<string, EgressCredentialState>();
  // `github_repository` session resources' tokens (compat/anthropic/github.ts), not vault credentials.
  await resolveGitHubTokens(env, tenant, tenantId, bindings.filter((b) => b.kind === "github"), out);
  for (const prefix of ["cma", "oai"] as const) {
    const mine = bindings.filter((b) => b.facade === prefix && b.kind !== "github");
    if (mine.length === 0) continue;
    const docs = await tenant.compatGetMany(`${prefix}.vault_credential`, mine.map((b) => b.credentialId));
    mine.forEach((b, i) => {
      const c = (docs[i]?.credential ?? null) as CredentialRecord | null;
      if (!c) return out.set(b.placeholder, { ok: false, reason: "the credential was deleted" });
      if (!isEnvCredential(c) || c.secret_name !== b.name) return out.set(b.placeholder, { ok: false, reason: "the credential is not this environment variable" });
      if (c.archived_at || !c.sealed) return out.set(b.placeholder, { ok: false, reason: "the credential was archived" });
      const sealed = c.sealed;
      out.set(b.placeholder, {
        ok: true,
        networking: c.networking ?? { type: "limited", allowed_hosts: [] },
        injection: c.injection_location ?? { header: true, body: false },
        open: () => openSecretBound(sealed, vaultSecret(env), credentialAad(tenantId, prefix, c.id)),
      });
    });
  }
  return out;
}
