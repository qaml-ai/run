/**
 * Core memory stores on camelRun (TenantDO + camelFS).
 *
 * Shared primitive behind:
 * - Native v2 API (`/v2/memory-stores*`)
 * - Agent-loop memory tools (`pi/memory-extension.ts`)
 * - Claude Managed Agents adapter (`compat/anthropic/memory.ts`)
 * - OpenAI Agents adapter (`compat/openai/memory-stores.ts`)
 * - Dreaming consolidation sinks (future)
 *
 * Storage layout (kept compatible with existing TenantDO `compat_docs` records so zero migration is needed):
 * - Each store owns a tenant camelFS repository (`memory-store-<id>`), one memory per file at its relative path.
 * - TenantDO documents:
 *   - `cma.memstore` (`<storeId>`): store metadata + repo coordinates + count
 *   - `cma.mempath` (`<storeId>:<canonicalPath>`, parent `<storeId>`): memory metadata + commit + monotonic revision
 *   - `cma.memory` (`<memoryId>`, parent `<storeId>`): pointer `{ storeId, path }`
 *   - `cma.memver` (`<versionId>`, parent `<storeId>`): immutable version record + commit
 * - Every mutating write holds a branch lease on the store's camelFS ref (`withStoreLock`), serializing API and
 *   session/agent writers so paths never conflict and commits stay aligned with TenantDO metadata.
 */
import { Buffer } from "node:buffer";
import { CamelFsClient } from "./camelfs.ts";
import { normalizeRelPath } from "./camelfs/objects.ts";
import { logEvent } from "./lib/reliable.ts";
import { deniesWrite, normalizeWorkspaceAccess, type WorkspaceAccess } from "./lib/workspace-access.ts";
import type { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, extractApiError, type AuthContext, type Env } from "./types.ts";

type Json = Record<string, unknown>;
type Tenant = ReturnType<typeof getTenantStub>;

export const NS_MEMSTORE = "cma.memstore";
/** `mem_…` → `{ storeId, path }`. */
export const NS_MEMORY = "cma.memory";
/** `<storeId>:<canonicalPath>` → `MemoryEntry`. */
export const NS_MEMPATH = "cma.mempath";
export const NS_MEMVER = "cma.memver";
/** `<agentId>` → `{ storeId, agentId }` for each agent's lazy implicit default memory store. */
export const NS_AGENT_DEFAULT_STORE = "core.agent_memory_store";
/** `<storeId>:<agentId>` (parent `storeId`) → `{ storeId, agentId }` tracking explicit attachments for safe deletion. */
export const NS_MEMSTORE_REF = "core.memstore_ref";

/** Logical alias prefix for an agent's implicit default store (`agent:<agentId>`). */
export const AGENT_DEFAULT_STORE_PREFIX = "agent:";
/** Canonical top-level preloaded note path inside a store. */
export const DEFAULT_MEMORY_FILE_PATH = "/MEMORY.md";
/** Workspace-relative path where an agent's default store `/MEMORY.md` is mounted. */
export const WORKSPACE_MEMORY_FILE_PATH = "MEMORY.md";

export const MAX_MEMORY_BYTES = 256 * 1024;
export const MAX_MEMORIES_PER_STORE = 10_000;
export const MAX_STORES_PER_SESSION = 8;
/** Where a mounted store's directory lives in an agent's workspace (repo-relative), below `/workspace`. */
export const MOUNT_DIR = "mnt/memory";
const MAX_PATH_BYTES = 1024;
const MAX_PATH_SEGMENTS = 20;
const LOCK_TTL_MS = 60_000;
const LOCK_WAIT_MS = 20_000;
const COPY_CHUNK_BYTES = 4 * 1024 * 1024;
const READ_CONCURRENCY = 16;

export interface MemoryCtx {
  env: Env;
  tenantId: string;
  tenant: Tenant;
}

export type MemoryActor =
  | { type: "api_actor"; api_key_id: string }
  | { type: "session_actor"; session_id: string }
  | { type: "dream_actor"; dream_id: string };

export type MemoryStoreErrorKind =
  | "invalid_request"
  | "not_found"
  | "archived"
  | "path_conflict"
  | "precondition_failed"
  | "busy"
  | "unavailable";

export class MemoryStoreError extends Error {
  readonly kind: MemoryStoreErrorKind;
  readonly status: number;
  readonly resource?: "memory_store" | "memory" | "memory_version";
  readonly resourceId?: string;
  readonly param?: string;
  readonly conflict?: { memoryId: string; path: string };

  constructor(
    kind: MemoryStoreErrorKind,
    status: number,
    message: string,
    extra?: {
      resource?: "memory_store" | "memory" | "memory_version";
      resourceId?: string;
      param?: string;
      conflict?: { memoryId: string; path: string };
    },
  ) {
    super(message);
    this.name = "MemoryStoreError";
    this.kind = kind;
    this.status = status;
    this.resource = extra?.resource;
    this.resourceId = extra?.resourceId;
    this.param = extra?.param;
    this.conflict = extra?.conflict;
  }
}

export function memoryErrorToApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (!(err instanceof MemoryStoreError)) {
    throw err;
  }
  switch (err.kind) {
    case "invalid_request":
      return new ApiError(400, "invalid_request", err.message);
    case "not_found":
      if (err.resource === "memory") return new ApiError(404, "memory_not_found", err.message);
      if (err.resource === "memory_version") return new ApiError(404, "memory_version_not_found", err.message);
      return new ApiError(404, "memory_store_not_found", err.message);
    case "archived":
      return new ApiError(409, "memory_store_archived", err.message);
    case "path_conflict":
      return new ApiError(409, "memory_path_conflict", err.message);
    case "precondition_failed":
      return new ApiError(409, "memory_precondition_failed", err.message);
    case "busy":
      return new ApiError(409, "memory_store_busy", err.message);
    case "unavailable":
      return new ApiError(503, "memory_unavailable", err.message);
  }
}

function invalidErr(message: string, param?: string): MemoryStoreError {
  return new MemoryStoreError("invalid_request", 400, message, param ? { param } : undefined);
}

function notFoundErr(resource: "memory_store" | "memory" | "memory_version", id: string): MemoryStoreError {
  const label = resource === "memory_store" ? "Memory store" : resource === "memory" ? "Memory" : "Memory version";
  return new MemoryStoreError("not_found", 404, `${label} '${id}' not found`, { resource, resourceId: id });
}

// ---- stored document shapes (compatible with existing CMA records) ----

interface StoredStore extends Json {
  id: string;
  archived_at: string | null;
  created_at: string;
  description: string;
  metadata: Record<string, string>;
  name: string;
  type: "memory_store";
  updated_at: string;
}

export interface StoreDoc extends Json {
  store: StoredStore;
  repoId: string;
  lineage: string;
  ref: string;
  count: number;
}

interface StoredMemory extends Json {
  id: string;
  content_sha256: string;
  content_size_bytes: number;
  created_at: string;
  memory_store_id: string;
  memory_version_id: string;
  path: string;
  type: "memory";
  updated_at: string;
}

interface MemoryEntry extends Json {
  memory: StoredMemory;
  commit: string;
  /** Monotonic integer revision starting at 1; pre-existing entries without this field read as 1. */
  revision?: number;
  /** Original path when supplied without a leading slash (e.g. by OpenAI notes). */
  rawPath?: string;
}

interface StoredVersion extends Json {
  id: string;
  content_sha256: string | null;
  content_size_bytes: number | null;
  created_at: string;
  created_by: MemoryActor;
  memory_id: string;
  memory_store_id: string;
  operation: "created" | "modified" | "deleted";
  path: string;
  redacted_at: string | null;
  redacted_by?: MemoryActor | null;
  type: "memory_version";
}

interface VersionDoc extends Json {
  version: StoredVersion;
  commit: string | null;
}

// ---- public core records ----

export interface CoreMemoryStore {
  id: string;
  name: string;
  description: string;
  metadata: Record<string, string>;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  repoId: string;
  lineage: string;
  ref: string;
  count: number;
}

