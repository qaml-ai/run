import { assertScope, CREDENTIAL_SCOPES } from "../../lib/scopes.ts";
/**
 * OpenAI Agents API vaults (`/openai/v1/vaults`, `…/credentials`) in the shapes of `openai` 7.66.0
 * (`resources/beta/agents/vaults/`), on `compat/vaults.ts` and `compat/vault-routes.ts`, plus session `vault_ids`.
 */
import type { Context, Hono } from "hono";
import { randomId } from "../../crypto.ts";
import type { Env, McpServerSpec } from "../../types.ts";
import {
  bearerHeaders, bindingFingerprint, bindSessionCredentials, bindSessionEnvCredentials, MAX_SESSION_VAULTS, resolveSessionVaults, vaultOAuthRefs, type CredentialRecord,
  type VaultErrors, type VaultRecord, type VaultScope,
} from "../vaults.ts";
import { egressBindingsFor, envBindingFingerprint } from "../../credentials/bindings.ts";
import { checkVaultBindingChanged, checkVaultEnvChanged, createSharedVaultOps, createVaultScope, registerSharedVaultRoutes, renderCredentialAuth, type SharedVaultOpsConfig } from "../vault-routes.ts";
import type { EgressSecretBinding } from "../../lib/egress-secrets.ts";
import { invalid, notFound, OpenAICompatError } from "./errors.ts";
import { nowSec, normalizeMetadata, type AgentConfigShape, type Json, type McpSecrets } from "./mapping.ts";
import type { Ctx } from "./routes.ts";

type C = Context<{ Bindings: Env }>;

const OAI_ERRORS: VaultErrors = {
  invalid: (m, param) => invalid(m, param ?? null),
  notFound: (kind, id) => notFound(kind === "vault" ? "vault" : "credential", id),
  conflict: (m, param) => new OpenAICompatError(409, "conflict_error", m, "conflict", param ?? null),
  unavailable: (m) => new OpenAICompatError(503, "server_error", m, "service_unavailable", null),
};

export const vaultScope = (ctx: Ctx): VaultScope => createVaultScope(ctx, "oai", OAI_ERRORS);

export function renderVault(v: VaultRecord): Json {
  return { id: v.id, object: "vault", created_at: nowSec(v.created_at), metadata: v.metadata, name: v.name };
}

/** `Credential`: the auth's type, URL and (OAuth) its public refresh settings, never a secret. */
export function renderCredential(c: CredentialRecord): Json {
  return {
    id: c.id, object: "vault.credential", auth: renderCredentialAuth(c, { includeInjectionLocation: false }),
    created_at: nowSec(c.created_at), metadata: c.metadata, name: c.name ?? "", updated_at: nowSec(c.updated_at), vault_id: c.vault_id,
  };
}

function vaultName(raw: unknown, param: string, required: boolean): string | null | undefined {
  if (raw === undefined) { if (required) throw invalid(`\`${param}\` is required.`, param); return undefined; }
  if (raw === null && !required) return null;
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || new TextEncoder().encode(name).length > 256) throw invalid(`\`${param}\` must be 1 to 256 bytes after trimming.`, param);
  return name;
}

function listParams(c: C): { after: string | null; limit: number; order: "asc" | "desc"; statuses: Set<string>; metadata: Record<string, string> } {
  const rawLimit = c.req.query("limit");
  const limit = rawLimit === undefined ? 20 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid("`limit` must be an integer from 1 to 100.", "limit");
  const order = c.req.query("order") ?? "desc";
  if (order !== "asc" && order !== "desc") throw invalid("`order` must be asc or desc.", "order");
  const url = new URL(c.req.url);
  const statuses = new Set([...url.searchParams.getAll("status"), ...url.searchParams.getAll("status[]")]);
  for (const s of statuses) if (s !== "active" && s !== "archived") throw invalid("`status` must be active or archived.", "status");
  const metadata: Record<string, string> = {};
  for (const [k, v] of url.searchParams) {
    const m = /^metadata\[(.{1,64})\]$/.exec(k);
    if (m) metadata[m[1]!] = v;
  }
  return { after: c.req.query("after") || null, limit, order, statuses, metadata };
}

