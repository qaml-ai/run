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
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpServerResponse } from "effect/http";
import { openSecretBound, sealSecretBound, vaultSecret } from "../crypto.ts";
import { isDomainError, unwrapDomainError } from "../effect/errors.ts";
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
import type { getTenantStub } from "../tenant-rpc.ts";
import { ApiError, extractApiError, type Env, type McpServerSpec } from "../types.ts";
import { compatCall } from "./io.ts";
import { isCompatId, isObject, type Json } from "./schema.ts";
import {
  askVaultOAuthToken,
  clientSecretAad,
  credentialAad,
  credentialNamespace,
  isBearerToken,
  MAX_TOKEN_CHARS,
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
/** Both vendors: at most 16 hosts on a credential's `networking.allowed_hosts`. */
export const MAX_CREDENTIAL_HOSTS = 16;
const isVaultIds = Schema.is(Schema.Array(Schema.String));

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
  /** The facade's webhook events for what a vault route did (Managed Agents only), raised after the response. */
  events?: (events: VaultEvent[]) => void;
}

/** A vault or credential lifecycle event (`vault.created`, `vault_credential.archived`, ...): Managed Agents webhooks. */
export interface VaultEvent {
  type: string;
  id: string;
  extra?: Record<string, string>;
}

export const credentialEvent = (type: string, cred: CredentialRecord): VaultEvent =>
  ({ type, id: cred.id, extra: { vault_id: cred.vault_id } });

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
const nsCredential = (s: VaultScope) => credentialNamespace(s.prefix);
const nsKey = (s: VaultScope) => `${s.prefix}.vault_key`;
const keyId = (vaultId: string, urlKey: string) => `${vaultId} ${urlKey}`;
const aad = (s: VaultScope, credentialId: string) => credentialAad(s.tenantId, s.prefix, credentialId);
export const envKeyOf = (secretName: string) => `env:${secretName}`;
const isEnvCredential = (c: CredentialRecord) => c.auth_type === "environment_variable";
const CAS_ATTEMPTS = 5;

/** Recover structured RPC errors for the Anthropic facade and direct callers. */
export function vaultFailureCause(error: unknown): unknown {
  if (isDomainError(error)) return unwrapDomainError(error);
  if (error instanceof Error && (error.name === "OpenAICompatError" || error.name === "CompatError")) return error;
  const fields = extractApiError(error);
  return fields && !(error instanceof ApiError) ? new ApiError(fields.status, fields.code, fields.message, fields) : error;
}

