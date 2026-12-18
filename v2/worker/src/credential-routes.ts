/** Tenant keys and opt-in OAuth grants (V2-L83). Both read metadata only. */
import { CREDENTIAL_SCOPES as READ } from "./lib/scopes.ts";
import type { Context, Hono } from "hono";
import {
  actorOf,
  deleteCredential,
  getCredential,
  listAudit,
  listCredentials,
  parseCredentialKey,
  parseCredentialPageParams,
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
  fn: (c: C, auth: AuthContext) => Response | Promise<Response>,
) => (c: C) => Promise<Response>;

const WRITE = "credential:write";

function ctxOf(c: C, auth: AuthContext): NativeCtx {
  return { env: c.env, tenantId: auth.tenantId, tenant: getTenantStub(c.env, auth.tenantId) };
}

function pageParams(c: C): { limit: number; after?: string } {
  return parseCredentialPageParams({ limit: c.req.query("limit"), cursor: c.req.query("cursor") });
}

/** v3 accepts role credentials only on write. Both versions use the same store and scopes. */
export async function putCredentialResponse(c: C, auth: AuthContext, version: "v2" | "v3", createOnly: boolean) {
  const key = parseCredentialKey(c.req.param("key"));
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError(400, "invalid_request", "The body must be a JSON object");
  const input = parseCredentialPut(body as Record<string, unknown>);
  if (version === "v3" && !input.awsRoleArn) throw new ApiError(400, "invalid_request", "An AWS credential requires awsRoleArn");
  const { record, created } = await putCredential(ctxOf(c, auth), key, input, actorOf(auth), { createOnly, oauth: auth.kind === "oauth" });
  return c.json(renderCredential(record), created ? 201 : 200);
}

export function registerCredentialRoutes(app: Hono<{ Bindings: Env }>, tenantRoute: TenantRouteFn, createOnlyRequested: (r: Request) => boolean): void {
  app.put("/v2/credentials/:key", tenantRoute(WRITE, (c, auth) =>
    putCredentialResponse(c, auth, "v2", createOnlyRequested(c.req.raw))));

  app.get("/v2/credentials", tenantRoute(READ, async (c, auth) => {
    const page = await listCredentials(ctxOf(c, auth), pageParams(c));
    return c.json({ credentials: page.credentials.map(renderCredential), next: page.next });
  }));

  app.get("/v2/credentials/:key", tenantRoute(READ, async (c, auth) => {
    return c.json(renderCredential(await getCredential(ctxOf(c, auth), parseCredentialKey(c.req.param("key")))));
  }));

  app.delete("/v2/credentials/:key", tenantRoute(WRITE, async (c, auth) => {
    const key = parseCredentialKey(c.req.param("key"));
    await deleteCredential(ctxOf(c, auth), key, actorOf(auth));
    return c.json({ key, deleted: true });
  }));

  // Admin events of a key (create, update, rotate, delete, attach, detach), newest first; kept after a delete.
  app.get("/v2/credentials/:key/audit", tenantRoute(READ, async (c, auth) => {
    const key = parseCredentialKey(c.req.param("key"));
    const page = await listAudit(ctxOf(c, auth), key, pageParams(c));
    return c.json({ key, events: page.events, next: page.next });
  }));
}
