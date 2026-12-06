/**
 * OpenAI Agents Memory Stores adapter (`/agents/memory_stores`, `client.beta.agents.memoryStores` and `.notes`).
 *
 * Thin view over the core memory store primitive (`v2/worker/src/memory-stores.ts`):
 * - Maps OpenAI's memory_store and memory_note endpoints onto core store/memory operations.
 * - Translates `MemoryStoreError` to `OpenAICompatError` shapes (`invalid_request_error`, `not_found_error`, `conflict_error`).
 * - Formats OpenAI wire envelopes (`agents.memory_store`, `agents.memory_note`, `agents.memory_note.metadata`,
 *   `agents.memory_note.deleted`) and TokenPage / CursorPage pagination.
 */
import { Buffer } from "node:buffer";
import type { Context, Hono } from "hono";
import * as core from "../../memory-stores.ts";
import type { Env } from "../../types.ts";
import { invalid, OpenAICompatError } from "./errors.ts";
import { normalizeMetadata, type Json } from "./mapping.ts";
import type { Ctx } from "./routes.ts";

type C = Context<{ Bindings: Env }>;

const STORE_FIELDS = new Set(["name", "metadata"]);
const NOTE_CREATE_FIELDS = new Set(["path", "content"]);
const NOTE_UPDATE_FIELDS = new Set(["content", "expected_revision"]);
const MAX_NOTE_CONTENT_BYTES = core.MAX_MEMORY_BYTES;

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

function memCtx(ctx: Ctx): core.MemoryCtx {
  return { env: ctx.env, tenantId: ctx.auth.tenantId, tenant: ctx.tenant };
}

function actorOf(ctx: Ctx): core.MemoryActor {
  return { type: "api_actor", api_key_id: ctx.auth.keyId ?? "openai" };
}

