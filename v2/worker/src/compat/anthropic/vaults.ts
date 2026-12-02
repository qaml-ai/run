/**
 * Managed Agents vaults (`/anthropic/v1/vaults`, `…/credentials`) in the shapes of `@anthropic-ai/sdk` 1.14.0
 * (`resources/beta/vaults/`), on the shared vault core (`compat/vaults.ts`).
 *
 * Supported: `static_bearer` credentials (a token bound to one `mcp_server_url`). Refused with a 400, never stored:
 * `mcp_oauth` (camelRun does not run the OAuth refresh flow for vault credentials) and `environment_variable` (camelRun's
 * sandbox has no egress proxy that substitutes a secret, and putting the value in the sandbox would hand it to the code
 * the agent runs). Reads never return a token: the vendor's read shapes have no secret field.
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
  parseMcpServerUrl,
  putVault,
  resolveSessionVaults,
  updateCredential,
  type CredentialRecord,
  type TenantStub,
  type VaultRecord,
  type VaultScope,
} from "../vaults.ts";
import { CompatError, invalid, notFound, notSupported } from "./errors.ts";
import { newId, normalizeMetadata, type Json } from "./mapping.ts";

type C = Context<{ Bindings: Env }>;

/** What a vault route needs of the facade's request context (`Cma` in routes.ts). */
export interface VaultCtx {
  env: Env;
  auth: AuthContext;
  tenant: TenantStub;
}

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

/** `BetaManagedAgentsCredential`: the auth's type and URL, never its token. */
export function renderCredential(c: CredentialRecord): Json {
  return {
    id: c.id,
    archived_at: iso(c.archived_at),
    auth: { mcp_server_url: c.mcp_server_url, type: "static_bearer" },
    created_at: iso(c.created_at),
    display_name: c.name,
    metadata: c.metadata,
    type: "vault_credential",
    updated_at: iso(c.updated_at),
    vault_id: c.vault_id,
  };
}

const MCP_OAUTH_REFUSED =
  "mcp_oauth vault credentials (camelRun does not run the OAuth refresh flow for vault credentials; store the current " +
  "access token as a static_bearer credential and rotate it with POST /v1/vaults/:vault_id/credentials/:credential_id)";
const ENV_VAR_REFUSED =
  "environment_variable vault credentials (camelRun's sandbox has no egress proxy that substitutes a secret at egress, " +
  "and putting the value in the sandbox would expose it to the code the agent runs; reach the service through an MCP " +
  "server with a static_bearer credential)";

function refuseAuthType(type: unknown): never {
  if (type === "mcp_oauth") throw notSupported(MCP_OAUTH_REFUSED);
  if (type === "environment_variable") throw notSupported(ENV_VAR_REFUSED);
  throw invalid("auth.type must be 'static_bearer', 'mcp_oauth' or 'environment_variable'");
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
    await deleteVault(s, vault);
    return c.json({ id: vault.id, type: "vault_deleted" });
  }));
  app.post("/v1/vaults/:id/archive", route(WRITE, async (c, cma) => {
    const s = vaultScope(cma);
    return c.json(renderVault(await archiveVault(s, await getVault(s, vid(c)))));
  }));

  // Credentials
  app.post("/v1/vaults/:id/credentials", route(WRITE, async (c, cma) => {
    const s = vaultScope(cma);
    const vault = await getVault(s, vid(c));
    const body = await h.readJson(c);
    const auth = body.auth as Json | undefined;
    if (!auth || typeof auth !== "object" || Array.isArray(auth)) throw invalid("auth is required");
    if (auth.type !== "static_bearer") refuseAuthType(auth.type);
    const url = parseMcpServerUrl(s, auth.mcp_server_url, "auth.mcp_server_url");
    const token = parseBearerToken(s, auth.token, "auth.token");
    const cred = await createCredential(s, vault, {
      id: newId("vcrd"),
      name: displayName(body.display_name, "display_name", false) ?? null,
      metadata: normalizeMetadata(body.metadata),
      url,
      token,
    });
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
    const patch: { token?: string; name?: string | null; metadata?: Record<string, string> } = {};
    if (body.auth !== undefined && body.auth !== null) {
      const auth = body.auth as Json;
      if (typeof auth !== "object" || Array.isArray(auth)) throw invalid("auth must be an object");
      if (auth.type !== "static_bearer") {
        if (auth.type === "mcp_oauth" || auth.type === "environment_variable") refuseAuthType(auth.type);
        throw invalid("auth.type must match the credential's type ('static_bearer')");
      }
      if (auth.mcp_server_url !== undefined) {
        throw invalid("auth.mcp_server_url cannot be changed: archive the credential and create a new one");
      }
      if (auth.token !== undefined && auth.token !== null) patch.token = parseBearerToken(s, auth.token, "auth.token");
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
    return c.json({ id: cred.id, type: "vault_credential_deleted" });
  }));
  app.post("/v1/vaults/:id/credentials/:cid/archive", route(WRITE, async (c, cma) => {
    const s = vaultScope(cma);
    return c.json(renderCredential(await archiveCredential(s, await getCredential(s, vid(c), cid(c)))));
  }));
  app.post("/v1/vaults/:id/credentials/:cid/mcp_oauth_validate", route(WRITE, async (c, cma) => {
    await getCredential(vaultScope(cma), vid(c), cid(c));
    throw notSupported(MCP_OAUTH_REFUSED);
  }));
  app.all("/v1/vaults/*", route(READ, async (c) => {
    throw new CompatError(404, "not_found_error", `Route not found: ${c.req.method} ${c.req.path.slice(0, 200)}`);
  }));
}

// ---- Sessions ----

/** The session document's record of its vaults: the ids and what each MCP server is bound to (no secret). */
export interface SessionVaults {
  ids: string[];
  /** Server name → `credential id@updated_at` (`bindingFingerprint`). */
  bound: Record<string, string>;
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
  return { servers: applyVaultHeaders(servers, await bearerHeaders(s, bound), Object.keys(previous)), bound: bindingFingerprint(bound) };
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
