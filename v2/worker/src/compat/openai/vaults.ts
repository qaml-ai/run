/**
 * OpenAI Agents API vaults (`/openai/v1/vaults`, `…/credentials`) in the shapes of `openai` 7.66.0
 * (`resources/beta/agents/vaults/`), on the shared vault core (`compat/vaults.ts`), and a session's `vault_ids`.
 *
 * Supported: `static_bearer` credentials (a token bound to one `mcp_server_url`) and `mcp_oauth` credentials (an access
 * token camelRun refreshes with the credential's refresh token, `compat/vault-oauth.ts`), and `environment_variable`
 * credentials (`secret_name`, `secret_value`, `networking`): the session's sandbox gets a placeholder in `secret_name`,
 * and camelRun's egress gateway puts the secret in its place in HTTPS request headers to the credential's
 * `networking.allowed_hosts` only (`lib/egress-secrets.ts`), as OpenAI documents its proxy. Reads never return a
 * token, refresh token, client secret or secret value.
 *
 * Binding, as OpenAI documents it: an MCP tool uses the attached credential its `credential_id` names (it must be bound
 * to the tool's `server_url`), or, without one, the only attached credential whose URL matches; several matches are a
 * 400 asking for `credential_id`. The credential becomes the server's `Authorization: Bearer …` on the session's
 * camelRun agent, replacing a `transport.authorization` the tool may also carry.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import { randomId } from "../../crypto.ts";
import type { McpServerSpec } from "../../types.ts";
import {
  bearerHeaders,
  bindingFingerprint,
  bindSessionCredentials,
  bindSessionEnvCredentialsEffect,
  createCredentialEffect,
  deleteCredentialEffect,
  deleteVaultEffect,
  egressBindingsFor,
  envBindingFingerprint,
  getCredentialEffect,
  getVaultEffect,
  listCredentialsEffect,
  listVaultsEffect,
  MAX_SESSION_VAULTS,
  parseBearerToken,
  parseCredentialNetworking,
  parseExpiresAt,
  parseMcpServerUrl,
  parseOAuthCreate,
  parseSecretName,
  renderRefresh,
  putVaultEffect,
  resolveSessionVaults,
  updateCredentialEffect,
  vaultOAuthRefs,
  type CredentialRecord,
  type OAuthPatch,
  type VaultRecord,
  type VaultScope,
} from "../vaults.ts";
import type { EgressSecretBinding } from "../../lib/egress-secrets.ts";
import { invalid, notFound, OpenAICompatError } from "./errors.ts";
import { nowSec, normalizeMetadata, type AgentConfigShape, type Json, type McpSecrets } from "./mapping.ts";
import type { Ctx, OpenAIRequest, OpenAIRoute } from "./routes.ts";

export function vaultScope(ctx: Ctx): VaultScope {
  return {
    env: ctx.env,
    tenantId: ctx.auth.tenantId,
    tenant: ctx.tenant,
    prefix: "oai",
    errors: {
      invalid: (m, param) => invalid(m, param ?? null),
      notFound: (kind, id) => notFound(kind === "vault" ? "vault" : "credential", id),
      conflict: (m, param) => new OpenAICompatError(409, "conflict_error", m, "conflict", param ?? null),
      unavailable: (m) => new OpenAICompatError(503, "server_error", m, "service_unavailable", null),
    },
  };
}

export function renderVault(v: VaultRecord): Json {
  return { id: v.id, object: "vault", created_at: nowSec(v.created_at), metadata: v.metadata, name: v.name };
}

/** `Credential`: the auth's type, URL and (OAuth) its public refresh settings, never a secret. */
export function renderCredential(c: CredentialRecord): Json {
  return {
    id: c.id,
    object: "vault.credential",
    auth: c.auth_type === "mcp_oauth"
      ? {
          type: "mcp_oauth",
          expires_at: c.oauth?.expires_at ? new Date(c.oauth.expires_at).toISOString() : null,
          mcp_server_url: c.mcp_server_url,
          refresh: renderRefresh(c),
        }
      : c.auth_type === "environment_variable"
        ? { type: "environment_variable", secret_name: c.secret_name ?? "", networking: c.networking ?? { type: "limited", allowed_hosts: [] } }
        : { type: "static_bearer", mcp_server_url: c.mcp_server_url },
    created_at: nowSec(c.created_at),
    metadata: c.metadata,
    name: c.name ?? "",
    updated_at: nowSec(c.updated_at),
    vault_id: c.vault_id,
  };
}

