/**
 * Managed Agents memory stores on camelRun (`/v1/memory_stores*` and `memory_store` session resources).
 *
 * A memory store is a camelFS repo of the tenant (`/v2/repos`, named `memory-store-<id>`): each memory is one file, at
 * its path without the leading `/`. The facade keeps the Managed Agents objects beside it in the tenant's compat
 * documents: the store (`cma.memstore`), each memory by path (`cma.mempath`, its metadata and the commit of its
 * current content), a pointer from each memory id to its path (`cma.memory`) and one document per memory version
 * (`cma.memver`, its metadata and the commit that holds its content). Every write to a store takes a lease on the
 * store repo's branch first, so writers (the API and sessions) are serialized and a path is never claimed twice.
 *
 * Attached to a session, a store is copied into the session agent's workspace at `mnt/memory/<slug>/`, and the
 * session's sandbox links `/mnt/memory` to the workspace's `mnt/memory/` (`workspace.memoryDir`), so the store is at
 * Managed Agents' `mount_path`, `/mnt/memory/<slug>/`, in `bash` and the file tools alike (and at
 * `/workspace/mnt/memory/<slug>/`). A `read_only` store's directory is a read-only workspace path (enforced by the
 * sandbox, through the link too). `reconcileMemoryMounts`
 * keeps the two in step: when a run of the session settles (turn end, AgentDO alarm job `camelrun_memory_sync`) the
 * agent's changes under the mount are written to the store as memory versions by the session, then the store's
 * current files are written back into the mount; before a new turn starts the mount is refreshed the same way when
 * the store changed. Details and the choices made where Managed Agents documents none:
 * v2/docs/compat/anthropic-managed-agents.md#memory-stores.
 */
import { Buffer } from "node:buffer";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { CamelFsClient } from "../../camelfs.ts";
import { normalizeRelPath } from "../../camelfs/objects.ts";
import { sha256Hex } from "../../crypto.ts";
import { deniesWrite, normalizeWorkspaceAccess, type WorkspaceAccess } from "../../lib/workspace-access.ts";
import { getTenantStub } from "../../tenant-do.ts";
import type { Env } from "../../types.ts";
import { isObject, type Json } from "../schema.ts";
import { CompatError, compatFailureCause, compatIO, compatSync, invalid, notFound, notSupported, runCompat, type CompatFailure } from "./errors.ts";

export { sha256Hex };

type Tenant = ReturnType<typeof getTenantStub>;

export const NS_MEMSTORE = "cma.memstore";
/** `mem_…` → `{ storeId, path }`. */
export const NS_MEMORY = "cma.memory";
/** `<store id>:<path>` → the memory's metadata (`MemoryEntry`). */
export const NS_MEMPATH = "cma.mempath";
export const NS_MEMVER = "cma.memver";

/** The beta header Managed Agents takes on memory store calls; with `managed-agents-2026-04-01` as well it is a 400. */
export const MEMORY_BETA = "agent-memory-2026-07-22";
export const MANAGED_AGENTS_BETA = "managed-agents-2026-04-01";
export const MAX_MEMORY_BYTES = 102_400;
export const MAX_MEMORIES_PER_STORE = 10_000;
export const MAX_STORES_PER_SESSION = 8;
/** Where a store's directory is in the session agent's workspace (repo-relative), below `/workspace`. */
export const MOUNT_DIR = "mnt/memory";
const MAX_PATH_BYTES = 1024;
const MAX_PATH_SEGMENTS = 20;
const LOCK_TTL_MS = 60_000;
const LOCK_WAIT_MS = 20_000;
/** camelFS writes of a copy into a session are split at about this many bytes. */
const COPY_CHUNK_BYTES = 4 * 1024 * 1024;
const READ_CONCURRENCY = 16;

export interface MemCtx {
  env: Env;
  tenantId: string;
  tenant: Tenant;
}

export type Actor = { type: "api_actor"; api_key_id: string } | { type: "session_actor"; session_id: string };

const actorName = (actor: Actor) => actor.type === "api_actor" ? `api:${actor.api_key_id}` : `session:${actor.session_id}`;

interface StoreDoc extends Json {
  store: Json;
  repoId: string;
  lineage: string;
  ref: string;
  /** How many memories the store holds. */
  count: number;
}

interface MemoryEntry extends Json {
  /** The memory without `content`. */
  memory: Json;
  /** The store repo commit that holds its current content. */
  commit: string;
}

interface VersionDoc extends Json {
  /** The version without `content`. */
  version: Json;
  /** The store repo commit that holds its content (null for a `deleted` version). */
  commit: string | null;
}

// ---- ids, hashing, validation ----

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZabcdefghijkmnopqrstuvwxyz";
let idCounter = 0;

/** `<prefix>_01…`: time-ordered (so versions written in the same millisecond list in order), then random. */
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

const utf8Bytes = (s: string) => new TextEncoder().encode(s).byteLength;
const CONTROL = /[\p{Cc}]/u;
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const isStoreId = Schema.is(Schema.String.check(Schema.isPattern(/^memstore_[A-Za-z0-9]{1,64}$/)));
const isMemoryId = Schema.is(Schema.String.check(Schema.isPattern(/^mem_[A-Za-z0-9]{1,64}$/)));
const isVersionId = Schema.is(Schema.String.check(Schema.isPattern(/^memver_[A-Za-z0-9]{1,64}$/)));
const isStoreName = Schema.is(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)));
const isDescription = Schema.is(Schema.String.check(Schema.isMaxLength(1024)));
const isMetadataValue = Schema.is(Schema.String.check(Schema.isMaxLength(512)));
const isContentSha = Schema.is(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)));

function operationCause(error: CompatFailure): { status?: number; code?: string } | null {
  return compatFailureCause(error) as { status?: number; code?: string } | null;
}

function storeName(raw: unknown): string {
  if (!isStoreName(raw)) throw invalid("name must be a string of 1 to 255 characters");
  if (CONTROL.test(raw)) throw invalid("name must not contain control characters");
  return raw;
}

function storeDescription(raw: unknown): string {
  if (raw == null) return "";
  if (!isDescription(raw)) throw invalid("description must be a string of at most 1,024 characters");
  return raw;
}

function storeMetadata(raw: unknown, base: Record<string, string> = {}): Record<string, string> {
  if (raw == null) return { ...base };
  if (!isObject(raw)) throw invalid("metadata: expected an object");
  const out = { ...base };
  for (const [k, v] of Object.entries(raw)) {
    if (k.length < 1 || k.length > 64) throw invalid("metadata keys must be 1 to 64 characters long");
    if (v === null) delete out[k];
    else if (isMetadataValue(v)) out[k] = v;
    else throw invalid(`metadata.${k}: values must be strings of at most 512 characters`);
  }
  if (Object.keys(out).length > 16) throw invalid("metadata: at most 16 keys");
  return out;
}

/**
 * A memory path as Managed Agents takes it (`/a/b.md`: 1-20 segments, none empty, `.` or `..`, no control or format
 * characters, NFC, at most 1,024 bytes), returned as the repo path (`a/b.md`). camelRun also refuses what a camelFS
 * path cannot hold as given (a backslash, or whitespace at either end).
 */
