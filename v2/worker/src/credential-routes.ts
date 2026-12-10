/**
 * Native proxied credentials (`/v2/credentials*`, `credentials/native.ts`): thin JSON routes. Tenant API keys only:
 * OAuth tokens and agent-scoped tokens are refused (a browser or a connected app never manages secrets). Writes need
 * `credential:write`, reads `credential:read` (or write). A team admin's key (`*`) holds them; a team member's
 * session key does not (`lib/scopes.ts` withholds them from the member grant, and a member cannot mint them); a
 * scoped API key holds them only when minted with them. Attaching a credential to an agent or a definition needs one
 * of them too. No read returns a value, a sealed value or a placeholder.
 */
import type { Context, Hono } from "hono";
import {
  actorOf,
  deleteCredential,
  getCredential,
  listAudit,
  listCredentials,
  parseCredentialKey,
  parseCredentialPut,
  putCredential,
  renderCredential,
  type NativeCtx,
} from "./credentials/native.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type AuthContext, type Env } from "./types.ts";

type C = Context<{ Bindings: Env }>;
type TenantRouteFn = (
  scope: string | readonly string[],
  opts: { disallowOAuth?: boolean },
  fn: (c: C, auth: AuthContext) => Response | Promise<Response>,
) => (c: C) => Promise<Response>;

const READ = ["credential:read", "credential:write"] as const;
const WRITE = "credential:write";

function ctxOf(c: C, auth: AuthContext): NativeCtx {
  return { env: c.env, tenantId: auth.tenantId, tenant: getTenantStub(c.env, auth.tenantId) };
}

function pageParams(c: C): { limit: number; after?: string } {
  const raw = c.req.query("limit");
  if (raw !== undefined && !/^\d{1,4}$/.test(raw)) throw new ApiError(400, "invalid_request", "limit must be a positive integer");
  const limit = Math.min(100, Math.max(1, raw === undefined ? 50 : Number(raw)));
  const cursor = c.req.query("cursor");
  if (cursor !== undefined && !/^\d{1,16}:[A-Za-z0-9_-]{1,140}$/.test(cursor)) throw new ApiError(400, "invalid_request", "cursor is malformed");
  return { limit, ...(cursor ? { after: cursor } : {}) };
}

export function registerCredentialRoutes(app: Hono<{ Bindings: Env }>, tenantRoute: TenantRouteFn, createOnlyRequested: (r: Request) => boolean): void {
  app.put("/v2/credentials/:key", tenantRoute(WRITE, { disallowOAuth: true }, async (c, auth) => {
    const key = parseCredentialKey(c.req.param("key"));
    const body = await c.req.json().catch(() => {
      throw new ApiError(400, "invalid_request", "The body must be JSON: { value?, envName?, allowedHosts?, inject?, description?, metadata? }");
    });
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError(400, "invalid_request", "The body must be a JSON object");
    const input = parseCredentialPut(body as Record<string, unknown>);
    const { record, created } = await putCredential(ctxOf(c, auth), key, input, actorOf(auth), { createOnly: createOnlyRequested(c.req.raw) });
    return c.json(renderCredential(record), created ? 201 : 200);
  }));

  app.get("/v2/credentials", tenantRoute(READ, { disallowOAuth: true }, async (c, auth) => {
    const page = await listCredentials(ctxOf(c, auth), pageParams(c));
    return c.json({ credentials: page.credentials.map(renderCredential), next: page.next });
  }));

  app.get("/v2/credentials/:key", tenantRoute(READ, { disallowOAuth: true }, async (c, auth) => {
    return c.json(renderCredential(await getCredential(ctxOf(c, auth), parseCredentialKey(c.req.param("key")))));
  }));

  app.delete("/v2/credentials/:key", tenantRoute(WRITE, { disallowOAuth: true }, async (c, auth) => {
    const key = parseCredentialKey(c.req.param("key"));
    await deleteCredential(ctxOf(c, auth), key, actorOf(auth));
    return c.json({ key, deleted: true });
  }));

  // Admin events of a key (create, update, rotate, delete, attach, detach), newest first; kept after a delete.
  app.get("/v2/credentials/:key/audit", tenantRoute(READ, { disallowOAuth: true }, async (c, auth) => {
    const key = parseCredentialKey(c.req.param("key"));
    const page = await listAudit(ctxOf(c, auth), key, pageParams(c));
    return c.json({ key, events: page.events, next: page.next });
  }));
}