export function runVault<A>(effect: Effect.Effect<A, unknown>): Promise<A> {
  return Effect.runPromise(Effect.mapError(effect, vaultFailureCause));
}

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
  if (!isBearerToken(raw)) {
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
  if (!isObject(raw)) throw s.errors.invalid(`${param} is required`, param);
  if (raw.type === "unrestricted") return { type: "unrestricted" };
  if (raw.type !== "limited") throw s.errors.invalid(`${param}.type must be 'unrestricted' or 'limited'`, `${param}.type`);
  const list = raw.allowed_hosts;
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

const putVaultEffect = Effect.fn("Vault.put")(function*(s: VaultScope, vault: VaultRecord) {
  yield* compatCall(() => s.tenant.compatPut(nsVault(s), vault.id, { vault }));
});

const findVaultEffect = Effect.fn("Vault.find")(function*(s: VaultScope, id: string) {
  const doc = yield* compatCall(() => s.tenant.compatGet(nsVault(s), id));
  return doc ? (doc.vault as VaultRecord) : null;
});

export function getVault(s: VaultScope, id: string): Promise<VaultRecord> {
  return runVault(readVault(s, id));
}

export const readVault = Effect.fn("Vault.get")(function*(s: VaultScope, id: string) {
  const vault = yield* findVaultEffect(s, id);
  if (!vault) return yield* Effect.fail(s.errors.notFound("vault", id));
  return vault;
});

type ListOptions = { limit: number; after?: string; afterId?: string | null; order: "asc" | "desc" };
export const allCredentials = Effect.fn("Vault.allCredentials")(function*(s: VaultScope, vaultId: string) {
  const out: CredentialRecord[] = [];
  let after: string | undefined;
  for (let i = 0; i < 50; i++) {
    const page = yield* compatCall(() => s.tenant.compatList(nsCredential(s), { parent: vaultId, limit: 100, after, order: "asc" }));
    for (const d of page.docs) out.push(d.credential as CredentialRecord);
    if (!page.next) break;
    after = page.next;
  }
  return out;
});

const liveCredentials = Effect.fn("Vault.liveCredentials")(function*(s: VaultScope, id: string) {
  const vault = yield* findVaultEffect(s, id);
  if (!vault || vault.archived_at) return [];
  return (yield* allCredentials(s, id)).filter((c) => !c.archived_at && c.sealed);
});

/** Archives the vault and each active credential in it (secrets purged), as Anthropic's archive cascades. */
export const archiveVault = Effect.fn("Vault.archive")(function*(s: VaultScope, vault: VaultRecord) {
  if (vault.archived_at) return vault;
  for (const c of yield* allCredentials(s, vault.id)) if (!c.archived_at) yield* archiveCredential(s, c);
  const next = { ...vault, archived_at: yield* Clock.currentTimeMillis, updated_at: yield* Clock.currentTimeMillis };
  yield* putVaultEffect(s, next);
  return next;
});

/** Deletes the vault and every credential in it. */
const deleteVaultEffect = Effect.fn("Vault.delete")(function*(s: VaultScope, vault: VaultRecord) {
  for (const c of yield* allCredentials(s, vault.id)) yield* deleteCredentialEffect(s, c);
  yield* compatCall(() => s.tenant.compatDelete(nsVault(s), vault.id));
});

// ---- Credentials ----

export const getCredential = Effect.fn("Vault.getCredential")(function*(s: VaultScope, vaultId: string, id: string) {
  const doc = yield* compatCall(() => s.tenant.compatGet(nsCredential(s), id));
  const cred = doc ? (doc.credential as CredentialRecord) : null;
  if (!cred || cred.vault_id !== vaultId) return yield* Effect.fail(s.errors.notFound("credential", id));
  return cred;
});

const putCredential = Effect.fn("Vault.putCredential")(function*(s: VaultScope, cred: CredentialRecord) {
  yield* compatCall(() => s.tenant.compatPut(nsCredential(s), cred.id, { credential: cred }, cred.vault_id));
});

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
  const refresh = auth.refresh;
  if (refresh == null) return { accessToken, expiresAt, refresh: null };
  if (!isObject(refresh)) throw s.errors.invalid("auth.refresh must be an object", "auth.refresh");
  const clientId = refresh.client_id;
  if (typeof clientId !== "string" || !clientId || clientId.length > MAX_CLIENT_ID_CHARS || /[\r\n\0]/.test(clientId)) {
    throw s.errors.invalid(`auth.refresh.client_id must be a string of 1 to ${MAX_CLIENT_ID_CHARS} characters`, "auth.refresh.client_id");
  }
  const refreshToken = parseBearerToken(s, refresh.refresh_token, "auth.refresh.refresh_token");
  const tokenEndpoint = parseTokenEndpoint(s, refresh.token_endpoint, "auth.refresh.token_endpoint");
  const tea = refresh.token_endpoint_auth;
  if (!isObject(tea)) throw s.errors.invalid("auth.refresh.token_endpoint_auth is required", "auth.refresh.token_endpoint_auth");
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
const assertVaultOAuthSupportedEffect = Effect.fn("Vault.assertOAuthSupported")(function*(s: VaultScope) {
  const support = yield* compatCall(() => s.tenant.vaultOAuthSupport?.()).pipe(Effect.orElseSucceed(() => null));
  if (support && support.version >= 1) return;
  return yield* Effect.fail(s.errors.unavailable("mcp_oauth credentials cannot be stored yet: the account's object runs code from before vault OAuth refresh (a rollout is in progress); nothing was changed. Retry shortly"));
});

type CredentialCreate =
  | { id: string; name: string | null; metadata: Record<string, string>; url: { url: string; key: string }; token: string }
  | { id: string; name: string | null; metadata: Record<string, string>; url: { url: string; key: string }; oauth: OAuthCreateInput }
  | {
    id: string;
    name: string | null;
    metadata: Record<string, string>;
    token: string;
    /** `environment_variable`: keyed by `secret_name` (unique per vault), no URL. */
    env: { secretName: string; networking: CredentialNetworking; injection: InjectionLocation };
  };

/** Creates a credential: the vault must be active, under 20 active credentials, and its URL free. */
const createCredentialEffect = Effect.fn("Vault.createCredential")(function*(s: VaultScope, vault: VaultRecord, input: CredentialCreate) {
  if (vault.archived_at) return yield* Effect.fail(s.errors.invalid(`Vault '${vault.id}' is archived`));
  if ("oauth" in input) yield* assertVaultOAuthSupportedEffect(s);
  const active = (yield* allCredentials(s, vault.id)).filter((c) => !c.archived_at);
  if (active.length >= MAX_CREDENTIALS_PER_VAULT) {
    return yield* Effect.fail(s.errors.invalid(`A vault holds at most ${MAX_CREDENTIALS_PER_VAULT} active credentials`));
  }
  const key = "env" in input ? envKeyOf(input.env.secretName) : input.url.key;
  const claimed = yield* compatCall(() => s.tenant.compatPut(nsKey(s), keyId(vault.id, key), { credential_id: input.id }, vault.id, { ifAbsent: true }));
  if (!claimed.written) {
    return yield* Effect.fail("env" in input
      ? s.errors.conflict(`The vault already has an active credential with secret_name '${input.env.secretName}'; archive it to replace it`, "secret_name")
      : s.errors.conflict(`The vault already has an active credential for ${input.url.url}; archive it to replace it`, "mcp_server_url"));
  }
  const now = yield* Clock.currentTimeMillis;
  const secret = yield* Effect.try({ try: () => vaultSecret(s.env), catch: (error) => error });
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
    sealed: yield* compatCall(() => sealSecretBound("oauth" in input ? input.oauth.accessToken : input.token, secret, bound)),
  };
  if ("oauth" in input) {
    const r = input.oauth.refresh;
    cred.oauth = {
      expires_at: input.oauth.expiresAt,
      refresh: r ? r.config : null,
      sealed_refresh: r ? yield* compatCall(() => sealSecretBound(r.refreshToken, secret, refreshAad(bound))) : null,
      sealed_client_secret: r?.clientSecret ? yield* compatCall(() => sealSecretBound(r.clientSecret!, secret, clientSecretAad(bound))) : null,
      reauth_required_at: null,
      last_refresh: null,
    };
  }
  yield* putCredential(s, cred).pipe(Effect.tapError(() =>
    compatCall(() => s.tenant.compatDelete(nsKey(s), keyId(vault.id, key))).pipe(Effect.ignore),
  ));
  return cred;
});