export function memoryPath(raw: unknown, field = "path"): string {
  if (typeof raw !== "string" || !raw.startsWith("/")) throw invalid(`${field} must be a string that starts with '/'`);
  if (utf8Bytes(raw) > MAX_PATH_BYTES) throw invalid(`${field} must be at most ${MAX_PATH_BYTES} bytes`);
  if (raw.normalize("NFC") !== raw) throw invalid(`${field} must be in Unicode Normalization Form C`);
  if (CONTROL_OR_FORMAT.test(raw)) throw invalid(`${field} must not contain control or format characters`);
  const segments = raw.slice(1).split("/");
  if (segments.length > MAX_PATH_SEGMENTS) throw invalid(`${field} must have at most ${MAX_PATH_SEGMENTS} segments`);
  if (segments.some((s) => s === "" || s === "." || s === "..")) throw invalid(`${field} segments must not be empty, '.' or '..'`);
  const rel = segments.join("/");
  let normalized = "";
  try {
    normalized = normalizeRelPath(rel, false);
  } catch {
    normalized = "";
  }
  if (normalized !== rel) {
    throw invalid(`${field}: camelRun cannot store this path as given (no backslashes, no whitespace at either end)`);
  }
  return rel;
}

function memoryContent(raw: unknown, field = "content"): string {
  if (raw == null) return "";
  if (typeof raw !== "string") throw invalid(`${field} must be a string`);
  if (utf8Bytes(raw) > MAX_MEMORY_BYTES) throw invalid(`${field} must be at most ${MAX_MEMORY_BYTES} bytes`);
  return raw;
}

const pathKey = (storeId: string, path: string) => `${storeId}:${path}`;

// ---- stores ----

const loadStoreDoc = Effect.fn("AnthropicMemory.loadStoreDoc")(function*(ctx: MemCtx, id: string) {
  if (!isStoreId(id)) return yield* Effect.fail(notFound("Memory store", id));
  const doc = (yield* compatIO(() => ctx.tenant.compatGet(NS_MEMSTORE, id))) as StoreDoc | null;
  if (!doc) return yield* Effect.fail(notFound("Memory store", id));
  return doc;
});

export const getStoreEffect = Effect.fn("AnthropicMemory.getStore")(function*(ctx: MemCtx, id: string) {
  return (yield* loadStoreDoc(ctx, id)).store;
});

export const createStoreEffect = Effect.fn("AnthropicMemory.createStore")(function*(ctx: MemCtx, body: Json) {
  const { name, description, metadata } = yield* compatSync(() => ({
    name: storeName(body.name), description: storeDescription(body.description), metadata: storeMetadata(body.metadata),
  }));
  const id = memId("memstore");
  const repo = yield* compatIO(() => ctx.tenant.createRepo({ name: `memory-store-${id}` }));
  const now = new Date().toISOString();
  const store: Json = { id, archived_at: null, created_at: now, description, metadata, name, type: "memory_store", updated_at: now };
  const doc: StoreDoc = { store, repoId: repo.repoId, lineage: repo.lineage, ref: repo.defaultRef, count: 0 };
  yield* compatIO(() => ctx.tenant.compatPut(NS_MEMSTORE, id, doc));
  return store;
}, Effect.uninterruptible);

export const updateStoreEffect = Effect.fn("AnthropicMemory.updateStore")(function*(ctx: MemCtx, id: string, body: Json) {
  const { name, description } = yield* compatSync(() => ({
    name: body.name == null ? undefined : storeName(body.name),
    description: body.description == null ? undefined : storeDescription(body.description),
  }));
  // Memory writes change this document's count while holding the same lock.
  return yield* withFreshStore(ctx, id, (_cfs, fresh) => Effect.gen(function*() {
    const next = { ...fresh.store };
    if (name !== undefined) next.name = name;
    if (description !== undefined) next.description = description;
    if (body.metadata != null) {
      next.metadata = yield* compatSync(() => storeMetadata(body.metadata, fresh.store.metadata as Record<string, string>));
    }
    const changed = next.name !== fresh.store.name || next.description !== fresh.store.description ||
      JSON.stringify(next.metadata) !== JSON.stringify(fresh.store.metadata);
    if (!changed) return fresh.store;
    next.updated_at = new Date().toISOString();
    yield* compatIO(() => ctx.tenant.compatPut(NS_MEMSTORE, id, { ...fresh, store: next }));
    return next;
  }), `Memory store '${id}' is archived and cannot be updated`);
});

export const archiveStoreEffect = Effect.fn("AnthropicMemory.archiveStore")(function*(ctx: MemCtx, id: string) {
  const doc = yield* loadStoreDoc(ctx, id);
  if (doc.store.archived_at) return doc.store;
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  return yield* withStoreLock(cfs, doc, () => Effect.gen(function*() {
    const fresh = yield* loadStoreDoc(ctx, id);
    const now = new Date().toISOString();
    const store = { ...fresh.store, archived_at: now, updated_at: now };
    yield* compatIO(() => ctx.tenant.compatPut(NS_MEMSTORE, id, { ...fresh, store }));
    return store;
  }));
});

/** The store, its repo, its memories and every version. Sessions that mount it keep their copy; it is no longer synced. */
export const deleteStoreEffect = Effect.fn("AnthropicMemory.deleteStore")(function*(ctx: MemCtx, id: string) {
  const doc = yield* loadStoreDoc(ctx, id);
  yield* Effect.catchIf(
    compatIO(() => ctx.tenant.deleteRepo(doc.repoId)),
    (error) => operationCause(error)?.status === 404,
    () => Effect.void,
  );
  for (const ns of [NS_MEMPATH, NS_MEMORY, NS_MEMVER]) yield* compatIO(() => ctx.tenant.compatDeleteByParent(ns, id));
  yield* compatIO(() => ctx.tenant.compatDelete(NS_MEMSTORE, id));
  return { id, type: "memory_store_deleted" };
}, Effect.uninterruptible);

export interface StoreListQuery {
  limit: number;
  page?: string;
  includeArchived: boolean;
  createdGte?: string;
  createdLte?: string;
}

export const listStoresEffect = Effect.fn("AnthropicMemory.listStores")(function*(ctx: MemCtx, q: StoreListQuery) {
  const inRange = yield* compatSync(() => creationFilter(q));
  const page = yield* scanMemoryDocs<StoreDoc>(ctx, NS_MEMSTORE, q, ({ store }) =>
    inRange(store) && (q.includeArchived || !store.archived_at));
  return { data: page.data.map(({ store }) => store), next_page: page.next_page };
});

const scanMemoryDocs = Effect.fn("AnthropicMemory.scanDocs")(function*<Doc extends Json>(
  ctx: MemCtx,
  namespace: string,
  query: { limit: number; page?: string; parent?: string },
  keep: (doc: Doc) => boolean,
) {
  const data: Doc[] = [];
  let after = query.page;
  const parent = query.parent === undefined ? {} : { parent: query.parent };
  for (let i = 0; i < 20 && data.length < query.limit; i++) {
    const page = yield* compatIO(() => ctx.tenant.compatList(namespace, { ...parent, limit: query.limit - data.length, after, order: "desc" }));
    data.push(...(page.docs as Doc[]).filter(keep));
    after = page.next ?? undefined;
    if (!page.next) break;
  }
  return { data, next_page: after ?? null };
});

function timeParam(raw: string, name: string): number {
  const t = Date.parse(raw);
  if (!Number.isFinite(t)) throw invalid(`${name} must be an RFC 3339 time`);
  return t;
}

function creationFilter(q: Pick<StoreListQuery, "createdGte" | "createdLte">) {
  const gte = q.createdGte ? timeParam(q.createdGte, "created_at[gte]") : null;
  const lte = q.createdLte ? timeParam(q.createdLte, "created_at[lte]") : null;
  return (item: Json) => {
    const time = Date.parse(item.created_at as string);
    return !((gte !== null && time < gte) || (lte !== null && time > lte));
  };
}

