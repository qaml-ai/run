/**
 * OpenAI Agents History Stores (`/agents/history_stores` and `.../sessions`, `client.beta.agents.historyStores`).
 *
 * Each history store is a facade document (`oai.history_store`) in the tenant's TenantDO. Sessions configured with a
 * `{ type: "history", store_id }` tool are indexed under `oai.history_store_session` (parent the store id) so
 * `GET /agents/history_stores/:id/sessions` lists them in token pages.
 */

import { Buffer } from "node:buffer";
import type { Context, Hono } from "hono";
import { randomId } from "../../crypto.ts";
import type { Env } from "../../types.ts";
import { invalid, OpenAICompatError } from "./errors.ts";
import { normalizeMetadata, nowSec, type Json } from "./mapping.ts";
import type { Ctx, SessionDoc } from "./routes.ts";

type C = Context<{ Bindings: Env }>;

export const NS_HISTORY_STORE = "oai.history_store";
export const NS_HISTORY_STORE_SESSION = "oai.history_store_session";

const STORE_ID_RE = /^hist_[A-Za-z0-9]{1,64}$/;
const STORE_FIELDS = new Set(["name", "metadata"]);

export interface HistoryStoreDoc extends Json {
  id: string;
  name: string | null;
  metadata: Record<string, string> | null;
  created_at: number;
}

function storeNotFound(id: string, param: string | null = null): OpenAICompatError {
  return new OpenAICompatError(404, "not_found_error", `No history store found with id '${id}'.`, "not_found", param);
}

function rejectUnknown(body: Json, allowed: ReadonlySet<string>): void {
  for (const k of Object.keys(body)) {
    if (!allowed.has(k)) {
      throw new OpenAICompatError(400, "invalid_request_error", `Unknown parameter: '${k}'.`, "unknown_parameter", k);
    }
  }
}

function parseStoreName(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 256) {
    throw invalid("`name` must be a string of 1 to 256 characters.", "name");
  }
  return raw;
}

function parseStoreMetadata(raw: unknown): Record<string, string> | null {
  if (raw === undefined || raw === null) return null;
  return normalizeMetadata(raw, "metadata");
}

function encodeTokenCursor(id: string): string {
  return Buffer.from(JSON.stringify({ a: id }), "utf8").toString("base64url");
}

function decodeTokenCursor(raw: string): string {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { a?: unknown };
    if (typeof parsed.a === "string" && parsed.a.length > 0) return parsed.a;
  } catch {}
  throw invalid("`page` is not a cursor this list returned.", "page");
}

function parseTokenPageQuery(c: C): { limit: number; after: string | null } {
  const rawLimit = c.req.query("limit");
  const limit = rawLimit === undefined || rawLimit === "" ? 20 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw invalid("`limit` must be an integer from 1 to 100.", "limit");
  }
  const page = c.req.query("page");
  return { limit, after: page ? decodeTokenCursor(page) : null };
}

export function renderHistoryStore(doc: HistoryStoreDoc): Json {
  return {
    id: doc.id,
    created_at: nowSec(doc.created_at),
    metadata: doc.metadata,
    name: doc.name,
  };
}

async function loadStore(ctx: Ctx, id: string, param: string | null = null): Promise<HistoryStoreDoc> {
  if (!STORE_ID_RE.test(id)) throw storeNotFound(id, param);
  const doc = (await ctx.tenant.compatGet(NS_HISTORY_STORE, id)) as HistoryStoreDoc | null;
  if (!doc) throw storeNotFound(id, param);
  return doc;
}

/** History store ids referenced by `tools: [{ type: "history", store_id }]`. */
export function historyStoreIdsOfTools(tools: Json[]): string[] {
  const out: string[] = [];
  for (const t of tools) {
    if (t.type === "history" && typeof t.store_id === "string" && t.store_id.length > 0 && !out.includes(t.store_id)) {
      out.push(t.store_id);
    }
  }
  return out;
}

/** Verifies every history store referenced in `tools` exists for this tenant. */
export async function verifyHistoryStoreRefs(ctx: Ctx, tools: Json[]): Promise<void> {
  for (const [i, t] of tools.entries()) {
    if (t.type === "history" && typeof t.store_id === "string" && t.store_id.length > 0) {
      await loadStore(ctx, t.store_id, `agent.tools[${i}].store_id`);
    }
  }
}