function refuseAuthType(_type: unknown): never {
  throw invalid("`auth.type` must be static_bearer, mcp_oauth or environment_variable.", "auth.type");
}

/**
 * `RotateVaultCredentialAuthParamMcpOauth`: a new `access_token` without `expires_at` clears the stored expiry (OpenAI);
 * `expires_at: null` clears it too. `refresh.refresh_token` (null keeps), `refresh.scope` (omit keeps, null clears)
 * and `refresh.token_endpoint_auth.client_secret` (for the credential's own method; null keeps).
 */
function oauthPatch(s: VaultScope, cred: CredentialRecord, auth: Json): OAuthPatch {
  const patch: OAuthPatch = {};
  if (auth.access_token !== undefined && auth.access_token !== null) patch.accessToken = parseBearerToken(s, auth.access_token, "auth.access_token");
  const exp = parseExpiresAt(s, auth.expires_at, "auth.expires_at", false);
  if (exp !== undefined) patch.expiresAt = exp;
  else if (patch.accessToken !== undefined) patch.expiresAt = null;
  const r = auth.refresh;
  if (r !== undefined && r !== null) {
    if (typeof r !== "object" || Array.isArray(r)) throw invalid("`auth.refresh` must be an object.", "auth.refresh");
    const refresh = r as Json;
    for (const locked of ["token_endpoint", "client_id", "resource"]) {
      if (refresh[locked] !== undefined) throw invalid(`\`auth.refresh.${locked}\` cannot be changed; create a new credential.`, `auth.refresh.${locked}`);
    }
    if (refresh.refresh_token !== undefined && refresh.refresh_token !== null) patch.refreshToken = parseBearerToken(s, refresh.refresh_token, "auth.refresh.refresh_token");
    if (refresh.scope !== undefined) {
      if (refresh.scope !== null && (typeof refresh.scope !== "string" || !refresh.scope || refresh.scope.length > 4096 || /[\r\n\0]/.test(refresh.scope))) {
        throw invalid("`auth.refresh.scope` must be a non-empty string or null.", "auth.refresh.scope");
      }
      patch.scope = refresh.scope as string | null;
    }
    const tea = refresh.token_endpoint_auth as Json | undefined | null;
    if (tea !== undefined && tea !== null) {
      if (typeof tea !== "object" || Array.isArray(tea) || (tea.type !== "client_secret_basic" && tea.type !== "client_secret_post")) {
        throw invalid("`auth.refresh.token_endpoint_auth.type` must be client_secret_basic or client_secret_post.", "auth.refresh.token_endpoint_auth.type");
      }
      if (cred.oauth?.refresh && tea.type !== cred.oauth.refresh.token_endpoint_auth) {
        throw invalid(`\`auth.refresh.token_endpoint_auth.type\` must be the credential's method (${cred.oauth.refresh.token_endpoint_auth}).`, "auth.refresh.token_endpoint_auth.type");
      }
      if (tea.client_secret !== undefined && tea.client_secret !== null) patch.clientSecret = parseBearerToken(s, tea.client_secret, "auth.refresh.token_endpoint_auth.client_secret");
    }
  }
  return patch;
}

function vaultName(raw: unknown, param: string, required: boolean): string | null | undefined {
  if (raw === undefined) {
    if (required) throw invalid(`\`${param}\` is required.`, param);
    return undefined;
  }
  if (raw === null && !required) return null;
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || new TextEncoder().encode(name).length > 256) throw invalid(`\`${param}\` must be 1 to 256 bytes after trimming.`, param);
  return name;
}

