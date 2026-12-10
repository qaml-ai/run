/**
 * Shared vault & credential route registration, OAuth patch parsing, auth rendering, filtered pagination,
 * scope construction, and session change checks for `/anthropic/v1/vaults` and `/openai/v1/vaults` (`compat/vaults.ts`).
 */
import type { Context, Hono } from "hono";
import type { InjectionLocation } from "../lib/egress-secrets.ts";
import type { Env } from "../types.ts";
import {
  bindingFingerprint, bindSessionCredentials, bindSessionEnvCredentials, createCredential, deleteCredential,
  deleteVault, envBindingFingerprint, getCredential, getVault, listCredentials, listVaults, parseBearerToken,
  parseCredentialNetworking, parseExpiresAt, parseMcpServerUrl, parseOAuthCreate, parseSecretName, putVault,
  renderRefresh, updateCredential, type CredentialRecord, type OAuthPatch, type SessionMcpServer, type TenantStub,
  type VaultErrors, type VaultRecord, type VaultScope, mcpUrlKey,
} from "./vaults.ts";
import { WAG_AUTH_FIELDS, parseWagAuth } from "../credentials/wag.ts";

type C = Context<{ Bindings: Env }>;
type Json = Record<string, unknown>;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const msg = (quoted: boolean, field: string, plain: string, qPlain = plain) => (quoted ? `\`${field}\` ${qPlain}.` : `${field} ${plain}`);

export const createVaultScope = (
  ctx: { env: Env; auth: { tenantId: string }; tenant: TenantStub }, prefix: "cma" | "oai", errors: VaultErrors,
): VaultScope => ({ env: ctx.env, tenantId: ctx.auth.tenantId, tenant: ctx.tenant, prefix, errors });

export function validateVaultId(s: VaultScope, rawId: string, kind: "vault" | "credential"): string {
  if (!ID_RE.test(rawId)) throw s.errors.notFound(kind, rawId);
  return rawId;
}

export function vaultParamId(c: C, s: VaultScope, key: "id" | "cid", kind: "vault" | "credential"): string {
  return validateVaultId(s, c.req.param(key) ?? "", kind);
}

export interface OAuthPatchOpts {
  futureExpiry: boolean; clearExpiryOnNewToken: boolean; emptyStringClearsScope: boolean;
  enforceAuthMethodMatch: boolean; quotedErrors?: boolean;
}

/** Parses an `mcp_oauth` update `auth` block under vendor-specific expiry, scope, and method rules. */
export function parseOAuthPatch(s: VaultScope, cred: CredentialRecord, auth: Json, opts: OAuthPatchOpts): OAuthPatch {
  const q = Boolean(opts.quotedErrors);
  const patch: OAuthPatch = {};
  if (auth.access_token !== undefined && auth.access_token !== null) patch.accessToken = parseBearerToken(s, auth.access_token, "auth.access_token");
  const exp = parseExpiresAt(s, auth.expires_at, "auth.expires_at", opts.futureExpiry);
  if (exp !== undefined) patch.expiresAt = exp;
  else if (opts.clearExpiryOnNewToken && patch.accessToken !== undefined) patch.expiresAt = null;
  const r = auth.refresh;
  if (r !== undefined && r !== null) {
    if (typeof r !== "object" || Array.isArray(r)) throw s.errors.invalid(msg(q, "auth.refresh", "must be an object"), "auth.refresh");
    const refresh = r as Json;
    for (const locked of ["token_endpoint", "client_id", "resource"]) {
      if (refresh[locked] !== undefined) {
        throw s.errors.invalid(msg(q, `auth.refresh.${locked}`, "cannot be changed: archive the credential and create a new one", "cannot be changed; create a new credential"), `auth.refresh.${locked}`);
      }
    }
    if (refresh.refresh_token !== undefined && refresh.refresh_token !== null) patch.refreshToken = parseBearerToken(s, refresh.refresh_token, "auth.refresh.refresh_token");
    if (opts.emptyStringClearsScope && refresh.scope !== undefined && refresh.scope !== null) {
      if (typeof refresh.scope !== "string" || refresh.scope.length > 4096 || /[\r\n\0]/.test(refresh.scope)) throw s.errors.invalid("auth.refresh.scope must be a string", "auth.refresh.scope");
      patch.scope = refresh.scope === "" ? null : refresh.scope;
    } else if (!opts.emptyStringClearsScope && refresh.scope !== undefined) {
      if (refresh.scope !== null && (typeof refresh.scope !== "string" || !refresh.scope || refresh.scope.length > 4096 || /[\r\n\0]/.test(refresh.scope))) {
        throw s.errors.invalid("`auth.refresh.scope` must be a non-empty string or null.", "auth.refresh.scope");
      }
      patch.scope = refresh.scope as string | null;
    }
    const tea = refresh.token_endpoint_auth as Json | undefined | null;
    if (tea !== undefined && tea !== null) {
      if (typeof tea !== "object" || Array.isArray(tea) || (tea.type !== "client_secret_basic" && tea.type !== "client_secret_post")) {
        throw s.errors.invalid(msg(q, "auth.refresh.token_endpoint_auth.type", "must be client_secret_basic or client_secret_post"), "auth.refresh.token_endpoint_auth.type");
      }
      if (opts.enforceAuthMethodMatch && cred.oauth?.refresh && tea.type !== cred.oauth.refresh.token_endpoint_auth) {
        throw s.errors.invalid(`\`auth.refresh.token_endpoint_auth.type\` must be the credential's method (${cred.oauth.refresh.token_endpoint_auth}).`, "auth.refresh.token_endpoint_auth.type");
      }
      if (tea.client_secret !== undefined && tea.client_secret !== null) patch.clientSecret = parseBearerToken(s, tea.client_secret, "auth.refresh.token_endpoint_auth.client_secret");
    }
  }
  return patch;
}

