/**
 * OpenAI Agents API vaults (`/openai/v1/vaults`, `…/credentials`) in the shapes of `openai` 7.66.0
 * (`resources/beta/agents/vaults/`), on the shared vault core (`compat/vaults.ts`), and a session's `vault_ids`.
 *
 * Supported: `static_bearer` credentials (a token bound to one `mcp_server_url`). Refused with a 400, never stored:
 * `mcp_oauth` (camelRun does not run the OAuth refresh flow for vault credentials) and `environment_variable` (camelRun's
 * sandbox has no egress proxy that substitutes a secret). Reads never return a token.
 *
 * Binding, as OpenAI documents it: an MCP tool uses the attached credential its `credential_id` names (it must be bound
 * to the tool's `server_url`), or, without one, the only attached credential whose URL matches; several matches are a
 * 400 asking for `credential_id`. The credential becomes the server's `Authorization: Bearer …` on the session's
 * camelRun agent, replacing a `transport.authorization` the tool may also carry.
 */
import type { Context, Hono } from "hono";
import { randomId } from "../../crypto.ts";
import type { Env } from "../../types.ts";
import {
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
  MAX_SESSION_VAULTS,
  parseBearerToken,
  parseMcpServerUrl,
  putVault,
  resolveSessionVaults,
  updateCredential,
  type CredentialRecord,
  type VaultRecord,
  type VaultScope,
} from "../vaults.ts";
import { invalid, notFound, OpenAICompatError, unsupported } from "./errors.ts";
import { nowSec, normalizeMetadata, type AgentConfigShape, type Json, type McpSecrets } from "./mapping.ts";
import type { Ctx } from "./routes.ts";

type C = Context<{ Bindings: Env }>;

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
    },
  };
}

export function renderVault(v: VaultRecord): Json {
  return { id: v.id, object: "vault", created_at: nowSec(v.created_at), metadata: v.metadata, name: v.name };
}

/** `Credential`: the auth's type and URL, never its token. */
export function renderCredential(c: CredentialRecord): Json {
  return {
    id: c.id,
    object: "vault.credential",
    auth: { type: "static_bearer", mcp_server_url: c.mcp_server_url },
    created_at: nowSec(c.created_at),
    metadata: c.metadata,
    name: c.name ?? "",
    updated_at: nowSec(c.updated_at),
    vault_id: c.vault_id,
  };
}