/** The OAuth fields of `cred` with `patch` applied (secrets sealed). New secrets clear the re-authorization mark. */
const applyOAuthPatch = Effect.fn("Vault.applyOAuthPatch")(function*(s: VaultScope, cred: CredentialRecord, patch: OAuthPatch) {
  const oauth: OAuthState = { ...cred.oauth! };
  const secret = yield* Effect.try({ try: () => vaultSecret(s.env), catch: (error) => error });
  const bound = aad(s, cred.id);
  let sealed = cred.sealed;
  if (patch.accessToken !== undefined) sealed = yield* compatCall(() => sealSecretBound(patch.accessToken!, secret, bound));
  if (patch.expiresAt !== undefined) oauth.expires_at = patch.expiresAt;
  if (patch.refreshToken !== undefined || patch.scope !== undefined || patch.clientSecret !== undefined) {
    if (!oauth.refresh) return yield* Effect.fail(s.errors.invalid(`Credential '${cred.id}' has no refresh configuration (create a credential with auth.refresh to refresh)`, "auth.refresh"));
  }
  if (patch.refreshToken !== undefined) oauth.sealed_refresh = yield* compatCall(() => sealSecretBound(patch.refreshToken!, secret, refreshAad(bound)));
  if (patch.scope !== undefined) oauth.refresh = { ...oauth.refresh!, scope: patch.scope };
  if (patch.clientSecret !== undefined) {
    if (oauth.refresh!.token_endpoint_auth === "none") {
      return yield* Effect.fail(s.errors.invalid(`Credential '${cred.id}' authenticates to its token endpoint with 'none'; a client secret cannot be set`, "auth.refresh.token_endpoint_auth"));
    }
    oauth.sealed_client_secret = yield* compatCall(() => sealSecretBound(patch.clientSecret!, secret, clientSecretAad(bound)));
  }
  if (patch.accessToken !== undefined || patch.refreshToken !== undefined || patch.clientSecret !== undefined) oauth.reauth_required_at = null;
  return { sealed, oauth };
});

type CredentialPatch = {
  token?: string;
  oauth?: OAuthPatch;
  name?: string | null;
  metadata?: Record<string, string>;
  networking?: CredentialNetworking;
  injection?: InjectionLocation;
};

/**
 * Updates a credential's token (or OAuth secrets and settings, or an environment variable's secret, `networking` and
 * `injection_location`), name or metadata. An archived credential cannot be updated. The egress gateway reads an
 * environment variable credential on each request, so a change reaches a running session's next request.
 */
const updateCredentialEffect = Effect.fn("Vault.updateCredential")(function*(s: VaultScope, cred: CredentialRecord, patch: CredentialPatch) {
  if (cred.archived_at) return yield* Effect.fail(s.errors.invalid(`Credential '${cred.id}' is archived`));
  if (cred.auth_type !== "mcp_oauth") {
    const next: CredentialRecord = { ...cred, updated_at: yield* Clock.currentTimeMillis };
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.metadata !== undefined) next.metadata = patch.metadata;
    if (patch.networking !== undefined) next.networking = patch.networking;
    if (patch.injection !== undefined) next.injection_location = patch.injection;
    if (patch.token !== undefined) next.sealed = yield* compatCall(() => sealSecretBound(patch.token!, vaultSecret(s.env), aad(s, cred.id)));
    yield* putCredential(s, next);
    return next;
  }
  // `mcp_oauth`: compare-and-set against a refresh that may be writing the same record.
  yield* assertVaultOAuthSupportedEffect(s);
  let current = cred;
  for (let i = 0; i < CAS_ATTEMPTS; i++) {
    const fields = patch.oauth ? yield* applyOAuthPatch(s, current, patch.oauth) : {};
    const next: CredentialRecord = { ...current, ...fields, updated_at: Math.max(yield* Clock.currentTimeMillis, current.updated_at + 1) };
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.metadata !== undefined) next.metadata = patch.metadata;
    if (yield* compatCall(() => casCredential(s, current, next))) return next;
    current = yield* getCredential(s, cred.vault_id, cred.id);
    if (current.archived_at) return yield* Effect.fail(s.errors.invalid(`Credential '${cred.id}' is archived`));
  }
  return yield* Effect.fail(s.errors.conflict(`Credential '${cred.id}' changed while it was being updated; retry`));
});