/** Public `auth` object rendered on a credential read (never a secret). */
export function renderCredentialAuth(c: CredentialRecord, opts: { includeInjectionLocation: boolean }): Json {
  if (c.auth_type === "mcp_oauth") {
    return { type: "mcp_oauth", expires_at: c.oauth?.expires_at ? new Date(c.oauth.expires_at).toISOString() : null, mcp_server_url: c.mcp_server_url, refresh: renderRefresh(c) };
  }
  if (c.auth_type === "wag") {
    // Archived: Anthropic's shape has no scope, aud_tenant or issuer.
    if (c.archived_at) return { type: "wag", mcp_server_url: c.mcp_server_url };
    return { type: "wag", mcp_server_url: c.mcp_server_url, scope: c.wag?.scope ?? null, aud_tenant: c.wag?.aud_tenant ?? null, issuer: c.wag?.issuer ?? null };
  }
  if (c.auth_type === "environment_variable") {
    return {
      type: "environment_variable", secret_name: c.secret_name ?? "", networking: c.networking ?? { type: "limited", allowed_hosts: [] },
      ...(opts.includeInjectionLocation ? { injection_location: { body: c.injection_location?.body ?? false, header: c.injection_location?.header ?? true } } : {}),
    };
  }
  return { type: "static_bearer", mcp_server_url: c.mcp_server_url };
}

/** Reads pages until `limit` matching items are collected (filters apply after each read). */
export async function paginatedVaultList<T extends { id: string; archived_at: number | null; metadata: Record<string, string> }>(opts: {
  limit: number; cursor: string | null | undefined; order: "asc" | "desc"; cursorStyle: "page" | "id";
  keep: (item: T) => boolean;
  read: (o: { limit: number; after?: string; afterId?: string | null; order: "asc" | "desc" }) => Promise<{ items: T[]; next: string | null }>;
}): Promise<{ items: T[]; nextCursor: string | null; hasMore: boolean }> {
  const items: T[] = [];
  if (opts.cursorStyle === "page") {
    let after = opts.cursor ?? undefined;
    for (let i = 0; i < 20 && items.length < opts.limit; i++) {
      const page = await opts.read({ limit: opts.limit - items.length, after, order: opts.order });
      for (const item of page.items) if (opts.keep(item)) items.push(item);
      after = page.next ?? undefined;
      if (!page.next) break;
    }
    const nextCursor = items.length >= opts.limit ? (after ?? null) : null;
    return { items, nextCursor, hasMore: nextCursor !== null };
  }
  let afterId = opts.cursor ?? null;
  for (let i = 0; i < 20; i++) {
    const page = await opts.read({ afterId, limit: 100, order: opts.order });
    for (const item of page.items) {
      if (!opts.keep(item)) continue;
      if (items.length === opts.limit) return { items, nextCursor: items.at(-1)?.id ?? null, hasMore: true };
      items.push(item);
    }
    if (!page.next || page.items.length === 0) break;
    afterId = page.items.at(-1)!.id;
  }
  return { items, nextCursor: null, hasMore: false };
}