function listParams(c: OpenAIRequest): { after: string | null; limit: number; order: "asc" | "desc"; statuses: Set<string>; metadata: Record<string, string> } {
  const rawLimit = c.url.searchParams.get("limit");
  const limit = rawLimit === null ? 20 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid("`limit` must be an integer from 1 to 100.", "limit");
  const order = c.url.searchParams.get("order") ?? "desc";
  if (order !== "asc" && order !== "desc") throw invalid("`order` must be asc or desc.", "order");
  const url = c.url;
  const statuses = new Set([...url.searchParams.getAll("status"), ...url.searchParams.getAll("status[]")]);
  for (const s of statuses) if (s !== "active" && s !== "archived") throw invalid("`status` must be active or archived.", "status");
  const metadata: Record<string, string> = {};
  for (const [k, v] of url.searchParams) {
    const m = /^metadata\[(.{1,64})\]$/.exec(k);
    if (m) metadata[m[1]!] = v;
  }
  return { after: url.searchParams.get("after") || null, limit, order, statuses, metadata };
}

function matches(item: { archived_at: number | null; metadata: Record<string, string> }, q: ReturnType<typeof listParams>): boolean {
  if (q.statuses.size > 0 && !q.statuses.has(item.archived_at ? "archived" : "active")) return false;
  return Object.entries(q.metadata).every(([k, v]) => item.metadata[k] === v);
}

function listOf(data: Json[], hasMore: boolean): Json {
  return { object: "list", data, first_id: (data[0]?.id as string | undefined) ?? null, last_id: (data.at(-1)?.id as string | undefined) ?? null, has_more: hasMore };
}