function casCredential(s: VaultScope, expected: CredentialRecord, next: CredentialRecord): Promise<boolean> {
  return s.tenant.vaultCredentialCas(nsCredential(s), expected.id, expected.updated_at, { ...next }, expected.vault_id);
}

/** Archives a credential: its secrets are purged and its URL freed for a replacement; the record stays. */
export const archiveCredential = Effect.fn("Vault.archiveCredential")(function*(s: VaultScope, cred: CredentialRecord) {
  if (cred.archived_at) return cred;
  const now = Math.max(yield* Clock.currentTimeMillis, cred.updated_at + 1);
  const next: CredentialRecord = {
    ...cred,
    sealed: null,
    ...(cred.oauth ? { oauth: { ...cred.oauth, sealed_refresh: null, sealed_client_secret: null } } : {}),
    archived_at: now,
    updated_at: now,
  };
  yield* putCredential(s, next);
  yield* compatCall(() => s.tenant.compatDelete(nsKey(s), keyId(cred.vault_id, cred.url_key)));
  return next;
});

const deleteCredentialEffect = Effect.fn("Vault.deleteCredential")(function*(s: VaultScope, cred: CredentialRecord) {
  yield* compatCall(() => s.tenant.compatDelete(nsCredential(s), cred.id));
  if (!cred.archived_at) yield* compatCall(() => s.tenant.compatDelete(nsKey(s), keyId(cred.vault_id, cred.url_key)));
});

// ---- Sessions ----

/**
 * A session's `vault_ids` at creation: an array of at most `MAX_SESSION_VAULTS` ids of active vaults of this facade
 * and tenant (an unknown id is a 404, an archived vault a 400). Duplicates are dropped; the order is kept.
 */
export const resolveSessionVaults = Effect.fn("Vault.resolveSessionVaults")(function*(s: VaultScope, raw: unknown, param = "vault_ids") {
  if (raw === undefined || raw === null) return [];
  if (!isVaultIds(raw)) return yield* Effect.fail(s.errors.invalid(`${param} must be an array of vault ids`, param));
  const ids = [...new Set(raw)];
  if (ids.length > MAX_SESSION_VAULTS) return yield* Effect.fail(s.errors.invalid(`${param}: at most ${MAX_SESSION_VAULTS} vaults per session`, param));
  for (const id of ids) {
    if (!isCompatId(id)) return yield* Effect.fail(s.errors.notFound("vault", id));
    const vault = yield* readVault(s, id);
    if (vault.archived_at) return yield* Effect.fail(s.errors.invalid(`Vault '${id}' is archived`, param));
  }
  return ids;
});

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
export const bindSessionCredentials = Effect.fn("Vault.bindSessionCredentials")(function*(
  s: VaultScope,
  vaultIds: string[],
  servers: SessionMcpServer[],
  opts: { rule: "first" | "unique"; strict: boolean; param?: string },
) {
  const bound = new Map<string, CredentialRecord>();
  if (vaultIds.length === 0 || servers.length === 0) {
    for (const sv of servers) {
      if (sv.credentialId && opts.strict) return yield* Effect.fail(s.errors.invalid(`MCP server '${sv.name}' names credential '${sv.credentialId}', but the session has no vaults`, opts.param));
    }
    return bound;
  }
  const all: CredentialRecord[] = [];
  for (const id of vaultIds) {
    all.push(...(yield* liveCredentials(s, id)).filter((c) => !isEnvCredential(c)));
  }
  for (const sv of servers) {
    const key = mcpUrlKey(sv.url);
    if (!key) continue;
    if (sv.credentialId) {
      const named = all.find((c) => c.id === sv.credentialId);
      if (named && named.url_key === key) bound.set(sv.name, named);
      else if (opts.strict) {
        return yield* Effect.fail(s.errors.invalid(
          named
            ? `Credential '${sv.credentialId}' is bound to ${named.mcp_server_url}, not to MCP server '${sv.name}' (${sv.url})`
            : `Credential '${sv.credentialId}' is not an active credential of the session's vaults`,
          opts.param,
        ));
      }
      continue;
    }
    if (opts.rule === "first") {
      const hit = all.find((c) => c.url_key === key);
      if (hit) bound.set(sv.name, hit);
      continue;
    }
    const hits = all.filter((c) => c.url_key === key);
    if (hits.length === 1) bound.set(sv.name, hits[0]!);
    else if (hits.length > 1 && opts.strict) {
      return yield* Effect.fail(s.errors.invalid(`Several credentials of the session's vaults match MCP server '${sv.name}'; set its credential_id`, opts.param));
    }
  }
  yield* refreshExpiring(s, bound);
  return bound;
});

/**
 * Refreshes each bound `mcp_oauth` credential whose access token expires within the margin (`compat/vault-oauth.ts`),
 * through the account's object (one refresh per credential at a time), and binds the refreshed record. A refresh that
 * fails leaves the binding as it was and is logged: the MCP call that then gets a 401 fails with the refresh's named
 * error (`mcp_oauth_reauth_required` or `mcp_oauth_refresh_failed`), so a failure is never silent.
 */
