/**
 * Native v2 HTTP routes for core history stores (`/v2/history-stores*`).
 */
import type { Context, Hono } from "hono";
import {
  attachAgentToHistoryStore,
  createHistoryStore,
  deleteHistoryStore,
  detachAgentFromHistoryStore,
  getHistoryStore,
  historyErrorToApiError,
  listHistoryStoreMembers,
  listHistoryStores,
  readHistoryStoreAgent,
  searchHistoryStore,
  updateHistoryStore,
  type CoreHistoryMember,
  type CoreHistoryStore,
  type HistoryCtx,
} from "./history-stores.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type AuthContext, type Env } from "./types.ts";

type C = Context<{ Bindings: Env }>;
type Json = Record<string, unknown>;
type TenantRouteFn = (
  scope: string | readonly string[],
  fn: (c: C, auth: AuthContext) => Response | Promise<Response>,
) => (c: C) => Promise<Response>;

function histCtx(c: C, auth: AuthContext): HistoryCtx {
  return { env: c.env, tenantId: auth.tenantId, tenant: getTenantStub(c.env, auth.tenantId) };
}

function formatStore(s: CoreHistoryStore): Json {
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    metadata: s.metadata,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

function formatMember(m: CoreHistoryMember): Json {
  return {
    storeId: m.storeId,
    agentId: m.agentId,
    agentKey: m.agentKey,
    ...(m.externalId ? { externalId: m.externalId } : {}),
    attachedAt: m.attachedAt,
  };
}

function parseLimit(raw: string | undefined, def = 50): number {
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new ApiError(400, "invalid_request", "'limit' must be an integer between 1 and 100");
  }
  return n;
}

async function readBody(c: C, optional = false): Promise<Json> {
  const text = await c.req.text();
  if (!text.trim()) {
    if (optional) return {};
    throw new ApiError(400, "invalid_request", "JSON request body is required");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_json", "Request body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  return parsed as Json;
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw historyErrorToApiError(err);
  }
}

export function registerHistoryStoreRoutes(app: Hono<{ Bindings: Env }>, tenantRoute: TenantRouteFn): void {
  const READ = "agent:read";
  const WRITE = "agent:write";

  app.post("/v2/history-stores", tenantRoute(WRITE, async (c, auth) => {
    const body = await readBody(c, true);
    const store = await run(() =>
      createHistoryStore(histCtx(c, auth), {
        name: body.name,
        description: body.description,
        metadata: body.metadata,
      }),
    );
    return c.json({ store: formatStore(store) }, 201);
  }));

  app.get("/v2/history-stores", tenantRoute(READ, async (c, auth) => {
    const out = await run(() =>
      listHistoryStores(histCtx(c, auth), {
        limit: parseLimit(c.req.query("limit")),
        after: c.req.query("after") || undefined,
      }),
    );
    return c.json({ stores: out.stores.map(formatStore), nextCursor: out.next });
  }));

  app.get("/v2/history-stores/:storeId", tenantRoute(READ, async (c, auth) => {
    const store = await run(() => getHistoryStore(histCtx(c, auth), c.req.param("storeId")!));
    return c.json({ store: formatStore(store) });
  }));

  app.patch("/v2/history-stores/:storeId", tenantRoute(WRITE, async (c, auth) => {
    const body = await readBody(c);
    const store = await run(() =>
      updateHistoryStore(histCtx(c, auth), c.req.param("storeId")!, {
        name: body.name,
        description: body.description,
        metadata: body.metadata,
      }),
    );
    return c.json({ store: formatStore(store) });
  }));

  app.delete("/v2/history-stores/:storeId", tenantRoute(WRITE, async (c, auth) => {
    const out = await run(() => deleteHistoryStore(histCtx(c, auth), c.req.param("storeId")!));
    return c.json({ ok: true, deleted: true, id: out.id });
  }));

  app.post("/v2/history-stores/:storeId/agents", tenantRoute(WRITE, async (c, auth) => {
    const body = await readBody(c);
    const ref =
      typeof body.agentId === "string" && body.agentId.trim()
        ? body.agentId.trim()
        : typeof body.agentKey === "string" && body.agentKey.trim()
          ? body.agentKey.trim()
          : "";
    if (!ref) throw new ApiError(400, "invalid_request", "'agentId' or 'agentKey' is required");
    const ctx = histCtx(c, auth);
    const resolved = await ctx.tenant.resolveAgent(ref);
    if (!resolved) throw new ApiError(404, "agent_not_found", `No agent '${ref}'`);
    const member = await run(() =>
      attachAgentToHistoryStore(ctx, c.req.param("storeId")!, {
        agentId: resolved.id,
        agentKey: resolved.key,
        ...(typeof body.externalId === "string" && body.externalId.trim() ? { externalId: body.externalId.trim() } : {}),
      }),
    );
    return c.json({ member: formatMember(member) }, 201);
  }));

  app.get("/v2/history-stores/:storeId/agents", tenantRoute(READ, async (c, auth) => {
    const out = await run(() =>
      listHistoryStoreMembers(histCtx(c, auth), c.req.param("storeId")!, {
        limit: parseLimit(c.req.query("limit")),
        after: c.req.query("after") || undefined,
      }),
    );
    return c.json({ agents: out.members.map(formatMember), nextCursor: out.next });
  }));

  app.delete("/v2/history-stores/:storeId/agents/:agentId", tenantRoute(WRITE, async (c, auth) => {
    const out = await run(() =>
      detachAgentFromHistoryStore(histCtx(c, auth), c.req.param("storeId")!, c.req.param("agentId")!),
    );
    return c.json({ ok: true, deleted: true, agentId: out.agentId });
  }));

  app.post("/v2/history-stores/:storeId/search", tenantRoute(READ, async (c, auth) => {
    const body = await readBody(c);
    const out = await run(() =>
      searchHistoryStore(histCtx(c, auth), c.req.param("storeId")!, {
        query: typeof body.query === "string" ? body.query : "",
        limit: typeof body.limit === "number" ? body.limit : undefined,
        role: typeof body.role === "string" ? body.role : undefined,
        after: typeof body.after === "string" ? body.after : undefined,
        before: typeof body.before === "string" ? body.before : undefined,
      }),
    );
    return c.json(out);
  }));

  app.post("/v2/history-stores/:storeId/read", tenantRoute(READ, async (c, auth) => {
    const body = await readBody(c);
    const agentId = typeof body.agentId === "string" ? body.agentId.trim() : "";
    if (!agentId) throw new ApiError(400, "invalid_request", "'agentId' is required");
    const out = await run(() =>
      readHistoryStoreAgent(histCtx(c, auth), c.req.param("storeId")!, agentId, {
        ...(typeof body.position === "number" ? { position: body.position } : {}),
        ...(typeof body.runId === "string" ? { runId: body.runId } : {}),
        ...(typeof body.before === "number" ? { before: body.before } : {}),
        ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
        ...(typeof body.maxCharsPerMessage === "number" ? { maxCharsPerMessage: body.maxCharsPerMessage } : {}),
      }),
    );
    return c.json(out);
  }));
}