/** Reads pages until `limit` items pass `keep` (filters apply after the read). */
const filteredPage = Effect.fn("OpenAIVault.filteredPage")(function*<T extends { id: string }, E>(
  read: (afterId: string | null, limit: number) => Effect.Effect<{ items: T[]; next: string | null }, E>,
  q: ReturnType<typeof listParams>,
  keep: (item: T) => boolean,
) {
  const out: T[] = [];
  let after = q.after;
  for (let i = 0; i < 20; i++) {
    const page = yield* read(after, 100);
    for (const item of page.items) {
      if (!keep(item)) continue;
      if (out.length === q.limit) return { items: out, hasMore: true };
      out.push(item);
    }
    if (!page.next || page.items.length === 0) break;
    after = page.items.at(-1)!.id;
  }
  return { items: out, hasMore: false };
});

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function registerVaultRoutes(
  route: OpenAIRoute,
  readBody: (c: OpenAIRequest) => Effect.Effect<Json, unknown>,
): void {
  const json = HttpServerResponse.jsonUnsafe;
  const vid = (c: OpenAIRequest) => {
    const id = c.params.id ?? "";
    if (!ID_RE.test(id)) throw notFound("vault", id);
    return id;
  };
  const cid = (c: OpenAIRequest) => {
    const id = c.params.cid ?? "";
    if (!ID_RE.test(id)) throw notFound("credential", id);
    return id;
  };

  route("POST", "/vaults", Effect.fn("OpenAIVault.create")(function*(ctx: Ctx, c: OpenAIRequest) {
    const body = yield* readBody(c);
    const now = yield* Clock.currentTimeMillis;
    const vault: VaultRecord = {
      id: randomId("vault", 12),
      name: vaultName(body.name, "name", false) ?? null,
      metadata: normalizeMetadata(body.metadata),
      created_at: now,
      updated_at: now,
      archived_at: null,
    };
    yield* putVaultEffect(vaultScope(ctx), vault);
    return json(renderVault(vault));
  }));
  route("GET", "/vaults", Effect.fn("OpenAIVault.list")(function*(ctx: Ctx, c: OpenAIRequest) {
    const q = listParams(c);
    const s = vaultScope(ctx);
    const page = yield* filteredPage(
      (afterId, limit) => listVaultsEffect(s, { afterId, limit, order: q.order }).pipe(
        Effect.map((page) => ({ items: page.vaults, next: page.next })),
      ),
      q,
      (v) => matches(v, q),
    );
    return json(listOf(page.items.map(renderVault), page.hasMore));
  }));
  route("GET", "/vaults/:id", Effect.fn("OpenAIVault.get")(function*(ctx: Ctx, c: OpenAIRequest) {
    const vault = yield* getVaultEffect(vaultScope(ctx), vid(c));
    return json(renderVault(vault));
  }));
  route("POST", "/vaults/:id", Effect.fn("OpenAIVault.update")(function*(ctx: Ctx, c: OpenAIRequest) {
    const s = vaultScope(ctx);
    const vault = yield* getVaultEffect(s, vid(c));
    const body = yield* readBody(c);
    const next: VaultRecord = { ...vault, updated_at: yield* Clock.currentTimeMillis };
    const name = vaultName(body.name, "name", false);
    if (name !== undefined) next.name = name;
    if (body.metadata !== undefined) next.metadata = normalizeMetadata(body.metadata);
    yield* putVaultEffect(s, next);
    return json(renderVault(next));
  }));
  route("DELETE", "/vaults/:id", Effect.fn("OpenAIVault.delete")(function*(ctx: Ctx, c: OpenAIRequest) {
    const s = vaultScope(ctx);
    const vault = yield* getVaultEffect(s, vid(c));
    yield* deleteVaultEffect(s, vault);
    return json({ id: vault.id, deleted: true, object: "vault.deleted" });
  }));

  route("POST", "/vaults/:id/credentials", Effect.fn("OpenAIVault.createCredential")(function*(ctx: Ctx, c: OpenAIRequest) {
    const s = vaultScope(ctx);
    const vault = yield* getVaultEffect(s, vid(c));
    const body = yield* readBody(c);
    const auth = body.auth as Json | undefined;
    if (!auth || typeof auth !== "object" || Array.isArray(auth)) throw invalid("`auth` is required.", "auth");
    if (auth.type === "environment_variable") {
      for (const k of Object.keys(auth)) {
        if (!["type", "secret_name", "secret_value", "networking"].includes(k)) throw invalid(`Unknown parameter: 'auth.${k}'.`, `auth.${k}`);
      }
      const secretName = parseSecretName(s, auth.secret_name, "auth.secret_name");
      const networking = parseCredentialNetworking(s, auth.networking, "auth.networking", { wildcards: false });
      const token = parseBearerToken(s, auth.secret_value, "auth.secret_value");
      // OpenAI's proxy substitutes in request headers only.
      const cred = yield* createCredentialEffect(s, vault, {
        id: randomId("cred", 12),
        name: vaultName(body.name, "name", true) as string,
        metadata: normalizeMetadata(body.metadata),
        token,
        env: { secretName, networking, injection: { header: true, body: false } },
      });
      return json(renderCredential(cred));
    }
    if (auth.type !== "static_bearer" && auth.type !== "mcp_oauth") refuseAuthType(auth.type);
    const common = {
      id: randomId("cred", 12),
      name: vaultName(body.name, "name", true) as string,
      metadata: normalizeMetadata(body.metadata),
      url: parseMcpServerUrl(s, auth.mcp_server_url, "auth.mcp_server_url"),
    };
    const cred = auth.type === "mcp_oauth"
      ? yield* createCredentialEffect(s, vault, { ...common, oauth: parseOAuthCreate(s, auth, { futureExpiry: false }) })
      : yield* createCredentialEffect(s, vault, { ...common, token: parseBearerToken(s, auth.token, "auth.token") });
    return json(renderCredential(cred));
  }));
  route("GET", "/vaults/:id/credentials", Effect.fn("OpenAIVault.listCredentials")(function*(ctx: Ctx, c: OpenAIRequest) {
    const s = vaultScope(ctx);
    const vault = yield* getVaultEffect(s, vid(c));
    const q = listParams(c);
    const page = yield* filteredPage(
      (afterId, limit) => listCredentialsEffect(s, vault.id, { afterId, limit, order: q.order }).pipe(
        Effect.map((page) => ({ items: page.credentials, next: page.next })),
      ),
      q,
      (cr) => matches(cr, q),
    );
    return json(listOf(page.items.map(renderCredential), page.hasMore));
  }));
  route("GET", "/vaults/:id/credentials/:cid", Effect.fn("OpenAIVault.getCredential")(function*(ctx: Ctx, c: OpenAIRequest) {
    const credential = yield* getCredentialEffect(vaultScope(ctx), vid(c), cid(c));
    return json(renderCredential(credential));
  }));
  route("POST", "/vaults/:id/credentials/:cid", Effect.fn("OpenAIVault.updateCredential")(function*(ctx: Ctx, c: OpenAIRequest) {
    const s = vaultScope(ctx);
    const cred = yield* getCredentialEffect(s, vid(c), cid(c));
    const body = yield* readBody(c);
    const patch: { token?: string; oauth?: OAuthPatch; metadata?: Record<string, string> } = {};
    if (body.auth !== undefined && body.auth !== null) {
      const auth = body.auth as Json;
      if (typeof auth !== "object" || Array.isArray(auth)) throw invalid("`auth` must be an object.", "auth");
      if (auth.type !== cred.auth_type) {
        throw invalid(`\`auth.type\` must be the credential's type (${cred.auth_type}).`, "auth.type");
      }
      if (cred.auth_type === "mcp_oauth") patch.oauth = oauthPatch(s, cred, auth);
      else if (cred.auth_type === "environment_variable") {
        // A rotation replaces the secret only; the name and networking stay (OpenAI: create a new credential).
        for (const k of Object.keys(auth)) {
          if (k === "secret_name" || k === "networking") throw invalid(`\`auth.${k}\` cannot be changed; create a new credential.`, `auth.${k}`);
          if (k !== "type" && k !== "secret_value") throw invalid(`Unknown parameter: 'auth.${k}'.`, `auth.${k}`);
        }
        patch.token = parseBearerToken(s, auth.secret_value, "auth.secret_value");
      } else patch.token = parseBearerToken(s, auth.token, "auth.token");
    }
    if (body.metadata !== undefined) patch.metadata = normalizeMetadata(body.metadata);
    return json(renderCredential(yield* updateCredentialEffect(s, cred, patch)));
  }));
  route("DELETE", "/vaults/:id/credentials/:cid", Effect.fn("OpenAIVault.deleteCredential")(function*(ctx: Ctx, c: OpenAIRequest) {
    const s = vaultScope(ctx);
    const cred = yield* getCredentialEffect(s, vid(c), cid(c));
    yield* deleteCredentialEffect(s, cred);
    return json({ id: cred.id, deleted: true, object: "vault.credential.deleted" });
  }));
}