const refreshExpiring = Effect.fn("Vault.refreshExpiring")(function*(s: VaultScope, bound: Map<string, CredentialRecord>) {
  const done = new Map<string, CredentialRecord>();
  for (const [name, cred] of bound) {
    if (cred.auth_type !== "mcp_oauth" || !needsRefreshSoon(cred.oauth, yield* Clock.currentTimeMillis)) continue;
    const already = done.get(cred.id);
    if (already) {
      bound.set(name, already);
      continue;
    }
    const res = yield* askVaultOAuthToken(s.tenant, {
      facade: s.prefix,
      credentialId: cred.id,
      tenantId: s.tenantId,
      reason: "expiring",
    });
    if (!res.ok) {
      console.warn(JSON.stringify({ event: "vault_oauth_pre_turn_refresh_failed", facade: s.prefix, credentialId: cred.id, code: res.code }));
      continue;
    }
    const doc = yield* compatCall(() => s.tenant.compatGet(nsCredential(s), cred.id));
    const fresh = doc ? (doc.credential as CredentialRecord) : null;
    if (fresh && !fresh.archived_at && fresh.sealed) {
      bound.set(name, fresh);
      done.set(cred.id, fresh);
    }
  }
});

/** The `Authorization` header value of each bound server, opened from the vault. Never log the result. */
export const bearerHeaders = Effect.fn("Vault.bearerHeaders")(function*(s: VaultScope, bound: Map<string, CredentialRecord>) {
  const out = new Map<string, string>();
  for (const [name, cred] of bound) {
    if (!cred.sealed) continue;
    const token = yield* compatCall(() => openSecretBound(cred.sealed!, vaultSecret(s.env), aad(s, cred.id)));
    out.set(name, `Bearer ${token}`);
  }
  return out;
});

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
export const bindSessionEnvCredentials = Effect.fn("Vault.bindSessionEnvCredentials")(function*(
  s: VaultScope,
  vaultIds: string[],
  opts: { rule: "first" | "unique"; strict: boolean; param?: string },
) {
  const bound = new Map<string, CredentialRecord>();
  const dup = new Set<string>();
  for (const id of vaultIds) {
    for (const c of yield* liveCredentials(s, id)) {
      if (!isEnvCredential(c) || !c.secret_name) continue;
      if (!bound.has(c.secret_name)) bound.set(c.secret_name, c);
      else if (opts.rule === "unique" && bound.get(c.secret_name)!.id !== c.id) dup.add(c.secret_name);
    }
  }
  for (const name of dup) {
    if (opts.strict) {
      return yield* Effect.fail(s.errors.invalid(`Several environment_variable credentials of the session's vaults have secret_name '${name}'; each attached secret_name must be unique`, opts.param));
    }
    bound.delete(name);
  }
  if (bound.size > MAX_EGRESS_SECRETS) {
    return yield* Effect.fail(s.errors.invalid(`A session's vaults hold at most ${MAX_EGRESS_SECRETS} environment_variable credentials (these hold ${bound.size})`, opts.param));
  }
  return bound;
});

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
    const docs = await tenant.compatGetMany(credentialNamespace(prefix), mine.map((b) => b.credentialId)).catch((error: unknown) => {
      throw vaultFailureCause(error);
    });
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

const iso = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();
const seconds = (ms = Date.now()) => Math.floor(ms / 1000);

export function renderVault(s: VaultScope, v: VaultRecord): Json {
  if (s.prefix === "oai") {
    return { id: v.id, object: "vault", created_at: seconds(v.created_at), metadata: v.metadata, name: v.name };
  }
  return {
    id: v.id,
    archived_at: iso(v.archived_at),
    created_at: iso(v.created_at),
    display_name: v.name ?? "",
    metadata: v.metadata,
    type: "vault",
    updated_at: iso(v.updated_at),
  };
}

/** Only the public auth fields. The sealed token, refresh token and client secret never leave storage. */
export function renderCredential(s: VaultScope, c: CredentialRecord): Json {
  const anthropic = s.prefix === "cma";
  const auth: Json = {};
  if (c.auth_type === "environment_variable") {
    auth.type = "environment_variable";
    auth.secret_name = c.secret_name ?? "";
    auth.networking = c.networking ?? { type: "limited", allowed_hosts: [] };
    if (anthropic) auth.injection_location = { body: c.injection_location?.body ?? false, header: c.injection_location?.header ?? true };
  } else {
    auth.type = c.auth_type === "mcp_oauth" ? "mcp_oauth" : "static_bearer";
    auth.mcp_server_url = c.mcp_server_url;
    if (c.auth_type === "mcp_oauth") {
      const expiry = c.oauth?.expires_at ?? null;
      auth.expires_at = iso(anthropic ? expiry : expiry || null);
      auth.refresh = renderRefresh(c);
    }
  }
  const common = { id: c.id, auth, metadata: c.metadata, vault_id: c.vault_id };
  if (!anthropic) {
    return {
      ...common, object: "vault.credential", name: c.name ?? "",
      created_at: seconds(c.created_at), updated_at: seconds(c.updated_at),
    };
  }
  return {
    ...common, type: "vault_credential", display_name: c.name, archived_at: iso(c.archived_at),
    created_at: iso(c.created_at), updated_at: iso(c.updated_at),
  };
}