export interface CoreMemory {
  id: string;
  storeId: string;
  /** Canonical path with leading `/`, e.g. `/prefs/theme.md`. */
  path: string;
  /** Original path if created without a leading `/`. */
  rawPath?: string;
  versionId: string;
  revision: number;
  contentSha256: string;
  contentSizeBytes: number;
  content: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CoreMemoryPrefix {
  prefix: true;
  path: string;
}

export interface CoreMemoryVersion {
  id: string;
  memoryId: string;
  storeId: string;
  operation: "created" | "modified" | "deleted";
  path: string;
  contentSha256: string | null;
  contentSizeBytes: number | null;
  content: string | null;
  createdAt: string;
  createdBy: MemoryActor;
  redactedAt: string | null;
  redactedBy?: MemoryActor;
}

function toCoreStore(doc: StoreDoc): CoreMemoryStore {
  const s = doc.store;
  return {
    id: s.id,
    name: s.name ?? "",
    description: s.description ?? "",
    metadata: (s.metadata ?? {}) as Record<string, string>,
    createdAt: s.created_at,
    updatedAt: s.updated_at,
    archivedAt: s.archived_at ?? null,
    repoId: doc.repoId,
    lineage: doc.lineage,
    ref: doc.ref,
    count: doc.count ?? 0,
  };
}

function toCoreMemory(entry: MemoryEntry, content: string | null): CoreMemory {
  const m = entry.memory;
  return {
    id: m.id,
    storeId: m.memory_store_id,
    path: m.path,
    ...(entry.rawPath ? { rawPath: entry.rawPath } : {}),
    versionId: m.memory_version_id,
    revision: typeof entry.revision === "number" && Number.isInteger(entry.revision) && entry.revision >= 1 ? entry.revision : 1,
    contentSha256: m.content_sha256,
    contentSizeBytes: m.content_size_bytes,
    content,
    createdAt: m.created_at,
    updatedAt: m.updated_at,
  };
}

function toCoreVersion(v: VersionDoc, content: string | null): CoreMemoryVersion {
  const raw = v.version;
  return {
    id: raw.id,
    memoryId: raw.memory_id,
    storeId: raw.memory_store_id,
    operation: raw.operation,
    path: raw.path,
    contentSha256: raw.content_sha256,
    contentSizeBytes: raw.content_size_bytes,
    content,
    createdAt: raw.created_at,
    createdBy: raw.created_by,
    redactedAt: raw.redacted_at ?? null,
    ...(raw.redacted_by ? { redactedBy: raw.redacted_by } : {}),
  };
}

// ---- ids, hashing, validation ----

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZabcdefghijkmnopqrstuvwxyz";
let idCounter = 0;

/** `<prefix>_01…`: time-ordered (so versions and stores list in creation order), then random. */
export function memId(prefix: "memstore" | "mem" | "memver"): string {
  let t = Date.now();
  let time = "";
  for (let i = 0; i < 8; i++) {
    time = ALPHABET[t % ALPHABET.length] + time;
    t = Math.floor(t / ALPHABET.length);
  }
  idCounter = (idCounter + 1) % (ALPHABET.length * ALPHABET.length);
  const counter = ALPHABET[Math.floor(idCounter / ALPHABET.length)]! + ALPHABET[idCounter % ALPHABET.length]!;
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let rand = "";
  for (const b of bytes) rand += ALPHABET[b % ALPHABET.length];
  return `${prefix}_01${time}${counter}${rand}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const utf8Bytes = (s: string) => new TextEncoder().encode(s).byteLength;
const CONTROL = /[\p{Cc}]/u;
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
export const STORE_ID_RE = /^memstore_[A-Za-z0-9]{1,64}$/;
export const MEMORY_ID_RE = /^mem_[A-Za-z0-9]{1,64}$/;
export const VERSION_ID_RE = /^memver_[A-Za-z0-9]{1,64}$/;

export function validateStoreName(raw: unknown, opts?: { required?: boolean; maxLen?: number }): string {
  const maxLen = opts?.maxLen ?? 255;
  if (raw === undefined || raw === null) {
    if (opts?.required) throw invalidErr(`name must be a string of 1 to ${maxLen} characters`, "name");
    return "";
  }
  if (typeof raw !== "string" || raw.length < 1 || raw.length > maxLen) {
    throw invalidErr(`name must be a string of 1 to ${maxLen} characters`, "name");
  }
  if (CONTROL.test(raw)) throw invalidErr("name must not contain control characters", "name");
  return raw;
}

export function validateStoreDescription(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string" || raw.length > 1024) {
    throw invalidErr("description must be a string of at most 1,024 characters", "description");
  }
  return raw;
}

export function validateStoreMetadata(raw: unknown, base: Record<string, string> = {}): Record<string, string> {
  if (raw === undefined || raw === null) return { ...base };
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalidErr("metadata: expected an object", "metadata");
  const out = { ...base };
  for (const [k, v] of Object.entries(raw as Json)) {
    if (k.length < 1 || k.length > 64) throw invalidErr("metadata keys must be 1 to 64 characters long", "metadata");
    if (v === null) delete out[k];
    else if (typeof v === "string" && v.length <= 512) out[k] = v;
    else throw invalidErr(`metadata.${k}: values must be strings of at most 512 characters`, "metadata");
  }
  if (Object.keys(out).length > 16) throw invalidErr("metadata: at most 16 keys", "metadata");
  return out;
}

/**
 * Validates a memory path (1–20 segments, none empty, `.` or `..`, no control or format chars, NFC, <= 1024 bytes,
 * representable in camelFS without backslashes or outer whitespace). Returns the repo-relative path (`a/b.md`) and
 * canonical leading-slash path (`/a/b.md`).
 */
export function normalizeMemoryPath(
  raw: unknown,
  opts?: { field?: string; requireLeadingSlash?: boolean },
): { rel: string; canonical: string; rawPath: string } {
  const field = opts?.field ?? "path";
  const requireSlash = opts?.requireLeadingSlash ?? false;
  if (typeof raw !== "string" || raw.length === 0) {
    throw invalidErr(requireSlash ? `${field} must be a string that starts with '/'` : `${field} must be a non-empty string`, field);
  }
  if (requireSlash && !raw.startsWith("/")) {
    throw invalidErr(`${field} must be a string that starts with '/'`, field);
  }
  if (utf8Bytes(raw) > MAX_PATH_BYTES) throw invalidErr(`${field} must be at most ${MAX_PATH_BYTES} bytes`, field);
  if (raw.normalize("NFC") !== raw) throw invalidErr(`${field} must be in Unicode Normalization Form C`, field);
  if (CONTROL_OR_FORMAT.test(raw)) throw invalidErr(`${field} must not contain control or format characters`, field);
  const stripped = raw.startsWith("/") ? raw.slice(1) : raw;
  const segments = stripped.split("/");
  if (segments.length > MAX_PATH_SEGMENTS) throw invalidErr(`${field} must have at most ${MAX_PATH_SEGMENTS} segments`, field);
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    throw invalidErr(`${field} segments must not be empty, '.' or '..'`, field);
  }
  const rel = segments.join("/");
  let normalized = "";
  try {
    normalized = normalizeRelPath(rel, false);
  } catch {
    normalized = "";
  }
  if (normalized !== rel) {
    throw invalidErr(`${field}: camelRun cannot store this path as given (no backslashes, no whitespace at either end)`, field);
  }
  return { rel, canonical: `/${rel}`, rawPath: raw };
}

export function validateMemoryContent(raw: unknown, opts?: { field?: string; maxBytes?: number }): string {
  const field = opts?.field ?? "content";
  const maxBytes = opts?.maxBytes ?? MAX_MEMORY_BYTES;
  if (raw === null || raw === undefined) return "";
  if (typeof raw !== "string") throw invalidErr(`${field} must be a string`, field);
  if (utf8Bytes(raw) > maxBytes) throw invalidErr(`${field} must be at most ${maxBytes} bytes`, field);
  return raw;
}

export function validateSha256(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !/^[0-9a-f]{64}$/.test(raw)) {
    throw invalidErr(`${field} must be 64 lowercase hexadecimal characters`, field);
  }
  return raw;
}

export function validateRevision(raw: unknown, field = "expectedRevision"): number {
  const n = typeof raw === "string" && /^-?\d+$/.test(raw) ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
    throw invalidErr(`${field} must be a non-negative integer`, field);
  }
  return n;
}

const pathKey = (storeId: string, canonicalPath: string) => `${storeId}:${canonicalPath}`;
const actorName = (actor: MemoryActor) =>
  actor.type === "session_actor"
    ? `session:${actor.session_id}`
    : actor.type === "dream_actor"
      ? `dream:${actor.dream_id}`
      : `api:${actor.api_key_id}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- store loading & locking ----

export async function loadStoreDoc(ctx: MemoryCtx, id: string): Promise<StoreDoc> {
  if (!STORE_ID_RE.test(id)) throw notFoundErr("memory_store", id);
  const doc = (await ctx.tenant.compatGet(NS_MEMSTORE, id)) as StoreDoc | null;
  if (!doc) throw notFoundErr("memory_store", id);
  return doc;
}

export async function getStoreDocOrNull(ctx: MemoryCtx, id: string): Promise<StoreDoc | null> {
  if (!STORE_ID_RE.test(id)) return null;
  return (await ctx.tenant.compatGet(NS_MEMSTORE, id)) as StoreDoc | null;
}

async function withStoreLock<T>(cfs: CamelFsClient, doc: StoreDoc, fn: (holder: string) => Promise<T>): Promise<T> {
  const holder = `memlock_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (let wait = 25; ; wait = Math.min(wait * 2, 500)) {
    try {
      await cfs.leaseRef(doc.lineage, { ref: doc.ref, holder, ttlMs: LOCK_TTL_MS });
      break;
    } catch (err) {
      if ((err as { status?: number }).status !== 409) throw err;
      if (Date.now() > deadline) {
        throw new MemoryStoreError("busy", 409, "The memory store is busy with another write; retry the request");
      }
      await sleep(wait);
    }
  }
  try {
    return await fn(holder);
  } finally {
    await cfs.leaseRef(doc.lineage, { ref: doc.ref, holder, release: true }).catch(() => {});
  }
}

async function withFreshStore<T>(
  ctx: MemoryCtx,
  storeId: string,
  archivedMsg: string | null,
  fn: (fresh: StoreDoc, cfs: CamelFsClient, holder: string) => Promise<T>,
): Promise<T> {
  const doc = await loadStoreDoc(ctx, storeId);
  if (archivedMsg && doc.store.archived_at) throw new MemoryStoreError("archived", 400, archivedMsg);
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  return withStoreLock(cfs, doc, async (holder) => {
    const fresh = await loadStoreDoc(ctx, storeId);
    if (archivedMsg && fresh.store.archived_at) throw new MemoryStoreError("archived", 400, archivedMsg);
    return fn(fresh, cfs, holder);
  });
}

// ---- store CRUD ----

export interface CreateMemoryStoreInput {
  name?: unknown;
  description?: unknown;
  metadata?: unknown;
  requireName?: boolean;
  maxNameLength?: number;
}

export async function createMemoryStore(ctx: MemoryCtx, input: CreateMemoryStoreInput): Promise<CoreMemoryStore> {
  const name = validateStoreName(input.name, { required: input.requireName, maxLen: input.maxNameLength });
  const description = validateStoreDescription(input.description);
  const metadata = validateStoreMetadata(input.metadata);
  const id = memId("memstore");
  const repo = await ctx.tenant.createRepo({ name: `memory-store-${id}`, internal: true });
  const now = new Date().toISOString();
  const store: StoredStore = {
    id,
    archived_at: null,
    created_at: now,
    description,
    metadata,
    name,
    type: "memory_store",
    updated_at: now,
  };
  const doc: StoreDoc = { store, repoId: repo.repoId, lineage: repo.lineage, ref: repo.defaultRef, count: 0 };
  await ctx.tenant.compatPut(NS_MEMSTORE, id, doc);
  return toCoreStore(doc);
}

export async function getMemoryStore(ctx: MemoryCtx, id: string): Promise<CoreMemoryStore> {
  return toCoreStore(await loadStoreDoc(ctx, id));
}

export interface UpdateMemoryStoreInput {
  name?: unknown;
  description?: unknown;
  metadata?: unknown;
  /** If true, `metadata: {}` or a new object replaces metadata instead of merging keys (OpenAI semantics). */
  replaceMetadata?: boolean;
  /** If true, `name: null` clears name to `""` (OpenAI semantics); otherwise `name: null` leaves it unchanged (CMA). */
  allowClearName?: boolean;
  maxNameLength?: number;
}

export async function updateMemoryStore(ctx: MemoryCtx, id: string, input: UpdateMemoryStoreInput): Promise<CoreMemoryStore> {
  const maxNameLength = input.maxNameLength ?? 255;
  const name =
    input.name === undefined
      ? undefined
      : input.name === null
        ? input.allowClearName
          ? ""
          : undefined
        : validateStoreName(input.name, { required: true, maxLen: maxNameLength });
  const description = input.description === undefined ? undefined : validateStoreDescription(input.description);
  const archivedMsg = `Memory store '${id}' is archived and cannot be updated`;
  return withFreshStore(ctx, id, archivedMsg, async (fresh) => {
    const next: StoredStore = { ...fresh.store };
    if (name !== undefined) next.name = name;
    if (description !== undefined) next.description = description;
    if (input.metadata !== undefined) {
      if (input.metadata === null) {
        if (input.replaceMetadata) next.metadata = {};
      } else {
        next.metadata = validateStoreMetadata(input.metadata, input.replaceMetadata ? {} : fresh.store.metadata);
      }
    }
    const changed =
      next.name !== fresh.store.name ||
      next.description !== fresh.store.description ||
      JSON.stringify(next.metadata) !== JSON.stringify(fresh.store.metadata);
    if (!changed) return toCoreStore(fresh);
    next.updated_at = new Date().toISOString();
    const updated: StoreDoc = { ...fresh, store: next };
    await ctx.tenant.compatPut(NS_MEMSTORE, id, updated);
    return toCoreStore(updated);
  });
}

export async function archiveMemoryStore(ctx: MemoryCtx, id: string): Promise<CoreMemoryStore> {
  const doc = await loadStoreDoc(ctx, id);
  if (doc.store.archived_at) return toCoreStore(doc);
  return withFreshStore(ctx, id, null, async (fresh) => {
    const now = new Date().toISOString();
    const updated: StoreDoc = { ...fresh, store: { ...fresh.store, archived_at: now, updated_at: now } };
    await ctx.tenant.compatPut(NS_MEMSTORE, id, updated);
    return toCoreStore(updated);
  });
}

/** Deletes the store, its camelFS repo, its memories, and every version. Mounted sessions keep their copy unsynced. */
export async function deleteMemoryStore(ctx: MemoryCtx, id: string): Promise<{ id: string }> {
  const doc = await loadStoreDoc(ctx, id);
  await ctx.tenant.deleteRepo(doc.repoId).catch((err: unknown) => {
    if ((err as { status?: number }).status !== 404) throw err;
  });
  for (const ns of [NS_MEMPATH, NS_MEMORY, NS_MEMVER]) await ctx.tenant.compatDeleteByParent(ns, id);
  await ctx.tenant.compatDelete(NS_MEMSTORE, id);
  return { id };
}

function parseTimeParam(raw: string, name: string): number {
  const t = Date.parse(raw);
  if (!Number.isFinite(t)) throw invalidErr(`${name} must be an RFC 3339 time`, name);
  return t;
}

export interface ListMemoryStoresQuery {
  limit: number;
  after?: string;
  afterId?: string | null;
  order?: "asc" | "desc";
  includeArchived?: boolean;
  createdGte?: string;
  createdLte?: string;
}

export async function listMemoryStores(
  ctx: MemoryCtx,
  q: ListMemoryStoresQuery,
): Promise<{ stores: CoreMemoryStore[]; next: string | null }> {
  const gte = q.createdGte ? parseTimeParam(q.createdGte, "created_at[gte]") : null;
  const lte = q.createdLte ? parseTimeParam(q.createdLte, "created_at[lte]") : null;
  const order = q.order ?? "desc";
  const includeArchived = q.includeArchived ?? false;
  const stores: CoreMemoryStore[] = [];
  let after = q.after;
  let afterId = q.afterId ?? undefined;
  let next: string | null = null;
  for (let i = 0; i < 20 && stores.length < q.limit; i++) {
    const page = await ctx.tenant.compatList(NS_MEMSTORE, {
      limit: q.limit - stores.length,
      ...(after ? { after } : {}),
      ...(afterId ? { afterId } : {}),
      order,
    });
    for (const d of page.docs) {
      const doc = d as StoreDoc;
      const created = Date.parse(doc.store.created_at);
      if (!includeArchived && doc.store.archived_at) continue;
      if ((gte !== null && created < gte) || (lte !== null && created > lte)) continue;
      stores.push(toCoreStore(doc));
    }
    next = page.next ?? null;
    after = page.next ?? undefined;
    afterId = undefined;
    if (!page.next) break;
  }
  return { stores, next };
}

// ---- tree, conflict detection, and transactional writes ----

interface StoreFile {
  hash: string;
  size: number;
}

async function storeTree(cfs: CamelFsClient, doc: StoreDoc, dir = ""): Promise<{ commit: string; files: Map<string, StoreFile> }> {
  const out = await cfs.ls(doc.lineage, { at: doc.ref, path: dir, recursive: true });
  const files = new Map<string, StoreFile>();
  for (const e of out.entries) {
    if (e.type === "file" && (!dir || e.path.startsWith(`${dir}/`))) files.set(e.path, { hash: e.hash, size: e.size });
  }
  return { commit: out.commit, files };
}

async function readText(cfs: CamelFsClient, lineage: string, at: string, path: string): Promise<string> {
  const r = await cfs.read(lineage, { at, path });
  if (r.content !== null) return r.content;
  return Buffer.from(r.base64 ?? "", "base64").toString("utf8");
}

function conflictingPath(files: Map<string, StoreFile>, rel: string, self?: string): string | null {
  if (files.has(rel) && rel !== self) return rel;
  const parts = rel.split("/");
  for (let i = 1; i < parts.length; i++) {
    const a = parts.slice(0, i).join("/");
    if (files.has(a) && a !== self) return a;
  }
  let first: string | null = null;
  for (const k of files.keys()) {
    if (k !== self && k.startsWith(`${rel}/`) && (first === null || k < first)) first = k;
  }
  return first;
}

async function pathConflictError(ctx: MemoryCtx, storeId: string, rel: string): Promise<MemoryStoreError> {
  const entry = (await ctx.tenant.compatGet(NS_MEMPATH, pathKey(storeId, `/${rel}`))) as MemoryEntry | null;
  return new MemoryStoreError("path_conflict", 409, `Path '/${rel}' conflicts with an existing memory`, {
    param: "path",
    conflict: { memoryId: entry?.memory.id ?? "", path: `/${rel}` },
  });
}

type DocOp = { namespace: string; id: string; doc?: Json | null; parent?: string | null };

type Change =
  | { op: "write"; path: string; rawPath?: string; content: string; entry: MemoryEntry | null; renameFrom?: string }
  | { op: "delete"; entry: MemoryEntry };

function versionOp(
  storeId: string,
  id: string,
  memoryId: string,
  operation: "created" | "modified" | "deleted",
  path: string,
  sha: string | null,
  size: number | null,
  actor: MemoryActor,
  now: string,
  commit: string | null,
): DocOp {
  const version: StoredVersion = {
    id,
    content_sha256: sha,
    content_size_bytes: size,
    created_at: now,
    created_by: actor,
    memory_id: memoryId,
    memory_store_id: storeId,
    operation,
    path,
    redacted_at: null,
    type: "memory_version",
  };
  return { namespace: NS_MEMVER, id, doc: { version, commit } satisfies VersionDoc, parent: storeId };
}

async function buildMemoryWrite(
  storeId: string,
  path: string,
  content: string,
  commit: string,
  actor: MemoryActor,
  now: string,
  createdAt: string,
  existing?: MemoryEntry | null,
  rawPath?: string,
): Promise<{ entry: MemoryEntry; ops: DocOp[] }> {
  const versionId = memId("memver");
  const sha = await sha256Hex(content);
  const size = utf8Bytes(content);
  const id = existing?.memory.id ?? memId("mem");
  const prevRev = existing ? (typeof existing.revision === "number" && existing.revision >= 1 ? existing.revision : 1) : 0;
  const revision = prevRev + 1;
  const effectiveRawPath = rawPath ?? existing?.rawPath;
  const memory: StoredMemory = {
    id,
    content_sha256: sha,
    content_size_bytes: size,
    created_at: existing?.memory.created_at ?? createdAt,
    memory_store_id: storeId,
    memory_version_id: versionId,
    path,
    type: "memory",
    updated_at: now,
  };
  const entry: MemoryEntry = {
    memory,
    commit,
    revision,
    ...(effectiveRawPath && effectiveRawPath !== path ? { rawPath: effectiveRawPath } : {}),
  };
  const ops: DocOp[] = [
    ...(existing && existing.memory.path !== path ? [{ namespace: NS_MEMPATH, id: pathKey(storeId, existing.memory.path), doc: null }] : []),
    { namespace: NS_MEMPATH, id: pathKey(storeId, path), doc: entry, parent: storeId },
    { namespace: NS_MEMORY, id, doc: { storeId, path }, parent: storeId },
    versionOp(storeId, versionId, id, existing ? "modified" : "created", path, sha, size, actor, now, commit),
  ];
  return { entry, ops };
}

async function applyChanges(
  ctx: MemoryCtx,
  cfs: CamelFsClient,
  doc: StoreDoc,
  holder: string,
  changes: Change[],
  actor: MemoryActor,
  message: string,
): Promise<{ commit: string; entries: MemoryEntry[] }> {
  const storeId = doc.store.id;
  if (changes.length === 0) return { commit: "", entries: [] };
  const puts: Array<{ path: string; content: string }> = [];
  const deletes: string[] = [];
  for (const c of changes) {
    if (c.op === "write") {
      puts.push({ path: c.path.slice(1), content: c.content });
      if (c.renameFrom && c.renameFrom !== c.path) deletes.push(c.renameFrom.slice(1));
    } else {
      deletes.push(c.entry.memory.path.slice(1));
    }
  }
  const out = await cfs.write(doc.lineage, {
    ref: doc.ref,
    holder,
    author: actorName(actor),
    message,
    ...(puts.length > 0 ? { puts } : {}),
    ...(deletes.length > 0 ? { deletes } : {}),
    suppressEvent: true,
  });
  await ctx.tenant.updateRepoCommit(doc.repoId, out.commit).catch(() => {});
  const now = new Date().toISOString();
  const ops: DocOp[] = [];
  const entries: MemoryEntry[] = [];
  let count = doc.count;
  for (const c of changes) {
    if (c.op === "delete") {
      const m = c.entry.memory;
      ops.push({ namespace: NS_MEMPATH, id: pathKey(storeId, m.path), doc: null });
      ops.push({ namespace: NS_MEMORY, id: m.id, doc: null });
      ops.push(versionOp(storeId, memId("memver"), m.id, "deleted", m.path, null, null, actor, now, null));
      count--;
      continue;
    }
    const built = await buildMemoryWrite(storeId, c.path, c.content, out.commit, actor, now, now, c.entry, c.rawPath);
    ops.push(...built.ops);
    if (!c.entry) count++;
    entries.push(built.entry);
  }
  doc.count = Math.max(0, count);
  ops.push({ namespace: NS_MEMSTORE, id: storeId, doc: { ...((await ctx.tenant.compatGet(NS_MEMSTORE, storeId)) ?? doc), count: doc.count } });
  try {
    await ctx.tenant.compatBatch(ops);
  } catch (err) {
    const parent = (await cfs.history(doc.lineage, { ref: doc.ref, limit: 1 }).catch(() => null))?.commits[0]?.parents[0];
    if (parent) await cfs.updateRef(doc.lineage, { ref: doc.ref, commit: parent, expectedCommit: out.commit, holder }).catch(() => {});
    throw err;
  }
  return { commit: out.commit, entries };
}

// ---- memory CRUD ----

const archivedMemMsg = (id: string) => `Memory store '${id}' is archived: its memories cannot be created or updated`;

async function loadEntryById(ctx: MemoryCtx, storeId: string, memoryId: string): Promise<MemoryEntry> {
  const ptr = MEMORY_ID_RE.test(memoryId) ? ((await ctx.tenant.compatGet(NS_MEMORY, memoryId)) as { storeId: string; path: string } | null) : null;
  if (!ptr || ptr.storeId !== storeId) throw notFoundErr("memory", memoryId);
  const entry = (await ctx.tenant.compatGet(NS_MEMPATH, pathKey(storeId, ptr.path))) as MemoryEntry | null;
  if (!entry || entry.memory.id !== memoryId) throw notFoundErr("memory", memoryId);
  return entry;
}

async function loadEntryByPath(ctx: MemoryCtx, storeId: string, canonicalPath: string): Promise<MemoryEntry | null> {
  return (await ctx.tenant.compatGet(NS_MEMPATH, pathKey(storeId, canonicalPath))) as MemoryEntry | null;
}

async function readEntryContent(cfs: CamelFsClient, doc: StoreDoc, entry: MemoryEntry, includeContent: boolean): Promise<CoreMemory> {
  if (!includeContent) return toCoreMemory(entry, null);
  const content = await readText(cfs, doc.lineage, entry.commit, entry.memory.path.slice(1));
  return toCoreMemory(entry, content);
}

export interface CreateMemoryInput {
  path: unknown;
  content?: unknown;
  requireLeadingSlash?: boolean;
  maxBytes?: number;
  includeContent?: boolean;
}

export async function createMemory(
  ctx: MemoryCtx,
  storeId: string,
  input: CreateMemoryInput,
  actor: MemoryActor,
): Promise<CoreMemory> {
  const { rel, canonical, rawPath } = normalizeMemoryPath(input.path, { requireLeadingSlash: input.requireLeadingSlash });
  const content = validateMemoryContent(input.content, { maxBytes: input.maxBytes });
  const written = await withFreshStore(ctx, storeId, archivedMemMsg(storeId), async (fresh, cfs, holder) => {
    if (fresh.count >= MAX_MEMORIES_PER_STORE) {
      throw invalidErr(`Memory store '${storeId}' holds ${MAX_MEMORIES_PER_STORE} memories, the most a store can hold`);
    }
    const tree = await storeTree(cfs, fresh);
    const conflict = conflictingPath(tree.files, rel);
    if (conflict !== null) throw await pathConflictError(ctx, storeId, conflict);
    return applyChanges(ctx, cfs, fresh, holder, [{ op: "write", path: canonical, rawPath, content, entry: null }], actor, `create ${canonical}`);
  });
  return toCoreMemory(written.entries[0]!, input.includeContent ? content : null);
}

export async function getMemory(ctx: MemoryCtx, storeId: string, memoryId: string, includeContent = true): Promise<CoreMemory> {
  const doc = await loadStoreDoc(ctx, storeId);
  const entry = await loadEntryById(ctx, storeId, memoryId);
  return readEntryContent(new CamelFsClient(ctx.env, ctx.tenantId), doc, entry, includeContent);
}

export async function getMemoryByPath(ctx: MemoryCtx, storeId: string, path: string, includeContent = true): Promise<CoreMemory | null> {
  const doc = await loadStoreDoc(ctx, storeId);
  const { canonical } = normalizeMemoryPath(path);
  const entry = await loadEntryByPath(ctx, storeId, canonical);
  if (!entry) return null;
  return readEntryContent(new CamelFsClient(ctx.env, ctx.tenantId), doc, entry, includeContent);
}

export interface UpdateMemoryInput {
  path?: unknown;
  content?: unknown;
  requireLeadingSlash?: boolean;
  maxBytes?: number;
  expectedSha256?: string | null;
  expectedRevision?: number | null;
  /** When true (OpenAI notes), updating with identical content still advances revision & updated_at. */
  bumpIfUnchanged?: boolean;
  includeContent?: boolean;
}

export async function updateMemory(
  ctx: MemoryCtx,
  storeId: string,
  memoryId: string,
  input: UpdateMemoryInput,
  actor: MemoryActor,
): Promise<CoreMemory> {
  const parsedPath =
    input.path === undefined || input.path === null
      ? null
      : normalizeMemoryPath(input.path, { requireLeadingSlash: input.requireLeadingSlash });
  const newContent =
    input.content === undefined || input.content === null
      ? null
      : validateMemoryContent(input.content, { maxBytes: input.maxBytes });
  const wantSha = input.expectedSha256 === undefined || input.expectedSha256 === null ? null : validateSha256(input.expectedSha256, "expected_content_sha256");
  const wantRev = input.expectedRevision === undefined || input.expectedRevision === null ? null : validateRevision(input.expectedRevision);
  return withFreshStore(ctx, storeId, archivedMemMsg(storeId), async (fresh, cfs, holder) => {
    const entry = await loadEntryById(ctx, storeId, memoryId);
    const m = entry.memory;
    const currentRev = typeof entry.revision === "number" && entry.revision >= 1 ? entry.revision : 1;
    if (wantRev !== null && wantRev !== currentRev) {
      throw new MemoryStoreError("precondition_failed", 409, `Memory '${memoryId}' is at revision ${currentRev}, expected ${wantRev}`, {
        param: "expected_revision",
      });
    }
    const path = parsedPath ? parsedPath.canonical : m.path;
    const rawPath = parsedPath ? parsedPath.rawPath : entry.rawPath;
    const content = newContent ?? (await readText(cfs, fresh.lineage, entry.commit, m.path.slice(1)));
    const sha = newContent === null ? m.content_sha256 : await sha256Hex(newContent);
    const unchanged = path === m.path && sha === m.content_sha256;
    if (wantSha !== null && wantSha !== m.content_sha256 && !unchanged) {
      throw new MemoryStoreError("precondition_failed", 409, `Memory '${memoryId}' does not have content_sha256 ${wantSha}`);
    }
    if (unchanged && !input.bumpIfUnchanged) {
      return readEntryContent(cfs, fresh, entry, Boolean(input.includeContent));
    }
    if (path !== m.path) {
      const tree = await storeTree(cfs, fresh);
      const conflict = conflictingPath(tree.files, path.slice(1), m.path.slice(1));
      if (conflict !== null) throw await pathConflictError(ctx, storeId, conflict);
    }
    const out = await applyChanges(
      ctx,
      cfs,
      fresh,
      holder,
      [{ op: "write", path, rawPath, content, entry, renameFrom: m.path }],
      actor,
      `update ${path}`,
    );
    return toCoreMemory(out.entries[0]!, input.includeContent ? content : null);
  });
}

/** Creates or updates a memory at `path` (used by agent-loop `memory_write` and dream consolidation). */
export async function upsertMemoryByPath(
  ctx: MemoryCtx,
  storeId: string,
  input: { path: unknown; content: unknown; expectedRevision?: number | null; maxBytes?: number },
  actor: MemoryActor,
): Promise<{ memory: CoreMemory; created: boolean }> {
  const { rel, canonical, rawPath } = normalizeMemoryPath(input.path);
  const content = validateMemoryContent(input.content, { maxBytes: input.maxBytes });
  const wantRev = input.expectedRevision === undefined || input.expectedRevision === null ? null : validateRevision(input.expectedRevision);
  return withFreshStore(ctx, storeId, archivedMemMsg(storeId), async (fresh, cfs, holder) => {
    const existing = await loadEntryByPath(ctx, storeId, canonical);
    if (!existing) {
      if (wantRev !== null && wantRev !== 0) {
        throw new MemoryStoreError("precondition_failed", 409, `Memory '${canonical}' does not exist yet (expected revision ${wantRev})`, {
          param: "expected_revision",
        });
      }
      if (fresh.count >= MAX_MEMORIES_PER_STORE) {
        throw invalidErr(`Memory store '${storeId}' holds ${MAX_MEMORIES_PER_STORE} memories, the most a store can hold`);
      }
      const tree = await storeTree(cfs, fresh);
      const conflict = conflictingPath(tree.files, rel);
      if (conflict !== null) throw await pathConflictError(ctx, storeId, conflict);
      const out = await applyChanges(ctx, cfs, fresh, holder, [{ op: "write", path: canonical, rawPath, content, entry: null }], actor, `create ${canonical}`);
      return { memory: toCoreMemory(out.entries[0]!, content), created: true };
    }
    const currentRev = typeof existing.revision === "number" && existing.revision >= 1 ? existing.revision : 1;
    if (wantRev !== null && wantRev !== currentRev) {
      throw new MemoryStoreError("precondition_failed", 409, `Memory '${canonical}' is at revision ${currentRev}, expected ${wantRev}`, {
        param: "expected_revision",
      });
    }
    const sha = await sha256Hex(content);
    if (sha === existing.memory.content_sha256) {
      return { memory: toCoreMemory(existing, content), created: false };
    }
    const out = await applyChanges(
      ctx,
      cfs,
      fresh,
      holder,
      [{ op: "write", path: canonical, rawPath: existing.rawPath ?? rawPath, content, entry: existing }],
      actor,
      `update ${canonical}`,
    );
    return { memory: toCoreMemory(out.entries[0]!, content), created: false };
  });
}

export interface DeleteMemoryOptions {
  expectedSha256?: string;
  expectedRevision?: number;
}

export async function deleteMemory(
  ctx: MemoryCtx,
  storeId: string,
  memoryId: string,
  opts: DeleteMemoryOptions,
  actor: MemoryActor,
): Promise<{ id: string; path: string }> {
  const wantSha = opts.expectedSha256 === undefined ? undefined : validateSha256(opts.expectedSha256, "expected_content_sha256");
  const wantRev = opts.expectedRevision === undefined ? undefined : validateRevision(opts.expectedRevision);
  let deletedPath = "";
  await withFreshStore(ctx, storeId, null, async (fresh, cfs, holder) => {
    const entry = await loadEntryById(ctx, storeId, memoryId);
    if (wantSha !== undefined && entry.memory.content_sha256 !== wantSha) {
      throw new MemoryStoreError("precondition_failed", 409, `Memory '${memoryId}' does not have content_sha256 ${wantSha}`);
    }
    const currentRev = typeof entry.revision === "number" && entry.revision >= 1 ? entry.revision : 1;
    if (wantRev !== undefined && currentRev !== wantRev) {
      throw new MemoryStoreError("precondition_failed", 409, `Memory '${memoryId}' is at revision ${currentRev}, expected ${wantRev}`, {
        param: "expected_revision",
      });
    }
    deletedPath = entry.memory.path;
    await applyChanges(ctx, cfs, fresh, holder, [{ op: "delete", entry }], actor, `delete ${entry.memory.path}`);
  });
  return { id: memoryId, path: deletedPath };
}

export async function deleteMemoryByPath(
  ctx: MemoryCtx,
  storeId: string,
  path: string,
  opts: DeleteMemoryOptions,
  actor: MemoryActor,
): Promise<{ id: string; path: string }> {
  const { canonical } = normalizeMemoryPath(path);
  const wantRev = opts.expectedRevision === undefined ? undefined : validateRevision(opts.expectedRevision);
  let deletedId = "";
  await withFreshStore(ctx, storeId, null, async (fresh, cfs, holder) => {
    const entry = await loadEntryByPath(ctx, storeId, canonical);
    if (!entry) throw notFoundErr("memory", canonical);
    const currentRev = typeof entry.revision === "number" && entry.revision >= 1 ? entry.revision : 1;
    if (wantRev !== undefined && currentRev !== wantRev) {
      throw new MemoryStoreError("precondition_failed", 409, `Memory '${canonical}' is at revision ${currentRev}, expected ${wantRev}`, {
        param: "expected_revision",
      });
    }
    deletedId = entry.memory.id;
    await applyChanges(ctx, cfs, fresh, holder, [{ op: "delete", entry }], actor, `delete ${canonical}`);
  });
  return { id: deletedId, path: canonical };
}

// ---- listing memories ----

export interface ListMemoriesByPathQuery {
  limit?: number;
  page?: string;
  pathPrefix?: string;
  depth?: "0" | "1" | string;
  includeContent: boolean;
}

export async function listMemoriesByPath(
  ctx: MemoryCtx,
  storeId: string,
  q: ListMemoriesByPathQuery,
): Promise<{ items: Array<CoreMemory | CoreMemoryPrefix>; nextPage: string | null }> {
  const max = q.includeContent ? 20 : 100;
  const limit = q.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw invalidErr(`limit must be 1..${max}${q.includeContent ? " with view=full" : ""}`, "limit");
  }
  let dir = "";
  if (q.pathPrefix !== undefined && q.pathPrefix !== "") {
    if (!q.pathPrefix.startsWith("/") || !q.pathPrefix.endsWith("/")) {
      throw invalidErr("path_prefix must start and end with '/'", "path_prefix");
    }
    if (q.pathPrefix !== "/") dir = normalizeMemoryPath(q.pathPrefix.slice(0, -1), { field: "path_prefix", requireLeadingSlash: true }).rel;
  }
  if (q.depth !== undefined && q.depth !== "0" && q.depth !== "1") {
    throw invalidErr("depth must be 0 or 1", "depth");
  }
  const shallow = q.depth === "1";
  let after = "";
  if (q.page) {
    try {
      after = Buffer.from(q.page, "base64url").toString("utf8");
    } catch {
      throw invalidErr("Invalid page cursor", "page");
    }
  }
  const doc = await loadStoreDoc(ctx, storeId);
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  const tree = await storeTree(cfs, doc, dir);
  const base = dir ? `${dir}/` : "";
  const items: Array<{ key: string; prefix: boolean }> = [];
  const prefixes = new Set<string>();
  for (const rel of [...tree.files.keys()].sort()) {
    const rest = rel.slice(base.length);
    const slash = rest.indexOf("/");
    if (shallow && slash >= 0) {
      const p = `/${base}${rest.slice(0, slash)}/`;
      if (!prefixes.has(p)) {
        prefixes.add(p);
        items.push({ key: p, prefix: true });
      }
    } else {
      items.push({ key: `/${rel}`, prefix: false });
    }
  }
  const remaining = items.filter((i) => i.key > after);
  const page = remaining.slice(0, limit);
  const entries = await ctx.tenant.compatGetMany(
    NS_MEMPATH,
    page.filter((i) => !i.prefix).map((i) => pathKey(storeId, i.key)),
  );
  const byPath = new Map<string, MemoryEntry>();
  for (const e of entries) if (e) byPath.set((e as MemoryEntry).memory.path, e as MemoryEntry);
  const data = await Promise.all(
    page.map(async (i): Promise<CoreMemory | CoreMemoryPrefix> => {
      if (i.prefix) return { prefix: true, path: i.key };
      const e = byPath.get(i.key);
      if (!e) throw new MemoryStoreError("unavailable", 503, `Memory at '${i.key}' is being written; retry`);
      return readEntryContent(cfs, doc, e, q.includeContent);
    }),
  );
  const last = page[page.length - 1];
  return {
    items: data,
    nextPage: remaining.length > limit && last ? Buffer.from(last.key, "utf8").toString("base64url") : null,
  };
}

export interface ListMemoriesByIdQuery {
  limit: number;
  afterId?: string | null;
  order?: "asc" | "desc";
  includeContent?: boolean;
}

/** Lists memories in creation-ID order (used by OpenAI cursor pagination and ordered v2 listings). */
export async function listMemoriesById(
  ctx: MemoryCtx,
  storeId: string,
  q: ListMemoriesByIdQuery,
): Promise<{ memories: CoreMemory[]; hasMore: boolean }> {
  const doc = await loadStoreDoc(ctx, storeId);
  const page = await ctx.tenant.compatList(NS_MEMORY, {
    parent: storeId,
    limit: q.limit,
    ...(q.afterId ? { afterId: q.afterId } : {}),
    order: q.order ?? "desc",
  });
  const ptrs = page.docs as Array<{ storeId: string; path: string }>;
  if (ptrs.length === 0) return { memories: [], hasMore: false };
  const entries = await ctx.tenant.compatGetMany(
    NS_MEMPATH,
    ptrs.map((p) => pathKey(storeId, p.path)),
  );
  const cfs = q.includeContent ? new CamelFsClient(ctx.env, ctx.tenantId) : null;
  const memories: CoreMemory[] = [];
  for (const raw of entries) {
    if (!raw) continue;
    const entry = raw as MemoryEntry;
    memories.push(cfs ? await readEntryContent(cfs, doc, entry, true) : toCoreMemory(entry, null));
  }
  return { memories, hasMore: Boolean(page.next) };
}

// ---- versions ----

export interface ListMemoryVersionsQuery {
  limit?: number;
  page?: string;
  includeContent: boolean;
  memoryId?: string;
  operation?: string;
  sessionId?: string;
  apiKeyId?: string;
  serviceAccountId?: string;
  createdGte?: string;
  createdLte?: string;
}

async function readVersionContent(cfs: CamelFsClient, doc: StoreDoc, v: VersionDoc, includeContent: boolean): Promise<CoreMemoryVersion> {
  if (!includeContent || !v.commit || v.version.operation === "deleted" || v.version.redacted_at) {
    return toCoreVersion(v, null);
  }
  return toCoreVersion(v, await readText(cfs, doc.lineage, v.commit, v.version.path.slice(1)));
}

export async function listMemoryVersions(
  ctx: MemoryCtx,
  storeId: string,
  q: ListMemoryVersionsQuery,
): Promise<{ versions: CoreMemoryVersion[]; nextPage: string | null }> {
  const max = q.includeContent ? 20 : 100;
  const limit = q.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw invalidErr(`limit must be 1..${max}${q.includeContent ? " with view=full" : ""}`, "limit");
  }
  if (q.operation !== undefined && !["created", "modified", "deleted"].includes(q.operation)) {
    throw invalidErr("operation must be 'created', 'modified' or 'deleted'", "operation");
  }
  const gte = q.createdGte ? parseTimeParam(q.createdGte, "created_at[gte]") : null;
  const lte = q.createdLte ? parseTimeParam(q.createdLte, "created_at[lte]") : null;
  const doc = await loadStoreDoc(ctx, storeId);
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  const keep = (v: StoredVersion): boolean => {
    const by = v.created_by as Record<string, unknown>;
    const t = Date.parse(v.created_at);
    if (q.memoryId !== undefined && v.memory_id !== q.memoryId) return false;
    if (q.operation !== undefined && v.operation !== q.operation) return false;
    if (q.sessionId !== undefined && by.session_id !== q.sessionId) return false;
    if (q.apiKeyId !== undefined && by.api_key_id !== q.apiKeyId) return false;
    if (q.serviceAccountId !== undefined) return false;
    return !((gte !== null && t < gte) || (lte !== null && t > lte));
  };
  const found: VersionDoc[] = [];
  let after = q.page;
  for (let i = 0; i < 20 && found.length < limit; i++) {
    const page = await ctx.tenant.compatList(NS_MEMVER, { parent: storeId, limit: limit - found.length, after, order: "desc" });
    for (const d of page.docs) if (keep((d as VersionDoc).version)) found.push(d as VersionDoc);
    after = page.next ?? undefined;
    if (!page.next) break;
  }
  const versions = await Promise.all(found.map((v) => readVersionContent(cfs, doc, v, q.includeContent)));
  return { versions, nextPage: after ?? null };
}

export async function getMemoryVersion(
  ctx: MemoryCtx,
  storeId: string,
  versionId: string,
  includeContent = true,
): Promise<CoreMemoryVersion> {
  const doc = await loadStoreDoc(ctx, storeId);
  const v = VERSION_ID_RE.test(versionId) ? ((await ctx.tenant.compatGet(NS_MEMVER, versionId)) as VersionDoc | null) : null;
  if (!v || v.version.memory_store_id !== storeId) throw notFoundErr("memory_version", versionId);
  return readVersionContent(new CamelFsClient(ctx.env, ctx.tenantId), doc, v, includeContent);
}

// ---- bulk import ----

export async function importMemoryStore(
  ctx: MemoryCtx,
  src: Json,
  memories: Array<{ path: string; content: string; created_at?: unknown }>,
  actor: MemoryActor,
): Promise<void> {
  const id = String(src.id ?? "");
  if (!STORE_ID_RE.test(id)) throw invalidErr(`memory store id '${id.slice(0, 64)}' is not a memory store id`);
  if (memories.length > MAX_MEMORIES_PER_STORE) throw invalidErr(`memory store ${id} has more than ${MAX_MEMORIES_PER_STORE} memories`);
  const name = validateStoreName(typeof src.name === "string" && src.name ? src.name : id, { required: true });
  const description = typeof src.description === "string" ? src.description.slice(0, 1024) : "";
  let metadata: Record<string, string> = {};
  try {
    metadata = validateStoreMetadata(src.metadata);
  } catch {
    metadata = {};
  }
  const now = new Date().toISOString();
  const time = (v: unknown) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? v : now);
  const repo = await ctx.tenant.createRepo({ name: `memory-store-${id}`, internal: true });
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  const parsed = memories.map((m) => normalizeMemoryPath(m.path, { requireLeadingSlash: true }));
  const commits: string[] = new Array(memories.length);
  await writeRepoBatched(ctx, cfs, { lineage: repo.lineage, ref: repo.defaultRef, repoId: repo.repoId }, {
    expectedCommit: repo.commit ?? undefined,
    author: actorName(actor),
    message: `import memories from store ${id}`,
    puts: memories.map((m, i) => ({ path: parsed[i]!.rel, content: m.content })),
    onCommit: (start, end, commit) => {
      for (let i = start; i < end; i++) commits[i] = commit;
    },
  });
  const ops: DocOp[] = [];
  for (const [i, m] of memories.entries()) {
    ops.push(...(await buildMemoryWrite(id, parsed[i]!.canonical, m.content, commits[i]!, actor, now, time(m.created_at))).ops);
  }
  for (let i = 0; i < ops.length; i += 300) await ctx.tenant.compatBatch(ops.slice(i, i + 300));
  const store: StoredStore = {
    id,
    archived_at: typeof src.archived_at === "string" ? src.archived_at : null,
    created_at: time(src.created_at),
    description,
    metadata,
    name,
    type: "memory_store",
    updated_at: time(src.updated_at),
  };
  await ctx.tenant.compatPut(NS_MEMSTORE, id, { store, repoId: repo.repoId, lineage: repo.lineage, ref: repo.defaultRef, count: memories.length } satisfies StoreDoc);
}

// ---- workspace mounts and bidirectional sync ----

export interface MemoryAttachInput {
  storeId: string;
  access: "read_write" | "read_only";
  instructions: string | null;
}

export function storeSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export interface PreparedMount {
  storeId: string;
  prefix: string;
  readOnly: boolean;
  resource: Json;
}

export async function prepareMemoryMounts(ctx: MemoryCtx, inputs: MemoryAttachInput[]): Promise<PreparedMount[]> {
  if (inputs.length === 0) return [];
  if (inputs.length > MAX_STORES_PER_SESSION) throw invalidErr(`At most ${MAX_STORES_PER_SESSION} memory stores per session`);
  const ids = inputs.map((i) => i.storeId);
  if (new Set(ids).size !== ids.length) throw invalidErr("A memory store can be attached to a session once");
  const docs = await ctx.tenant.compatGetMany(NS_MEMSTORE, ids.map((id) => (STORE_ID_RE.test(id) ? id : "")));
  const used = new Set<string>();
  return inputs.map((input, i) => {
    const doc = docs[i] as StoreDoc | null;
    if (!doc) throw notFoundErr("memory_store", input.storeId);
    if (doc.store.archived_at) throw new MemoryStoreError("archived", 400, `Memory store '${input.storeId}' is archived and cannot be attached to new sessions`);
    const base = storeSlug(doc.store.name) || "memory";
    let slug = base;
    for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
    used.add(slug);
    return {
      storeId: input.storeId,
      prefix: `${MOUNT_DIR}/${slug}`,
      readOnly: input.access === "read_only",
      resource: {
        type: "memory_store",
        memory_store_id: input.storeId,
        access: input.access,
        description: doc.store.description ?? "",
        instructions: input.instructions,
        mount_path: `/${MOUNT_DIR}/${slug}`,
        name: doc.store.name,
      },
    };
  });
}

export function memoryWorkspace(base: WorkspaceAccess | undefined, mounts: PreparedMount[]): WorkspaceAccess | undefined {
  if (mounts.length === 0) return base;
  for (const m of mounts) {
    if (!m.readOnly && deniesWrite(base, m.prefix)) {
      throw invalidErr(
        `Memory store '${m.storeId}' is attached read_write, but the environment makes /workspace/${m.prefix} read-only ` +
          "(metadata camelrun.workspace or camelrun.read_only_paths); attach it with access 'read_only'",
      );
    }
  }
  const links = { ...(base?.sessionDir ? { sessionDir: true, memoryDir: true } : {}) };
  if (base?.readOnly) return { ...base, ...links };
  const readOnlyPaths = [...(base?.readOnlyPaths ?? []), ...mounts.filter((m) => m.readOnly).map((m) => m.prefix)];
  try {
    const access = normalizeWorkspaceAccess({ ...(readOnlyPaths.length ? { readOnlyPaths } : {}), ...links });
    return Object.keys(access).length ? access : base;
  } catch (err) {
    throw invalidErr(`The session's read-only paths (environment and read_only memory stores): ${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface MemoryMount {
  storeId: string;
  /** Directory prefix for `kind: "directory"` (default), or workspace-relative file path for `kind: "file"` (e.g. `"MEMORY.md"`). */
  prefix: string;
  /** `"directory"` (default, `/mnt/memory/<slug>`) or `"file"` (single-file view such as `/workspace/MEMORY.md`). */
  kind?: "directory" | "file";
  /** For `kind: "file"`: store-relative path without leading slash (default `"MEMORY.md"`). */
  storePath?: string;
  readOnly: boolean;
  baseCommit: string;
  storeCommit: string;
  gone?: boolean;
  /**
   * Store-relative paths mutated in this turn by direct `memory_write` / `memory_delete` tools, mapped to the
   * workspace file hash written by the tool (or `null` when deleted). Acts as the per-path baseline for turn-end
   * `reconcileMemoryMounts` so tool writes are neither clobbered nor prevent subsequent file edits in the same turn.
   */
  toolHashes?: Record<string, string | null>;
  /**
   * Fallback when a workspace branch lease prevented reflecting a direct tool mutation into the workspace immediately:
   * records the workspace hash observed at tool time so turn-end sync skips pushing that stale file over the tool write.
   */
  toolProtectedHashes?: Record<string, string | null>;
}

export interface MemoryMountsState {
  sessionId: string;
  mounts: MemoryMount[];
  /** Optional per-session size cap for workspace mount sync (defaults to core `MAX_MEMORY_BYTES`). */
  maxMemoryBytes?: number;
}

export type MemoryMountMutation =
  | { storeId: string; path: string; op: "write"; content: string }
  | { storeId: string; path: string; op: "delete" };

export interface AgentRepo {
  lineage: string;
  branch: string;
  repoId: string;
  holder: string;
}

function fileMountStoreRel(mount: MemoryMount): string {
  return (mount.storePath ?? WORKSPACE_MEMORY_FILE_PATH).replace(/^\/+/, "");
}

function wsPathForMount(mount: MemoryMount, storeRel: string): string {
  return mount.kind === "file" ? mount.prefix : `${mount.prefix}/${storeRel}`;
}

async function agentHead(cfs: CamelFsClient, repo: AgentRepo): Promise<string> {
  const refs = await cfs.listRefs(repo.lineage, repo.branch);
  const ref = refs.refs.find((r) => r.name === repo.branch);
  if (!ref) throw new Error(`memory sync: the session's branch ${repo.branch} was not found`);
  return ref.commit;
}

async function filesUnder(cfs: CamelFsClient, lineage: string, at: string, prefix: string): Promise<Map<string, string>> {
  const out = await cfs.ls(lineage, { at, path: prefix, recursive: true });
  const files = new Map<string, string>();
  for (const e of out.entries) {
    if (e.type === "file" && e.path.startsWith(`${prefix}/`)) files.set(e.path.slice(prefix.length + 1), e.hash);
  }
  return files;
}

/**
 * Reads workspace file hashes for one mount without recursively listing the workspace root for single-file mounts.
 */
async function mountFilesAt(
  cfs: CamelFsClient,
  lineage: string,
  at: string,
  mount: MemoryMount,
): Promise<Map<string, string>> {
  if (mount.kind !== "file") return filesUnder(cfs, lineage, at, mount.prefix);
  const wsPath = mount.prefix.replace(/^\/+/, "");
  const slash = wsPath.lastIndexOf("/");
  const dir = slash >= 0 ? wsPath.slice(0, slash) : "";
  const out = await cfs.ls(lineage, { at, path: dir, recursive: false });
  const files = new Map<string, string>();
  const storeRel = fileMountStoreRel(mount);
  for (const e of out.entries) {
    if (e.type === "file" && e.path === wsPath) {
      files.set(storeRel, e.hash);
      break;
    }
  }
  return files;
}

async function mapLimit<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

async function writeRepoBatched(
  ctx: MemoryCtx,
  cfs: CamelFsClient,
  repo: { lineage: string; ref: string; repoId: string },
  opts: {
    expectedCommit?: string;
    holder?: string;
    author: string;
    message: string;
    puts: Array<{ path: string; content: string }>;
    deletes?: string[];
    onCommit?: (start: number, end: number, commit: string) => void;
  },
): Promise<string | undefined> {
  let head = opts.expectedCommit;
  let start = 0;
  let dels = opts.deletes ?? [];
  while (start < opts.puts.length || dels.length > 0) {
    let end = start;
    let bytes = 0;
    while (end < opts.puts.length && (end === start || bytes + opts.puts[end]!.content.length <= COPY_CHUNK_BYTES)) {
      bytes += opts.puts[end++]!.content.length;
    }
    const puts = opts.puts.slice(start, end);
    const out = await cfs.write(repo.lineage, {
      ref: repo.ref,
      ...(head ? { expectedCommit: head } : {}),
      ...(opts.holder ? { holder: opts.holder } : {}),
      author: opts.author,
      message: opts.message,
      ...(puts.length > 0 ? { puts } : {}),
      ...(dels.length > 0 ? { deletes: dels } : {}),
      suppressEvent: true,
    });
    head = out.commit;
    opts.onCommit?.(start, end, out.commit);
    start = end;
    dels = [];
  }
  if (head && head !== opts.expectedCommit) await ctx.tenant.updateRepoCommit(repo.repoId, head).catch(() => {});
  return head;
}

const writeAgent = (
  ctx: MemoryCtx,
  cfs: CamelFsClient,
  repo: AgentRepo,
  asAgent: boolean,
  expected: string,
  puts: Array<{ path: string; content: string }>,
  deletes: string[],
  message: string,
) =>
  writeRepoBatched(ctx, cfs, { lineage: repo.lineage, ref: repo.branch, repoId: repo.repoId }, {
    expectedCommit: expected,
    ...(asAgent ? { holder: repo.holder } : {}),
    author: "memory-sync",
    message,
    puts,
    deletes,
  }).then((h) => h ?? expected);

export async function mountMemoryStores(
  ctx: MemoryCtx,
  repo: AgentRepo,
  sessionId: string,
  mounts: PreparedMount[],
  opts?: { maxMemoryBytes?: number },
): Promise<MemoryMountsState> {
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  const docs = await ctx.tenant.compatGetMany(NS_MEMSTORE, mounts.map((m) => m.storeId));
  let head = await agentHead(cfs, repo);
  const state: MemoryMountsState = {
    sessionId,
    mounts: [],
    ...(opts?.maxMemoryBytes ? { maxMemoryBytes: opts.maxMemoryBytes } : {}),
  };
  const commits: string[] = [];
  for (const [i, m] of mounts.entries()) {
    const doc = docs[i] as StoreDoc | null;
    if (!doc) throw notFoundErr("memory_store", m.storeId);
    const tree = await storeTree(cfs, doc);
    const rels = [...tree.files.keys()];
    const puts = await mapLimit(rels, READ_CONCURRENCY, async (rel) => ({
      path: `${m.prefix}/${rel}`,
      content: await readText(cfs, doc.lineage, tree.commit, rel),
    }));
    head = await writeAgent(ctx, cfs, repo, !m.readOnly, head, puts, [], `mount memory store ${m.storeId} at /workspace/${m.prefix}`);
    commits.push(tree.commit);
  }
  mounts.forEach((m, i) => state.mounts.push({ storeId: m.storeId, prefix: m.prefix, readOnly: m.readOnly, baseCommit: head, storeCommit: commits[i]! }));
  return state;
}

/**
 * Reflects a direct `memory_write` or `memory_delete` tool mutation into the session's workspace mount immediately
 * and records its resulting file hash on the mount state. That keeps file/shell reads consistent within the same
 * turn and prevents `reconcileMemoryMounts` at turn end from clobbering the tool write (or resurrecting a delete)
 * while still preserving any independent or subsequent workspace edits made in the same turn.
 */
export async function applyMountToolMutation(
  ctx: MemoryCtx,
  repo: AgentRepo,
  state: MemoryMountsState,
  mutation: MemoryMountMutation,
): Promise<MemoryMountsState> {
  const rel = mutation.path.replace(/^\/+/, "");
  if (!rel) return state;
  const matching = state.mounts.filter((m) => {
    if (m.storeId !== mutation.storeId || m.gone || m.readOnly) return false;
    if (m.kind === "file") return fileMountStoreRel(m) === rel;
    return true;
  });
  if (matching.length === 0) return state;
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);

  for (const mount of matching) {
    const wsPath = wsPathForMount(mount, rel);
    const head = await agentHead(cfs, repo);
    const prevFiles = await mountFilesAt(cfs, repo.lineage, head, mount);

    try {
      if (mutation.op === "write") {
        const nextHead = await writeAgent(
          ctx,
          cfs,
          repo,
          true,
          head,
          [{ path: wsPath, content: mutation.content }],
          [],
          `memory_write ${mutation.path}`,
        );
        const afterFiles = await mountFilesAt(cfs, repo.lineage, nextHead, mount);
        mount.toolHashes = { ...(mount.toolHashes ?? {}), [rel]: afterFiles.get(rel) ?? null };
      } else {
        if (prevFiles.has(rel)) {
          try {
            await writeAgent(ctx, cfs, repo, true, head, [], [wsPath], `memory_delete ${mutation.path}`);
          } catch (err) {
            if ((err as { status?: number }).status !== 404) throw err;
          }
        }
        mount.toolHashes = { ...(mount.toolHashes ?? {}), [rel]: null };
      }
      if (mount.toolProtectedHashes && Object.prototype.hasOwnProperty.call(mount.toolProtectedHashes, rel)) {
        delete mount.toolProtectedHashes[rel];
        if (Object.keys(mount.toolProtectedHashes).length === 0) delete mount.toolProtectedHashes;
      }
    } catch (err) {
      if ((err as { code?: string }).code !== "ref_leased") throw err;
      // A running sandbox VM holds the branch lease right now: protect the store's tool write from being overwritten
      // by the untouched pre-tool workspace file when turn_end reconcile runs after the VM releases its lease.
      mount.toolProtectedHashes = { ...(mount.toolProtectedHashes ?? {}), [rel]: prevFiles.get(rel) ?? null };
    }
  }
  return state;
}

/**
 * Ensures a single-file mount (such as `/workspace/MEMORY.md` -> `/MEMORY.md` in an agent's default store)
 * is present in `state` and projects the current store file into the workspace if needed.
 *
 * Defense in depth: if the store does not yet have `/${storeRel}` while the workspace already has a non-empty
 * UTF-8 file at `wsPath`, imports it into the store idempotently rather than leaving them diverged or letting
 * a subsequent sync/dream overwrite the workspace file.
 */
export async function ensureFileMount(
  ctx: MemoryCtx,
  repo: AgentRepo,
  existingState: MemoryMountsState | null,
  opts: {
    sessionId: string;
    storeId: string;
    workspacePath?: string;
    storePath?: string;
    readOnly: boolean;
    actor?: MemoryActor;
  },
): Promise<{ state: MemoryMountsState; workspaceCommit: string; wroteWorkspace: boolean; importedIntoStore: boolean }> {
  const wsPath = (opts.workspacePath ?? WORKSPACE_MEMORY_FILE_PATH).replace(/^\/+/, "");
  const storeRel = (opts.storePath ?? WORKSPACE_MEMORY_FILE_PATH).replace(/^\/+/, "");
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  let doc = await loadStoreDoc(ctx, opts.storeId);
  let tree = await storeTree(cfs, doc);
  let head = await agentHead(cfs, repo);

  const state: MemoryMountsState = existingState
    ? { ...existingState, mounts: existingState.mounts.map((m) => ({ ...m })) }
    : { sessionId: opts.sessionId, mounts: [] };

  const mount: MemoryMount = {
    storeId: opts.storeId,
    prefix: wsPath,
    kind: "file",
    storePath: storeRel,
    readOnly: opts.readOnly,
    baseCommit: head,
    storeCommit: tree.commit,
  };

  const now = await mountFilesAt(cfs, repo.lineage, head, mount);
  let storeFile = tree.files.get(storeRel);
  let importedIntoStore = false;
  if (!storeFile && now.has(storeRel)) {
    const readRes = await cfs.read(repo.lineage, { at: head, path: wsPath });
    if (readRes.content !== null && readRes.content.trim().length > 0 && utf8Bytes(readRes.content) === readRes.size) {
      const maxBytes = Math.max(MAX_MEMORY_BYTES, readRes.size);
      await upsertMemoryByPath(
        ctx,
        opts.storeId,
        { path: `/${storeRel}`, content: readRes.content, maxBytes },
        opts.actor ?? { type: "session_actor", session_id: opts.sessionId },
      );
      doc = await loadStoreDoc(ctx, opts.storeId);
      tree = await storeTree(cfs, doc);
      storeFile = tree.files.get(storeRel);
      importedIntoStore = true;
    }
  }

  let wroteWorkspace = false;
  if (storeFile && now.get(storeRel) !== storeFile.hash) {
    const content = await readText(cfs, doc.lineage, tree.commit, storeRel);
    head = await writeAgent(
      ctx,
      cfs,
      repo,
      !opts.readOnly,
      head,
      [{ path: wsPath, content }],
      [],
      `mount memory store ${opts.storeId} /${storeRel} at /workspace/${wsPath}`,
    );
    wroteWorkspace = true;
  }
  mount.baseCommit = head;
  mount.storeCommit = tree.commit;

  const idx = state.mounts.findIndex(
    (m) => m.kind === "file" && m.prefix === wsPath,
  );
  if (idx >= 0) {
    state.mounts[idx] = mount;
  } else {
    state.mounts.push(mount);
  }
  // Keep other mounts' baseCommit aligned if we wrote to the agent branch.
  if (wroteWorkspace) {
    for (const m of state.mounts) {
      if (!m.gone && m !== mount && m.baseCommit === existingState?.mounts.find((em) => em.prefix === m.prefix)?.baseCommit) {
        m.baseCommit = head;
      }
    }
  }
  return { state, workspaceCommit: head, wroteWorkspace, importedIntoStore };
}

export interface SyncResult {
  state: MemoryMountsState;
  skipped: Array<{ storeId: string; path: string; reason: string }>;
  saved: number;
}

export async function reconcileMemoryMounts(
  ctx: MemoryCtx,
  repo: AgentRepo,
  state: MemoryMountsState,
  opts: { onlyIfStale: boolean },
): Promise<SyncResult> {
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  const live = state.mounts.filter((m) => !m.gone);
  const result: SyncResult = { state, skipped: [], saved: 0 };
  if (live.length === 0) return result;
  let head = await agentHead(cfs, repo);
  const docs = await ctx.tenant.compatGetMany(NS_MEMSTORE, live.map((m) => m.storeId));
  const maxMountBytes = state.maxMemoryBytes ?? MAX_MEMORY_BYTES;
  const hasToolState = live.some(
    (m) => Object.keys(m.toolHashes ?? {}).length > 0 || Object.keys(m.toolProtectedHashes ?? {}).length > 0,
  );
  if (opts.onlyIfStale && !hasToolState && live.every((m) => m.baseCommit === head)) {
    const heads = await Promise.all(
      live.map(async (m, i) => {
        const doc = docs[i] as StoreDoc | null;
        if (!doc) return null;
        return (await cfs.listRefs(doc.lineage, doc.ref)).refs.find((r) => r.name === doc.ref)?.commit ?? null;
      }),
    );
    if (live.every((m, i) => heads[i] === m.storeCommit)) return result;
  }
  const actor: MemoryActor = { type: "session_actor", session_id: state.sessionId };
  for (const [i, m] of live.entries()) {
    const doc = docs[i] as StoreDoc | null;
    if (!doc) {
      m.gone = true;
      continue;
    }
    const now = await mountFilesAt(cfs, repo.lineage, head, m);
    const before = m.baseCommit === head ? now : await mountFilesAt(cfs, repo.lineage, m.baseCommit, m);
    const toolHashes = m.toolHashes ?? {};
    const toolProtected = m.toolProtectedHashes ?? {};
    const baselineHash = (k: string) =>
      Object.prototype.hasOwnProperty.call(toolHashes, k) ? (toolHashes[k] ?? undefined) : before.get(k);
    const changed = [...new Set([...now.keys(), ...before.keys(), ...Object.keys(toolHashes)])]
      .filter((k) => {
        if (m.kind === "file" && k !== fileMountStoreRel(m)) return false;
        if (Object.prototype.hasOwnProperty.call(toolProtected, k) && now.get(k) === (toolProtected[k] ?? undefined)) {
          return false;
        }
        return now.get(k) !== baselineHash(k);
      })
      .sort();
    const pushed = await withStoreLock(cfs, doc, async (holder) => {
      const fresh = (await ctx.tenant.compatGet(NS_MEMSTORE, m.storeId)) as StoreDoc | null;
      if (!fresh) return null;
      const tree = await storeTree(cfs, fresh);
      if (!m.readOnly && changed.length > 0) {
        if (fresh.store.archived_at) {
          for (const k of changed) result.skipped.push({ storeId: m.storeId, path: `/${k}`, reason: "the store is archived" });
        } else {
          const entries = await ctx.tenant.compatGetMany(NS_MEMPATH, changed.map((k) => pathKey(m.storeId, `/${k}`)));
          const changes: Change[] = [];
          let count = fresh.count;
          for (const [j, k] of changed.entries()) {
            const entry = entries[j] as MemoryEntry | null;
            const hash = now.get(k);
            if (hash === undefined) {
              if (entry) {
                changes.push({ op: "delete", entry });
                count--;
              }
              continue;
            }
            if (tree.files.get(k)?.hash === hash) continue;
            let canonicalPath: string;
            try {
              canonicalPath = normalizeMemoryPath(`/${k}`, { requireLeadingSlash: true }).canonical;
            } catch (err) {
              result.skipped.push({ storeId: m.storeId, path: `/${k}`, reason: err instanceof Error ? err.message : String(err) });
              continue;
            }
            const read = await cfs.read(repo.lineage, { at: head, path: wsPathForMount(m, k) });
            if (read.content === null || utf8Bytes(read.content) !== read.size) {
              result.skipped.push({ storeId: m.storeId, path: canonicalPath, reason: "not UTF-8 text" });
              continue;
            }
            if (read.size > maxMountBytes) {
              result.skipped.push({ storeId: m.storeId, path: canonicalPath, reason: `over ${maxMountBytes} bytes` });
              continue;
            }
            const conflict = entry ? null : conflictingPath(tree.files, k);
            if (conflict !== null) {
              result.skipped.push({ storeId: m.storeId, path: canonicalPath, reason: `conflicts with the memory at /${conflict}` });
              continue;
            }
            if (!entry && count >= MAX_MEMORIES_PER_STORE) {
              result.skipped.push({ storeId: m.storeId, path: canonicalPath, reason: `the store holds ${MAX_MEMORIES_PER_STORE} memories` });
              continue;
            }
            if (!entry) count++;
            changes.push({ op: "write", path: canonicalPath, content: read.content, entry });
          }
          if (changes.length > 0) {
            await applyChanges(ctx, cfs, fresh, holder, changes, actor, `session ${state.sessionId}: ${changes.length} change(s)`);
            result.saved += changes.length;
          }
        }
      }
      return { doc: fresh, tree: changed.length > 0 ? await storeTree(cfs, fresh) : tree };
    });
    if (!pushed) {
      m.gone = true;
      continue;
    }
    const store = pushed.tree;
    let puts: Array<{ path: string; content: string }>;
    let deletes: string[];
    if (m.kind === "file") {
      const storeRel = fileMountStoreRel(m);
      const storeFile = store.files.get(storeRel);
      puts =
        storeFile && now.get(storeRel) !== storeFile.hash
          ? [{ path: wsPathForMount(m, storeRel), content: await readText(cfs, pushed.doc.lineage, store.commit, storeRel) }]
          : [];
      deletes = !storeFile && now.has(storeRel) ? [wsPathForMount(m, storeRel)] : [];
    } else {
      puts = await mapLimit(
        [...store.files.entries()].filter(([k, f]) => now.get(k) !== f.hash).map(([k]) => k),
        READ_CONCURRENCY,
        async (k) => ({ path: wsPathForMount(m, k), content: await readText(cfs, pushed.doc.lineage, store.commit, k) }),
      );
      deletes = [...now.keys()].filter((k) => !store.files.has(k)).map((k) => wsPathForMount(m, k));
    }
    try {
      head = await writeAgent(ctx, cfs, repo, !m.readOnly, head, puts, deletes, `sync memory store ${m.storeId} into /workspace/${m.prefix}`);
    } catch (err) {
      if (!m.readOnly || (err as { code?: string }).code !== "ref_leased") throw err;
      continue;
    }
    m.storeCommit = store.commit;
  }
  for (const m of live) {
    if (!m.gone) {
      m.baseCommit = head;
      delete m.toolHashes;
      delete m.toolProtectedHashes;
    }
  }
  if (result.skipped.length > 0) {
    console.warn(
      JSON.stringify({
        event: "cma_memory_sync_skipped",
        sessionId: state.sessionId,
        skipped: result.skipped.slice(0, 20).map((s) => ({ storeId: s.storeId, reason: s.reason.slice(0, 120) })),
        count: result.skipped.length,
      }),
    );
  }
  return result;
}

// ---- implicit per-agent default memory store & attachment reference tracking ----

interface AgentDefaultStoreDoc extends Json {
  storeId: string;
  agentId: string;
  importedWorkspaceMemory?: boolean;
}

export async function getAgentDefaultMemoryStoreId(ctx: MemoryCtx, agentId: string): Promise<string | null> {
  if (!agentId) return null;
  const mapping = (await ctx.tenant.compatGet(NS_AGENT_DEFAULT_STORE, agentId)) as AgentDefaultStoreDoc | null;
  if (!mapping?.storeId) return null;
  const doc = await getStoreDocOrNull(ctx, mapping.storeId);
  return doc ? mapping.storeId : null;
}

/**
 * Resolves either a concrete `memstore_...` id or the logical alias `agent:<agentId>` (returning null if the
 * agent has not created a default store yet).
 */
export async function resolveMemoryStoreAlias(ctx: MemoryCtx, idOrAlias: string): Promise<string | null> {
  if (STORE_ID_RE.test(idOrAlias)) return idOrAlias;
  if (idOrAlias.startsWith(AGENT_DEFAULT_STORE_PREFIX)) {
    const agentId = idOrAlias.slice(AGENT_DEFAULT_STORE_PREFIX.length).trim();
    if (!agentId) return null;
    return getAgentDefaultMemoryStoreId(ctx, agentId);
  }
  return null;
}

/**
 * Returns true only for a definite camelFS 404 not-found error (missing path/ref/lineage),
 * never for transient RPC, timeout, network, or 5xx errors.
 */
export function isCamelFsNotFoundError(err: unknown): boolean {
  const api = extractApiError(err);
  if (!api || api.status !== 404) return false;
  return api.code === "not_found" || api.code === "camelfs_404" || api.code === "path_not_found";
}

/**
 * Returns whether an agent's default memory store mapping has definitively completed (or ruled out)
 * the one-time legacy `/workspace/MEMORY.md` import. Returns `true` if no active mapping exists for
 * the agent (e.g. a shared store whose original owner agent was deleted).
 */
export async function isAgentWorkspaceMemoryImported(ctx: MemoryCtx, agentId: string): Promise<boolean> {
  if (!agentId) return true;
  const mapping = (await ctx.tenant.compatGet(NS_AGENT_DEFAULT_STORE, agentId)) as AgentDefaultStoreDoc | null;
  if (!mapping?.storeId) return true;
  return Boolean(mapping.importedWorkspaceMemory);
}

/**
 * Auto-creates an agent's implicit default memory store lazily on first use, and idempotently imports any
 * pre-existing workspace `/workspace/MEMORY.md` into `/MEMORY.md` in that store so production agents never lose
 * memory on upgrade or fork.
 */
export async function ensureAgentDefaultMemoryStore(
  ctx: MemoryCtx,
  opts: {
    agentId: string;
    agentKey: string;
    workspaceRepo?: { lineage: string; branch: string } | null;
    actor?: MemoryActor;
  },
): Promise<{ store: CoreMemoryStore; created: boolean; importedMemoryMd: boolean }> {
  let mapping = (await ctx.tenant.compatGet(NS_AGENT_DEFAULT_STORE, opts.agentId)) as AgentDefaultStoreDoc | null;
  let storeDoc = mapping?.storeId ? await getStoreDocOrNull(ctx, mapping.storeId) : null;
  let created = false;

  if (!storeDoc) {
    const fresh = await createMemoryStore(ctx, {
      name: `${AGENT_DEFAULT_STORE_PREFIX}${opts.agentKey}`.slice(0, 255),
      description: `Default memory store for agent ${opts.agentKey}`,
      metadata: { "camelrun.owner_agent_id": opts.agentId },
    });
    const putRes = await ctx.tenant.compatPut(
      NS_AGENT_DEFAULT_STORE,
      opts.agentId,
      { storeId: fresh.id, agentId: opts.agentId } satisfies AgentDefaultStoreDoc,
      null,
      { ifAbsent: true },
    );
    if (putRes.written) {
      mapping = { storeId: fresh.id, agentId: opts.agentId };
      storeDoc = await loadStoreDoc(ctx, fresh.id);
      created = true;
    } else {
      // Another concurrent caller won the first-use race; discard our unused store and adopt the winner.
      try {
        await deleteMemoryStore(ctx, fresh.id);
      } catch (cleanupErr) {
        logEvent(
          "default_memory_store_orphan_cleanup_failed",
          { agentId: opts.agentId, orphanStoreId: fresh.id, error: cleanupErr },
          { level: "warn" },
        );
      }
      mapping = (await ctx.tenant.compatGet(NS_AGENT_DEFAULT_STORE, opts.agentId)) as AgentDefaultStoreDoc | null;
      if (!mapping?.storeId) {
        throw new MemoryStoreError("unavailable", 503, `Failed to resolve default memory store for agent '${opts.agentId}'`);
      }
      storeDoc = await loadStoreDoc(ctx, mapping.storeId);
    }
  }

  let importedMemoryMd = false;
  if (!mapping?.importedWorkspaceMemory && opts.workspaceRepo) {
    const existingMem = await getMemoryByPath(ctx, storeDoc.store.id, DEFAULT_MEMORY_FILE_PATH, false);
    if (!existingMem) {
      const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
      let legacyContent: string | null = null;
      try {
        const readRes = await cfs.read(opts.workspaceRepo.lineage, {
          at: opts.workspaceRepo.branch,
          path: WORKSPACE_MEMORY_FILE_PATH,
        });
        if (readRes.content && readRes.content.trim().length > 0) {
          legacyContent = readRes.content;
        }
      } catch (err) {
        // Only a definite camelFS 404 means there is no legacy file; every other error (transient RPC,
        // timeout, 5xx, network failure) must rethrow so `importedWorkspaceMemory` is NOT set and the next
        // touch retries instead of silently losing production MEMORY.md content.
        if (!isCamelFsNotFoundError(err)) throw err;
      }
      if (legacyContent !== null) {
        // Never fail importing an existing production MEMORY.md due to size limits.
        const maxBytes = Math.max(MAX_MEMORY_BYTES, utf8Bytes(legacyContent));
        await upsertMemoryByPath(
          ctx,
          storeDoc.store.id,
          { path: DEFAULT_MEMORY_FILE_PATH, content: legacyContent, maxBytes },
          opts.actor ?? { type: "session_actor", session_id: opts.agentId },
        );
        importedMemoryMd = true;
      }
    }
    await ctx.tenant.compatPut(
      NS_AGENT_DEFAULT_STORE,
      opts.agentId,
      { storeId: storeDoc.store.id, agentId: opts.agentId, importedWorkspaceMemory: true } satisfies AgentDefaultStoreDoc,
    );
    storeDoc = await loadStoreDoc(ctx, storeDoc.store.id);
  }

  return { store: toCoreStore(storeDoc), created, importedMemoryMd };
}

/**
 * Records which memory stores an agent explicitly attaches (`memoryStores`), so agent deletion can tell
 * whether an implicit default memory store is shared by any other agent before deleting it.
 */
export async function syncAgentMemoryStoreRefs(
  ctx: MemoryCtx,
  agentId: string,
  prevStoreIds: readonly string[],
  nextStoreIds: readonly string[],
): Promise<void> {
  const prev = new Set(prevStoreIds);
  const next = new Set(nextStoreIds);
  const ops: DocOp[] = [];
  for (const sid of next) {
    if (!prev.has(sid)) {
      ops.push({ namespace: NS_MEMSTORE_REF, id: `${sid}:${agentId}`, doc: { storeId: sid, agentId }, parent: sid });
    }
  }
  for (const sid of prev) {
    if (!next.has(sid)) {
      ops.push({ namespace: NS_MEMSTORE_REF, id: `${sid}:${agentId}`, doc: null });
    }
  }
  if (ops.length > 0) await ctx.tenant.compatBatch(ops);
}

/**
 * Called during agent deletion: deletes the agent's implicit default memory store only when no other agent
 * attaches it. Removes the deleted agent's attachment refs either way.
 */
export async function cleanupAgentMemoryStoresOnDeletion(
  ctx: MemoryCtx,
  agentId: string,
  attachedStoreIds: readonly string[] = [],
): Promise<{ deletedStoreId: string | null; keptStoreId: string | null; reason?: string }> {
  if (attachedStoreIds.length > 0) {
    await syncAgentMemoryStoreRefs(ctx, agentId, attachedStoreIds, []);
  }
  const mapping = (await ctx.tenant.compatGet(NS_AGENT_DEFAULT_STORE, agentId)) as AgentDefaultStoreDoc | null;
  if (!mapping?.storeId) {
    return { deletedStoreId: null, keptStoreId: null };
  }
  const storeId = mapping.storeId;
  const refs = await ctx.tenant.compatList(NS_MEMSTORE_REF, { parent: storeId, limit: 20 });
  const otherRef = refs.docs.find((d) => (d as { agentId?: string }).agentId && (d as { agentId?: string }).agentId !== agentId) as
    | { agentId: string }
    | undefined;
  await ctx.tenant.compatDelete(NS_AGENT_DEFAULT_STORE, agentId);
  if (otherRef) {
    return { deletedStoreId: null, keptStoreId: storeId, reason: `attached by agent ${otherRef.agentId}` };
  }
  const exists = await getStoreDocOrNull(ctx, storeId);
  if (!exists) {
    return { deletedStoreId: null, keptStoreId: null };
  }
  await deleteMemoryStore(ctx, storeId);
  return { deletedStoreId: storeId, keptStoreId: null };
}

// ---- dream branch-edit-merge primitives ----

export async function readStoreTreeAt(
  cfs: CamelFsClient,
  lineage: string,
  at: string,
): Promise<Map<string, StoreFile>> {
  const out = await cfs.ls(lineage, { at, path: "", recursive: true });
  const files = new Map<string, StoreFile>();
  for (const e of out.entries) {
    if (e.type === "file") files.set(e.path, { hash: e.hash, size: e.size });
  }
  return files;
}

export async function readStoreFileAt(
  cfs: CamelFsClient,
  lineage: string,
  at: string,
  relPath: string,
): Promise<string | null> {
  try {
    return await readText(cfs, lineage, at, relPath.replace(/^\/+/, ""));
  } catch (err) {
    if (isCamelFsNotFoundError(err)) return null;
    throw err;
  }
}

export type DreamMergeResult =
  | {
      conflicted: false;
      mergeCommit: string;
      changedPaths: string[];
      /** Canonical path -> resulting memory versionId for every path written by this merge. */
      writtenVersions: Record<string, string>;
    }
  | {
      conflicted: true;
      mainHead: string;
      conflicts: string[];
    };

/**
 * Three-way merges a dream branch (`dreamHead`, branched from `baseCommit`) back into the target store's primary ref.
 * Holds `withStoreLock` only for the diff + atomic commit — never across an LLM call. If any path changed on both
 * `main` and the dream branch with differing hashes, releases the lock immediately and returns the conflicting paths
 * so the dreamer can resolve them on its branch and retry.
 */
export async function mergeDreamBranchIntoStore(
  ctx: MemoryCtx,
  storeId: string,
  opts: {
    baseCommit: string;
    dreamHead: string;
    branchRef: string;
    dreamId: string;
    actor: MemoryActor;
  },
): Promise<DreamMergeResult> {
  return withFreshStore(ctx, storeId, archivedMemMsg(storeId), async (fresh, cfs, holder) => {
    const mainTreeOut = await storeTree(cfs, fresh);
    const mainHead = mainTreeOut.commit;
    const mainFiles = mainTreeOut.files;
    const baseFiles = mainHead === opts.baseCommit ? mainFiles : await readStoreTreeAt(cfs, fresh.lineage, opts.baseCommit);
    const dreamFiles = opts.dreamHead === opts.baseCommit ? baseFiles : await readStoreTreeAt(cfs, fresh.lineage, opts.dreamHead);

    const allPaths = [...new Set([...baseFiles.keys(), ...mainFiles.keys(), ...dreamFiles.keys()])].sort();
    const conflicts: string[] = [];
    const toPut: string[] = [];
    const toDelete: string[] = [];

    for (const rel of allPaths) {
      const baseHash = baseFiles.get(rel)?.hash;
      const mainHash = mainFiles.get(rel)?.hash;
      const dreamHash = dreamFiles.get(rel)?.hash;
      if (dreamHash === baseHash) continue; // Dream did not touch this path; keep main.
      if (mainHash === dreamHash) continue; // Both sides made the identical change.
      if (mainHash === baseHash) {
        // Main did not touch this path since branch point; apply dream's edit cleanly.
        if (dreamHash !== undefined) toPut.push(rel);
        else toDelete.push(rel);
      } else {
        // Both main and dream modified this path differently since baseCommit.
        conflicts.push(rel);
      }
    }

    if (conflicts.length > 0) {
      return { conflicted: true, mainHead, conflicts };
    }

    if (toPut.length === 0 && toDelete.length === 0) {
      return { conflicted: false, mergeCommit: mainHead, changedPaths: [], writtenVersions: {} };
    }

    const touched = [...toPut, ...toDelete];
    const entries = await ctx.tenant.compatGetMany(NS_MEMPATH, touched.map((rel) => pathKey(storeId, `/${rel}`)));
    const entryByRel = new Map<string, MemoryEntry | null>();
    touched.forEach((rel, i) => entryByRel.set(rel, (entries[i] as MemoryEntry | null) ?? null));

    const changes: Change[] = [];
    for (const rel of toPut) {
      const content = await readText(cfs, fresh.lineage, opts.dreamHead, rel);
      const canonical = normalizeMemoryPath(`/${rel}`, { requireLeadingSlash: true }).canonical;
      changes.push({ op: "write", path: canonical, content, entry: entryByRel.get(rel) ?? null });
    }
    for (const rel of toDelete) {
      const entry = entryByRel.get(rel);
      if (entry) changes.push({ op: "delete", entry });
    }

    if (changes.length === 0) {
      return { conflicted: false, mergeCommit: mainHead, changedPaths: [], writtenVersions: {} };
    }

    const applied = await applyChanges(
      ctx,
      cfs,
      fresh,
      holder,
      changes,
      opts.actor,
      `dream ${opts.dreamId}: merge ${opts.branchRef}`,
    );
    const writtenVersions: Record<string, string> = {};
    for (const entry of applied.entries) {
      writtenVersions[entry.memory.path] = entry.memory.memory_version_id;
    }
    return {
      conflicted: false,
      mergeCommit: applied.commit || mainHead,
      changedPaths: touched.map((rel) => `/${rel}`),
      writtenVersions,
    };
  });
}

// ---- shared REST / MCP projections & route helpers ----

export function memoryActorOf(auth: Pick<AuthContext, "keyId" | "kind">): MemoryActor {
  return { type: "api_actor", api_key_id: auth.keyId ?? auth.kind };
}

export async function resolveStoreParam(ctx: MemoryCtx, rawId: string): Promise<string> {
  if (!rawId.startsWith(AGENT_DEFAULT_STORE_PREFIX)) return rawId;
  const agentRef = rawId.slice(AGENT_DEFAULT_STORE_PREFIX.length).trim();
  if (!agentRef) throw new ApiError(404, "memory_store_not_found", `Memory store '${rawId}' not found`);
  const agent = await ctx.tenant.resolveAgent(agentRef);
  if (!agent) throw new ApiError(404, "memory_store_not_found", `Memory store '${rawId}' not found`);
  const storeId = await getAgentDefaultMemoryStoreId(ctx, agent.id);
  if (!storeId) throw new ApiError(404, "memory_store_not_found", `Default memory store for agent '${agentRef}' has not been created yet`);
  return storeId;
}

export function normalizeMemoryPrefixFilter(rawPrefix: string | undefined): string | undefined {
  if (!rawPrefix) return undefined;
  const p = rawPrefix.startsWith("/") ? rawPrefix : `/${rawPrefix}`;
  return p.endsWith("/") ? p : `${p}/`;
}

export function formatMemoryStore(s: CoreMemoryStore): Json {
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    metadata: s.metadata,
    count: s.count,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    archivedAt: s.archivedAt,
  };
}