export interface VaultListQuerySpec {
  limit: number;
  cursor: string | null | undefined;
  order: "asc" | "desc";
  cursorStyle: "page" | "id";
  keep: (item: { archived_at: number | null; metadata: Record<string, string> }) => boolean;
  formatPage: (data: Json[], nextCursor: string | null, hasMore: boolean) => Json;
}

export interface SharedVaultOpsConfig<T> {
  scope: (ctx: T) => VaultScope;
  newIds: { vault: () => string; credential: () => string };
  nameField: "display_name" | "name";
  parseName: (raw: unknown, field: string, required: boolean) => string | null | undefined;
  normalizeMetadata: (raw: unknown, base?: Record<string, string>) => Record<string, string>;
  renderVault: (v: VaultRecord) => Json;
  renderCredential: (c: CredentialRecord) => Json;
  renderDeleted: (kind: "vault" | "credential", id: string) => Json;
  authOpts: {
    futureExpiry: boolean; wildcards: boolean; quotedErrors: boolean; oauth: OAuthPatchOpts;
    parseInjection?: (raw: unknown, current: InjectionLocation | null) => InjectionLocation;
    strictEnvAuth?: boolean; refuseUrlChange?: boolean; requireTokenOnUpdate?: boolean;
    /** The facade offers the core's `wag` credentials (Claude Managed Agents; OpenAI has no such type). */
    wag?: boolean;
    vaultNameRequired: boolean; refuseArchivedVaultUpdate?: boolean; ignoreNullVaultNameUpdate?: boolean;
    mergeMetadata?: boolean; credentialNameRequired: boolean; allowCredentialNameUpdate?: boolean;
  };
  hooks?: {
    onVaultCreated?: (ctx: T, vault: VaultRecord) => void | Promise<unknown>;
    onVaultDelete?: (ctx: T, s: VaultScope, vault: VaultRecord) => Promise<(() => void | Promise<unknown>) | void>;
    onCredentialCreated?: (ctx: T, cred: CredentialRecord) => void | Promise<unknown>;
    onCredentialDeleted?: (ctx: T, cred: CredentialRecord) => void | Promise<unknown>;
  };
}

export interface SharedVaultRoutesOpts<T> extends SharedVaultOpsConfig<T> {
  app: Hono<{ Bindings: Env }>; basePath: "/v1/vaults" | "/vaults";
  readRoute: (fn: (c: C, ctx: T) => Promise<Response>) => (c: C) => Promise<Response>;
  writeRoute: (fn: (c: C, ctx: T) => Promise<Response>) => (c: C) => Promise<Response>;
  readBody: (c: C) => Promise<Json>; respond?: (c: C, data: unknown) => Response;
  parseListQuery: (c: C) => VaultListQuerySpec;
}

