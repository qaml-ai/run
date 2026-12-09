/**
 * Operator management of one tenant's stored credentials: its provider keys and its API keys.
 *
 * Operators never act AS the tenant (no `X-Tenant-Id`): these are explicit, narrow operations, each recorded in the
 * tenant's `ops_audit` with the operator identity and a required reason. No stored secret value is ever returned;
 * a newly minted API key is returned once, in the mint response only.
 *
 * Reachable only through the ingress's Cloudflare Access door (`/ops/v2/<path>`, `v2/ingress/ops.ts`), which marks
 * its requests with `X-Internal-Ops-Door: access`. The console-cookie `/ops/api/*` proxy and the ops MCP never set
 * it, so a browser session cannot reach credential management.
 */
import type { Context, Hono } from "hono";
import { mintTenantApiKey } from "./crypto.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, isConsoleSignInKeyName, type Env } from "./types.ts";

export const OPS_ACCESS_DOOR_HEADER = "X-Internal-Ops-Door";

const TENANT_ID = /^[A-Za-z0-9_.:@-]{1,200}$/;
const PROVIDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SCOPE = /^[A-Za-z0-9_.:@/-]{1,200}$/;
const KEY_ID = /^key_[A-Za-z0-9]{1,64}$/;
const REASON_MAX = 500;

type C = Context<{ Bindings: Env }>;

function requireAccessDoor(c: C): string {
  if (c.req.header(OPS_ACCESS_DOOR_HEADER) !== "access") {
    throw new ApiError(403, "access_required", "Credential management is available only through the Cloudflare Access operator door (/ops/v2)");
  }
  const viewer = c.req.header("x-ops-viewer")?.trim();
  if (!viewer) throw new ApiError(403, "access_required", "The operator identity is missing");
  return viewer;
}

function requireReason(raw: unknown): string {
  const reason = typeof raw === "string" ? raw.trim() : "";
  if (!reason) throw new ApiError(400, "reason_required", "Give a reason");
  if (reason.length > REASON_MAX) throw new ApiError(400, "invalid_request", `\`reason\` must be at most ${REASON_MAX} characters`);
  return reason;
}

async function readJsonObject(c: C): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_request", "Request body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

async function requireTenant(c: C) {
  const tenantId = c.req.param("tenant") ?? "";
  if (!TENANT_ID.test(tenantId)) throw new ApiError(400, "invalid_request", "`tenant` must be an account id");
  const tenant = getTenantStub(c.env, tenantId);
  if (!(await tenant.getProfile())) throw new ApiError(404, "account_not_found", "Account not found");
  return { tenantId, tenant };
}

function logWrite(event: string, fields: Record<string, unknown>): void {
  console.info(JSON.stringify({ event, ...fields }));
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export function registerOpsTenantCredentialRoutes(app: Hono<{ Bindings: Env }>): void {
  const base = "/v2/admin/ops/tenants/:tenant";

  /** Stored provider keys: names, scope, base URL host and update time; never a value. `?reason=` is required. */
  app.get(`${base}/provider-keys`, async (c) => {
    const viewer = requireAccessDoor(c);
    const reason = requireReason(c.req.query("reason"));
    const { tenantId, tenant } = await requireTenant(c);
    const keys = await tenant.opsListProviderKeys(viewer, reason);
    return c.json({ tenantId, providerKeys: keys.map((k) => ({ ...k, updatedAt: iso(k.updatedAt) })) });
  });

  /** Removes one stored provider key (`?scope=` for a key scope's). Body: `{ "reason": "..." }`. */
  app.delete(`${base}/provider-keys/:provider`, async (c) => {
    const viewer = requireAccessDoor(c);
    const body = await readJsonObject(c);
    const reason = requireReason(body.reason);
    const provider = c.req.param("provider");
    if (!PROVIDER.test(provider)) throw new ApiError(400, "invalid_request", "`provider` must be a provider name");
    const rawScope = c.req.query("scope")?.trim() || null;
    if (rawScope !== null && !SCOPE.test(rawScope)) throw new ApiError(400, "invalid_request", "`scope` must be a key scope");
    const { tenantId, tenant } = await requireTenant(c);
    const removed = await tenant.opsDeleteProviderKey(provider, rawScope, viewer, reason);
    if (!removed) throw new ApiError(404, "not_found", `No stored '${provider.toLowerCase()}' key${rawScope ? ` in scope '${rawScope}'` : ""}`);
    logWrite("ops_provider_key_deleted", { tenantId, provider: removed.provider, scope: removed.scope, operator: viewer });
    return c.json({ ok: true, tenantId, deleted: { ...removed, updatedAt: iso(removed.updatedAt) } });
  });

  /** API keys: id, name, prefix, scopes, created and last-used time; never a value or hash. `?reason=` is required. */
  app.get(`${base}/api-keys`, async (c) => {
    const viewer = requireAccessDoor(c);
    const reason = requireReason(c.req.query("reason"));
    const { tenantId, tenant } = await requireTenant(c);
    const keys = await tenant.opsListApiKeys(viewer, reason);
    return c.json({ tenantId, apiKeys: keys.map((k) => ({ ...k, createdAt: iso(k.createdAt), lastUsedAt: iso(k.lastUsedAt) })) });
  });

  /**
   * Mints a full-access API key for the tenant (for a first-party operator tenant's rotation). Body:
   * `{ "name": "...", "reason": "..." }`; it is stored as `ops:<name>` so the tenant sees an operator issued it. The key
   * is in this response only; it is not stored anywhere it can be read back.
   */
  app.post(`${base}/api-keys`, async (c) => {
    const viewer = requireAccessDoor(c);
    const body = await readJsonObject(c);
    const reason = requireReason(body.reason);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 100) throw new ApiError(400, "invalid_request", "`name` is required (at most 100 characters)");
    if (isConsoleSignInKeyName(name)) throw new ApiError(400, "invalid_request", "That name is reserved for console sign-in keys");
    const { tenantId, tenant } = await requireTenant(c);
    const minted = await mintTenantApiKey(tenantId);
    // The stored name says an operator issued the key, so the tenant's own token list shows it as one.
    const created = await tenant.opsCreateApiKey({ id: minted.id, name: `ops:${name}`, prefix: minted.prefix, keyHash: minted.keyHash }, viewer, reason);
    logWrite("ops_api_key_minted", { tenantId, keyId: created.id, operator: viewer });
    return c.json({
      ok: true, tenantId,
      apiKey: { id: created.id, name: created.name, prefix: created.prefix, scopes: created.scopes, createdAt: iso(created.createdAt) },
      token: minted.token,
    }, 201);
  });

  /** Revokes one plain API key (not a console sign-in or team-member key). Body: `{ "reason": "..." }`. */
  app.post(`${base}/api-keys/:id/revoke`, async (c) => {
    const viewer = requireAccessDoor(c);
    const body = await readJsonObject(c);
    const reason = requireReason(body.reason);
    const id = c.req.param("id");
    if (!KEY_ID.test(id)) throw new ApiError(400, "invalid_request", "`id` must be an API key id");
    const { tenantId, tenant } = await requireTenant(c);
    const outcome = await tenant.opsRevokeApiKey(id, viewer, reason);
    if (outcome === "not_found") throw new ApiError(404, "not_found", `API key '${id}' not found`);
    if (outcome === "not_revocable") {
      throw new ApiError(409, "not_revocable", "That key belongs to a console sign-in or team member; it is revoked through the account, not here");
    }
    logWrite("ops_api_key_revoked", { tenantId, keyId: id, operator: viewer });
    return c.json({ ok: true, tenantId, revoked: id });
  });
}
