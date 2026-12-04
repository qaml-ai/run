/**
 * Managed Agents vaults (`/anthropic/v1/vaults`, `…/credentials`) in the shapes of `@anthropic-ai/sdk` 1.14.0
 * (`resources/beta/vaults/`), on the shared vault core (`compat/vaults.ts`).
 *
 * Supported: `static_bearer` (a token bound to one `mcp_server_url`), `mcp_oauth` (an access token camelRun refreshes,
 * `compat/vault-oauth.ts`) and `environment_variable` credentials (`secret_name`, `secret_value`, `networking`,
 * `injection_location`): the session's sandbox gets a placeholder in `secret_name`, and camelRun's egress gateway puts
 * the secret in its place only on requests to the credential's `networking.allowed_hosts`, in the request parts
 * `injection_location` enables (`lib/egress-secrets.ts`). Reads never return a secret: the vendor's read shapes have
 * no secret field.
 */
import type { Context, Hono } from "hono";
import type { AuthContext, Env, McpServerSpec } from "../../types.ts";
import {
  applyVaultHeaders,
  archiveCredential,
  archiveVault,
  bearerHeaders,
  bindingFingerprint,
  bindSessionCredentials,
  createCredential,
  deleteCredential,
  deleteVault,
  getCredential,
  getVault,
  listCredentials,
  listVaults,
  parseBearerToken,
  parseExpiresAt,
  parseOAuthCreate,
  bindSessionEnvCredentials,
  egressBindingsFor,
  envBindingFingerprint,
  parseCredentialNetworking,
  parseSecretName,
  renderRefresh,
  vaultOAuthRefs,
  type OAuthPatch,
  parseMcpServerUrl,
  putVault,
  resolveSessionVaults,
  updateCredential,
  type CredentialRecord,
  type TenantStub,
  type VaultRecord,
  type VaultScope,
} from "../vaults.ts";
import type { EgressSecretBinding, InjectionLocation } from "../../lib/egress-secrets.ts";
import { CompatError, invalid, notFound } from "./errors.ts";
import { emitCmaWebhooksLater, type CmaWebhookEvent } from "./webhook-events.ts";
import { newId, normalizeMetadata, type Json } from "./mapping.ts";
import { askVaultOAuthToken, probeMcpServer } from "../vault-oauth.ts";
import { openSecretBound, vaultSecret } from "../../crypto.ts";

type C = Context<{ Bindings: Env }>;

/** What a vault route needs of the facade's request context (`Cma` in routes.ts). */
export interface VaultCtx {
  env: Env;
  auth: AuthContext;
  tenant: TenantStub;
  exec?: { waitUntil(p: Promise<unknown>): void };
}

/** Managed Agents webhooks for a vault route (`webhook-events.ts`), raised after the response. */
function vaultHook(cma: VaultCtx, events: CmaWebhookEvent[]): void {
  emitCmaWebhooksLater(cma.env, cma.exec, cma.auth.tenantId, events);
}

/** A vault's credentials (`activeOnly`: not archived), for the per-credential events of a vault archive or delete. */
async function vaultCredentials(s: VaultScope, vaultId: string, activeOnly: boolean): Promise<CredentialRecord[]> {
  const out: CredentialRecord[] = [];
  let after: string | undefined;
  for (let i = 0; i < 100; i++) {
    const page = await listCredentials(s, vaultId, { limit: 100, after, order: "asc" });
    for (const cr of page.credentials) if (!activeOnly || !cr.archived_at) out.push(cr);
    if (!page.next) break;
    after = page.next;
  }
  return out;
}

const credentialEvent = (type: CmaWebhookEvent["type"], cred: CredentialRecord): CmaWebhookEvent =>
  ({ type, id: cred.id, extra: { vault_id: cred.vault_id } });