function parseCreateCredentialInput<T>(s: VaultScope, body: Json, opts: SharedVaultOpsConfig<T>): Parameters<typeof createCredential>[2] {
  const auth = body.auth as Json | undefined;
  const a = opts.authOpts;
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) throw s.errors.invalid(msg(a.quotedErrors, "auth", "is required"), "auth");
  const id = opts.newIds.credential();
  const credName = (req: boolean) => opts.parseName(body[opts.nameField], opts.nameField, req);
  if (auth.type === "environment_variable") {
    if (a.strictEnvAuth) {
      for (const k of Object.keys(auth)) if (!["type", "secret_name", "secret_value", "networking"].includes(k)) throw s.errors.invalid(`Unknown parameter: 'auth.${k}'.`, `auth.${k}`);
    }
    const secretName = parseSecretName(s, auth.secret_name, "auth.secret_name");
    const networking = parseCredentialNetworking(s, auth.networking, "auth.networking", { wildcards: a.wildcards });
    const injection = a.parseInjection?.(auth.injection_location, null) ?? { header: true, body: false };
    const token = parseBearerToken(s, auth.secret_value, "auth.secret_value");
    return { id, name: (credName(a.credentialNameRequired) ?? null) as string | null, metadata: opts.normalizeMetadata(body.metadata), token, env: { secretName, networking, injection } };
  }
  if (auth.type === "wag" && a.wag) {
    // The core's `wag` kind (credentials/wag.ts): no secret, so nothing but these fields is accepted.
    for (const k of Object.keys(auth)) if (!(WAG_AUTH_FIELDS as readonly string[]).includes(k)) throw s.errors.invalid(`Unknown parameter: 'auth.${k}'.`, `auth.${k}`);
    const wag = parseWagAuth(s, auth, { env: s.env, prefix: "auth" });
    // The issuer is the tenant's: named by createCredential once the request is otherwise valid.
    return {
      id, name: (credName(a.credentialNameRequired) ?? null) as string | null, metadata: opts.normalizeMetadata(body.metadata),
      // parseWagAuth ran the SSRF guard on the URL already: only its matching key is computed here.
      url: { url: wag.url, key: mcpUrlKey(wag.url)! }, wag: { scope: wag.scope, aud_tenant: wag.audTenant },
    };
  }
  if (auth.type !== "static_bearer" && auth.type !== "mcp_oauth") {
    throw a.wag
      ? s.errors.invalid(msg(a.quotedErrors, "auth.type", "must be 'static_bearer', 'mcp_oauth', 'environment_variable' or 'wag'", "must be static_bearer, mcp_oauth, environment_variable or wag"), "auth.type")
      : s.errors.invalid(msg(a.quotedErrors, "auth.type", "must be 'static_bearer', 'mcp_oauth' or 'environment_variable'", "must be static_bearer, mcp_oauth or environment_variable"), "auth.type");
  }
  const name = a.credentialNameRequired ? (credName(true) as string) : undefined;
  const url = parseMcpServerUrl(s, auth.mcp_server_url, "auth.mcp_server_url");
  const common = { id, name: name ?? ((credName(false) ?? null) as string | null), metadata: opts.normalizeMetadata(body.metadata), url };
  return auth.type === "mcp_oauth" ? { ...common, oauth: parseOAuthCreate(s, auth, { futureExpiry: a.futureExpiry }) } : { ...common, token: parseBearerToken(s, auth.token, "auth.token") };
}

function parseUpdateCredentialPatch<T>(s: VaultScope, cred: CredentialRecord, body: Json, opts: SharedVaultOpsConfig<T>): Parameters<typeof updateCredential>[2] {
  const patch: Parameters<typeof updateCredential>[2] = {};
  const a = opts.authOpts;
  const locked = (field: string): never => {
    throw s.errors.invalid(msg(a.quotedErrors, field, "cannot be changed: archive the credential and create a new one", "cannot be changed; create a new credential"), field);
  };
  if (body.auth !== undefined && body.auth !== null) {
    const auth = body.auth as Json;
    if (typeof auth !== "object" || Array.isArray(auth)) throw s.errors.invalid(msg(a.quotedErrors, "auth", "must be an object"), "auth");
    if (auth.type !== cred.auth_type) {
      throw s.errors.invalid(msg(a.quotedErrors, "auth.type", `must match the credential's type ('${cred.auth_type}')`, `must be the credential's type (${cred.auth_type})`), "auth.type");
    }
    if (cred.auth_type === "wag") {
      // Every `wag` auth field is immutable (Anthropic): archive the credential and create a new one.
      for (const k of Object.keys(auth)) {
        if (k === "type") continue;
        if ((WAG_AUTH_FIELDS as readonly string[]).includes(k) || k === "issuer") locked(`auth.${k}`);
        throw s.errors.invalid(`Unknown parameter: 'auth.${k}'.`, `auth.${k}`);
      }
    } else if (cred.auth_type === "environment_variable") {
      if (a.strictEnvAuth) {
        for (const k of Object.keys(auth)) {
          if (k === "secret_name" || k === "networking") locked(`auth.${k}`);
          if (k !== "type" && k !== "secret_value") throw s.errors.invalid(`Unknown parameter: 'auth.${k}'.`, `auth.${k}`);
        }
        patch.token = parseBearerToken(s, auth.secret_value, "auth.secret_value");
      } else {
        if (auth.secret_name !== undefined) locked("auth.secret_name");
        if (auth.secret_value !== undefined && auth.secret_value !== null) patch.token = parseBearerToken(s, auth.secret_value, "auth.secret_value");
        if (auth.networking !== undefined && auth.networking !== null) patch.networking = parseCredentialNetworking(s, auth.networking, "auth.networking", { wildcards: a.wildcards });
        if (auth.injection_location !== undefined && a.parseInjection) patch.injection = a.parseInjection(auth.injection_location, cred.injection_location ?? { header: true, body: false });
      }
    } else {
      if (a.refuseUrlChange && auth.mcp_server_url !== undefined) locked("auth.mcp_server_url");
      if (cred.auth_type === "mcp_oauth") patch.oauth = parseOAuthPatch(s, cred, auth, a.oauth);
      else if (a.requireTokenOnUpdate || (auth.token !== undefined && auth.token !== null)) patch.token = parseBearerToken(s, auth.token, "auth.token");
    }
  }
  if (a.allowCredentialNameUpdate) {
    const name = opts.parseName(body[opts.nameField], opts.nameField, false);
    if (name !== undefined) patch.name = name;
  }
  if (body.metadata !== undefined) patch.metadata = opts.normalizeMetadata(body.metadata, a.mergeMetadata ? cred.metadata : undefined);
  return patch;
}