// ---- Sessions ----

/**
 * A session document's vaults and what its MCP tools are bound to (no secret). `ids` are all the vaults the session
 * uses: its stored environment's (`environment_ids`, first) and then its own `vault_ids`.
 */
export interface SessionVaults {
  ids: string[];
  bound: Record<string, string>;
  /** The vaults of the stored environment the session was created from (`environment_id`); kept on update. */
  environment_ids?: string[];
  /** MCP tool label → the `mcp_oauth` credential bound to it (no secret). */
  oauth?: Record<string, string>;
  /** `environment_variable` credentials in the session's sandbox: secret_name → credential id (`envBindingFingerprint`). */
  env?: Record<string, string>;
}

/** `vault_ids` on a session create or update: active vaults of this tenant (404 for an unknown one). */
export function sessionVaultIds(ctx: Ctx, raw: unknown): Promise<string[]> {
  return resolveSessionVaults(vaultScope(ctx), raw, "vault_ids");
}

/** OpenAI's limit of vaults on a stored environment (`POST /agents/environments`). */
export const MAX_ENVIRONMENT_VAULTS = 10;

/**
 * `vault_ids` of `POST /agents/environments`: at most 10 (OpenAI's limit) active vaults of this tenant. An unknown
 * id, or another tenant's (which this tenant cannot see), is a 404; an archived vault a 400.
 */
export async function environmentVaultIds(ctx: Ctx, raw: unknown): Promise<string[]> {
  if (Array.isArray(raw) && new Set(raw).size > MAX_ENVIRONMENT_VAULTS) {
    throw invalid(`\`vault_ids\` holds at most ${MAX_ENVIRONMENT_VAULTS} vaults on an environment.`, "vault_ids");
  }
  return resolveSessionVaults(vaultScope(ctx), raw, "vault_ids");
}

