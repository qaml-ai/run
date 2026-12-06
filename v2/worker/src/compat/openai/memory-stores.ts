/**
 * OpenAI Agents Memory Stores (`/agents/memory_stores`, `client.beta.agents.memoryStores` and `.notes`).
 *
 * Each memory store is a facade document (`oai.memory_store`) in the tenant's TenantDO paired with a camelFS
 * repository (`oai-mem-<id>`). Each note is a facade document (`oai.memory_note`, parent the store id) whose content
 * lives as a file in that camelFS repository at its normalized path, with optimistic concurrency (`revision` /
 * `expected_revision`).
 */

import { Buffer } from "node:buffer";
import type { Context, Hono } from "hono";
import { CamelFsClient } from "../../camelfs.ts";
import { randomId } from "../../crypto.ts";
import type { Env } from "../../types.ts";
import { invalid, OpenAICompatError } from "./errors.ts";
import { normalizeMetadata, nowSec, type Json } from "./mapping.ts";
import type { Ctx } from "./routes.ts";

type C = Context<{ Bindings: Env }>;

export const NS_MEMORY_STORE = "oai.memory_store";
export const NS_MEMORY_NOTE = "oai.memory_note";

const STORE_ID_RE = /^mem_[A-Za-z0-9]{1,64}$/;
const NOTE_ID_RE = /^memn_[A-Za-z0-9]{1,64}$/;
const STORE_FIELDS = new Set(["name", "metadata"]);
const NOTE_CREATE_FIELDS = new Set(["path", "content"]);
const NOTE_UPDATE_FIELDS = new Set(["content", "expected_revision"]);
/** Max UTF-8 bytes of one note's content (matches Anthropic memory store limit). */
const MAX_NOTE_CONTENT_BYTES = 256 * 1024;
/** Max notes scanned when checking path uniqueness inside a store. */
const MAX_NOTES_PER_STORE = 1000;

export interface MemoryStoreDoc extends Json {
  id: string;
  name: string | null;
  metadata: Record<string, string> | null;
  created_at: number;
  repoId: string;
  lineage: string;
  ref: string;
}

export interface MemoryNoteDoc extends Json {
  id: string;
  store_id: string;
  path: string;
  repo_path: string;
  revision: number;
  commit: string;
  created_at: number;
  updated_at: number;
}

function storeNotFound(id: string): OpenAICompatError {
  return new OpenAICompatError(404, "not_found_error", `No memory store found with id '${id}'.`, "not_found");
}

function noteNotFound(id: string): OpenAICompatError {
  return new OpenAICompatError(404, "not_found_error", `No memory note found with id '${id}'.`, "not_found");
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

function parseNotePath(raw: unknown): { path: string; repoPath: string } {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 512) {
    throw invalid("`path` must be a non-empty string of at most 512 characters.", "path");
  }
  const trimmed = raw.replace(/^\/+/, "");
  if (!trimmed || trimmed.endsWith("/")) {
    throw invalid("`path` must name a file path, not a directory.", "path");
  }
  const segs = trimmed.split("/");
  if (segs.some((s) => s === "" || s === "." || s === ".." || /[\\\u0000-\u001f]/.test(s))) {
    throw invalid("`path` cannot contain '.', '..', empty segments, backslashes, or control characters.", "path");
  }
  return { path: raw, repoPath: trimmed };
}

function parseNoteContent(raw: unknown): string {
  if (typeof raw !== "string") throw invalid("`content` must be a string.", "content");
  if (Buffer.byteLength(raw, "utf8") > MAX_NOTE_CONTENT_BYTES) {
    throw invalid(`\`content\` is at most ${MAX_NOTE_CONTENT_BYTES} bytes.`, "content");
  }
  return raw;
}

function parseExpectedRevision(raw: unknown, param = "expected_revision"): number {
  const n = typeof raw === "string" && /^-?\d+$/.test(raw) ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
    throw invalid(`\`${param}\` must be a non-negative integer.`, param);
  }
  return n;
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

export function renderMemoryStore(doc: MemoryStoreDoc): Json {
  return {
    id: doc.id,
    created_at: nowSec(doc.created_at),
    metadata: doc.metadata,
    name: doc.name,
  };
}

function renderNoteMetadata(doc: MemoryNoteDoc): Json {
  return {
    id: doc.id,
    created_at: nowSec(doc.created_at),
    path: doc.path,
    revision: doc.revision,
    updated_at: nowSec(doc.updated_at),
  };
}

async function loadStore(ctx: Ctx, id: string): Promise<MemoryStoreDoc> {
  if (!STORE_ID_RE.test(id)) throw storeNotFound(id);
  const doc = (await ctx.tenant.compatGet(NS_MEMORY_STORE, id)) as MemoryStoreDoc | null;
  if (!doc) throw storeNotFound(id);
  return doc;
}