function refuseAuthType(type: unknown): never {
  if (type === "mcp_oauth") {
    throw unsupported(
      "mcp_oauth vault credentials (camelRun does not run the OAuth refresh flow for vault credentials; store the current access token as a static_bearer credential and rotate it)",
      "auth.type",
    );
  }
  if (type === "environment_variable") {
    throw unsupported(
      "environment_variable vault credentials (camelRun's sandbox has no egress proxy that substitutes a secret, and putting the value in the sandbox would expose it to the code the agent runs)",
      "auth.type",
    );
  }
  throw invalid("`auth.type` must be static_bearer, mcp_oauth or environment_variable.", "auth.type");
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

/** Reads pages until `limit` items pass `keep` (filters apply after the read). */
async function filteredPage<T extends { id: string }>(
  read: (afterId: string | null, limit: number) => Promise<{ items: T[]; next: string | null }>,
  q: ReturnType<typeof listParams>,
  keep: (item: T) => boolean,
): Promise<{ items: T[]; hasMore: boolean }> {
  const out: T[] = [];
  let after = q.after;
  for (let i = 0; i < 20; i++) {
    const page = await read(after, 100);
    for (const item of page.items) {
      if (!keep(item)) continue;
      if (out.length === q.limit) return { items: out, hasMore: true };
      out.push(item);
    }
    if (!page.next || page.items.length === 0) break;
    after = page.items.at(-1)!.id;
  }
  return { items: out, hasMore: false };
}

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function registerVaultRoutes(
  app: Hono<{ Bindings: Env }>,
  h: (fn: (ctx: Ctx, c: C) => Promise<Response>) => (c: C) => Promise<Response>,
  readBody: (c: C) => Promise<Json>,
): void {
  const json = (data: unknown) => Response.json(data);
  const vid = (c: C) => {
    const id = c.req.param("id") ?? "";
    if (!ID_RE.test(id)) throw notFound("vault", id);
    return id;
  };
  const cid = (c: C) => {
    const id = c.req.param("cid") ?? "";
    if (!ID_RE.test(id)) throw notFound("credential", id);
    return id;
  };

  app.post("/vaults", h(async (ctx, c) => {
    const body = await readBody(c);
    const now = Date.now();
    const vault: VaultRecord = {
      id: randomId("vault", 12),
      name: vaultName(body.name, "name", false) ?? null,
      metadata: normalizeMetadata(body.metadata),
      created_at: now,
      updated_at: now,
      archived_at: null,
    };
    await putVault(vaultScope(ctx), vault);
    return json(renderVault(vault));
  }));
  app.get("/vaults", h(async (ctx, c) => {
    const q = listParams(c);
    const s = vaultScope(ctx);
    const page = await filteredPage(
      async (afterId, limit) => {
        const p = await listVaults(s, { afterId, limit, order: q.order });
        return { items: p.vaults, next: p.next };
      },
      q,
      (v) => matches(v, q),
    );
    return json(listOf(page.items.map(renderVault), page.hasMore));
  }));
  app.get("/vaults/:id", h(async (ctx, c) => json(renderVault(await getVault(vaultScope(ctx), vid(c))))));
  app.post("/vaults/:id", h(async (ctx, c) => {
    const s = vaultScope(ctx);
    const vault = await getVault(s, vid(c));
    const body = await readBody(c);
    const next: VaultRecord = { ...vault, updated_at: Date.now() };
    const name = vaultName(body.name, "name", false);
    if (name !== undefined) next.name = name;
    if (body.metadata !== undefined) next.metadata = normalizeMetadata(body.metadata);
    await putVault(s, next);
    return json(renderVault(next));
  }));
  app.delete("/vaults/:id", h(async (ctx, c) => {
    const s = vaultScope(ctx);
    const vault = await getVault(s, vid(c));
    await deleteVault(s, vault);
    return json({ id: vault.id, deleted: true, object: "vault.deleted" });
  }));

  app.post("/vaults/:id/credentials", h(async (ctx, c) => {
    const s = vaultScope(ctx);
    const vault = await getVault(s, vid(c));
    const body = await readBody(c);
    const auth = body.auth as Json | undefined;
    if (!auth || typeof auth !== "object" || Array.isArray(auth)) throw invalid("`auth` is required.", "auth");
    if (auth.type !== "static_bearer") refuseAuthType(auth.type);
    const cred = await createCredential(s, vault, {
      id: randomId("cred", 12),
      name: vaultName(body.name, "name", true) as string,
      metadata: normalizeMetadata(body.metadata),
      url: parseMcpServerUrl(s, auth.mcp_server_url, "auth.mcp_server_url"),
      token: parseBearerToken(s, auth.token, "auth.token"),
    });
    return json(renderCredential(cred));
  }));
  app.get("/vaults/:id/credentials", h(async (ctx, c) => {
    const s = vaultScope(ctx);
    const vault = await getVault(s, vid(c));
    const q = listParams(c);
    const page = await filteredPage(
      async (afterId, limit) => {
        const p = await listCredentials(s, vault.id, { afterId, limit, order: q.order });
        return { items: p.credentials, next: p.next };
      },
      q,
      (cr) => matches(cr, q),
    );
    return json(listOf(page.items.map(renderCredential), page.hasMore));
  }));
  app.get("/vaults/:id/credentials/:cid", h(async (ctx, c) => json(renderCredential(await getCredential(vaultScope(ctx), vid(c), cid(c))))));
  app.post("/vaults/:id/credentials/:cid", h(async (ctx, c) => {
    const s = vaultScope(ctx);
    const cred = await getCredential(s, vid(c), cid(c));
    const body = await readBody(c);
    const patch: { token?: string; metadata?: Record<string, string> } = {};
    if (body.auth !== undefined && body.auth !== null) {
      const auth = body.auth as Json;
      if (typeof auth !== "object" || Array.isArray(auth)) throw invalid("`auth` must be an object.", "auth");
      if (auth.type !== "static_bearer") {
        if (auth.type === "mcp_oauth" || auth.type === "environment_variable") refuseAuthType(auth.type);
        throw invalid("`auth.type` must be the credential's type (static_bearer).", "auth.type");
      }
      patch.token = parseBearerToken(s, auth.token, "auth.token");
    }
    if (body.metadata !== undefined) patch.metadata = normalizeMetadata(body.metadata);
    return json(renderCredential(await updateCredential(s, cred, patch)));
  }));
  app.delete("/vaults/:id/credentials/:cid", h(async (ctx, c) => {
    const s = vaultScope(ctx);
    const cred = await getCredential(s, vid(c), cid(c));
    await deleteCredential(s, cred);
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
  if (doc.vaults) doc.vaults = { ...doc.vaults, ids, bound: bindingFingerprint(bound) };
  if (bound.size === 0) return secrets;
  const out: McpSecrets = { ...secrets };
  for (const [label, value] of await bearerHeaders(s, bound)) {
    const kept = Object.fromEntries(Object.entries(out[label] ?? {}).filter(([k]) => k.toLowerCase() !== "authorization"));
    out[label] = { ...kept, Authorization: value };
  }
  return out;
}

/** Whether a session's vault binding changed since it was recorded (a credential rotated, added or deleted). */
export async function vaultBindingChanged(ctx: Ctx, doc: { config: AgentConfigShape; vaults?: SessionVaults }): Promise<boolean> {
  if (!doc.vaults?.ids.length) return false;
  const bound = await bindSessionCredentials(vaultScope(ctx), doc.vaults.ids, mcpTools(doc.config), { rule: "unique", strict: false });
  return JSON.stringify(bindingFingerprint(bound)) !== JSON.stringify(doc.vaults.bound);
}
