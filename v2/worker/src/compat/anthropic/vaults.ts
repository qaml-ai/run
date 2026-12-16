import { assertScope, CREDENTIAL_SCOPES } from "../../lib/scopes.ts";
/**
 * Managed Agents vaults (`/anthropic/v1/vaults`, `…/credentials`) in the shapes of `@anthropic-ai/sdk` 1.14.0
 * (`resources/beta/vaults/`), on the shared vault core (`compat/vaults.ts`) and route layer (`compat/vault-routes.ts`).
 */
import type { Context, Hono } from "hono";
import type { AuthContext, Env, McpServerSpec } from "../../types.ts";
import {
  applyVaultHeaders, archiveCredential, archiveVault, bearerHeaders, bindingFingerprint, bindSessionCredentials,
  bindSessionEnvCredentials, getCredential, getVault, listCredentials,
  resolveSessionVaults, vaultOAuthRefs, vaultWagRefs, type CredentialRecord, type TenantStub, type VaultErrors, type VaultRecord, type VaultScope,
} from "../vaults.ts";
import { checkVaultBindingChanged, checkVaultEnvChanged, createSharedVaultOps, createVaultScope, registerSharedVaultRoutes, renderCredentialAuth, validateVaultId, type SharedVaultOpsConfig } from "../vault-routes.ts";
import type { EgressSecretBinding, InjectionLocation } from "../../lib/egress-secrets.ts";
import { CompatError, invalid, notFound } from "./errors.ts";
import { emitCmaWebhooks, type CmaWebhookEvent } from "./webhook-events.ts";
import { newId, normalizeMetadata, type Json } from "./mapping.ts";
import { askVaultOAuthToken, probeMcpServer } from "../vault-oauth.ts";
import { openCredentialValue } from "../../credentials/store.ts";
import { egressBindingsFor, envBindingFingerprint } from "../../credentials/bindings.ts";

type C = Context<{ Bindings: Env }>;

/** What a vault route needs of the facade's request context (`Cma` in routes.ts). */
export interface VaultCtx { env: Env; auth: AuthContext; tenant: TenantStub; exec?: { waitUntil(p: Promise<unknown>): void } }

const vaultHook = (cma: VaultCtx, events: CmaWebhookEvent[]) => emitCmaWebhooks(cma.env, cma.auth.tenantId, events);
const credentialEvent = (type: CmaWebhookEvent["type"], cred: CredentialRecord): CmaWebhookEvent => ({ type, id: cred.id, extra: { vault_id: cred.vault_id } });
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

const CMA_ERRORS: VaultErrors = {
  invalid: (m) => invalid(m),
  notFound: (kind, id) => notFound(kind === "vault" ? "Vault" : "Credential", id),
  conflict: (m) => new CompatError(409, "invalid_request_error", m),
  unavailable: (m) => new CompatError(503, "overloaded_error", m),
};

export const vaultScope = (cma: VaultCtx): VaultScope => createVaultScope(cma, "cma", CMA_ERRORS);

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

export function renderVault(v: VaultRecord): Json {
  return { id: v.id, archived_at: iso(v.archived_at), created_at: iso(v.created_at), display_name: v.name ?? "", metadata: v.metadata, type: "vault", updated_at: iso(v.updated_at) };
}

/** `BetaManagedAgentsCredential`: the auth's type, URL and (OAuth) its public refresh settings, never a secret. */
export function renderCredential(c: CredentialRecord): Json {
  return {
    id: c.id, archived_at: iso(c.archived_at), auth: renderCredentialAuth(c, { includeInjectionLocation: true }),
    created_at: iso(c.created_at), display_name: c.name, metadata: c.metadata, type: "vault_credential",
    updated_at: iso(c.updated_at), vault_id: c.vault_id,
  };
}

/** `injection_location` as Anthropic documents it (omitted on create -> both; omitted fields -> false; update merges). */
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

function displayName(raw: unknown, field: string, required: boolean): string | null | undefined {
  if (raw === undefined) { if (required) throw invalid(`${field} is required`); return undefined; }
  if (raw === null) { if (required) throw invalid(`${field} is required`); return null; }
  if (typeof raw !== "string" || !raw.trim() || raw.length > 255) throw invalid(`${field} must be a string of 1 to 255 characters`);
  return raw;
}

interface Helpers {
  route: (scope: string, handler: (c: C, cma: VaultCtx) => Promise<Response>) => (c: C) => Promise<Response>;
  READ: string; WRITE: string;
  readJson: (c: C) => Promise<Json>;
  limitParam: (c: C, def?: number, max?: number) => number;
  pageParam: (c: C) => string | undefined;
  boolParam: (c: C, name: string) => boolean;
}