export function formatMemory(m: CoreMemory): Json {
  return {
    id: m.id,
    storeId: m.storeId,
    path: m.path,
    versionId: m.versionId,
    revision: m.revision,
    contentSha256: m.contentSha256,
    contentSizeBytes: m.contentSizeBytes,
    content: m.content,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}

export function formatMemoryVersion(v: CoreMemoryVersion): Json {
  return {
    id: v.id,
    memoryId: v.memoryId,
    storeId: v.storeId,
    operation: v.operation,
    path: v.path,
    contentSha256: v.contentSha256,
    contentSizeBytes: v.contentSizeBytes,
    content: v.content,
    createdAt: v.createdAt,
    createdBy: v.createdBy,
    redactedAt: v.redactedAt,
  };
}

export async function listMemoriesPage(
  ctx: MemoryCtx,
  storeId: string,
  q: { limit?: number; after?: string; prefix?: string; depth?: string; includeContent: boolean },
): Promise<{ memories: Json[]; prefixes: string[]; nextCursor: string | null }> {
  const out = await listMemoriesByPath(ctx, storeId, {
    limit: q.limit,
    page: q.after,
    pathPrefix: normalizeMemoryPrefixFilter(q.prefix),
    depth: q.depth,
    includeContent: q.includeContent,
  });
  const memories: Json[] = [];
  const prefixes: string[] = [];
  for (const item of out.items) {
    if ((item as CoreMemoryPrefix).prefix) prefixes.push(item.path);
    else memories.push(formatMemory(item as CoreMemory));
  }
  return { memories, prefixes, nextCursor: out.nextPage };
}
