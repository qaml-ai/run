/**
 * OpenAI Agents History Stores adapter (`/agents/history_stores`, `client.beta.agents.historyStores` and `.sessions`).
 *
 * Thin view over the core history store primitive (`v2/worker/src/history-stores.ts`):
 * - Maps store CRUD and session listing onto core history store documents (`core.histstore`, `core.histstore_member`).
 * - Attaches sessions referencing `{ type: "history", store_id }` into the core store so cross-session FTS5 search
 *   works both from OpenAI agent loops (`history_search` / `history_read` / `history_list`) and `/v2/history-stores`.
 */
import { storeMetadata, storePatch, storeView, tokenPage, tokenPageQuery } from "./store-helpers.ts";
import type { Context, Hono } from "hono";
import * as core from "../../history-stores.ts";
import type { Env } from "../../types.ts";
import { invalid, OpenAICompatError } from "./errors.ts";
import type { Json } from "./mapping.ts";
import type { Ctx } from "./routes.ts";

type C = Context<{ Bindings: Env }>;

const renderStore = storeView("agents.history_store");

function histCtx(ctx: Ctx): core.HistoryCtx {
  return { env: ctx.env, tenantId: ctx.auth.tenantId, tenant: ctx.tenant };
}

function mapError(err: unknown): never {
  if (err instanceof OpenAICompatError) throw err;
  if (err instanceof core.HistoryStoreError) {
    if (err.kind === "invalid_request") throw invalid(err.message, err.param);
    throw new OpenAICompatError(404, "not_found_error", `No history store found with id '${err.resourceId ?? ""}'.`, "not_found");
  }
  throw err;
}

async function wrap<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    mapError(err);
  }
}

export async function assertOpenAIHistoryStoresExist(ctx: Ctx, storeIds: readonly string[]): Promise<void> {
  for (const id of storeIds) {
    const store = await core.getHistoryStoreOrNull(histCtx(ctx), id);
    if (!store) {
      throw new OpenAICompatError(404, "not_found_error", `No history store found with id '${id}'.`, "not_found");
    }
  }
}

export async function indexSessionHistoryStores(
  ctx: Ctx,
  storeIds: readonly string[],
  member: { agentId: string; agentKey: string; sessionId: string },
): Promise<void> {
  for (const storeId of storeIds) {
    await core.attachAgentToHistoryStore(histCtx(ctx), storeId, {
      agentId: member.agentId,
      agentKey: member.agentKey,
      externalId: member.sessionId,
    }).catch(() => {});
  }
}

export function registerHistoryStoreRoutes(
  app: Hono<{ Bindings: Env }>,
  h: (fn: (ctx: Ctx, c: C) => Promise<Response>) => (c: C) => Promise<Response>,
  readBody: (c: C, maxBytes?: number) => Promise<Json>,
  renderSessionById: (ctx: Ctx, sessionId: string) => Promise<Json | null>,
): void {
  const json = (data: unknown, status = 200) => Response.json(data, { status });

  // POST /agents/history_stores
  app.post("/agents/history_stores", h(async (ctx, c) => {
    const body = await readBody(c);
    const metadata = storeMetadata(body) ?? {};
    const store = await wrap(() =>
      core.createHistoryStore(histCtx(ctx), { name: body.name, metadata, maxNameLength: 256 }),
    );
    return json(renderStore(store));
  }));

  // GET /agents/history_stores (TokenPage)
  app.get("/agents/history_stores", h(async (ctx, c) => {
    const page = tokenPageQuery(c.req);
    const out = await wrap(() => core.listHistoryStores(histCtx(ctx), page));
    const data = out.stores.map(renderStore);
    return json(tokenPage(out.stores, out.next, data));
  }));

  // GET /agents/history_stores/:id
  app.get("/agents/history_stores/:id", h(async (ctx, c) => {
    const store = await wrap(() => core.getHistoryStore(histCtx(ctx), c.req.param("id") ?? ""));
    return json(renderStore(store));
  }));

  // POST /agents/history_stores/:id
  app.post("/agents/history_stores/:id", h(async (ctx, c) => {
    const body = await readBody(c);
    const patch = storePatch(body);
    const store = await wrap(() =>
      core.updateHistoryStore(histCtx(ctx), c.req.param("id") ?? "", patch),
    );
    return json(renderStore(store));
  }));

  // DELETE /agents/history_stores/:id
  app.delete("/agents/history_stores/:id", h(async (ctx, c) => {
    const out = await wrap(() => core.deleteHistoryStore(histCtx(ctx), c.req.param("id") ?? ""));
    return json({ id: out.id, object: "agents.history_store.deleted", deleted: true });
  }));

  // GET /agents/history_stores/:id/sessions (TokenPage of AgentSession)
  app.get("/agents/history_stores/:id/sessions", h(async (ctx, c) => {
    const storeId = c.req.param("id") ?? "";
    const page = tokenPageQuery(c.req);
    const out = await wrap(() => core.listHistoryStoreMembers(histCtx(ctx), storeId, page));
    const sessions = (
      await Promise.all(
        out.members
          .filter((m) => Boolean(m.externalId))
          .map((m) => renderSessionById(ctx, m.externalId!)),
      )
    ).filter((s): s is Json => s !== null);
    return json(tokenPage(out.members, out.next, sessions));
  }));
}