type ImportedMemory = { path: string; content: string; created_at?: unknown };

/**
 * The importer's copy of a Managed Agents store: same id, name, description, metadata, times and archived state, and
 * each memory's current content at its path (new `mem_` ids; one `created` version each, by `actor`). Version history
 * is not copied. The store document is written last, so a failed copy leaves no store.
 */
export const importStoreEffect = Effect.fn("AnthropicMemory.importStore")(function*(ctx: MemCtx, src: Json, memories: ImportedMemory[], actor: Actor) {
  const id = String(src.id ?? "");
  if (!isStoreId(id)) return yield* Effect.fail(invalid(`memory store id '${String(id).slice(0, 64)}' is not a memory store id`));
  if (memories.length > MAX_MEMORIES_PER_STORE) return yield* Effect.fail(invalid(`memory store ${id} has more than ${MAX_MEMORIES_PER_STORE} memories`));
  const name = yield* compatSync(() => storeName(typeof src.name === "string" && src.name ? src.name : id));
  const description = typeof src.description === "string" ? src.description.slice(0, 1024) : "";
  let metadata: Record<string, string> = {};
  try {
    metadata = storeMetadata(src.metadata);
  } catch {
    metadata = {};
  }
  const now = new Date().toISOString();
  const time = (v: unknown) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? v : now);
  const repo = yield* compatIO(() => ctx.tenant.createRepo({ name: `memory-store-${id}` }));
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  const rels = yield* compatSync(() => memories.map((m) => memoryPath(m.path)));
  const commits: string[] = new Array(memories.length);
  let start = 0;
  let head = repo.commit;
  while (start < memories.length) {
    let end = start;
    let bytes = 0;
    while (end < memories.length && (end === start || bytes + memories[end]!.content.length <= COPY_CHUNK_BYTES)) bytes += memories[end++]!.content.length;
    const out = yield* compatIO(() => cfs.write(repo.lineage, {
      ref: repo.defaultRef,
      ...(head ? { expectedCommit: head } : {}),
      author: actorName(actor),
      message: `import memories from Managed Agents store ${id}`,
      puts: memories.slice(start, end).map((m, i) => ({ path: rels[start + i]!, content: m.content })),
    }));
    head = out.commit;
    for (let i = start; i < end; i++) commits[i] = out.commit;
    start = end;
  }
  if (head) {
    const commit = head;
    yield* compatIO(() => ctx.tenant.updateRepoCommit(repo.repoId, commit)).pipe(Effect.ignore);
  }
  const ops: DocOp[] = [];
  for (const [i, m] of memories.entries()) {
    const memoryId = memId("mem");
    const versionId = memId("memver");
    const { ops: writeOps } = yield* memoryWriteOps({
      storeId: id, memoryId, versionId, path: `/${rels[i]!}`, content: m.content,
      actor, createdAt: time(m.created_at), now, commit: commits[i]!,
    });
    ops.push(...writeOps);
  }
  for (let i = 0; i < ops.length; i += 300) yield* compatIO(() => ctx.tenant.compatBatch(ops.slice(i, i + 300)));
  const store: Json = {
    id,
    archived_at: typeof src.archived_at === "string" ? src.archived_at : null,
    created_at: time(src.created_at),
    description,
    metadata,
    name,
    type: "memory_store",
    updated_at: time(src.updated_at),
  };
  yield* compatIO(() => ctx.tenant.compatPut(NS_MEMSTORE, id, { store, repoId: repo.repoId, lineage: repo.lineage, ref: repo.defaultRef, count: memories.length } satisfies StoreDoc));
}, Effect.uninterruptible);

// ---- the store lock and writes ----

