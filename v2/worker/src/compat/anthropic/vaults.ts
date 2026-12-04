import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import { json } from "../../api/support.ts";
import { openSecretBound, vaultSecret } from "../../crypto.ts";
import type { EgressSecretBinding, InjectionLocation } from "../../lib/egress-secrets.ts";
import type { AuthContext, Env, McpServerSpec } from "../../types.ts";
import { isObject, type Json } from "../schema.ts";
import { askVaultOAuthToken, credentialAad, probeMcpServer } from "../vault-oauth.ts";
import { emitCmaWebhooksLater, type CmaWebhookEvent } from "./webhook-events.ts";
import {
  allCredentials,
  credentialEvent,
  applyVaultHeaders,
  archiveCredential,
  archiveVault,
  bearerHeaders,
  bindingFingerprint,
  bindSessionCredentials,
  bindSessionEnvCredentials,
  egressBindingsFor,
  envBindingFingerprint,
  getCredential,
  readVault,
  registerVaultCrudRoutes,
  renderCredential,
  renderVault,
  resolveSessionVaults,
  runVault,
  vaultFailureCause,
  vaultOAuthRefs,
  vaultRouteId,
  type CredentialRecord,
  type TenantStub,
  type VaultRouteHandler,
  type VaultScope,
} from "../vaults.ts";
import { compatError, compatIO, invalid, notFound, toCompatFailure, type CompatFailure } from "./errors.ts";
import { newId, normalizeMetadata } from "./mapping.ts";
import type { AddCompatRoute, AuthenticatedEffectRoute, CompatRequest as C } from "./routes.ts";

/** What a vault route needs of the facade's request context (`Cma` in routes.ts). */
export interface VaultCtx {
  env: Env;
  auth: AuthContext;
  tenant: TenantStub;
  exec?: { waitUntil(p: Promise<unknown>): void };
}

export function vaultScope(cma: VaultCtx): VaultScope {
  return {
    env: cma.env,
    tenantId: cma.auth.tenantId,
    tenant: cma.tenant,
    prefix: "cma",
    // Managed Agents webhooks for vault routes (`webhook-events.ts`), raised after the response.
    events: (events) => emitCmaWebhooksLater(cma.env, cma.exec, cma.auth.tenantId, events as CmaWebhookEvent[]),
    errors: {
      invalid: (m) => invalid(m),
      notFound: (kind, id) => notFound(kind === "vault" ? "Vault" : "Credential", id),
      conflict: (m) => compatError(409, "invalid_request_error", m),
      unavailable: (m) => compatError(503, "overloaded_error", m),
    },
  };
}

/**
 * `injection_location` as Anthropic documents it. On create: omitted, both locations; an object, its omitted fields are
 * false. On update: each given field replaces the stored one. An explicit null (object or field) is a 400 ("omit the
 * field instead"), and so is a result with neither location.
 */