/**
 * A session's vaults: its stored environment's (checked again now: one deleted or archived since the environment was
 * created is a 404 or 400 naming `environment.environment_id`) and its own, without repeats, at most
 * `MAX_SESSION_VAULTS` in all. Undefined when there are none.
 */
export async function combineSessionVaults(ctx: Ctx, inherited: string[], own: string[], checkInherited: boolean): Promise<SessionVaults | undefined> {
  let envIds = inherited;
  if (inherited.length > 0 && checkInherited) {
    try {
      envIds = await resolveSessionVaults(vaultScope(ctx), inherited, "environment.environment_id");
    } catch (err) {
      // A vault of the stored environment that is gone: OpenAI's 404, naming the environment.
      if (err instanceof OpenAICompatError && err.status === 404) {
        throw new OpenAICompatError(404, err.type, `${err.message} (a vault of the session's environment)`, err.code, "environment.environment_id");
      }
      throw err;
    }
  }
  const ids = [...new Set([...envIds, ...own])];
  if (ids.length > MAX_SESSION_VAULTS) {
    throw invalid(`A session uses at most ${MAX_SESSION_VAULTS} vaults, its environment's (${envIds.length}) and its own included.`, "vault_ids");
  }
  if (ids.length === 0) return undefined;
  return { ids, bound: {}, ...(envIds.length > 0 ? { environment_ids: envIds } : {}) };
}

function mcpTools(config: AgentConfigShape) {
  return config.tools
    .filter((t) => t.type === "mcp")
    .map((t) => ({
      name: t.server_label as string,
      url: (t.transport as Json).server_url as string,
      credentialId: (t.credential_id as string | null | undefined) ?? null,
    }));
}

/**
 * The MCP credentials of a session's config with its vault credentials applied (a bound tool's `Authorization` is the
 * vault's). `strict` refuses a `credential_id` that is not an attached credential for the tool's URL, and an ambiguous
 * match; when re-resolving before a turn it is false (such a tool then gets no vault credential). Records the binding
 * on `doc.vaults`. The result is used for the agent's config only: it is never sealed into the session document.
 */
export async function withVaultSecrets(
  ctx: Ctx,
  doc: { config: AgentConfigShape; vaults?: SessionVaults },
  secrets: McpSecrets,
  strict: boolean,
): Promise<McpSecrets> {
  const tools = mcpTools(doc.config);
  const ids = doc.vaults?.ids ?? [];
  const s = vaultScope(ctx);
  const bound = await bindSessionCredentials(s, ids, tools, { rule: "unique", strict, param: "agent.tools" });
  const oauth = Object.fromEntries([...vaultOAuthRefs(s, bound)].map(([label, ref]) => [label, ref.credentialId]));
  if (doc.vaults) {
    const { oauth: _old, ...rest } = doc.vaults;
    doc.vaults = { ...rest, ids, bound: bindingFingerprint(bound), ...(Object.keys(oauth).length > 0 ? { oauth } : {}) };
  }
  if (bound.size === 0) return secrets;
  const out: McpSecrets = { ...secrets };
  for (const [label, value] of await bearerHeaders(s, bound)) {
    const kept = Object.fromEntries(Object.entries(out[label] ?? {}).filter(([k]) => k.toLowerCase() !== "authorization"));
    out[label] = { ...kept, Authorization: value };
  }
  return out;
}

/**
 * The agent body's MCP servers with the `vaultOAuth` reference of each one bound to an `mcp_oauth` credential
 * (`doc.vaults.oauth`, recorded by `withVaultSecrets`), so the agent's MCP client refreshes its token on a 401.
 */
export function withVaultOAuthRefs<T extends { mcpServers: McpServerSpec[] }>(body: T, vaults: SessionVaults | undefined): T {
  const oauth = vaults?.oauth ?? {};
  return {
    ...body,
    mcpServers: body.mcpServers.map((m) => (oauth[m.name] && m.headers ? { ...m, vaultOAuth: { facade: "oai" as const, credentialId: oauth[m.name]! } } : m)),
  };
}