const CMA_VAULT_OPS_CONFIG: SharedVaultOpsConfig<VaultCtx> = {
  scope: vaultScope,
  newIds: { vault: () => newId("vlt"), credential: () => newId("vcrd") },
  nameField: "display_name",
  parseName: displayName,
  normalizeMetadata,
  renderVault,
  renderCredential,
  renderDeleted: (kind, id) => ({ id, type: kind === "vault" ? "vault_deleted" : "vault_credential_deleted" }),
  authOpts: {
    futureExpiry: true, wildcards: true, quotedErrors: false,
    oauth: { futureExpiry: true, clearExpiryOnNewToken: false, emptyStringClearsScope: true, enforceAuthMethodMatch: false, quotedErrors: false },
    parseInjection: parseInjectionLocation, refuseUrlChange: true, wag: true, vaultNameRequired: true, refuseArchivedVaultUpdate: true,
    ignoreNullVaultNameUpdate: true, mergeMetadata: true, credentialNameRequired: false, allowCredentialNameUpdate: true,
  },
  hooks: {
    onVaultCreated: (cma, vault) => vaultHook(cma, [{ type: "vault.created", id: vault.id }]),
    onVaultDelete: async (cma, s, vault) => {
      const creds = await vaultCredentials(s, vault.id, false);
      return () => vaultHook(cma, [{ type: "vault.deleted", id: vault.id }, ...creds.map((cr) => credentialEvent("vault_credential.deleted", cr))]);
    },
    onCredentialCreated: (cma, cred) => vaultHook(cma, [credentialEvent("vault_credential.created", cred)]),
    onCredentialDeleted: (cma, cred) => vaultHook(cma, [credentialEvent("vault_credential.deleted", cred)]),
  },
};

export const cmaVaultOps = createSharedVaultOps(CMA_VAULT_OPS_CONFIG);

export function cmaVaultListQuery(opts: { includeArchived?: boolean; limit?: number; cursor?: string } = {}) {
  const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 20)));
  const includeArchived = Boolean(opts.includeArchived);
  return {
    limit,
    cursor: opts.cursor,
    order: "desc" as const,
    cursorStyle: "page" as const,
    keep: (item: { archived_at: number | null; metadata: Record<string, string> }) => includeArchived || !item.archived_at,
    formatPage: (data: Json[], nextCursor: string | null) => ({ data, next_page: nextCursor }),
  };
}

export async function archiveCmaVault(cma: VaultCtx, rawVaultId: string): Promise<Json> {
  const s = vaultScope(cma);
  const vault = await getVault(s, validateVaultId(s, rawVaultId, "vault"));
  if (vault.archived_at) return renderVault(vault);
  const creds = await vaultCredentials(s, vault.id, true);
  const archived = await archiveVault(s, vault);
  await vaultHook(cma, [{ type: "vault.archived", id: vault.id }, ...creds.map((cr) => credentialEvent("vault_credential.archived", cr))]);
  return renderVault(archived);
}

export async function archiveCmaCredential(cma: VaultCtx, rawVaultId: string, rawCredId: string): Promise<Json> {
  const s = vaultScope(cma);
  const cred = await getCredential(s, validateVaultId(s, rawVaultId, "vault"), validateVaultId(s, rawCredId, "credential"));
  const archived = await archiveCredential(s, cred);
  if (!cred.archived_at) await vaultHook(cma, [credentialEvent("vault_credential.archived", cred)]);
  return renderCredential(archived);
}

export async function validateCmaCredential(cma: VaultCtx, vaultId: string, credentialId: string): Promise<Json> {
  const s = vaultScope(cma);
  return validateOAuthCredential(s, await getCredential(s, validateVaultId(s, vaultId, "vault"), validateVaultId(s, credentialId, "credential")));
}

export function registerVaultRoutes(app: Hono<{ Bindings: Env }>, h: Helpers): void {
  const { READ, WRITE } = h;
  const route: Helpers["route"] = (scope, handler) => h.route(scope, async (c, cma) => {
    assertScope(cma.auth, scope === READ ? CREDENTIAL_SCOPES : "credential:write");
    return handler(c, cma);
  });
  registerSharedVaultRoutes<VaultCtx>({
    ...CMA_VAULT_OPS_CONFIG,
    app,
    basePath: "/v1/vaults",
    readRoute: (fn) => route(READ, fn),
    writeRoute: (fn) => route(WRITE, fn),
    readBody: (c) => h.readJson(c),
    parseListQuery: (c) =>
      cmaVaultListQuery({
        includeArchived: h.boolParam(c, "include_archived"),
        limit: h.limitParam(c, 20, 100),
        cursor: h.pageParam(c),
      }),
  });

  app.post("/v1/vaults/:id/archive", route(WRITE, async (c, cma) =>
    c.json(await archiveCmaVault(cma, c.req.param("id") ?? "")),
  ));
  app.post("/v1/vaults/:id/credentials/:cid/archive", route(WRITE, async (c, cma) =>
    c.json(await archiveCmaCredential(cma, c.req.param("id") ?? "", c.req.param("cid") ?? "")),
  ));
  app.post("/v1/vaults/:id/credentials/:cid/mcp_oauth_validate", route(WRITE, async (c, cma) => {
    return c.json(await validateCmaCredential(cma, c.req.param("id") ?? "", c.req.param("cid") ?? ""));
  }));
  app.all("/v1/vaults/*", route(READ, async (c) => {
    throw new CompatError(404, "not_found_error", `Route not found: ${c.req.method} ${c.req.path.slice(0, 200)}`);
  }));
}