function parseInjectionLocation(raw: unknown, current: InjectionLocation | null): InjectionLocation {
  if (raw === undefined) return current ?? { header: true, body: true };
  if (raw === null) throw invalid("auth.injection_location cannot be null; omit the field instead");
  if (!isObject(raw)) throw invalid("auth.injection_location must be an object with boolean header and body");
  for (const k of Object.keys(raw)) if (k !== "header" && k !== "body") throw invalid(`auth.injection_location.${k} is not a field`);
  const field = (k: "header" | "body"): boolean => {
    const v = raw[k];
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
  if (raw == null) {
    if (required) throw invalid(`${field} is required`);
    return raw;
  }
  if (typeof raw !== "string" || !raw.trim() || raw.length > 255) throw invalid(`${field} must be a string of 1 to 255 characters`);
  return raw;
}

interface Helpers {
  route: AuthenticatedEffectRoute<VaultCtx>;
  READ: string;
  WRITE: string;
  readJson: (c: C) => Effect.Effect<Json, CompatFailure>;
  limitParam: (c: C, def?: number, max?: number) => number;
  pageParam: (c: C) => string | undefined;
  boolParam: (c: C, name: string) => boolean;
}

export function registerVaultRoutes(add: AddCompatRoute, h: Helpers): void {
  const { route, READ, WRITE } = h;
  const authorize = (scope: string, handle: VaultRouteHandler<C>) => route(scope, (c, cma) =>
    handle(vaultScope(cma), c).pipe(Effect.mapError((error) => toCompatFailure(vaultFailureCause(error)))));
  registerVaultCrudRoutes<C>((method, path, handle) => {
    add(method, `/v1${path}`, authorize(method === "GET" ? READ : WRITE, handle));
  }, {
    readBody: h.readJson,
    id: (kind) => newId(kind === "vault" ? "vlt" : "vcrd"),
    name: (body, kind, mode) => displayName(body.display_name, "display_name", kind === "vault" && mode === "create"),
    metadata: normalizeMetadata,
    injectionLocation: parseInjectionLocation,
    listQuery: (c) => {
      const limit = h.limitParam(c, 20, 100);
      const includeArchived = h.boolParam(c, "include_archived");
      return { limit, after: h.pageParam(c), order: "desc", keep: (item) => includeArchived || !item.archived_at };
    },
    json,
  });

  const vault = (s: VaultScope, c: C) => readVault(s, vaultRouteId(s, c, "vault"));
  const credential = (s: VaultScope, c: C) => getCredential(s, vaultRouteId(s, c, "vault"), vaultRouteId(s, c, "credential"));
  add("POST", "/v1/vaults/:id/archive", authorize(WRITE, Effect.fn("Vault.archiveRoute")(function*(s: VaultScope, c: C) {
    const current = yield* vault(s, c);
    if (current.archived_at) return json(renderVault(s, current));
    const creds = (yield* allCredentials(s, current.id)).filter((cr) => !cr.archived_at);
    const archived = yield* archiveVault(s, current);
    s.events?.([{ type: "vault.archived", id: current.id }, ...creds.map((cr) => credentialEvent("vault_credential.archived", cr))]);
    return json(renderVault(s, archived));
  })));
  add("POST", "/v1/vaults/:id/credentials/:cid/archive", authorize(WRITE, Effect.fn("Vault.archiveCredentialRoute")(function*(s: VaultScope, c: C) {
    const cred = yield* credential(s, c);
    const archived = yield* archiveCredential(s, cred);
    if (!cred.archived_at) s.events?.([credentialEvent("vault_credential.archived", cred)]);
    return json(renderCredential(s, archived));
  })));
  add("POST", "/v1/vaults/:id/credentials/:cid/mcp_oauth_validate", authorize(WRITE, Effect.fn("Vault.validateOAuth")(function*(s: VaultScope, c: C) {
    return json(yield* validateOAuthCredential(s, yield* credential(s, c)));
  })));
  add("*", "/v1/vaults/*", route(READ, (c) => Effect.fail(
    compatError(404, "not_found_error", `Route not found: ${c.raw.method} ${c.path.slice(0, 200)}`),
  )));
}

/**
 * `BetaManagedAgentsCredentialValidation`: one MCP `initialize` with the stored access token. On a 401 (or a 403
 * asking for more scope) the refresh token is exchanged, as Anthropic does, even when an earlier refresh marked the
 * credential as needing re-authorization (a success clears the mark). The verdict follows Anthropic's: `valid` when
 * the server accepted the token; `invalid` when it rejected it and no refresh recovered it (none configured, or the
 * token endpoint refused); `unknown` for a network error, a server error, a transient token endpoint failure, or a
 * refresh that succeeded (the new token is not tested). Captured bodies are truncated and scrubbed of secrets.
 */
const validateOAuthCredential = Effect.fn("Vault.probeOAuthCredential")(function*(s: VaultScope, cred: CredentialRecord) {
  if (cred.auth_type !== "mcp_oauth") throw invalid(`Credential '${cred.id}' is not an mcp_oauth credential`);
  const base = { credential_id: cred.id, has_refresh_token: Boolean(cred.oauth?.refresh && cred.oauth.sealed_refresh), type: "vault_credential_validation", vault_id: cred.vault_id };
  const done = (status: "valid" | "invalid" | "unknown", mcpProbe: Json | null, refresh: Json | null) =>
    ({ ...base, mcp_probe: mcpProbe, refresh, status, validated_at: new Date().toISOString() });
  if (cred.archived_at || !cred.sealed) return done("invalid", null, null);
  const sealed = cred.sealed;
  const token = yield* compatIO(() => openSecretBound(sealed, vaultSecret(s.env), credentialAad(s.tenantId, s.prefix, cred.id)));
  const probe = yield* probeMcpServer(s.env, cred.mcp_server_url, `Bearer ${token}`, fetch).pipe(Effect.provide(FetchHttpClient.layer));
  if (probe.ok) return done("valid", null, null);
  const mcpProbe = { http_response: probe.http, method: "initialize" };
  if (!probe.unauthorized) return done("unknown", mcpProbe, null);
  if (!base.has_refresh_token) return done("invalid", mcpProbe, { http_response: null, status: "no_refresh_token" });
  const res = yield* askVaultOAuthToken(s.tenant, {
    facade: s.prefix,
    credentialId: cred.id,
    tenantId: s.tenantId,
    reason: "validate",
  });
  if (res.ok) return done("unknown", mcpProbe, { http_response: null, status: "succeeded" });
  const refresh = res.refresh ?? { status: "failed" as const, http_response: null };
  return done(res.code === "mcp_oauth_reauth_required" ? "invalid" : "unknown", mcpProbe, { http_response: refresh.http_response, status: refresh.status });
});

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
  return runVault(resolveSessionVaults(vaultScope(cma), raw));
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
  return runVault(Effect.gen(function*() {
    const bound = yield* bindSessionCredentials(s, vaultIds, servers, { rule: "first", strict: false });
    const headers = yield* bearerHeaders(s, bound);
    return { servers: applyVaultHeaders(servers, headers, Object.keys(previous), vaultOAuthRefs(s, bound)), bound: bindingFingerprint(bound) };
  }));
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
  const bound = await runVault(bindSessionCredentials(vaultScope(cma), vaults.ids, servers, { rule: "first", strict: false }));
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
  const bound = await runVault(bindSessionEnvCredentials(s, vaultIds, { rule: "first", strict: false }));
  return { egressSecrets: egressBindingsFor(s, bound, previous), env: envBindingFingerprint(bound) };
}

/** Whether the session's environment variable credentials changed since recorded (one added, archived or deleted). */
export async function vaultEnvChanged(cma: VaultCtx, vaults: SessionVaults): Promise<boolean> {
  const bound = await runVault(bindSessionEnvCredentials(vaultScope(cma), vaults.ids, { rule: "first", strict: false }));
  return JSON.stringify(envBindingFingerprint(bound)) !== JSON.stringify(vaults.env ?? {});
}