function inputError(s: VaultScope, param: string, anthropic: string, openAI: string): Error {
  return s.errors.invalid(s.prefix === "cma" ? anthropic : openAI, param);
}

function lockField(s: VaultScope, field: string): Error {
  return inputError(s, field, `${field} cannot be changed: archive the credential and create a new one`,
    `\`${field}\` cannot be changed; create a new credential.`);
}

/**
 * Anthropic keeps an omitted expiry when rotating the access token and clears scope on an empty string.
 * OpenAI clears the omitted expiry on rotation, clears scope on null, and requires the original auth method.
 */
function oauthPatch(s: VaultScope, cred: CredentialRecord, auth: Json): OAuthPatch {
  const anthropic = s.prefix === "cma";
  const patch: OAuthPatch = {};
  if (auth.access_token != null) patch.accessToken = parseBearerToken(s, auth.access_token, "auth.access_token");
  const expiry = parseExpiresAt(s, auth.expires_at, "auth.expires_at", anthropic);
  if (expiry !== undefined) patch.expiresAt = expiry;
  else if (!anthropic && patch.accessToken !== undefined) patch.expiresAt = null;
  const refresh = auth.refresh;
  if (refresh == null) return patch;
  if (!isObject(refresh)) throw inputError(s, "auth.refresh", "auth.refresh must be an object", "`auth.refresh` must be an object.");
  for (const field of ["token_endpoint", "client_id", "resource"]) {
    if (refresh[field] !== undefined) throw lockField(s, `auth.refresh.${field}`);
  }
  if (refresh.refresh_token != null) patch.refreshToken = parseBearerToken(s, refresh.refresh_token, "auth.refresh.refresh_token");
  const scope = refresh.scope;
  if (!anthropic && scope === null) patch.scope = null;
  if (scope != null) {
    if (typeof scope !== "string" || (!anthropic && scope === "") || scope.length > 4096 || /[\r\n\0]/.test(scope)) {
      throw inputError(s, "auth.refresh.scope", "auth.refresh.scope must be a string", "`auth.refresh.scope` must be a non-empty string or null.");
    }
    patch.scope = scope || null;
  }
  const tea = refresh.token_endpoint_auth;
  if (tea == null) return patch;
  const methodField = "auth.refresh.token_endpoint_auth.type";
  if (!isObject(tea) || (tea.type !== "client_secret_basic" && tea.type !== "client_secret_post")) {
    throw inputError(s, methodField, `${methodField} must be client_secret_basic or client_secret_post`,
      `\`${methodField}\` must be client_secret_basic or client_secret_post.`);
  }
  const method = cred.oauth?.refresh?.token_endpoint_auth;
  if (!anthropic && cred.oauth?.refresh && tea.type !== method) {
    throw s.errors.invalid(`\`${methodField}\` must be the credential's method (${method}).`, methodField);
  }
  if (tea.client_secret != null) patch.clientSecret = parseBearerToken(s, tea.client_secret, "auth.refresh.token_endpoint_auth.client_secret");
  return patch;
}

const headerOnly = { header: true, body: false };

interface VaultInputs {
  id: (kind: "vault" | "credential") => string;
  name: (body: Json, resource: "vault" | "credential", mode: "create" | "update") => string | null | undefined;
  metadata: (raw: unknown, previous?: Record<string, string>) => Record<string, string>;
  injectionLocation?: (raw: unknown, current: InjectionLocation | null) => InjectionLocation;
}

function rejectUnknownAuthField(s: VaultScope, field: string): never {
  throw s.errors.invalid(`Unknown parameter: 'auth.${field}'.`, `auth.${field}`);
}

function credentialInput(s: VaultScope, body: Json, inputs: VaultInputs): CredentialCreate {
  const anthropic = s.prefix === "cma";
  const auth = body.auth;
  if (!isObject(auth)) throw inputError(s, "auth", "auth is required", "`auth` is required.");
  const common = () => ({
    id: inputs.id("credential"),
    name: inputs.name(body, "credential", "create") ?? null,
    metadata: inputs.metadata(body.metadata),
  });
  if (auth.type === "environment_variable") {
    if (!anthropic) {
      for (const field of Object.keys(auth)) {
        if (!["type", "secret_name", "secret_value", "networking"].includes(field)) rejectUnknownAuthField(s, field);
      }
    }
    const secretName = parseSecretName(s, auth.secret_name, "auth.secret_name");
    const networking = parseCredentialNetworking(s, auth.networking, "auth.networking", { wildcards: anthropic });
    const injection = inputs.injectionLocation?.(auth.injection_location, null) ?? headerOnly;
    const token = parseBearerToken(s, auth.secret_value, "auth.secret_value");
    return { ...common(), token, env: { secretName, networking, injection } };
  }
  if (auth.type !== "static_bearer" && auth.type !== "mcp_oauth") {
    throw inputError(s, "auth.type", "auth.type must be 'static_bearer', 'mcp_oauth' or 'environment_variable'",
      "`auth.type` must be static_bearer, mcp_oauth or environment_variable.");
  }
  const parseUrl = () => parseMcpServerUrl(s, auth.mcp_server_url, "auth.mcp_server_url");
  // The facades validate URL and metadata in different orders.
  const urlFirst = anthropic ? parseUrl() : undefined;
  const fields = { ...common(), url: urlFirst ?? parseUrl() };
  if (auth.type === "mcp_oauth") return { ...fields, oauth: parseOAuthCreate(s, auth, { futureExpiry: anthropic }) };
  return { ...fields, token: parseBearerToken(s, auth.token, "auth.token") };
}

