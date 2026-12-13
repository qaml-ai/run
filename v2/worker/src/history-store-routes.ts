/**
 * Native v2 HTTP routes for core history stores (`/v2/history-stores*`).
 */
import type { Hono } from "hono";
import {
  attachAgentRefToHistoryStore,
  createHistoryStore,
  deleteHistoryStore,
  detachAgentFromHistoryStore,
  formatHistoryMember,
  formatHistoryStore,
  getHistoryStore,
  historyErrorToApiError,
  listHistoryStoreMembers,
  listHistoryStores,
  readHistoryStoreAgent,
  searchHistoryStore,
  updateHistoryStore,
} from "./history-stores.ts";
import { readBody, storeContext as histCtx, withStoreErrors, type TenantRouteFn } from "./store-routes.ts";
import { ApiError, type Env } from "./types.ts";

function parseLimit(raw: string | undefined, def = 50): number {
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new ApiError(400, "invalid_request", "'limit' must be an integer between 1 and 100");
  }
  return n;
}

const run = withStoreErrors(historyErrorToApiError);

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
    return c.json({ store: formatHistoryStore(store) }, 201);
  }));

  app.get("/v2/history-stores", tenantRoute(READ, async (c, auth) => {
    const out = await run(() =>
      listHistoryStores(histCtx(c, auth), {
        limit: parseLimit(c.req.query("limit")),
        after: c.req.query("after") || undefined,
      }),
    );
    return c.json({ stores: out.stores.map(formatHistoryStore), nextCursor: out.next });
  }));

  app.get("/v2/history-stores/:storeId", tenantRoute(READ, async (c, auth) => {
    const store = await run(() => getHistoryStore(histCtx(c, auth), c.req.param("storeId")!));
    return c.json({ store: formatHistoryStore(store) });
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
    return c.json({ store: formatHistoryStore(store) });
  }));

  app.delete("/v2/history-stores/:storeId", tenantRoute(WRITE, async (c, auth) => {
    const out = await run(() => deleteHistoryStore(histCtx(c, auth), c.req.param("storeId")!));
    return c.json({ ok: true, deleted: true, id: out.id });
  }));

  app.post("/v2/history-stores/:storeId/agents", tenantRoute(WRITE, async (c, auth) => {
    const body = await readBody(c);
    const ctx = histCtx(c, auth);
    const member = await run(() =>
      attachAgentRefToHistoryStore(ctx, c.req.param("storeId")!, {
        agentId: body.agentId,
        agentKey: body.agentKey,
        externalId: body.externalId,
      }),
    );
    return c.json({ member: formatHistoryMember(member) }, 201);
  }));

  app.get("/v2/history-stores/:storeId/agents", tenantRoute(READ, async (c, auth) => {
    const out = await run(() =>
      listHistoryStoreMembers(histCtx(c, auth), c.req.param("storeId")!, {
        limit: parseLimit(c.req.query("limit")),
        after: c.req.query("after") || undefined,
      }),
    );
    return c.json({ agents: out.members.map(formatHistoryMember), nextCursor: out.next });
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