async function loadNote(ctx: Ctx, storeId: string, noteId: string): Promise<MemoryNoteDoc> {
  if (!NOTE_ID_RE.test(noteId)) throw noteNotFound(noteId);
  const doc = (await ctx.tenant.compatGet(NS_MEMORY_NOTE, noteId)) as MemoryNoteDoc | null;
  if (!doc || doc.store_id !== storeId) throw noteNotFound(noteId);
  return doc;
}

async function readNoteContent(ctx: Ctx, store: MemoryStoreDoc, note: MemoryNoteDoc): Promise<string> {
  const cfs = new CamelFsClient(ctx.env, ctx.auth.tenantId);
  const read = await cfs.read(store.lineage, { at: note.commit, path: note.repo_path, limit: MAX_NOTE_CONTENT_BYTES + 1 });
  if (read.content !== null && read.content !== undefined) return read.content;
  if (read.base64 !== null && read.base64 !== undefined) return Buffer.from(read.base64, "base64").toString("utf8");
  return "";
}

/** Registers `/agents/memory_stores*` routes. Must be registered before `/agents/:id`. */
export function registerMemoryStoreRoutes(
  app: Hono<{ Bindings: Env }>,
  h: (fn: (ctx: Ctx, c: C) => Promise<Response>) => (c: C) => Promise<Response>,
  readBody: (c: C, max?: number) => Promise<Json>,
  listOf: (data: Json[], hasMore: boolean) => Json,
): void {
  const json = (data: unknown, status = 200) => Response.json(data, { status });

  app.post("/agents/memory_stores", h(async (ctx, c) => {
    const body = await readBody(c);
    rejectUnknown(body, STORE_FIELDS);
    const id = randomId("mem", 12);
    const name = parseStoreName(body.name);
    const metadata = parseStoreMetadata(body.metadata);
    const repo = await ctx.tenant.createRepo({ name: `oai-mem-${id}` });
    const now = Date.now();
    const doc: MemoryStoreDoc = {
      id,
      name,
      metadata,
      created_at: now,
      repoId: repo.repoId,
      lineage: repo.lineage,
      ref: repo.defaultRef,
    };
    await ctx.tenant.compatPut(NS_MEMORY_STORE, id, doc, null, { createdAt: now });
    return json(renderMemoryStore(doc));
  }));

  app.get("/agents/memory_stores", h(async (ctx, c) => {
    const { limit, after } = parseTokenPageQuery(c);
    const page = await ctx.tenant.compatList(NS_MEMORY_STORE, { limit, afterId: after, order: "desc" });
    const docs = page.docs as MemoryStoreDoc[];
    const hasMore = page.next !== null;
    const last = docs[docs.length - 1];
    return json({
      object: "page",
      data: docs.map(renderMemoryStore),
      has_more: hasMore,
      next: hasMore && last ? encodeTokenCursor(last.id) : null,
    });
  }));

  app.get("/agents/memory_stores/:id", h(async (ctx, c) => {
    const doc = await loadStore(ctx, c.req.param("id") ?? "");
    return json(renderMemoryStore(doc));
  }));

  app.post("/agents/memory_stores/:id", h(async (ctx, c) => {
    const doc = await loadStore(ctx, c.req.param("id") ?? "");
    const body = await readBody(c);
    rejectUnknown(body, STORE_FIELDS);
    const updated: MemoryStoreDoc = {
      ...doc,
      ...(Object.prototype.hasOwnProperty.call(body, "name") ? { name: parseStoreName(body.name) } : {}),
      ...(Object.prototype.hasOwnProperty.call(body, "metadata") ? { metadata: parseStoreMetadata(body.metadata) } : {}),
    };
    await ctx.tenant.compatPut(NS_MEMORY_STORE, updated.id, updated, null, { createdAt: updated.created_at });
    return json(renderMemoryStore(updated));
  }));

  app.post("/agents/memory_stores/:id/notes", h(async (ctx, c) => {
    const store = await loadStore(ctx, c.req.param("id") ?? "");
    const body = await readBody(c);
    rejectUnknown(body, NOTE_CREATE_FIELDS);
    const { path, repoPath } = parseNotePath(body.path);
    const content = parseNoteContent(body.content);
    const existing = await ctx.tenant.compatList(NS_MEMORY_NOTE, { parent: store.id, limit: MAX_NOTES_PER_STORE, order: "asc" });
    if ((existing.docs as MemoryNoteDoc[]).some((n) => n.repo_path === repoPath)) {
      throw new OpenAICompatError(409, "conflict_error", `A note already exists at path '${path}'.`, "conflict", "path");
    }
    if (existing.docs.length >= MAX_NOTES_PER_STORE) {
      throw invalid(`A memory store holds at most ${MAX_NOTES_PER_STORE} notes.`, "path");
    }
    const cfs = new CamelFsClient(ctx.env, ctx.auth.tenantId);
    const written = await cfs.write(store.lineage, {
      ref: store.ref,
      author: "openai-compat",
      message: `create memory note ${repoPath}`,
      puts: [{ path: repoPath, content }],
    });
    await ctx.tenant.updateRepoCommit(store.repoId, written.commit).catch(() => {});
    const now = Date.now();
    const note: MemoryNoteDoc = {
      id: randomId("memn", 12),
      store_id: store.id,
      path,
      repo_path: repoPath,
      revision: 1,
      commit: written.commit,
      created_at: now,
      updated_at: now,
    };
    await ctx.tenant.compatPut(NS_MEMORY_NOTE, note.id, note, store.id, { createdAt: now });
    return json({ ...renderNoteMetadata(note), content });
  }));

  app.get("/agents/memory_stores/:id/notes", h(async (ctx, c) => {
    const store = await loadStore(ctx, c.req.param("id") ?? "");
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined || rawLimit === "" ? 20 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw invalid("`limit` must be an integer from 1 to 100.", "limit");
    }
    const afterId = c.req.query("after") || null;
    const page = await ctx.tenant.compatList(NS_MEMORY_NOTE, { parent: store.id, limit, afterId, order: "desc" });
    const docs = page.docs as MemoryNoteDoc[];
    return json(listOf(docs.map(renderNoteMetadata), page.next !== null));
  }));

  app.get("/agents/memory_stores/:id/notes/:noteId", h(async (ctx, c) => {
    const store = await loadStore(ctx, c.req.param("id") ?? "");
    const note = await loadNote(ctx, store.id, c.req.param("noteId") ?? "");
    const content = await readNoteContent(ctx, store, note);
    return json({ ...renderNoteMetadata(note), content });
  }));

  app.post("/agents/memory_stores/:id/notes/:noteId", h(async (ctx, c) => {
    const store = await loadStore(ctx, c.req.param("id") ?? "");
    const note = await loadNote(ctx, store.id, c.req.param("noteId") ?? "");
    const body = await readBody(c);
    rejectUnknown(body, NOTE_UPDATE_FIELDS);
    const content = parseNoteContent(body.content);
    const expected = parseExpectedRevision(body.expected_revision);
    if (expected !== note.revision) {
      throw new OpenAICompatError(
        409,
        "conflict_error",
        `Expected revision ${expected}, but note '${note.id}' is at revision ${note.revision}.`,
        "conflict",
        "expected_revision",
      );
    }
    const cfs = new CamelFsClient(ctx.env, ctx.auth.tenantId);
    const written = await cfs.write(store.lineage, {
      ref: store.ref,
      author: "openai-compat",
      message: `update memory note ${note.repo_path}`,
      puts: [{ path: note.repo_path, content }],
    });
    await ctx.tenant.updateRepoCommit(store.repoId, written.commit).catch(() => {});
    const updated: MemoryNoteDoc = {
      ...note,
      revision: note.revision + 1,
      commit: written.commit,
      updated_at: Date.now(),
    };
    await ctx.tenant.compatPut(NS_MEMORY_NOTE, updated.id, updated, store.id, { createdAt: updated.created_at });
    return json({ ...renderNoteMetadata(updated), content });
  }));

  app.delete("/agents/memory_stores/:id/notes/:noteId", h(async (ctx, c) => {
    const store = await loadStore(ctx, c.req.param("id") ?? "");
    const note = await loadNote(ctx, store.id, c.req.param("noteId") ?? "");
    const rawRev = c.req.query("expected_revision");
    if (rawRev === undefined || rawRev === "") {
      throw invalid("`expected_revision` query parameter is required.", "expected_revision");
    }
    const expected = parseExpectedRevision(rawRev);
    if (expected !== note.revision) {
      throw new OpenAICompatError(
        409,
        "conflict_error",
        `Expected revision ${expected}, but note '${note.id}' is at revision ${note.revision}.`,
        "conflict",
        "expected_revision",
      );
    }
    const cfs = new CamelFsClient(ctx.env, ctx.auth.tenantId);
    const written = await cfs.write(store.lineage, {
      ref: store.ref,
      author: "openai-compat",
      message: `delete memory note ${note.repo_path}`,
      deletes: [note.repo_path],
    });
    await ctx.tenant.updateRepoCommit(store.repoId, written.commit).catch(() => {});
    await ctx.tenant.compatDelete(NS_MEMORY_NOTE, note.id);
    return json({ id: note.id, deleted: true });
  }));
}