/** Indexes `doc` under every history store named in its `history` tools. */
export async function indexSessionHistoryStores(ctx: Ctx, doc: SessionDoc): Promise<void> {
  const storeIds = historyStoreIdsOfTools(doc.config.tools);
  for (const storeId of storeIds) {
    await ctx.tenant.compatPut(
      NS_HISTORY_STORE_SESSION,
      `${storeId}:${doc.id}`,
      { store_id: storeId, session_id: doc.id },
      storeId,
      { ifAbsent: true, createdAt: doc.created_at },
    );
  }
}

/** Registers `/agents/history_stores*` routes. Must be registered before `/agents/:id`. */
export function registerHistoryStoreRoutes(
  app: Hono<{ Bindings: Env }>,
  h: (fn: (ctx: Ctx, c: C) => Promise<Response>) => (c: C) => Promise<Response>,
  readBody: (c: C, max?: number) => Promise<Json>,
  loadAndRenderSession: (ctx: Ctx, sessionId: string) => Promise<Json | null>,
): void {
  const json = (data: unknown, status = 200) => Response.json(data, { status });

  app.post("/agents/history_stores", h(async (ctx, c) => {
    const body = await readBody(c);
    rejectUnknown(body, STORE_FIELDS);
    const id = randomId("hist", 12);
    const name = parseStoreName(body.name);
    const metadata = parseStoreMetadata(body.metadata);
    const now = Date.now();
    const doc: HistoryStoreDoc = { id, name, metadata, created_at: now };
    await ctx.tenant.compatPut(NS_HISTORY_STORE, id, doc, null, { createdAt: now });
    return json(renderHistoryStore(doc));
  }));

  app.get("/agents/history_stores", h(async (ctx, c) => {
    const { limit, after } = parseTokenPageQuery(c);
    const page = await ctx.tenant.compatList(NS_HISTORY_STORE, { limit, afterId: after, order: "desc" });
    const docs = page.docs as HistoryStoreDoc[];
    const hasMore = page.next !== null;
    const last = docs[docs.length - 1];
    return json({
      object: "page",
      data: docs.map(renderHistoryStore),
      has_more: hasMore,
      next: hasMore && last ? encodeTokenCursor(last.id) : null,
    });
  }));

  app.get("/agents/history_stores/:id/sessions", h(async (ctx, c) => {
    const store = await loadStore(ctx, c.req.param("id") ?? "");
    const { limit, after } = parseTokenPageQuery(c);
    const page = await ctx.tenant.compatList(NS_HISTORY_STORE_SESSION, { parent: store.id, limit, afterId: after, order: "desc" });
    const links = page.docs as Array<{ store_id: string; session_id: string }>;
    const rendered = (await Promise.all(links.map((l) => loadAndRenderSession(ctx, String(l.session_id))))).filter((s): s is Json => s !== null);
    const hasMore = page.next !== null;
    const last = links[links.length - 1];
    return json({
      object: "page",
      data: rendered,
      has_more: hasMore,
      next: hasMore && last ? encodeTokenCursor(`${last.store_id}:${last.session_id}`) : null,
    });
  }));

  app.get("/agents/history_stores/:id", h(async (ctx, c) => {
    const doc = await loadStore(ctx, c.req.param("id") ?? "");
    return json(renderHistoryStore(doc));
  }));

  app.post("/agents/history_stores/:id", h(async (ctx, c) => {
    const doc = await loadStore(ctx, c.req.param("id") ?? "");
    const body = await readBody(c);
    rejectUnknown(body, STORE_FIELDS);
    const updated: HistoryStoreDoc = {
      ...doc,
      ...(Object.prototype.hasOwnProperty.call(body, "name") ? { name: parseStoreName(body.name) } : {}),
      ...(Object.prototype.hasOwnProperty.call(body, "metadata") ? { metadata: parseStoreMetadata(body.metadata) } : {}),
    };
    await ctx.tenant.compatPut(NS_HISTORY_STORE, updated.id, updated, null, { createdAt: updated.created_at });
    return json(renderHistoryStore(updated));
  }));

  app.delete("/agents/history_stores/:id", h(async (ctx, c) => {
    const doc = await loadStore(ctx, c.req.param("id") ?? "");
    await ctx.tenant.compatDeleteByParent(NS_HISTORY_STORE_SESSION, doc.id);
    await ctx.tenant.compatDelete(NS_HISTORY_STORE, doc.id);
    return json({ id: doc.id, deleted: true });
  }));
}