const acquireStoreLock = Effect.fn("AnthropicMemory.acquireStoreLock")(function*(cfs: CamelFsClient, doc: StoreDoc) {
  const holder = `memlock_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const deadline = (yield* Clock.currentTimeMillis) + LOCK_WAIT_MS;
  for (let wait = 25; ; wait = Math.min(wait * 2, 500)) {
    const acquired = yield* Effect.result(compatIO(() => cfs.leaseRef(doc.lineage, { ref: doc.ref, holder, ttlMs: LOCK_TTL_MS })));
    if (acquired._tag === "Success") return holder;
    if (operationCause(acquired.failure)?.status !== 409) return yield* Effect.fail(acquired.failure);
    if ((yield* Clock.currentTimeMillis) > deadline) {
      return yield* Effect.fail(new CompatError(409, "conflict_error", "The memory store is busy with another write; retry the request"));
    }
    yield* Effect.sleep(wait);
  }
});

/**
 * Runs `fn` holding the lease on the store repo's branch: one writer at a time (the API, or a session's sync). A
 * holder that dies frees it after `LOCK_TTL_MS`. Waits up to `LOCK_WAIT_MS`, then answers 409 `conflict_error`.
 */
function withStoreLock<T>(cfs: CamelFsClient, doc: StoreDoc, fn: (holder: string) => Effect.Effect<T, CompatFailure>): Effect.Effect<T, CompatFailure> {
  return Effect.acquireUseRelease(
    acquireStoreLock(cfs, doc),
    (holder) => Effect.uninterruptible(fn(holder)),
    (holder) => compatIO(() => cfs.leaseRef(doc.lineage, { ref: doc.ref, holder, release: true })).pipe(Effect.ignore),
  );
}

function withFreshStore<A>(
  ctx: MemCtx,
  id: string,
  use: (cfs: CamelFsClient, fresh: StoreDoc, holder: string) => Effect.Effect<A, CompatFailure>,
  archivedError?: string,
): Effect.Effect<A, CompatFailure> {
  return Effect.gen(function*() {
    const doc = yield* loadStoreDoc(ctx, id);
    if (archivedError && doc.store.archived_at) return yield* Effect.fail(invalid(archivedError));
    const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
    return yield* withStoreLock(cfs, doc, (holder) => Effect.gen(function*() {
      const fresh = yield* loadStoreDoc(ctx, id);
      if (archivedError && fresh.store.archived_at) return yield* Effect.fail(invalid(archivedError));
      return yield* use(cfs, fresh, holder);
    }));
  });
}

interface StoreFile {
  hash: string;
  size: number;
}

const storeTree = Effect.fn("AnthropicMemory.storeTree")(function*(cfs: CamelFsClient, doc: StoreDoc, dir = "") {
  const out = yield* compatIO(() => cfs.ls(doc.lineage, { at: doc.ref, path: dir, recursive: true }));
  const files = new Map<string, StoreFile>();
  for (const e of out.entries) {
    if (e.type === "file" && (!dir || e.path.startsWith(`${dir}/`))) files.set(e.path, { hash: e.hash, size: e.size });
  }
  return { commit: out.commit, files };
});

const readText = Effect.fn("AnthropicMemory.readText")(function*(cfs: CamelFsClient, lineage: string, at: string, path: string) {
  const r = yield* compatIO(() => cfs.read(lineage, { at, path }));
  if (r.content !== null) return r.content;
  return Buffer.from(r.base64 ?? "", "base64").toString("utf8");
});

/** The memory path (or one of its ancestors or descendants) that another memory holds, if any. */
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

const failPathConflict = Effect.fn("AnthropicMemory.failPathConflict")(function*(ctx: MemCtx, storeId: string, rel: string) {
  const entry = (yield* compatIO(() => ctx.tenant.compatGet(NS_MEMPATH, pathKey(storeId, `/${rel}`)))) as MemoryEntry | null;
  return yield* Effect.fail(new CompatError(409, "memory_path_conflict_error", `Path '/${rel}' conflicts with an existing memory`, {
    conflicting_memory_id: (entry?.memory.id as string | undefined) ?? "",
    conflicting_path: `/${rel}`,
  }));
});

type DocOp = { namespace: string; id: string; doc?: Json | null; parent?: string | null };

/** A change to one memory, applied to the store repo in one commit and to the documents in one transaction. */
type Change =
  | { op: "write"; path: string; content: string; entry: MemoryEntry | null; renameFrom?: string }
  | { op: "delete"; entry: MemoryEntry };

/**
 * Applies `changes` holding the store lock: one camelFS commit, then the documents (memories, path index, versions,
 * the store's count) in one TenantDO transaction. Returns the memories as written.
 */
const applyChanges = Effect.fn("AnthropicMemory.applyChanges")(function*(
  ctx: MemCtx,
  cfs: CamelFsClient,
  doc: StoreDoc,
  holder: string,
  changes: Change[],
  actor: Actor,
  message: string,
) {
  const storeId = doc.store.id as string;
  if (changes.length === 0) return [];
  const puts: Array<{ path: string; content: string }> = [];
  const deletes: string[] = [];
  for (const c of changes) {
    if (c.op === "write") {
      puts.push({ path: c.path.slice(1), content: c.content });
      if (c.renameFrom && c.renameFrom !== c.path) deletes.push(c.renameFrom.slice(1));
    } else deletes.push((c.entry.memory.path as string).slice(1));
  }
  const out = yield* compatIO(() => cfs.write(doc.lineage, {
    ref: doc.ref,
    holder,
    author: actorName(actor),
    message,
    ...(puts.length > 0 ? { puts } : {}),
    ...(deletes.length > 0 ? { deletes } : {}),
  }));
  yield* compatIO(() => ctx.tenant.updateRepoCommit(doc.repoId, out.commit)).pipe(Effect.ignore);
  const now = new Date().toISOString();
  const ops: DocOp[] = [];
  const memories: Json[] = [];
  let count = doc.count;
  for (const c of changes) {
    const versionId = memId("memver");
    if (c.op === "delete") {
      const m = c.entry.memory;
      ops.push({ namespace: NS_MEMPATH, id: pathKey(storeId, m.path as string), doc: null });
      ops.push({ namespace: NS_MEMORY, id: m.id as string, doc: null });
      ops.push(versionOp(storeId, versionId, m.id as string, "deleted", m.path as string, null, null, actor, now, null));
      count--;
      continue;
    }
    const { memory, ops: writeOps } = yield* memoryWriteOps({
      storeId, versionId, path: c.path, content: c.content, actor, now, commit: out.commit,
      memoryId: c.entry?.memory.id as string | undefined,
      createdAt: c.entry?.memory.created_at as string | undefined,
      modified: Boolean(c.entry),
    });
    if (c.entry && c.entry.memory.path !== c.path) ops.push({ namespace: NS_MEMPATH, id: pathKey(storeId, c.entry.memory.path as string), doc: null });
    ops.push(...writeOps);
    if (!c.entry) count++;
    memories.push(memory);
  }
  doc.count = Math.max(0, count);
  const storeDoc = yield* compatIO(() => ctx.tenant.compatGet(NS_MEMSTORE, storeId));
  ops.push({ namespace: NS_MEMSTORE, id: storeId, doc: { ...(storeDoc ?? doc), count: doc.count } });
  yield* compatIO(() => ctx.tenant.compatBatch(ops)).pipe(Effect.onError(() => Effect.gen(function*() {
    // The documents were refused (the account's document limit): put the branch back, so the repo and the index agree.
    const history = yield* compatIO(() => cfs.history(doc.lineage, { ref: doc.ref, limit: 1 })).pipe(Effect.catch(() => Effect.succeed(null)));
    const parent = history?.commits[0]?.parents[0];
    if (parent) yield* compatIO(() => cfs.updateRef(doc.lineage, { ref: doc.ref, commit: parent, expectedCommit: out.commit, holder })).pipe(Effect.ignore);
  })));
  return memories;
});

const memoryWriteOps = Effect.fn("AnthropicMemory.memoryWriteOps")(function*(input: {
  storeId: string;
  memoryId?: string;
  versionId: string;
  path: string;
  content: string;
  actor: Actor;
  createdAt?: string;
  now: string;
  commit: string;
  modified?: boolean;
}) {
  const { storeId, versionId, path, content, actor, now, commit } = input;
  const sha = yield* compatIO(() => sha256Hex(content));
  const size = utf8Bytes(content);
  const id = input.memoryId ?? memId("mem");
  const memory: Json = {
    id, content_sha256: sha, content_size_bytes: size, created_at: input.createdAt ?? now,
    memory_store_id: storeId, memory_version_id: versionId, path, type: "memory", updated_at: now,
  };
  const ops: DocOp[] = [
    { namespace: NS_MEMPATH, id: pathKey(storeId, path), doc: { memory, commit }, parent: storeId },
    { namespace: NS_MEMORY, id, doc: { storeId, path }, parent: storeId },
    versionOp(storeId, versionId, id, input.modified ? "modified" : "created", path, sha, size, actor, now, commit),
  ];
  return { memory, ops };
});

function versionOp(
  storeId: string,
  id: string,
  memoryId: string,
  operation: "created" | "modified" | "deleted",
  path: string,
  sha: string | null,
  size: number | null,
  actor: Actor,
  now: string,
  commit: string | null,
): DocOp {
  const version: Json = {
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
    redacted_by: null,
    type: "memory_version",
  };
  return { namespace: NS_MEMVER, id, doc: { version, commit } satisfies VersionDoc, parent: storeId };
}

// ---- memories ----

export type View = "basic" | "full";

export function viewParam(raw: string | undefined, def: View): View {
  if (raw === undefined || raw === "") return def;
  if (raw !== "basic" && raw !== "full") throw invalid("view must be 'basic' or 'full'");
  return raw;
}

function viewLimit(view: View, raw: number | undefined): number {
  const max = view === "full" ? 20 : 100;
  const limit = raw ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > max) throw invalid(`limit must be 1..${max}${view === "full" ? " with view=full" : ""}`);
  return limit;
}

const withContent = Effect.fn("AnthropicMemory.withContent")(function*(cfs: CamelFsClient, doc: StoreDoc, memory: Json, commit: string, view: View) {
  if (view !== "full") return { ...memory, content: null };
  return { ...memory, content: yield* readText(cfs, doc.lineage, commit, (memory.path as string).slice(1)) };
});

const loadEntry = Effect.fn("AnthropicMemory.loadEntry")(function*(ctx: MemCtx, storeId: string, memoryId: string) {
  const ptr = isMemoryId(memoryId) ? (yield* compatIO(() => ctx.tenant.compatGet(NS_MEMORY, memoryId))) as { storeId: string; path: string } | null : null;
  if (!ptr || ptr.storeId !== storeId) return yield* Effect.fail(notFound("Memory", memoryId));
  const entry = (yield* compatIO(() => ctx.tenant.compatGet(NS_MEMPATH, pathKey(storeId, ptr.path)))) as MemoryEntry | null;
  if (!entry || entry.memory.id !== memoryId) return yield* Effect.fail(notFound("Memory", memoryId));
  return entry;
});

export const createMemoryEffect = Effect.fn("AnthropicMemory.createMemory")(function*(ctx: MemCtx, storeId: string, body: Json, view: View, actor: Actor) {
  const { rel, content } = yield* compatSync(() => ({ rel: memoryPath(body.path), content: memoryContent(body.content) }));
  const written = yield* withFreshStore(ctx, storeId, (cfs, fresh, holder) => Effect.gen(function*() {
    if (fresh.count >= MAX_MEMORIES_PER_STORE) return yield* Effect.fail(invalid(`Memory store '${storeId}' holds ${MAX_MEMORIES_PER_STORE} memories, the most a store can hold`));
    const tree = yield* storeTree(cfs, fresh);
    const conflict = conflictingPath(tree.files, rel);
    if (conflict !== null) return yield* failPathConflict(ctx, storeId, conflict);
    return yield* applyChanges(ctx, cfs, fresh, holder, [{ op: "write", path: `/${rel}`, content, entry: null }], actor, `create /${rel}`);
  }), `Memory store '${storeId}' is archived: its memories cannot be created or updated`);
  const memory = written[0]!;
  return { ...memory, content: view === "full" ? content : null };
});

export const getMemoryEffect = Effect.fn("AnthropicMemory.getMemory")(function*(ctx: MemCtx, storeId: string, memoryId: string, view: View) {
  const doc = yield* loadStoreDoc(ctx, storeId);
  const entry = yield* loadEntry(ctx, storeId, memoryId);
  return yield* withContent(new CamelFsClient(ctx.env, ctx.tenantId), doc, entry.memory, entry.commit, view);
});

export const updateMemoryEffect = Effect.fn("AnthropicMemory.updateMemory")(function*(ctx: MemCtx, storeId: string, memoryId: string, body: Json, view: View, actor: Actor) {
  const { newRel, newContent } = yield* compatSync(() => ({
    newRel: body.path == null ? null : memoryPath(body.path),
    newContent: body.content == null ? null : memoryContent(body.content),
  }));
  let wantSha: string | null = null;
  if (body.precondition != null) {
    const p = body.precondition;
    if (!isObject(p) || p.type !== "content_sha256") return yield* Effect.fail(invalid("precondition.type must be 'content_sha256'"));
    if (!isContentSha(p.content_sha256)) {
      return yield* Effect.fail(invalid("precondition.content_sha256 must be 64 lowercase hexadecimal characters"));
    }
    wantSha = p.content_sha256;
  }
  return yield* withFreshStore(ctx, storeId, (cfs, fresh, holder) => Effect.gen(function*() {
    const entry = yield* loadEntry(ctx, storeId, memoryId);
    const m = entry.memory;
    const path = newRel !== null ? `/${newRel}` : (m.path as string);
    const content = newContent ?? (yield* readText(cfs, fresh.lineage, entry.commit, (m.path as string).slice(1)));
    const sha = newContent === null ? (m.content_sha256 as string) : yield* compatIO(() => sha256Hex(newContent));
    const unchanged = path === m.path && sha === m.content_sha256;
    // A failed precondition is refused unless the memory already is exactly what was asked for.
    if (wantSha !== null && wantSha !== m.content_sha256 && !unchanged) {
      return yield* Effect.fail(new CompatError(409, "memory_precondition_failed_error", `Memory '${memoryId}' does not have content_sha256 ${wantSha}`));
    }
    if (unchanged) return yield* withContent(cfs, fresh, m, entry.commit, view);
    if (path !== m.path) {
      const tree = yield* storeTree(cfs, fresh);
      const conflict = conflictingPath(tree.files, path.slice(1), (m.path as string).slice(1));
      if (conflict !== null) return yield* failPathConflict(ctx, storeId, conflict);
    }
    const out = yield* applyChanges(ctx, cfs, fresh, holder, [{ op: "write", path, content, entry, renameFrom: m.path as string }], actor, `update ${path}`);
    const memory = out[0]!;
    return { ...memory, content: view === "full" ? content : null };
  }), `Memory store '${storeId}' is archived: its memories cannot be created or updated`);
});

export const deleteMemoryEffect = Effect.fn("AnthropicMemory.deleteMemory")(function*(ctx: MemCtx, storeId: string, memoryId: string, expectedSha: string | undefined, actor: Actor) {
  if (expectedSha !== undefined && !isContentSha(expectedSha)) return yield* Effect.fail(invalid("expected_content_sha256 must be 64 lowercase hexadecimal characters"));
  yield* withFreshStore(ctx, storeId, (cfs, fresh, holder) => Effect.gen(function*() {
    const entry = yield* loadEntry(ctx, storeId, memoryId);
    if (expectedSha !== undefined && entry.memory.content_sha256 !== expectedSha) {
      return yield* Effect.fail(new CompatError(409, "memory_precondition_failed_error", `Memory '${memoryId}' does not have content_sha256 ${expectedSha}`));
    }
    yield* applyChanges(ctx, cfs, fresh, holder, [{ op: "delete", entry }], actor, `delete ${String(entry.memory.path)}`);
  }));
  return { id: memoryId, type: "memory_deleted" };
});

export interface MemoryListQuery {
  limit?: number;
  page?: string;
  pathPrefix?: string;
  depth?: string;
  view: View;
}

/**
 * Memories in path order (camelRun's "stable, server-defined order"), as `memory` items, with `depth=1` the direct
 * children and one `memory_prefix` per subdirectory. `page` is the last path of the previous page.
 */
export const listMemoriesEffect = Effect.fn("AnthropicMemory.listMemories")(function*(ctx: MemCtx, storeId: string, q: MemoryListQuery) {
  const limit = yield* compatSync(() => viewLimit(q.view, q.limit));
  let dir = "";
  if (q.pathPrefix !== undefined && q.pathPrefix !== "") {
    const prefix = q.pathPrefix;
    if (!prefix.startsWith("/") || !prefix.endsWith("/")) return yield* Effect.fail(invalid("path_prefix must start and end with '/'"));
    if (prefix !== "/") dir = yield* compatSync(() => memoryPath(prefix.slice(0, -1), "path_prefix"));
  }
  if (q.depth !== undefined && q.depth !== "0" && q.depth !== "1") return yield* Effect.fail(invalid("depth must be 0 or 1"));
  const shallow = q.depth === "1";
  let after = "";
  if (q.page) {
    const cursor = q.page;
    after = yield* Effect.try({ try: () => Buffer.from(cursor, "base64url").toString("utf8"), catch: () => invalid("Invalid page cursor") });
  }
  const doc = yield* loadStoreDoc(ctx, storeId);
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  const tree = yield* storeTree(cfs, doc, dir);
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
    } else items.push({ key: `/${rel}`, prefix: false });
  }
  const remaining = items.filter((i) => i.key > after);
  const page = remaining.slice(0, limit);
  const entries = yield* compatIO(() => ctx.tenant.compatGetMany(NS_MEMPATH, page.filter((i) => !i.prefix).map((i) => pathKey(storeId, i.key))));
  const byPath = new Map<string, MemoryEntry>();
  for (const e of entries) if (e) byPath.set((e as MemoryEntry).memory.path as string, e as MemoryEntry);
  const data = yield* Effect.forEach(page, (i) => Effect.gen(function*() {
    if (i.prefix) return { path: i.key, type: "memory_prefix" } as Json;
    const e = byPath.get(i.key);
    if (!e) return yield* Effect.fail(new CompatError(503, "api_error", `Memory at '${i.key}' is being written; retry`));
    return yield* withContent(cfs, doc, e.memory, e.commit, q.view);
  }), { concurrency: "unbounded" });
  const last = page[page.length - 1];
  return { data, next_page: remaining.length > limit && last ? Buffer.from(last.key, "utf8").toString("base64url") : null };
});

// ---- versions ----

export interface VersionListQuery {
  limit?: number;
  page?: string;
  view: View;
  memoryId?: string;
  operation?: string;
  sessionId?: string;
  apiKeyId?: string;
  serviceAccountId?: string;
  createdGte?: string;
  createdLte?: string;
}

const versionWithContent = Effect.fn("AnthropicMemory.versionWithContent")(function*(cfs: CamelFsClient, doc: StoreDoc, v: VersionDoc, view: View) {
  const out = { ...v.version };
  if (view !== "full" || !v.commit || out.operation === "deleted" || out.redacted_at) return { ...out, content: null };
  return { ...out, content: yield* readText(cfs, doc.lineage, v.commit, (out.path as string).slice(1)) };
});

export const listVersionsEffect = Effect.fn("AnthropicMemory.listVersions")(function*(ctx: MemCtx, storeId: string, q: VersionListQuery) {
  const limit = yield* compatSync(() => viewLimit(q.view, q.limit));
  if (q.operation !== undefined && !["created", "modified", "deleted"].includes(q.operation)) {
    return yield* Effect.fail(invalid("operation must be 'created', 'modified' or 'deleted'"));
  }
  const inRange = yield* compatSync(() => creationFilter(q));
  const doc = yield* loadStoreDoc(ctx, storeId);
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  const keep = ({ version: v }: VersionDoc): boolean => {
    const by = (v.created_by ?? {}) as Json;
    if (!inRange(v)) return false;
    if (q.memoryId !== undefined && v.memory_id !== q.memoryId) return false;
    if (q.operation !== undefined && v.operation !== q.operation) return false;
    if (q.sessionId !== undefined && by.session_id !== q.sessionId) return false;
    if (q.apiKeyId !== undefined && by.api_key_id !== q.apiKeyId) return false;
    // camelRun has no service accounts: no version is written by one.
    if (q.serviceAccountId !== undefined) return false;
    return true;
  };
  const page = yield* scanMemoryDocs(ctx, NS_MEMVER, { limit, page: q.page, parent: storeId }, keep);
  const data = yield* Effect.forEach(page.data, (v) => versionWithContent(cfs, doc, v, q.view), { concurrency: "unbounded" });
  return { data, next_page: page.next_page };
});

export const getVersionEffect = Effect.fn("AnthropicMemory.getVersion")(function*(ctx: MemCtx, storeId: string, versionId: string, view: View) {
  const doc = yield* loadStoreDoc(ctx, storeId);
  const v = isVersionId(versionId) ? (yield* compatIO(() => ctx.tenant.compatGet(NS_MEMVER, versionId))) as VersionDoc | null : null;
  if (!v || v.version.memory_store_id !== storeId) return yield* Effect.fail(notFound("Memory version", versionId));
  return yield* versionWithContent(new CamelFsClient(ctx.env, ctx.tenantId), doc, v, view);
});

/** Redaction would have to scrub content from camelFS history, which camelRun cannot rewrite: refused, never faked. */
export const redactVersionEffect = Effect.fn("AnthropicMemory.redactVersion")(function*(ctx: MemCtx, storeId: string, versionId: string) {
  yield* getVersionEffect(ctx, storeId, versionId, "basic");
  return yield* Effect.fail(notSupported(
    "redacting a memory version: a memory store's content history is kept as camelFS commits, which camelRun cannot " +
      "rewrite, so the content cannot be scrubbed from one version. Delete the memory store to remove its memories and history",
  ));
});

// ---- sessions: attach, mount and sync ----

export interface MemoryAttachInput {
  storeId: string;
  access: "read_write" | "read_only";
  instructions: string | null;
}

export function parseMemoryResource(r: Json): MemoryAttachInput {
  if (typeof r.memory_store_id !== "string" || r.memory_store_id.length < 1) throw invalid("memory_store_id is required");
  const access = r.access === undefined || r.access === null ? "read_write" : r.access;
  if (access !== "read_write" && access !== "read_only") throw invalid("access must be 'read_write' or 'read_only'");
  let instructions: string | null = null;
  if (r.instructions !== undefined && r.instructions !== null) {
    if (typeof r.instructions !== "string" || r.instructions.length > 4096) throw invalid("instructions must be a string of at most 4,096 characters");
    instructions = r.instructions;
  }
  return { storeId: r.memory_store_id, access, instructions };
}

/** Managed Agents' slug: lowercased, each run of characters other than ASCII letters and digits one hyphen. */
export function storeSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export interface PreparedMount {
  storeId: string;
  /** Repo-relative directory in the session's workspace: `mnt/memory/<slug>`. */
  prefix: string;
  readOnly: boolean;
  /** The session's `memory_store` resource. */
  resource: Json;
}

/** Checks the stores a new session attaches and gives each its directory. Nothing is written. */
export const prepareMemoryMountsEffect = Effect.fn("AnthropicMemory.prepareMemoryMounts")(function*(ctx: MemCtx, inputs: MemoryAttachInput[]) {
  if (inputs.length === 0) return [];
  if (inputs.length > MAX_STORES_PER_SESSION) return yield* Effect.fail(invalid(`At most ${MAX_STORES_PER_SESSION} memory stores per session`));
  const ids = inputs.map((i) => i.storeId);
  if (new Set(ids).size !== ids.length) return yield* Effect.fail(invalid("A memory store can be attached to a session once"));
  const docs = yield* compatIO(() => ctx.tenant.compatGetMany(NS_MEMSTORE, ids.map((id) => (isStoreId(id) ? id : ""))));
  const used = new Set<string>();
  const mounts: PreparedMount[] = [];
  for (const [i, input] of inputs.entries()) {
    const doc = docs[i] as StoreDoc | null;
    if (!doc) return yield* Effect.fail(notFound("Memory store", input.storeId));
    if (doc.store.archived_at) return yield* Effect.fail(invalid(`Memory store '${input.storeId}' is archived and cannot be attached to new sessions`));
    // Two stores whose names give the same slug: the later ones get -2, -3 (camelRun's choice; read mount_path).
    const base = storeSlug(doc.store.name as string) || "memory";
    let slug = base;
    for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
    used.add(slug);
    mounts.push({
      storeId: input.storeId,
      prefix: `${MOUNT_DIR}/${slug}`,
      readOnly: input.access === "read_only",
      resource: {
        type: "memory_store",
        memory_store_id: input.storeId,
        access: input.access,
        description: (doc.store.description as string) ?? "",
        instructions: input.instructions,
        mount_path: `/${MOUNT_DIR}/${slug}`,
        name: doc.store.name,
      },
    });
  }
  return mounts;
});

/**
 * The session's workspace policy with each `read_only` store's directory read-only, and `memoryDir` (the sandbox's
 * `/mnt/memory` link) when the backend can link the session directories (`base.sessionDir`, see `sessionWorkspace`).
 * A `read_write` store in a workspace (or path) the environment makes read-only is refused: the agent could not write
 * to it. A session without stores keeps `base` unchanged.
 */
export function memoryWorkspace(base: WorkspaceAccess | undefined, mounts: PreparedMount[]): WorkspaceAccess | undefined {
  if (mounts.length === 0) return base;
  for (const m of mounts) {
    if (!m.readOnly && deniesWrite(base, m.prefix)) {
      throw invalid(
        `Memory store '${m.storeId}' is attached read_write, but the environment makes /workspace/${m.prefix} read-only ` +
          "(metadata camelrun.workspace or camelrun.read_only_paths); attach it with access 'read_only'",
      );
    }
  }
  // The session directory (`sessionWorkspace`) stays: the stores add to the policy, never replace it.
  const links = { ...(base?.sessionDir ? { sessionDir: true, memoryDir: true } : {}) };
  if (base?.readOnly) return { ...base, ...links };
  const readOnlyPaths = [...(base?.readOnlyPaths ?? []), ...mounts.filter((m) => m.readOnly).map((m) => m.prefix)];
  try {
    const access = normalizeWorkspaceAccess({ ...(readOnlyPaths.length ? { readOnlyPaths } : {}), ...links });
    return Object.keys(access).length ? access : base;
  } catch (err) {
    throw invalid(`The session's read-only paths (environment and read_only memory stores): ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * The system prompt section that says where the stores are (Managed Agents adds one; this one gives camelRun's paths).
 * `linked`: the sandbox has `/mnt/memory` (`workspace.memoryDir`), so each store is at its `mount_path`; without it (a
 * camelfs backend that cannot link) the stores are only below `/workspace`.
 */
export function memoryNote(resources: Json[], linked: boolean): string {
  const lines = resources.map((r) => {
    const parts = [`- ${String(r.name)}: ${linked ? "" : "/workspace"}${String(r.mount_path)}/ (${String(r.access)})`];
    if (r.description) parts.push(`  Description: ${String(r.description)}`);
    if (r.instructions) parts.push(`  Instructions: ${String(r.instructions)}`);
    return parts.join("\n");
  });
  const where = linked
    ? "Memory stores are attached to this session, each a directory under /mnt/memory/ (the same files are in your " +
      "workspace at /workspace/mnt/memory/<name>/). Read and write them with your file tools or the shell. "
    : "Memory stores are attached to this session. Managed Agents mounts them under /mnt/memory/; here each one is a directory " +
      "in your workspace at /workspace/mnt/memory/<name>/ (the same path below /workspace). Read and write them with your " +
      "file tools. ";
  return [
    where + "A memory is a UTF-8 text file of at most 100 kB; other files are not kept. Changes in a read_write store " +
      "are saved to the store when your turn ends; changes others made to the store appear here when a turn starts. " +
      "Never store secrets in them.",
    ...lines,
  ].join("\n");
}

export interface MemoryMount {
  storeId: string;
  prefix: string;
  readOnly: boolean;
  /** The session agent's commit when the mount and the store last matched. */
  baseCommit: string;
  /** The store repo's commit then. */
  storeCommit: string;
  /** The store was deleted: the mount is no longer synced. */
  gone?: boolean;
}

export interface MemoryMountsState {
  sessionId: string;
  mounts: MemoryMount[];
}

export interface AgentRepo {
  lineage: string;
  branch: string;
  repoId: string;
  /**
   * The lease holder of writes to `read_write` mounts: the session agent's id, so a running workspace takes them live.
   * A `read_only` mount is written with no holder: the lineage refuses the agent's own writes there (holder policy).
   */
  holder: string;
}

const agentHead = Effect.fn("AnthropicMemory.agentHead")(function*(cfs: CamelFsClient, repo: AgentRepo) {
  const refs = yield* compatIO(() => cfs.listRefs(repo.lineage, repo.branch));
  const ref = refs.refs.find((r) => r.name === repo.branch);
  if (!ref) return yield* Effect.die(new Error(`memory sync: the session's branch ${repo.branch} was not found`));
  return ref.commit;
});

const filesUnder = Effect.fn("AnthropicMemory.filesUnder")(function*(cfs: CamelFsClient, lineage: string, at: string, prefix: string) {
  const out = yield* compatIO(() => cfs.ls(lineage, { at, path: prefix, recursive: true }));
  const files = new Map<string, string>();
  for (const e of out.entries) {
    if (e.type === "file" && e.path.startsWith(`${prefix}/`)) files.set(e.path.slice(prefix.length + 1), e.hash);
  }
  return files;
});

/**
 * Writes `puts` (repo-relative path → text) and `deletes` to the session's branch in commits of about
 * `COPY_CHUNK_BYTES`; the first commit expects `expected` (no write in between). Returns the new head, or `expected`.
 * `asAgent` false (a `read_only` mount) writes with no holder, which the lineage refuses while the workspace VM runs.
 */
const writeAgent = Effect.fn("AnthropicMemory.writeAgent")(function*(
  ctx: MemCtx,
  cfs: CamelFsClient,
  repo: AgentRepo,
  asAgent: boolean,
  expected: string,
  puts: Array<{ path: string; content: string }>,
  deletes: string[],
  message: string,
) {
  let head: string = expected;
  const batches: Array<{ puts: Array<{ path: string; content: string }>; deletes: string[] }> = [];
  let cur: { puts: Array<{ path: string; content: string }>; deletes: string[] } = { puts: [], deletes: [...deletes] };
  let bytes = 0;
  for (const p of puts) {
    if (bytes > 0 && bytes + p.content.length > COPY_CHUNK_BYTES) {
      batches.push(cur);
      cur = { puts: [], deletes: [] };
      bytes = 0;
    }
    cur.puts.push(p);
    bytes += p.content.length;
  }
  if (cur.puts.length > 0 || cur.deletes.length > 0) batches.push(cur);
  for (const b of batches) {
    const out = yield* compatIO(() => cfs.write(repo.lineage, {
      ref: repo.branch,
      expectedCommit: head,
      ...(asAgent ? { holder: repo.holder } : {}),
      author: "anthropic-compat",
      message,
      ...(b.puts.length > 0 ? { puts: b.puts } : {}),
      ...(b.deletes.length > 0 ? { deletes: b.deletes } : {}),
    }));
    head = out.commit;
  }
  if (head !== expected) yield* compatIO(() => ctx.tenant.updateRepoCommit(repo.repoId, head)).pipe(Effect.ignore);
  return head;
}, Effect.uninterruptible);

/** Copies each store's current memories into the new session's workspace. Returns the state the sync starts from. */
export const mountMemoryStoresEffect = Effect.fn("AnthropicMemory.mountMemoryStores")(function*(ctx: MemCtx, repo: AgentRepo, sessionId: string, mounts: PreparedMount[]) {
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  const docs = yield* compatIO(() => ctx.tenant.compatGetMany(NS_MEMSTORE, mounts.map((m) => m.storeId)));
  let head = yield* agentHead(cfs, repo);
  const state: MemoryMountsState = { sessionId, mounts: [] };
  const commits: string[] = [];
  for (const [i, m] of mounts.entries()) {
    const doc = docs[i] as StoreDoc | null;
    if (!doc) return yield* Effect.fail(notFound("Memory store", m.storeId));
    const tree = yield* storeTree(cfs, doc);
    const rels = [...tree.files.keys()];
    const puts = yield* Effect.forEach(rels, (rel) => readText(cfs, doc.lineage, tree.commit, rel).pipe(
      Effect.map((content) => ({ path: `${m.prefix}/${rel}`, content })),
    ), { concurrency: READ_CONCURRENCY });
    head = yield* writeAgent(ctx, cfs, repo, !m.readOnly, head, puts, [], `mount memory store ${m.storeId} at /workspace/${m.prefix}`);
    commits.push(tree.commit);
  }
  mounts.forEach((m, i) => state.mounts.push({ storeId: m.storeId, prefix: m.prefix, readOnly: m.readOnly, baseCommit: head, storeCommit: commits[i]! }));
  return state;
}, Effect.uninterruptible);

export interface SyncResult {
  state: MemoryMountsState;
  /** Paths the agent wrote that were not saved to the store, and why. */
  skipped: Array<{ storeId: string; path: string; reason: string }>;
  saved: number;
}

/**
 * Brings each mount and its store into step. With `onlyIfStale` (before a turn) nothing is done when neither the
 * session's branch nor any store moved since the last sync.
 *
 * 1. Push (read_write, store not archived): every file the agent added, changed or removed under the mount since the
 *    last sync is written to the store as one change per memory, by `session_actor`. A file that cannot be a memory
 *    (not UTF-8 text, over 100 kB, a path the API would refuse, the store full) is skipped.
 * 2. Pull: the mount is made equal to the store: what others wrote appears, what the store does not hold (skipped
 *    files, writes to an archived store) is removed. A file both changed since the last sync ends as the session wrote
 *    it (it was pushed last); the other write stays in the store's versions.
 */
const reconcileMemoryMountsEffect = Effect.fn("AnthropicMemory.reconcileMemoryMounts")(function*(
  ctx: MemCtx,
  repo: AgentRepo,
  state: MemoryMountsState,
  opts: { onlyIfStale: boolean },
) {
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  const live = state.mounts.filter((m) => !m.gone);
  const result: SyncResult = { state, skipped: [], saved: 0 };
  if (live.length === 0) return result;
  let head = yield* agentHead(cfs, repo);
  const docs = yield* compatIO(() => ctx.tenant.compatGetMany(NS_MEMSTORE, live.map((m) => m.storeId)));
  if (opts.onlyIfStale && live.every((m) => m.baseCommit === head)) {
    const heads = yield* Effect.forEach(live, (_, i) => Effect.gen(function*() {
      const doc = docs[i] as StoreDoc | null;
      if (!doc) return null;
      const refs = yield* compatIO(() => cfs.listRefs(doc.lineage, doc.ref));
      return refs.refs.find((r) => r.name === doc.ref)?.commit ?? null;
    }), { concurrency: "unbounded" });
    if (live.every((m, i) => heads[i] === m.storeCommit)) return result;
  }
  const actor: Actor = { type: "session_actor", session_id: state.sessionId };
  for (const [i, m] of live.entries()) {
    const doc = docs[i] as StoreDoc | null;
    if (!doc) {
      // Deleted store: the session keeps its copy, unsynced.
      m.gone = true;
      continue;
    }
    const now = yield* filesUnder(cfs, repo.lineage, head, m.prefix);
    const before = m.baseCommit === head ? now : yield* filesUnder(cfs, repo.lineage, m.baseCommit, m.prefix);
    const changed = [...new Set([...now.keys(), ...before.keys()])].filter((k) => now.get(k) !== before.get(k)).sort();
    const pushed = yield* withStoreLock(cfs, doc, (holder) => Effect.gen(function*() {
      const fresh = (yield* compatIO(() => ctx.tenant.compatGet(NS_MEMSTORE, m.storeId))) as StoreDoc | null;
      if (!fresh) return null;
      const tree = yield* storeTree(cfs, fresh);
      if (!m.readOnly && changed.length > 0) {
        if (fresh.store.archived_at) {
          for (const k of changed) result.skipped.push({ storeId: m.storeId, path: `/${k}`, reason: "the store is archived" });
        } else {
          const entries = yield* compatIO(() => ctx.tenant.compatGetMany(NS_MEMPATH, changed.map((k) => pathKey(m.storeId, `/${k}`))));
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
            if (tree.files.get(k)?.hash === hash) continue; // the store already has it
            let path: string;
            try {
              path = `/${memoryPath(`/${k}`)}`;
            } catch (err) {
              result.skipped.push({ storeId: m.storeId, path: `/${k}`, reason: err instanceof Error ? err.message : String(err) });
              continue;
            }
            const read = yield* compatIO(() => cfs.read(repo.lineage, { at: head, path: `${m.prefix}/${k}` }));
            if (read.content === null || utf8Bytes(read.content) !== read.size) {
              result.skipped.push({ storeId: m.storeId, path, reason: "not UTF-8 text" });
              continue;
            }
            if (read.size > MAX_MEMORY_BYTES) {
              result.skipped.push({ storeId: m.storeId, path, reason: `over ${MAX_MEMORY_BYTES} bytes` });
              continue;
            }
            const conflict = entry ? null : conflictingPath(tree.files, k);
            if (conflict !== null) {
              result.skipped.push({ storeId: m.storeId, path, reason: `conflicts with the memory at /${conflict}` });
              continue;
            }
            if (!entry && count >= MAX_MEMORIES_PER_STORE) {
              result.skipped.push({ storeId: m.storeId, path, reason: `the store holds ${MAX_MEMORIES_PER_STORE} memories` });
              continue;
            }
            if (!entry) count++;
            changes.push({ op: "write", path, content: read.content, entry });
          }
          if (changes.length > 0) {
            yield* applyChanges(ctx, cfs, fresh, holder, changes, actor, `session ${state.sessionId}: ${changes.length} change(s)`);
            result.saved += changes.length;
          }
        }
      }
      return { doc: fresh, tree: changed.length > 0 ? yield* storeTree(cfs, fresh) : tree };
    }));
    if (!pushed) {
      m.gone = true;
      continue;
    }
    // Pull: the mount becomes the store.
    const store = pushed.tree;
    const puts = yield* Effect.forEach(
      [...store.files.entries()].filter(([k, f]) => now.get(k) !== f.hash).map(([k]) => k),
      (k) => readText(cfs, pushed.doc.lineage, store.commit, k).pipe(Effect.map((content) => ({ path: `${m.prefix}/${k}`, content }))),
      { concurrency: READ_CONCURRENCY },
    );
    const deletes = [...now.keys()].filter((k) => !store.files.has(k)).map((k) => `${m.prefix}/${k}`);
    const written = yield* Effect.result(writeAgent(ctx, cfs, repo, !m.readOnly, head, puts, deletes, `sync memory store ${m.storeId} into /workspace/${m.prefix}`));
    if (written._tag === "Failure") {
      // A read_only mount cannot be written while the workspace VM holds the branch: it is refreshed by a later sync
      // (storeCommit stays behind, so the next one is not skipped).
      if (!m.readOnly || operationCause(written.failure)?.code !== "ref_leased") return yield* Effect.fail(written.failure);
      continue;
    }
    head = written.success;
    m.storeCommit = store.commit;
  }
  for (const m of live) if (!m.gone) m.baseCommit = head;
  if (result.skipped.length > 0) {
    console.warn(JSON.stringify({
      event: "cma_memory_sync_skipped",
      sessionId: state.sessionId,
      skipped: result.skipped.slice(0, 20).map((s) => ({ storeId: s.storeId, reason: s.reason.slice(0, 120) })),
      count: result.skipped.length,
    }));
  }
  return result;
});

export function reconcileMemoryMounts(ctx: MemCtx, repo: AgentRepo, state: MemoryMountsState, opts: { onlyIfStale: boolean }): Promise<SyncResult> {
  return runCompat(reconcileMemoryMountsEffect(ctx, repo, state, opts));
}

/** Whether the request's `anthropic-beta` header names both betas, which Managed Agents refuses on memory store calls. */
export function bothBetas(header: string | null | undefined): boolean {
  const betas = (header ?? "").split(",").map((b) => b.trim());
  return betas.includes(MEMORY_BETA) && betas.includes(MANAGED_AGENTS_BETA);
}