function credentialPatch(s: VaultScope, cred: CredentialRecord, body: Json, inputs: VaultInputs): CredentialPatch {
  const anthropic = s.prefix === "cma";
  const patch: CredentialPatch = {};
  const auth = body.auth;
  if (auth != null) {
    if (!isObject(auth)) throw inputError(s, "auth", "auth must be an object", "`auth` must be an object.");
    if (auth.type !== cred.auth_type) {
      throw inputError(s, "auth.type", `auth.type must match the credential's type ('${cred.auth_type}')`,
        `\`auth.type\` must be the credential's type (${cred.auth_type}).`);
    }
    if (anthropic && cred.auth_type !== "environment_variable" && auth.mcp_server_url !== undefined) {
      throw lockField(s, "auth.mcp_server_url");
    }
    if (cred.auth_type === "mcp_oauth") patch.oauth = oauthPatch(s, cred, auth);
    else if (cred.auth_type !== "environment_variable") {
      if (!anthropic || auth.token != null) patch.token = parseBearerToken(s, auth.token, "auth.token");
    } else if (anthropic) {
      if (auth.secret_name !== undefined) throw lockField(s, "auth.secret_name");
      if (auth.secret_value != null) patch.token = parseBearerToken(s, auth.secret_value, "auth.secret_value");
      if (auth.networking != null) patch.networking = parseCredentialNetworking(s, auth.networking, "auth.networking", { wildcards: true });
      if (auth.injection_location !== undefined && inputs.injectionLocation) {
        patch.injection = inputs.injectionLocation(auth.injection_location, cred.injection_location ?? headerOnly);
      }
    } else {
      for (const field of Object.keys(auth)) {
        if (field === "secret_name" || field === "networking") throw lockField(s, `auth.${field}`);
        if (field !== "type" && field !== "secret_value") rejectUnknownAuthField(s, field);
      }
      patch.token = parseBearerToken(s, auth.secret_value, "auth.secret_value");
    }
  }
  if (anthropic) {
    const name = inputs.name(body, "credential", "update");
    if (name !== undefined) patch.name = name;
  }
  if (body.metadata !== undefined) patch.metadata = inputs.metadata(body.metadata, cred.metadata);
  return patch;
}

export type VaultListQuery = ListOptions & { keep: (item: VaultRecord) => boolean };

const vaultPage = Effect.fn("Vault.page")(function*<T extends VaultRecord>(
  s: VaultScope,
  query: VaultListQuery,
  source: { namespace: string; field: "vault" | "credential"; parent?: string },
  render: (s: VaultScope, item: T) => Json,
) {
  const { limit, order, keep } = query;
  const anthropic = s.prefix === "cma";
  const data: Json[] = [];
  let after = query.after;
  let afterId = query.afterId ?? null;
  let hasMore = false;
  for (let i = 0; i < 20; i++) {
    const opts = anthropic ? { limit: limit - data.length, after, order } : { limit: 100, afterId, order };
    const page = yield* compatCall(() => s.tenant.compatList(source.namespace, { ...opts, ...(source.parent === undefined ? {} : { parent: source.parent }) }));
    after = page.next ?? undefined;
    for (const doc of page.docs) {
      const item = doc[source.field] as T;
      if (!keep(item)) continue;
      if (!anthropic && data.length === limit) {
        hasMore = true;
        break;
      }
      data.push(render(s, item));
    }
    if (!page.next || hasMore || (anthropic ? data.length >= limit : page.docs.length === 0)) break;
    if (!anthropic) afterId = (page.docs.at(-1)![source.field] as T).id;
  }
  if (anthropic) return { data, next_page: data.length >= limit ? (after ?? null) : null };
  return { object: "list", data, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null, has_more: hasMore };
});

type VaultRequest = { params: Readonly<Record<string, string | undefined>> };
export type VaultRouteHandler<C> = (s: VaultScope, c: C) => Effect.Effect<HttpServerResponse.HttpServerResponse, unknown>;
type VaultRoute<C> = (method: "GET" | "POST" | "DELETE", path: `/vaults${string}`, handle: VaultRouteHandler<C>) => void;

export function vaultRouteId(s: VaultScope, c: VaultRequest, kind: "vault" | "credential"): string {
  const id = c.params[kind === "vault" ? "id" : "cid"] ?? "";
  if (!isCompatId(id)) throw s.errors.notFound(kind, id);
  return id;
}