function mapError(err: unknown): never {
  if (err instanceof OpenAICompatError) throw err;
  if (err instanceof core.MemoryStoreError) {
    switch (err.kind) {
      case "invalid_request":
        throw invalid(err.message, err.param);
      case "archived":
        throw new OpenAICompatError(409, "conflict_error", err.message, "conflict");
      case "not_found": {
        const what = err.resource === "memory" ? "memory note" : "memory store";
        throw new OpenAICompatError(404, "not_found_error", `No ${what} found with id '${err.resourceId ?? ""}'.`, "not_found");
      }
      case "path_conflict":
        throw new OpenAICompatError(409, "conflict_error", err.message, "conflict", "path");
      case "precondition_failed":
        throw new OpenAICompatError(409, "conflict_error", err.message, "conflict", err.param ?? "expected_revision");
      case "busy":
        throw new OpenAICompatError(409, "conflict_error", err.message, "conflict");
      case "unavailable":
        throw new OpenAICompatError(503, "server_error", err.message, "server_error");
    }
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

function renderStore(s: core.CoreMemoryStore): Json {
  return {
    id: s.id,
    object: "agents.memory_store",
    created_at: toEpochSec(s.createdAt),
    name: s.name || null,
    metadata: Object.keys(s.metadata).length > 0 ? s.metadata : null,
  };
}

function renderNoteMeta(m: core.CoreMemory): Json {
  return {
    id: m.id,
    object: "agents.memory_note.metadata",
    store_id: m.storeId,
    path: m.rawPath ?? m.path,
    revision: m.revision,
    created_at: toEpochSec(m.createdAt),
    updated_at: toEpochSec(m.updatedAt),
  };
}

function renderNote(m: core.CoreMemory): Json {
  return {
    id: m.id,
    object: "agents.memory_note",
    store_id: m.storeId,
    path: m.rawPath ?? m.path,
    content: m.content ?? "",
    revision: m.revision,
    created_at: toEpochSec(m.createdAt),
    updated_at: toEpochSec(m.updatedAt),
  };
}

export async function assertOpenAIMemoryStoresExist(ctx: Ctx, storeIds: readonly string[]): Promise<void> {
  for (const id of storeIds) {
    const doc = await core.getStoreDocOrNull(memCtx(ctx), id);
    if (!doc) {
      throw new OpenAICompatError(404, "not_found_error", `No memory store found with id '${id}'.`, "not_found");
    }
  }
}

export function registerMemoryStoreRoutes(
  app: Hono<{ Bindings: Env }>,
  h: (fn: (ctx: Ctx, c: C) => Promise<Response>) => (c: C) => Promise<Response>,
  readBody: (c: C, maxBytes?: number) => Promise<Json>,
): void {
  const json = (data: unknown, status = 200) => Response.json(data, { status });

  // POST /agents/memory_stores
  app.post("/agents/memory_stores", h(async (ctx, c) => {
    const body = await readBody(c);
    rejectUnknown(body, STORE_FIELDS);
    const metadata = body.metadata === undefined || body.metadata === null ? {} : normalizeMetadata(body.metadata, "metadata");
    const store = await wrap(() =>
      core.createMemoryStore(memCtx(ctx), {
        name: body.name,
        metadata,
        requireName: false,
        maxNameLength: 256,
      }),
    );
    return json(renderStore(store));
  }));

  // GET /agents/memory_stores (TokenPage)
  app.get("/agents/memory_stores", h(async (ctx, c) => {
    const limit = parseLimit(c.req.query("limit"));
    const order = parseOrder(c.req.query("order"));
    const rawPage = c.req.query("page");
    const afterId = rawPage ? decodeTokenCursor(rawPage) : undefined;
    const out = await wrap(() =>
      core.listMemoryStores(memCtx(ctx), { limit, order, afterId, includeArchived: false }),
    );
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

  // GET /agents/memory_stores/:id
  app.get("/agents/memory_stores/:id", h(async (ctx, c) => {
    const id = c.req.param("id") ?? "";
    const store = await wrap(() => core.getMemoryStore(memCtx(ctx), id));
    return json(renderStore(store));
  }));

  // POST /agents/memory_stores/:id
  app.post("/agents/memory_stores/:id", h(async (ctx, c) => {
    const id = c.req.param("id") ?? "";
    const body = await readBody(c);
    rejectUnknown(body, STORE_FIELDS);
    const metadata =
      body.metadata === undefined
        ? undefined
        : body.metadata === null
          ? null
          : normalizeMetadata(body.metadata, "metadata");
    const store = await wrap(() =>
      core.updateMemoryStore(memCtx(ctx), id, {
        name: body.name,
        metadata,
        replaceMetadata: true,
        allowClearName: true,
        maxNameLength: 256,
      }),
    );
    return json(renderStore(store));
  }));

  // POST /agents/memory_stores/:id/notes
  app.post("/agents/memory_stores/:id/notes", h(async (ctx, c) => {
    const storeId = c.req.param("id") ?? "";
    const body = await readBody(c, MAX_NOTE_CONTENT_BYTES + 16 * 1024);
    rejectUnknown(body, NOTE_CREATE_FIELDS);
    if (typeof body.content !== "string") throw invalid("`content` must be a string.", "content");
    const mem = await wrap(() =>
      core.createMemory(
        memCtx(ctx),
        storeId,
        { path: body.path, content: body.content, requireLeadingSlash: false, maxBytes: MAX_NOTE_CONTENT_BYTES, includeContent: true },
        actorOf(ctx),
      ),
    );
    return json(renderNote(mem));
  }));

  // GET /agents/memory_stores/:id/notes (CursorPage of MemoryNoteMetadata)
  app.get("/agents/memory_stores/:id/notes", h(async (ctx, c) => {
    const storeId = c.req.param("id") ?? "";
    const limit = parseLimit(c.req.query("limit"));
    const order = parseOrder(c.req.query("order"));
    const afterId = c.req.query("after") || undefined;
    const out = await wrap(() =>
      core.listMemoriesById(memCtx(ctx), storeId, { limit, order, afterId, includeContent: false }),
    );
    const data = out.memories.map(renderNoteMeta);
    return json({
      object: "list",
      data,
      first_id: out.memories[0]?.id ?? null,
      last_id: out.memories[out.memories.length - 1]?.id ?? null,
      has_more: out.hasMore,
    });
  }));

  // GET /agents/memory_stores/:id/notes/:noteId
  app.get("/agents/memory_stores/:id/notes/:noteId", h(async (ctx, c) => {
    const storeId = c.req.param("id") ?? "";
    const noteId = c.req.param("noteId") ?? "";
    const mem = await wrap(() => core.getMemory(memCtx(ctx), storeId, noteId, true));
    return json(renderNote(mem));
  }));

  // POST /agents/memory_stores/:id/notes/:noteId
  app.post("/agents/memory_stores/:id/notes/:noteId", h(async (ctx, c) => {
    const storeId = c.req.param("id") ?? "";
    const noteId = c.req.param("noteId") ?? "";
    const body = await readBody(c, MAX_NOTE_CONTENT_BYTES + 16 * 1024);
    rejectUnknown(body, NOTE_UPDATE_FIELDS);
    if (body.content !== undefined && typeof body.content !== "string") {
      throw invalid("`content` must be a string.", "content");
    }
    const mem = await wrap(async () => {
      const expectedRevision =
        body.expected_revision === undefined || body.expected_revision === null
          ? undefined
          : core.validateRevision(body.expected_revision, "expected_revision");
      return core.updateMemory(
        memCtx(ctx),
        storeId,
        noteId,
        {
          content: body.content,
          expectedRevision,
          bumpIfUnchanged: body.content !== undefined,
          maxBytes: MAX_NOTE_CONTENT_BYTES,
          includeContent: true,
        },
        actorOf(ctx),
      );
    });
    return json(renderNote(mem));
  }));

  // DELETE /agents/memory_stores/:id/notes/:noteId
  app.delete("/agents/memory_stores/:id/notes/:noteId", h(async (ctx, c) => {
    const storeId = c.req.param("id") ?? "";
    const noteId = c.req.param("noteId") ?? "";
    const rawRev = c.req.query("expected_revision");
    const expectedRevision =
      rawRev !== undefined && rawRev !== ""
        ? (() => {
            try {
              return core.validateRevision(rawRev, "expected_revision");
            } catch (err) {
              mapError(err);
            }
          })()
        : undefined;
    const out = await wrap(() =>
      core.deleteMemory(memCtx(ctx), storeId, noteId, { ...(expectedRevision !== undefined ? { expectedRevision } : {}) }, actorOf(ctx)),
    );
    return json({ id: out.id, object: "agents.memory_note.deleted", deleted: true });
  }));
}