/**
 * `BetaManagedAgentsCredentialValidation`: one MCP `initialize` with the stored access token (refreshing on 401/403).
 * Verdict is `valid`, `invalid`, or `unknown`; captured bodies are truncated and scrubbed of secrets.
 */
async function validateOAuthCredential(s: VaultScope, cred: CredentialRecord): Promise<Json> {
  if (cred.auth_type !== "mcp_oauth") throw invalid(`Credential '${cred.id}' is not an mcp_oauth credential`);
  const base = { credential_id: cred.id, has_refresh_token: Boolean(cred.oauth?.refresh && cred.oauth.sealed_refresh), type: "vault_credential_validation", vault_id: cred.vault_id };
  const done = (status: "valid" | "invalid" | "unknown", mcpProbe: Json | null, refresh: Json | null) =>
    ({ ...base, mcp_probe: mcpProbe, refresh, status, validated_at: new Date().toISOString() });
  if (cred.archived_at || !cred.sealed) return done("invalid", null, null);
  const token = await openCredentialValue(s.env, s.tenantId, s.prefix, cred.id, cred.sealed);
  const probe = await probeMcpServer(s.env, cred.mcp_server_url, `Bearer ${token}`);
  if (probe.ok) return done("valid", null, null);
  const mcpProbe = { http_response: probe.http, method: "initialize" };
  if (!probe.unauthorized) return done("unknown", mcpProbe, null);
  if (!base.has_refresh_token) return done("invalid", mcpProbe, { http_response: null, status: "no_refresh_token" });
  const res = await askVaultOAuthToken(s.tenant as unknown as Parameters<typeof askVaultOAuthToken>[0], {
    facade: s.prefix, credentialId: cred.id, tenantId: s.tenantId, reason: "validate",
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

/** The session agent's MCP servers with the vault credentials of `vaultIds` applied (first match wins). */
export async function withVaultCredentials(
  cma: VaultCtx, vaultIds: string[], servers: McpServerSpec[], previous: Record<string, string> = {},
): Promise<{ servers: McpServerSpec[]; bound: Record<string, string> }> {
  const s = vaultScope(cma);
  const bound = await bindSessionCredentials(s, vaultIds, servers.map((m) => ({ name: m.name, url: m.url })), { rule: "first", strict: false });
  return { servers: applyVaultHeaders(servers, await bearerHeaders(s, bound), Object.keys(previous), vaultOAuthRefs(s, bound), vaultWagRefs(s, bound)), bound: bindingFingerprint(bound) };
}

/** A multiagent session records roster definitions' bindings under `<definition slug>/<server>`. */
export function prefixBinding(slug: string, bound: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(bound).map(([name, fp]) => [`${slug}/${name}`, fp]));
}

/** The part of a recorded binding belonging to `slug` (or, with null, the coordinator). */
export function bindingOf(bound: Record<string, string>, slug: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, fp] of Object.entries(bound)) {
    const at = key.indexOf("/");
    if (slug === null ? at < 0 : key.slice(0, at) === slug && at > 0) out[slug === null ? key : key.slice(at + 1)] = fp;
  }
  return out;
}

/** Whether the session's vault binding changed since it was recorded. */
export function vaultBindingChanged(cma: VaultCtx, vaults: SessionVaults, servers: Array<{ name: string; url: string }>): Promise<boolean> {
  return checkVaultBindingChanged(vaultScope(cma), vaults, servers, "first");
}

/** The `environment_variable` credentials of `vaultIds` for the session agent's sandbox (first match wins). */
export async function withVaultEnv(
  cma: VaultCtx, vaultIds: string[], previous: readonly EgressSecretBinding[] = [],
): Promise<{ egressSecrets: EgressSecretBinding[]; env: Record<string, string> }> {
  const s = vaultScope(cma);
  const bound = await bindSessionEnvCredentials(s, vaultIds, { rule: "first", strict: false });
  return { egressSecrets: egressBindingsFor(s, bound, previous), env: envBindingFingerprint(bound) };
}

/** Whether the session's environment variable credentials changed since recorded. */
export function vaultEnvChanged(cma: VaultCtx, vaults: SessionVaults): Promise<boolean> {
  return checkVaultEnvChanged(vaultScope(cma), vaults.ids, vaults.env, "first");
}