export function registerVaultCrudRoutes<C extends VaultRequest>(route: VaultRoute<C>, inputs: VaultInputs & {
  readBody: (c: C) => Effect.Effect<Json, unknown>;
  listQuery: (c: C) => VaultListQuery;
  json: (data: Json) => HttpServerResponse.HttpServerResponse;
}): void {
  const { readBody, listQuery, json } = inputs;
  const loadVault = (s: VaultScope, c: C) => readVault(s, vaultRouteId(s, c, "vault"));
  const loadCredential = (s: VaultScope, c: C) => getCredential(s, vaultRouteId(s, c, "vault"), vaultRouteId(s, c, "credential"));

  route("POST", "/vaults", Effect.fn("Vault.create")(function*(s: VaultScope, c: C) {
    const body = yield* readBody(c);
    // Anthropic validates the name before assigning an id or taking the creation timestamp.
    const nameFirst = s.prefix === "cma" ? inputs.name(body, "vault", "create") : undefined;
    const now = yield* Clock.currentTimeMillis;
    const vault: VaultRecord = {
      id: inputs.id("vault"),
      name: nameFirst ?? inputs.name(body, "vault", "create") ?? null,
      metadata: inputs.metadata(body.metadata),
      created_at: now, updated_at: now, archived_at: null,
    };
    yield* putVaultEffect(s, vault);
    s.events?.([{ type: "vault.created", id: vault.id }]);
    return json(renderVault(s, vault));
  }));
  route("GET", "/vaults", Effect.fn("Vault.listPage")(function*(s: VaultScope, c: C) {
    return json(yield* vaultPage(s, listQuery(c), { namespace: nsVault(s), field: "vault" }, renderVault));
  }));
  route("GET", "/vaults/:id", Effect.fn("Vault.read")(function*(s: VaultScope, c: C) {
    return json(renderVault(s, yield* loadVault(s, c)));
  }));
  route("POST", "/vaults/:id", Effect.fn("Vault.update")(function*(s: VaultScope, c: C) {
    const vault = yield* loadVault(s, c);
    const body = yield* readBody(c);
    if (s.prefix === "cma" && vault.archived_at) throw s.errors.invalid("Archived vaults cannot be updated");
    const next = { ...vault, updated_at: yield* Clock.currentTimeMillis };
    const name = inputs.name(body, "vault", "update");
    if (name !== undefined && (s.prefix === "oai" || name !== null)) next.name = name;
    if (body.metadata !== undefined) next.metadata = inputs.metadata(body.metadata, vault.metadata);
    yield* putVaultEffect(s, next);
    return json(renderVault(s, next));
  }));
  route("DELETE", "/vaults/:id", Effect.fn("Vault.remove")(function*(s: VaultScope, c: C) {
    const vault = yield* loadVault(s, c);
    const creds = s.events ? yield* allCredentials(s, vault.id) : [];
    yield* deleteVaultEffect(s, vault);
    s.events?.([{ type: "vault.deleted", id: vault.id }, ...creds.map((cr) => credentialEvent("vault_credential.deleted", cr))]);
    if (s.prefix === "cma") return json({ id: vault.id, type: "vault_deleted" });
    return json({ id: vault.id, deleted: true, object: "vault.deleted" });
  }));

  route("POST", "/vaults/:id/credentials", Effect.fn("Vault.addCredential")(function*(s: VaultScope, c: C) {
    const vault = yield* loadVault(s, c);
    const body = yield* readBody(c);
    const cred = yield* createCredentialEffect(s, vault, credentialInput(s, body, inputs));
    s.events?.([credentialEvent("vault_credential.created", cred)]);
    return json(renderCredential(s, cred));
  }));
  route("GET", "/vaults/:id/credentials", Effect.fn("Vault.listCredentialPage")(function*(s: VaultScope, c: C) {
    const vault = yield* loadVault(s, c);
    return json(yield* vaultPage(s, listQuery(c), { namespace: nsCredential(s), field: "credential", parent: vault.id }, renderCredential));
  }));
  route("GET", "/vaults/:id/credentials/:cid", Effect.fn("Vault.readCredential")(function*(s: VaultScope, c: C) {
    return json(renderCredential(s, yield* loadCredential(s, c)));
  }));
  route("POST", "/vaults/:id/credentials/:cid", Effect.fn("Vault.patchCredential")(function*(s: VaultScope, c: C) {
    const cred = yield* loadCredential(s, c);
    const body = yield* readBody(c);
    const next = yield* updateCredentialEffect(s, cred, credentialPatch(s, cred, body, inputs));
    return json(renderCredential(s, next));
  }));
  route("DELETE", "/vaults/:id/credentials/:cid", Effect.fn("Vault.removeCredential")(function*(s: VaultScope, c: C) {
    const cred = yield* loadCredential(s, c);
    yield* deleteCredentialEffect(s, cred);
    s.events?.([credentialEvent("vault_credential.deleted", cred)]);
    if (s.prefix === "cma") return json({ id: cred.id, type: "vault_credential_deleted" });
    return json({ id: cred.id, deleted: true, object: "vault.credential.deleted" });
  }));
}