export function vaultScope(cma: VaultCtx): VaultScope {
  return {
    env: cma.env,
    tenantId: cma.auth.tenantId,
    tenant: cma.tenant,
    prefix: "cma",
    errors: {
      invalid: (m) => invalid(m),
      notFound: (kind, id) => notFound(kind === "vault" ? "Vault" : "Credential", id),
      conflict: (m) => new CompatError(409, "invalid_request_error", m),
      unavailable: (m) => new CompatError(503, "overloaded_error", m),
    },
  };
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export function renderVault(v: VaultRecord): Json {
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

/** `BetaManagedAgentsCredential`: the auth's type, URL and (OAuth) its public refresh settings, never a secret. */
export function renderCredential(c: CredentialRecord): Json {
  return {
    id: c.id,
    archived_at: iso(c.archived_at),
    auth: c.auth_type === "mcp_oauth"
      ? { expires_at: iso(c.oauth?.expires_at ?? null), mcp_server_url: c.mcp_server_url, refresh: renderRefresh(c), type: "mcp_oauth" }
      : c.auth_type === "environment_variable"
        ? {
          injection_location: { body: c.injection_location?.body ?? false, header: c.injection_location?.header ?? true },
          networking: c.networking ?? { type: "limited", allowed_hosts: [] },
          secret_name: c.secret_name ?? "",
          type: "environment_variable",
        }
        : { mcp_server_url: c.mcp_server_url, type: "static_bearer" },
    created_at: iso(c.created_at),
    display_name: c.name,
    metadata: c.metadata,
    type: "vault_credential",
    updated_at: iso(c.updated_at),
    vault_id: c.vault_id,
  };
}

function refuseAuthType(_type: unknown): never {
  throw invalid("auth.type must be 'static_bearer', 'mcp_oauth' or 'environment_variable'");
}

/**
 * `injection_location` as Anthropic documents it. On create: omitted, both locations; an object, its omitted fields are
 * false. On update: each given field replaces the stored one. An explicit null (object or field) is a 400 ("omit the
 * field instead"), and so is a result with neither location.
 */
function parseInjectionLocation(raw: unknown, current: InjectionLocation | null): InjectionLocation {
  if (raw === undefined) return current ?? { header: true, body: true };
  if (raw === null) throw invalid("auth.injection_location cannot be null; omit the field instead");
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalid("auth.injection_location must be an object with boolean header and body");
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (k !== "header" && k !== "body") throw invalid(`auth.injection_location.${k} is not a field`);
  const field = (k: "header" | "body"): boolean => {
    const v = r[k];
    if (v === undefined) return current ? current[k] : false;
    if (v === null) throw invalid(`auth.injection_location.${k} cannot be null; omit the field instead`);
    if (typeof v !== "boolean") throw invalid(`auth.injection_location.${k} must be a boolean`);
    return v;
  };
  const out = { header: field("header"), body: field("body") };
  if (!out.header && !out.body) throw invalid("auth.injection_location must enable header or body (or both)");
  return out;
}

const SECRET_VALUE = (s: VaultScope, raw: unknown) => parseBearerToken(s, raw, "auth.secret_value");

/**
 * `BetaManagedAgentsMCPOAuthUpdateParams`: a new `access_token` keeps the stored expiry unless `expires_at` is sent
 * (Anthropic); `refresh.scope: ""` clears the scope; a `token_endpoint_auth.client_secret` keeps the credential's
 * method (basic or post) whatever `type` is sent. `mcp_server_url`, `token_endpoint` and `client_id` are locked.
 */
function oauthPatch(s: VaultScope, auth: Json): OAuthPatch {
  const patch: OAuthPatch = {};
  if (auth.access_token !== undefined && auth.access_token !== null) patch.accessToken = parseBearerToken(s, auth.access_token, "auth.access_token");
  const exp = parseExpiresAt(s, auth.expires_at, "auth.expires_at", true);
  if (exp !== undefined) patch.expiresAt = exp;
  const r = auth.refresh;
  if (r !== undefined && r !== null) {
    if (typeof r !== "object" || Array.isArray(r)) throw invalid("auth.refresh must be an object");
    const refresh = r as Json;
    for (const locked of ["token_endpoint", "client_id", "resource"]) {
      if (refresh[locked] !== undefined) throw invalid(`auth.refresh.${locked} cannot be changed: archive the credential and create a new one`);
    }
    if (refresh.refresh_token !== undefined && refresh.refresh_token !== null) patch.refreshToken = parseBearerToken(s, refresh.refresh_token, "auth.refresh.refresh_token");
    if (refresh.scope !== undefined && refresh.scope !== null) {
      if (typeof refresh.scope !== "string" || refresh.scope.length > 4096 || /[\r\n\0]/.test(refresh.scope)) throw invalid("auth.refresh.scope must be a string");
      patch.scope = refresh.scope === "" ? null : refresh.scope;
    }
    const tea = refresh.token_endpoint_auth as Json | undefined | null;
    if (tea !== undefined && tea !== null) {
      if (typeof tea !== "object" || Array.isArray(tea) || (tea.type !== "client_secret_basic" && tea.type !== "client_secret_post")) {
        throw invalid("auth.refresh.token_endpoint_auth.type must be client_secret_basic or client_secret_post");
      }
      if (tea.client_secret !== undefined && tea.client_secret !== null) patch.clientSecret = parseBearerToken(s, tea.client_secret, "auth.refresh.token_endpoint_auth.client_secret");
    }
  }
  return patch;
}

function displayName(raw: unknown, field: string, required: boolean): string | null | undefined {
  if (raw === undefined) {
    if (required) throw invalid(`${field} is required`);
    return undefined;
  }
  if (raw === null) {
    if (required) throw invalid(`${field} is required`);
    return null;
  }
  if (typeof raw !== "string" || !raw.trim() || raw.length > 255) throw invalid(`${field} must be a string of 1 to 255 characters`);
  return raw;
}

const VAULT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

interface Helpers {
  route: (scope: string, handler: (c: C, cma: VaultCtx) => Promise<Response>) => (c: C) => Promise<Response>;
  READ: string;
  WRITE: string;
  readJson: (c: C) => Promise<Json>;
  limitParam: (c: C, def?: number, max?: number) => number;
  pageParam: (c: C) => string | undefined;
  boolParam: (c: C, name: string) => boolean;
}

export function registerVaultRoutes(app: Hono<{ Bindings: Env }>, h: Helpers): void {
  const { route, READ, WRITE } = h;
  const vid = (c: C) => {
    const id = c.req.param("id") ?? "";
    if (!VAULT_ID_RE.test(id)) throw notFound("Vault", id);
    return id;
  };
  const cid = (c: C) => {
    const id = c.req.param("cid") ?? "";
    if (!VAULT_ID_RE.test(id)) throw notFound("Credential", id);
    return id;
  };

  app.post("/v1/vaults", route(WRITE, async (c, cma) => {
    const body = await h.readJson(c);
    const name = displayName(body.display_name, "display_name", true) as string;
    const now = Date.now();
    const vault: VaultRecord = { id: newId("vlt"), name, metadata: normalizeMetadata(body.metadata), created_at: now, updated_at: now, archived_at: null };
    await putVault(vaultScope(cma), vault);
    vaultHook(cma, [{ type: "vault.created", id: vault.id }]);
    return c.json(renderVault(vault));
  }));
  app.get("/v1/vaults", route(READ, async (c, cma) => {
    const limit = h.limitParam(c, 20, 100);
    const includeArchived = h.boolParam(c, "include_archived");
    const s = vaultScope(cma);
    const data: Json[] = [];
    let after = h.pageParam(c);
    // Archived vaults are filtered after the page read, so keep reading until the page is full.
    for (let i = 0; i < 20 && data.length < limit; i++) {
      const page = await listVaults(s, { limit: limit - data.length, after, order: "desc" });
      for (const v of page.vaults) if (includeArchived || !v.archived_at) data.push(renderVault(v));
      after = page.next ?? undefined;
      if (!page.next) break;
    }
    return c.json({ data, next_page: data.length >= limit ? (after ?? null) : null });
  }));
  app.get("/v1/vaults/:id", route(READ, async (c, cma) => c.json(renderVault(await getVault(vaultScope(cma), vid(c))))));
  app.post("/v1/vaults/:id", route(WRITE, async (c, cma) => {
    const s = vaultScope(cma);
    const vault = await getVault(s, vid(c));
    const body = await h.readJson(c);
    if (vault.archived_at) throw invalid("Archived vaults cannot be updated");
    const next: VaultRecord = { ...vault, updated_at: Date.now() };
    const name = displayName(body.display_name, "display_name", false);
    if (typeof name === "string") next.name = name;
    if (body.metadata !== undefined) next.metadata = normalizeMetadata(body.metadata, vault.metadata);
    await putVault(s, next);
    return c.json(renderVault(next));
  }));
  app.delete("/v1/vaults/:id", route(WRITE, async (c, cma) => {
    const s = vaultScope(cma);
    const vault = await getVault(s, vid(c));
    const creds = await vaultCredentials(s, vault.id, false);
    await deleteVault(s, vault);
    vaultHook(cma, [{ type: "vault.deleted", id: vault.id }, ...creds.map((cr) => credentialEvent("vault_credential.deleted", cr))]);
    return c.json({ id: vault.id, type: "vault_deleted" });
  }));
  app.post("/v1/vaults/:id/archive", route(WRITE, async (c, cma) => {
    const s = vaultScope(cma);
    const vault = await getVault(s, vid(c));
    if (vault.archived_at) return c.json(renderVault(vault));
    const creds = await vaultCredentials(s, vault.id, true);
    const archived = await archiveVault(s, vault);
    vaultHook(cma, [{ type: "vault.archived", id: vault.id }, ...creds.map((cr) => credentialEvent("vault_credential.archived", cr))]);
    return c.json(renderVault(archived));
  }));

  // Credentials
  app.post("/v1/vaults/:id/credentials", route(WRITE, async (c, cma) => {
    const s = vaultScope(cma);
    const vault = await getVault(s, vid(c));
    const body = await h.readJson(c);
    const auth = body.auth as Json | undefined;
    if (!auth || typeof auth !== "object" || Array.isArray(auth)) throw invalid("auth is required");
    if (auth.type === "environment_variable") {
      const secretName = parseSecretName(s, auth.secret_name, "auth.secret_name");
      const networking = parseCredentialNetworking(s, auth.networking, "auth.networking", { wildcards: true });
      const injection = parseInjectionLocation(auth.injection_location, null);
      const token = SECRET_VALUE(s, auth.secret_value);
      const cred = await createCredential(s, vault, {
        id: newId("vcrd"),
        name: displayName(body.display_name, "display_name", false) ?? null,
        metadata: normalizeMetadata(body.metadata),
        token,
        env: { secretName, networking, injection },
      });
      vaultHook(cma, [credentialEvent("vault_credential.created", cred)]);
      return c.json(renderCredential(cred));
    }
    if (auth.type !== "static_bearer" && auth.type !== "mcp_oauth") refuseAuthType(auth.type);
    const url = parseMcpServerUrl(s, auth.mcp_server_url, "auth.mcp_server_url");
    const common = { id: newId("vcrd"), name: displayName(body.display_name, "display_name", false) ?? null, metadata: normalizeMetadata(body.metadata), url };
    const cred = auth.type === "mcp_oauth"
      ? await createCredential(s, vault, { ...common, oauth: parseOAuthCreate(s, auth, { futureExpiry: true }) })
      : await createCredential(s, vault, { ...common, token: parseBearerToken(s, auth.token, "auth.token") });
    vaultHook(cma, [credentialEvent("vault_credential.created", cred)]);
    return c.json(renderCredential(cred));
  }));
  app.get("/v1/vaults/:id/credentials", route(READ, async (c, cma) => {
    const s = vaultScope(cma);
    const vault = await getVault(s, vid(c));
    const limit = h.limitParam(c, 20, 100);
    const includeArchived = h.boolParam(c, "include_archived");
    const data: Json[] = [];
    let after = h.pageParam(c);
    for (let i = 0; i < 20 && data.length < limit; i++) {
      const page = await listCredentials(s, vault.id, { limit: limit - data.length, after, order: "desc" });
      for (const cr of page.credentials) if (includeArchived || !cr.archived_at) data.push(renderCredential(cr));
      after = page.next ?? undefined;
      if (!page.next) break;
    }
    return c.json({ data, next_page: data.length >= limit ? (after ?? null) : null });
  }));
  app.get("/v1/vaults/:id/credentials/:cid", route(READ, async (c, cma) => {
    return c.json(renderCredential(await getCredential(vaultScope(cma), vid(c), cid(c))));
  }));
  app.post("/v1/vaults/:id/credentials/:cid", route(WRITE, async (c, cma) => {
    const s = vaultScope(cma);
    const cred = await getCredential(s, vid(c), cid(c));
    const body = await h.readJson(c);
    const patch: Parameters<typeof updateCredential>[2] = {};
    if (body.auth !== undefined && body.auth !== null) {
      const auth = body.auth as Json;
      if (typeof auth !== "object" || Array.isArray(auth)) throw invalid("auth must be an object");
      if (auth.type !== cred.auth_type) {
        throw invalid(`auth.type must match the credential's type ('${cred.auth_type}')`);
      }
      if (cred.auth_type === "environment_variable") {
        if (auth.secret_name !== undefined) {
          throw invalid("auth.secret_name cannot be changed: archive the credential and create a new one");
        }
        if (auth.secret_value !== undefined && auth.secret_value !== null) patch.token = SECRET_VALUE(s, auth.secret_value);
        if (auth.networking !== undefined && auth.networking !== null) {
          patch.networking = parseCredentialNetworking(s, auth.networking, "auth.networking", { wildcards: true });
        }
        if (auth.injection_location !== undefined) {
          patch.injection = parseInjectionLocation(auth.injection_location, cred.injection_location ?? { header: true, body: false });
        }
      } else {
        if (auth.mcp_server_url !== undefined) {
          throw invalid("auth.mcp_server_url cannot be changed: archive the credential and create a new one");
        }
        if (cred.auth_type === "mcp_oauth") patch.oauth = oauthPatch(s, auth);
        else if (auth.token !== undefined && auth.token !== null) patch.token = parseBearerToken(s, auth.token, "auth.token");
      }
    }
    const name = displayName(body.display_name, "display_name", false);
    if (name !== undefined) patch.name = name;
    if (body.metadata !== undefined) patch.metadata = normalizeMetadata(body.metadata, cred.metadata);
    return c.json(renderCredential(await updateCredential(s, cred, patch)));
  }));
  app.delete("/v1/vaults/:id/credentials/:cid", route(WRITE, async (c, cma) => {
    const s = vaultScope(cma);
    const cred = await getCredential(s, vid(c), cid(c));
    await deleteCredential(s, cred);
    vaultHook(cma, [credentialEvent("vault_credential.deleted", cred)]);
    return c.json({ id: cred.id, type: "vault_credential_deleted" });
  }));
  app.post("/v1/vaults/:id/credentials/:cid/archive", route(WRITE, async (c, cma) => {
    const s = vaultScope(cma);
    const cred = await getCredential(s, vid(c), cid(c));
    const archived = await archiveCredential(s, cred);
    if (!cred.archived_at) vaultHook(cma, [credentialEvent("vault_credential.archived", cred)]);
    return c.json(renderCredential(archived));
  }));
  app.post("/v1/vaults/:id/credentials/:cid/mcp_oauth_validate", route(WRITE, async (c, cma) => {
    const s = vaultScope(cma);
    return c.json(await validateOAuthCredential(s, await getCredential(s, vid(c), cid(c))));
  }));
  app.all("/v1/vaults/*", route(READ, async (c) => {
    throw new CompatError(404, "not_found_error", `Route not found: ${c.req.method} ${c.req.path.slice(0, 200)}`);
  }));
}

/**
 * `BetaManagedAgentsCredentialValidation`: one MCP `initialize` with the stored access token. On a 401 (or a 403
 * asking for more scope) the refresh token is exchanged, as Anthropic does, even when an earlier refresh marked the
 * credential as needing re-authorization (a success clears the mark). The verdict follows Anthropic's: `valid` when
 * the server accepted the token; `invalid` when it rejected it and no refresh recovered it (none configured, or the
 * token endpoint refused); `unknown` for a network error, a server error, a transient token endpoint failure, or a
 * refresh that succeeded (the new token is not tested). Captured bodies are truncated and scrubbed of secrets.
 */
async function validateOAuthCredential(s: VaultScope, cred: CredentialRecord): Promise<Json> {
  if (cred.auth_type !== "mcp_oauth") throw invalid(`Credential '${cred.id}' is not an mcp_oauth credential`);
  const base = { credential_id: cred.id, has_refresh_token: Boolean(cred.oauth?.refresh && cred.oauth.sealed_refresh), type: "vault_credential_validation", vault_id: cred.vault_id };
  const done = (status: "valid" | "invalid" | "unknown", mcpProbe: Json | null, refresh: Json | null) =>
    ({ ...base, mcp_probe: mcpProbe, refresh, status, validated_at: new Date().toISOString() });
  if (cred.archived_at || !cred.sealed) return done("invalid", null, null);
  const token = await openSecretBound(cred.sealed, vaultSecret(s.env), `vault-credential:${s.tenantId}:${s.prefix}:${cred.id}`);
  const probe = await probeMcpServer(s.env, cred.mcp_server_url, `Bearer ${token}`);
  if (probe.ok) return done("valid", null, null);
  const mcpProbe = { http_response: probe.http, method: "initialize" };
  if (!probe.unauthorized) return done("unknown", mcpProbe, null);
  if (!base.has_refresh_token) return done("invalid", mcpProbe, { http_response: null, status: "no_refresh_token" });
  const res = await askVaultOAuthToken(s.tenant as unknown as Parameters<typeof askVaultOAuthToken>[0], {
    facade: s.prefix,
    credentialId: cred.id,
    tenantId: s.tenantId,
    reason: "validate",
  });
  if (res.ok) return done("unknown", mcpProbe, { http_response: null, status: "succeeded" });
  const refresh = res.refresh ?? { status: "failed" as const, http_response: null };
  return done(res.code === "mcp_oauth_reauth_required" ? "invalid" : "unknown", mcpProbe, { http_response: refresh.http_response, status: refresh.status });
}

// ---- Sessions ----

/** The session document's record of its vaults: the ids and what each MCP server is bound to (no secret). */
export interface SessionVaults {
  ids: string[];
  /** Server name → `credential id@updated_at` (`bindingFingerprint`). */
  bound: Record<string, string>;
  /** `environment_variable` credentials in the session's sandbox: secret_name → credential id (`envBindingFingerprint`). */
  env?: Record<string, string>;
}

/** `vault_ids` on `POST /v1/sessions`: validated (404 for an unknown vault, 400 for an archived one). */
export function sessionVaultIds(cma: VaultCtx, raw: unknown): Promise<string[]> {
  return resolveSessionVaults(vaultScope(cma), raw);
}

/**
 * The session agent's MCP servers with the vault credentials of `vaultIds` applied (first vault with a URL match wins,
 * as at Anthropic), and the binding to record. `previous` names servers bound before, whose header is removed when
 * they no longer match.
 */
export async function withVaultCredentials(
  cma: VaultCtx,
  vaultIds: string[],
  servers: McpServerSpec[],
  previous: Record<string, string> = {},
): Promise<{ servers: McpServerSpec[]; bound: Record<string, string> }> {
  const s = vaultScope(cma);
  const bound = await bindSessionCredentials(s, vaultIds, servers.map((m) => ({ name: m.name, url: m.url })), { rule: "first", strict: false });
  return { servers: applyVaultHeaders(servers, await bearerHeaders(s, bound), Object.keys(previous), vaultOAuthRefs(s, bound)), bound: bindingFingerprint(bound) };
}

/**
 * A multiagent session records its roster definitions' bindings in the same map, keyed `<definition slug>/<server>`
 * (server names never contain `/`); the coordinator's keys are bare server names.
 */
export function prefixBinding(slug: string, bound: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(bound).map(([name, fp]) => [`${slug}/${name}`, fp]));
}

/** The part of a recorded binding that belongs to `slug` (a roster definition) or, with null, to the coordinator. */
export function bindingOf(bound: Record<string, string>, slug: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, fp] of Object.entries(bound)) {
    const at = key.indexOf("/");
    if (slug === null ? at < 0 : key.slice(0, at) === slug && at > 0) out[slug === null ? key : key.slice(at + 1)] = fp;
  }
  return out;
}