/** Whether a session's vault binding changed since it was recorded (a credential rotated, added or deleted). */
export async function vaultBindingChanged(ctx: Ctx, doc: { config: AgentConfigShape; vaults?: SessionVaults }): Promise<boolean> {
  if (!doc.vaults?.ids.length) return false;
  const bound = await bindSessionCredentials(vaultScope(ctx), doc.vaults.ids, mcpTools(doc.config), { rule: "unique", strict: false });
  return JSON.stringify(bindingFingerprint(bound)) !== JSON.stringify(doc.vaults.bound);
}

/** What `withVaultEnv` needs of a session document. */
interface EnvSessionDoc {
  vaults?: SessionVaults;
  environment: { type: string; network?: unknown; env?: Record<string, string> };
}

/**
 * The session's `environment_variable` credentials as its agent's `egressSecrets` (placeholders kept from `previous`
 * for the same credential), recording the binding on `doc.vaults.env`; null when it has none. OpenAI's rules, `strict`
 * only (a create or update; when re-resolving before a turn a broken name is dropped): each `secret_name` is unique
 * among the attached credentials and is not also in `environment.env`; the environment's network is not `disabled`;
 * a credential with `unrestricted` networking needs `restricted` access with explicit `allowed_domains`.
 */
export async function withVaultEnv(ctx: Ctx, doc: EnvSessionDoc, previous: readonly EgressSecretBinding[], strict: boolean): Promise<EgressSecretBinding[] | null> {
  return Effect.runPromise(withVaultEnvEffect(ctx, doc, previous, strict));
}

const withVaultEnvEffect = Effect.fn("OpenAIVault.bindEnvironment")(function*(
  ctx: Ctx, doc: EnvSessionDoc, previous: readonly EgressSecretBinding[], strict: boolean,
) {
  const ids = doc.vaults?.ids ?? [];
  if (ids.length === 0) return null;
  const s = vaultScope(ctx);
  const bound = yield* bindSessionEnvCredentialsEffect(s, ids, { rule: "unique", strict, param: "vault_ids" });
  const net = (doc.environment.network ?? { access: "enabled" }) as { access?: string; allowed_domains?: string[] };
  for (const [name, c] of [...bound]) {
    const problem =
      Object.hasOwn(doc.environment.env ?? {}, name)
        ? [`\`environment.env\` also sets '${name}', the secret_name of vault credential '${c.id}'.`, "environment.env"]
        : doc.environment.type !== "openai_hosted"
          ? ["environment_variable vault credentials need an `openai_hosted` environment.", "environment"]
          : net.access === "disabled"
            ? [`\`network.access\` is disabled, so vault credential '${c.id}' (${name}) could never be used.`, "environment.network.access"]
            : c.networking?.type === "unrestricted" && !(net.access === "restricted" && (net.allowed_domains?.length ?? 0) > 0)
              ? [`Vault credential '${c.id}' (${name}) has unrestricted networking, which needs \`network.access: restricted\` with explicit \`allowed_domains\`.`, "environment.network"]
              : null;
    if (!problem) continue;
    if (strict) return yield* Effect.fail(invalid(problem[0]!, problem[1]!));
    bound.delete(name);
  }
  if (doc.vaults) doc.vaults = { ...doc.vaults, env: envBindingFingerprint(bound) };
  return bound.size > 0 ? egressBindingsFor(s, bound, previous) : null;
});

/** Whether the session's environment variable credentials changed since recorded (one added or deleted). */
export async function vaultEnvChanged(ctx: Ctx, doc: EnvSessionDoc): Promise<boolean> {
  return Effect.runPromise(vaultEnvChangedEffect(ctx, doc));
}

export const vaultEnvChangedEffect = Effect.fn("OpenAIVault.environmentChanged")(function*(ctx: Ctx, doc: EnvSessionDoc) {
  if (!doc.vaults?.ids.length) return Object.keys(doc.vaults?.env ?? {}).length > 0;
  const copy: EnvSessionDoc = { vaults: { ...doc.vaults }, environment: doc.environment };
  yield* withVaultEnvEffect(ctx, copy, [], false);
  return JSON.stringify(copy.vaults!.env ?? {}) !== JSON.stringify(doc.vaults.env ?? {});
});