export function createSharedVaultOps<T>(opts: SharedVaultOpsConfig<T>) {
  const { authOpts: a } = opts;
  return {
    async createVault(ctx: T, body: Json): Promise<Json> {
      const s = opts.scope(ctx);
      const name = opts.parseName(body[opts.nameField], opts.nameField, a.vaultNameRequired) ?? null;
      const now = Date.now();
      const vault: VaultRecord = {
        id: opts.newIds.vault(),
        name,
        metadata: opts.normalizeMetadata(body.metadata),
        created_at: now,
        updated_at: now,
        archived_at: null,
      };
      await putVault(s, vault);
      await opts.hooks?.onVaultCreated?.(ctx, vault);
      return opts.renderVault(vault);
    },
    async listVaults(ctx: T, q: VaultListQuerySpec): Promise<Json> {
      const s = opts.scope(ctx);
      const page = await paginatedVaultList<VaultRecord>({
        ...q,
        read: (o) => listVaults(s, o).then((r) => ({ items: r.vaults, next: r.next })),
      });
      return q.formatPage(page.items.map(opts.renderVault), page.nextCursor, page.hasMore);
    },
    async getVault(ctx: T, rawVaultId: string): Promise<Json> {
      const s = opts.scope(ctx);
      return opts.renderVault(await getVault(s, validateVaultId(s, rawVaultId, "vault")));
    },
    async updateVault(ctx: T, rawVaultId: string, body: Json): Promise<Json> {
      const s = opts.scope(ctx);
      const vault = await getVault(s, validateVaultId(s, rawVaultId, "vault"));
      if (a.refuseArchivedVaultUpdate && vault.archived_at) throw s.errors.invalid("Archived vaults cannot be updated");
      const next: VaultRecord = { ...vault, updated_at: Date.now() };
      const name = opts.parseName(body[opts.nameField], opts.nameField, false);
      if (a.ignoreNullVaultNameUpdate ? typeof name === "string" : name !== undefined) next.name = name as string | null;
      if (body.metadata !== undefined) next.metadata = opts.normalizeMetadata(body.metadata, a.mergeMetadata ? vault.metadata : undefined);
      await putVault(s, next);
      return opts.renderVault(next);
    },
    async deleteVault(ctx: T, rawVaultId: string): Promise<Json> {
      const s = opts.scope(ctx);
      const vault = await getVault(s, validateVaultId(s, rawVaultId, "vault"));
      const afterDelete = await opts.hooks?.onVaultDelete?.(ctx, s, vault);
      await deleteVault(s, vault);
      await afterDelete?.();
      return opts.renderDeleted("vault", vault.id);
    },
    async createCredential(ctx: T, rawVaultId: string, body: Json): Promise<Json> {
      const s = opts.scope(ctx);
      const vault = await getVault(s, validateVaultId(s, rawVaultId, "vault"));
      const cred = await createCredential(s, vault, parseCreateCredentialInput(s, body, opts));
      await opts.hooks?.onCredentialCreated?.(ctx, cred);
      return opts.renderCredential(cred);
    },
    async listCredentials(ctx: T, rawVaultId: string, q: VaultListQuerySpec): Promise<Json> {
      const s = opts.scope(ctx);
      const vault = await getVault(s, validateVaultId(s, rawVaultId, "vault"));
      const page = await paginatedVaultList<CredentialRecord>({
        ...q,
        read: (o) => listCredentials(s, vault.id, o).then((r) => ({ items: r.credentials, next: r.next })),
      });
      return q.formatPage(page.items.map(opts.renderCredential), page.nextCursor, page.hasMore);
    },
    async getCredential(ctx: T, rawVaultId: string, rawCredId: string): Promise<Json> {
      const s = opts.scope(ctx);
      return opts.renderCredential(
        await getCredential(s, validateVaultId(s, rawVaultId, "vault"), validateVaultId(s, rawCredId, "credential")),
      );
    },
    async updateCredential(ctx: T, rawVaultId: string, rawCredId: string, body: Json): Promise<Json> {
      const s = opts.scope(ctx);
      const cred = await getCredential(
        s,
        validateVaultId(s, rawVaultId, "vault"),
        validateVaultId(s, rawCredId, "credential"),
      );
      return opts.renderCredential(await updateCredential(s, cred, parseUpdateCredentialPatch(s, cred, body, opts)));
    },
    async deleteCredential(ctx: T, rawVaultId: string, rawCredId: string): Promise<Json> {
      const s = opts.scope(ctx);
      const cred = await getCredential(
        s,
        validateVaultId(s, rawVaultId, "vault"),
        validateVaultId(s, rawCredId, "credential"),
      );
      await deleteCredential(s, cred);
      await opts.hooks?.onCredentialDeleted?.(ctx, cred);
      return opts.renderDeleted("credential", cred.id);
    },
  };
}