function matches(item: { archived_at: number | null; metadata: Record<string, string> }, q: ReturnType<typeof listParams>): boolean {
  if (q.statuses.size > 0 && !q.statuses.has(item.archived_at ? "archived" : "active")) return false;
  return Object.entries(q.metadata).every(([k, v]) => item.metadata[k] === v);
}

function listOf(data: Json[], hasMore: boolean): Json {
  return { object: "list", data, first_id: (data[0]?.id as string | undefined) ?? null, last_id: (data.at(-1)?.id as string | undefined) ?? null, has_more: hasMore };
}

const OAI_VAULT_OPS_CONFIG: SharedVaultOpsConfig<Ctx> = {
  scope: vaultScope,
  newIds: { vault: () => randomId("vault", 12), credential: () => randomId("cred", 12) },
  nameField: "name",
  parseName: vaultName,
  normalizeMetadata: (raw) => normalizeMetadata(raw),
  renderVault,
  renderCredential,
  renderDeleted: (kind, id) => ({ id, deleted: true, object: kind === "vault" ? "vault.deleted" : "vault.credential.deleted" }),
  authOpts: {
    futureExpiry: false, wildcards: false, quotedErrors: true,
    oauth: { futureExpiry: false, clearExpiryOnNewToken: true, emptyStringClearsScope: false, enforceAuthMethodMatch: true, quotedErrors: true },
    strictEnvAuth: true, requireTokenOnUpdate: true, vaultNameRequired: false, credentialNameRequired: true,
  },
};

export const oaiVaultOps = createSharedVaultOps(OAI_VAULT_OPS_CONFIG);

export function oaiVaultListQuery(opts: { limit?: number; after?: string; order?: "asc" | "desc" } = {}) {
  const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 20)));
  const q = { after: opts.after ?? null, limit, order: opts.order ?? ("desc" as const), statuses: new Set<string>(), metadata: {} };
  return {
    limit: q.limit,
    cursor: q.after,
    order: q.order,
    cursorStyle: "id" as const,
    keep: (item: { archived_at: number | null; metadata: Record<string, string> }) => matches(item, q),
    formatPage: (data: Json[], _nextCursor: string | null, hasMore: boolean) => listOf(data, hasMore),
  };
}

