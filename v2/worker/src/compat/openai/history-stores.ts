/**
 * OpenAI Agents History Stores adapter (`/agents/history_stores`, `client.beta.agents.historyStores` and `.sessions`).
 *
 * Thin view over the core history store primitive (`v2/worker/src/history-stores.ts`):
 * - Maps store CRUD and session listing onto core history store documents (`core.histstore`, `core.histstore_member`).
 * - Attaches sessions referencing `{ type: "history", store_id }` into the core store so cross-session FTS5 search
 *   works both from OpenAI agent loops (`history_search` / `history_read` / `history_list`) and `/v2/history-stores`.
 */
import { Buffer } from "node:buffer";
import type { Context, Hono } from "hono";
import * as core from "../../history-stores.ts";
import type { Env } from "../../types.ts";
import { invalid, OpenAICompatError } from "./errors.ts";
import { normalizeMetadata, type Json } from "./mapping.ts";
import type { Ctx } from "./routes.ts";

type C = Context<{ Bindings: Env }>;

const STORE_FIELDS = new Set(["name", "metadata"]);

function toEpochSec(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : Math.floor(Date.now() / 1000);
}

function rejectUnknown(body: Json, allowed: ReadonlySet<string>): void {
  for (const k of Object.keys(body)) {
    if (!allowed.has(k)) {
      throw new OpenAICompatError(400, "invalid_request_error", `Unknown parameter: '${k}'.`, "unknown_parameter", k);
    }
  }
}

function encodeTokenCursor(id: string): string {
  return Buffer.from(JSON.stringify({ a: id }), "utf8").toString("base64url");
}

function decodeTokenCursor(raw: string): string {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { a?: unknown };
    if (typeof parsed.a === "string" && parsed.a.length > 0 && parsed.a.length <= 128) return parsed.a;
  } catch {
    // fall through
  }
  return raw;
}

function parseLimit(raw: string | undefined, def = 20): number {
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw invalid("`limit` must be an integer between 1 and 100.", "limit");
  }
  return n;
}

function parseOrder(raw: string | undefined): "asc" | "desc" {
  if (raw === undefined || raw === "") return "desc";
  if (raw !== "asc" && raw !== "desc") throw invalid("`order` must be 'asc' or 'desc'.", "order");
  return raw;
}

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

function renderStore(s: core.CoreHistoryStore): Json {
  return {
    id: s.id,
    object: "agents.history_store",
    created_at: toEpochSec(s.createdAt),
    name: s.name || null,
    metadata: Object.keys(s.metadata).length > 0 ? s.metadata : null,
  };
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
    rejectUnknown(body, STORE_FIELDS);
    const metadata = body.metadata === undefined || body.metadata === null ? {} : normalizeMetadata(body.metadata, "metadata");
    const store = await wrap(() =>
      core.createHistoryStore(histCtx(ctx), { name: body.name, metadata, maxNameLength: 256 }),
    );
    return json(renderStore(store));
  }));

  // GET /agents/history_stores (TokenPage)
  app.get("/agents/history_stores", h(async (ctx, c) => {
    const limit = parseLimit(c.req.query("limit"));
    const order = parseOrder(c.req.query("order"));
    const rawPage = c.req.query("page");
    const afterId = rawPage ? decodeTokenCursor(rawPage) : undefined;
    const out = await wrap(() => core.listHistoryStores(histCtx(ctx), { limit, order, afterId }));
    const data = out.stores.map(renderStore);
    const lastId = out.stores[out.stores.length - 1]?.id;
    const hasMore = Boolean(out.next) && Boolean(lastId);
    return json({
      object: "list",
      data,
      next_page: hasMore && lastId ? encodeTokenCursor(lastId) : null,
      has_more: hasMore,
    });
  }));

  // GET /agents/history_stores/:id
  app.get("/agents/history_stores/:id", h(async (ctx, c) => {
    const store = await wrap(() => core.getHistoryStore(histCtx(ctx), c.req.param("id") ?? ""));
    return json(renderStore(store));
  }));

  // POST /agents/history_stores/:id
  app.post("/agents/history_stores/:id", h(async (ctx, c) => {
    const body = await readBody(c);
    rejectUnknown(body, STORE_FIELDS);
    const metadata =
      body.metadata === undefined
        ? undefined
        : body.metadata === null
          ? null
          : normalizeMetadata(body.metadata, "metadata");
    const store = await wrap(() =>
      core.updateHistoryStore(histCtx(ctx), c.req.param("id") ?? "", {
        name: body.name,
        metadata,
        replaceMetadata: true,
        allowClearName: true,
        maxNameLength: 256,
      }),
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
    const limit = parseLimit(c.req.query("limit"));
    const order = parseOrder(c.req.query("order"));
    const rawPage = c.req.query("page");
    const afterId = rawPage ? decodeTokenCursor(rawPage) : undefined;
    const out = await wrap(() => core.listHistoryStoreMembers(histCtx(ctx), storeId, { limit, order, afterId }));
    const sessions = (
      await Promise.all(
        out.members
          .filter((m) => Boolean(m.externalId))
          .map((m) => renderSessionById(ctx, m.externalId!)),
      )
    ).filter((s): s is Json => s !== null);
    const lastId = out.members[out.members.length - 1]?.id;
    const hasMore = Boolean(out.next) && Boolean(lastId);
    return json({
      object: "list",
      data: sessions,
      next_page: hasMore && lastId ? encodeTokenCursor(lastId) : null,
      has_more: hasMore,
    });
  }));
}