/** Registers the shared vault and credential CRUD endpoints on `opts.app` under `opts.basePath`. */
export function registerSharedVaultRoutes<T>(opts: SharedVaultRoutesOpts<T>): void {
  const { app, basePath, readRoute, writeRoute } = opts;
  const ops = createSharedVaultOps(opts);
  const reply = opts.respond ?? ((c: C, data: unknown) => c.json(data));
  const p = (suffix = "") => `${basePath}${suffix}`;

  app.post(p(), writeRoute(async (c, ctx) => reply(c, await ops.createVault(ctx, await opts.readBody(c)))));
  app.get(p(), readRoute(async (c, ctx) => reply(c, await ops.listVaults(ctx, opts.parseListQuery(c)))));
  app.get(p("/:id"), readRoute(async (c, ctx) => reply(c, await ops.getVault(ctx, c.req.param("id") ?? ""))));
  app.post(p("/:id"), writeRoute(async (c, ctx) => reply(c, await ops.updateVault(ctx, c.req.param("id") ?? "", await opts.readBody(c)))));
  app.delete(p("/:id"), writeRoute(async (c, ctx) => reply(c, await ops.deleteVault(ctx, c.req.param("id") ?? ""))));
  app.post(p("/:id/credentials"), writeRoute(async (c, ctx) => reply(c, await ops.createCredential(ctx, c.req.param("id") ?? "", await opts.readBody(c)))));
  app.get(p("/:id/credentials"), readRoute(async (c, ctx) => reply(c, await ops.listCredentials(ctx, c.req.param("id") ?? "", opts.parseListQuery(c)))));
  app.get(p("/:id/credentials/:cid"), readRoute(async (c, ctx) => reply(c, await ops.getCredential(ctx, c.req.param("id") ?? "", c.req.param("cid") ?? ""))));
  app.post(p("/:id/credentials/:cid"), writeRoute(async (c, ctx) => reply(c, await ops.updateCredential(ctx, c.req.param("id") ?? "", c.req.param("cid") ?? "", await opts.readBody(c)))));
  app.delete(p("/:id/credentials/:cid"), writeRoute(async (c, ctx) => reply(c, await ops.deleteCredential(ctx, c.req.param("id") ?? "", c.req.param("cid") ?? ""))));
}

/** Whether a session's MCP server credential binding changed since `recorded`. */
export async function checkVaultBindingChanged(
  s: VaultScope, vaults: { ids: string[]; bound: Record<string, string> } | undefined, servers: SessionMcpServer[], rule: "first" | "unique",
): Promise<boolean> {
  if (rule === "unique" && !vaults?.ids.length) return false;
  const bound = await bindSessionCredentials(s, vaults?.ids ?? [], servers, { rule, strict: false });
  return JSON.stringify(bindingFingerprint(bound)) !== JSON.stringify(vaults?.bound ?? {});
}

/** Whether a session's environment variable credential binding changed since `recorded`. */
export async function checkVaultEnvChanged(
  s: VaultScope, ids: string[], recorded: Record<string, string> | undefined, rule: "first" | "unique",
  filter?: (bound: Map<string, CredentialRecord>) => void,
): Promise<boolean> {
  if (ids.length === 0) return Object.keys(recorded ?? {}).length > 0;
  const bound = await bindSessionEnvCredentials(s, ids, { rule, strict: false });
  filter?.(bound);
  return JSON.stringify(envBindingFingerprint(bound)) !== JSON.stringify(recorded ?? {});
}