export function registerVaultRoutes(
  app: Hono<{ Bindings: Env }>,
  h: (fn: (ctx: Ctx, c: C) => Promise<Response>) => (c: C) => Promise<Response>,
  readBody: (c: C) => Promise<Json>,
): void {
  registerSharedVaultRoutes<Ctx>({
    ...OAI_VAULT_OPS_CONFIG,
    app,
    basePath: "/vaults",
    readRoute: (fn) => h((ctx, c) => { assertScope(ctx.auth, CREDENTIAL_SCOPES); return fn(c, ctx); }),
    writeRoute: (fn) => h((ctx, c) => { assertScope(ctx.auth, "credential:write"); return fn(c, ctx); }),
    readBody,
    respond: (_c, data) => Response.json(data),
    parseListQuery: (c) => {
      const q = listParams(c);
      return {
        limit: q.limit, cursor: q.after, order: q.order, cursorStyle: "id",
        keep: (item) => matches(item, q), formatPage: (data, _nextCursor, hasMore) => listOf(data, hasMore),
      };
    },
  });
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

/** `vault_ids` of `POST /agents/environments`: at most 10 active vaults of this tenant. */
export async function environmentVaultIds(ctx: Ctx, raw: unknown): Promise<string[]> {
  if (Array.isArray(raw) && new Set(raw).size > MAX_ENVIRONMENT_VAULTS) {
    throw invalid(`\`vault_ids\` holds at most ${MAX_ENVIRONMENT_VAULTS} vaults on an environment.`, "vault_ids");
  }
  return resolveSessionVaults(vaultScope(ctx), raw, "vault_ids");
}

/** A session's vaults: its stored environment's (re-checked when `checkInherited`) and its own, at most `MAX_SESSION_VAULTS`. */
export async function combineSessionVaults(ctx: Ctx, inherited: string[], own: string[], checkInherited: boolean): Promise<SessionVaults | undefined> {
  let envIds = inherited;
  if (inherited.length > 0 && checkInherited) {
    try {
      envIds = await resolveSessionVaults(vaultScope(ctx), inherited, "environment.environment_id");
    } catch (err) {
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
    .map((t) => ({ name: t.server_label as string, url: (t.transport as Json).server_url as string, credentialId: (t.credential_id as string | null | undefined) ?? null }));
}

/** The MCP credentials of a session's config with its vault credentials applied, recording the binding on `doc.vaults`. */
export async function withVaultSecrets(
  ctx: Ctx, doc: { config: AgentConfigShape; vaults?: SessionVaults }, secrets: McpSecrets, strict: boolean,
): Promise<McpSecrets> {
  const ids = doc.vaults?.ids ?? [];
  const s = vaultScope(ctx);
  const bound = await bindSessionCredentials(s, ids, mcpTools(doc.config), { rule: "unique", strict, param: "agent.tools" });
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

/** The agent body's MCP servers with the `vaultOAuth` reference of each one bound to an `mcp_oauth` credential. */
export function withVaultOAuthRefs<T extends { mcpServers: McpServerSpec[] }>(body: T, vaults: SessionVaults | undefined): T {
  const oauth = vaults?.oauth ?? {};
  return {
    ...body,
    mcpServers: body.mcpServers.map((m) => (oauth[m.name] && m.headers ? { ...m, vaultOAuth: { facade: "oai" as const, credentialId: oauth[m.name]! } } : m)),
  };
}

/** Whether a session's vault binding changed since it was recorded. */
export function vaultBindingChanged(ctx: Ctx, doc: { config: AgentConfigShape; vaults?: SessionVaults }): Promise<boolean> {
  return checkVaultBindingChanged(vaultScope(ctx), doc.vaults, mcpTools(doc.config), "unique");
}

interface EnvSessionDoc {
  vaults?: SessionVaults;
  environment: { type: string; network?: unknown; env?: Record<string, string> };
}

function filterOpenAIEnv(doc: EnvSessionDoc, bound: Map<string, CredentialRecord>, strict: boolean): void {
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
    if (strict) throw invalid(problem[0]!, problem[1]!);
    bound.delete(name);
  }
}

/** The session's `environment_variable` credentials as its agent's `egressSecrets`, recording `doc.vaults.env`. */
export async function withVaultEnv(ctx: Ctx, doc: EnvSessionDoc, previous: readonly EgressSecretBinding[], strict: boolean): Promise<EgressSecretBinding[] | null> {
  const ids = doc.vaults?.ids ?? [];
  if (ids.length === 0) return null;
  const s = vaultScope(ctx);
  const bound = await bindSessionEnvCredentials(s, ids, { rule: "unique", strict, param: "vault_ids" });
  filterOpenAIEnv(doc, bound, strict);
  if (doc.vaults) doc.vaults = { ...doc.vaults, env: envBindingFingerprint(bound) };
  return bound.size > 0 ? egressBindingsFor(s, bound, previous) : null;
}

/** Whether the session's environment variable credentials changed since recorded. */
export function vaultEnvChanged(ctx: Ctx, doc: EnvSessionDoc): Promise<boolean> {
  return checkVaultEnvChanged(vaultScope(ctx), doc.vaults?.ids ?? [], doc.vaults?.env, "unique", (bound) => filterOpenAIEnv(doc, bound, false));
}