/** Whether the session's vault binding changed since it was recorded (a credential rotated, archived, added or deleted). */
export async function vaultBindingChanged(cma: VaultCtx, vaults: SessionVaults, servers: Array<{ name: string; url: string }>): Promise<boolean> {
  const bound = await bindSessionCredentials(vaultScope(cma), vaults.ids, servers, { rule: "first", strict: false });
  return JSON.stringify(bindingFingerprint(bound)) !== JSON.stringify(vaults.bound);
}

/**
 * The `environment_variable` credentials of `vaultIds` for the session agent's sandbox (first vault with a name wins,
 * as for MCP URLs), as the agent's `egressSecrets` (placeholders kept from `previous` for the same credential), and
 * the binding to record.
 */
export async function withVaultEnv(
  cma: VaultCtx,
  vaultIds: string[],
  previous: readonly EgressSecretBinding[] = [],
): Promise<{ egressSecrets: EgressSecretBinding[]; env: Record<string, string> }> {
  const s = vaultScope(cma);
  const bound = await bindSessionEnvCredentials(s, vaultIds, { rule: "first", strict: false });
  return { egressSecrets: egressBindingsFor(s, bound, previous), env: envBindingFingerprint(bound) };
}

/** Whether the session's environment variable credentials changed since recorded (one added, archived or deleted). */
export async function vaultEnvChanged(cma: VaultCtx, vaults: SessionVaults): Promise<boolean> {
  const bound = await bindSessionEnvCredentials(vaultScope(cma), vaults.ids, { rule: "first", strict: false });
  return JSON.stringify(envBindingFingerprint(bound)) !== JSON.stringify(vaults.env ?? {});
}
