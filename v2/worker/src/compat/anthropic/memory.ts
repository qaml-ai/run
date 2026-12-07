/**
 * Managed Agents memory stores adapter (`/v1/memory_stores*` and `memory_store` session resources).
 *
 * Thin view over the core memory store primitive (`v2/worker/src/memory-stores.ts`):
 * - Translates `MemoryStoreError` to Managed Agents `CompatError` shapes (`memory_path_conflict_error`,
 *   `memory_precondition_failed_error`, `conflict_error`, etc.).
 * - Formats Managed Agents wire envelopes (`memory_store`, `memory`, `memory_prefix`, `memory_version`).
 * - Applies Managed Agents-specific rules (`anthropic-beta` guard, required store name, leading `/` paths,
 *   `redactVersion` refusal, and session mount instructions).
 */
import * as core from "../../memory-stores.ts";
import { CompatError, invalid, notFound, notSupported } from "./errors.ts";

type Json = Record<string, unknown>;

export const NS_MEMSTORE = core.NS_MEMSTORE;
export const NS_MEMORY = core.NS_MEMORY;
export const NS_MEMPATH = core.NS_MEMPATH;
export const NS_MEMVER = core.NS_MEMVER;

/** The beta header Managed Agents takes on memory store calls; with `managed-agents-2026-04-01` as well it is a 400. */
export const MEMORY_BETA = "agent-memory-2026-07-22";
export const MANAGED_AGENTS_BETA = "managed-agents-2026-04-01";
/** Managed Agents enforces a 100 KB (102,400-byte) cap per memory at the CMA boundary (core supports 256 KiB). */
export const MAX_MEMORY_BYTES = 102_400;
export const MAX_MEMORIES_PER_STORE = core.MAX_MEMORIES_PER_STORE;
export const MAX_STORES_PER_SESSION = core.MAX_STORES_PER_SESSION;
export const MOUNT_DIR = core.MOUNT_DIR;

export type MemCtx = core.MemoryCtx;
export type Actor = core.MemoryActor;
export type MemoryAttachInput = core.MemoryAttachInput;
export type PreparedMount = core.PreparedMount;
export type MemoryMount = core.MemoryMount;
export type MemoryMountsState = core.MemoryMountsState;
export type AgentRepo = core.AgentRepo;
export type SyncResult = core.SyncResult;

export const memId = core.memId;
export const sha256Hex = core.sha256Hex;
export const storeSlug = core.storeSlug;
export const reconcileMemoryMounts = core.reconcileMemoryMounts;

function mapError(err: unknown): never {
  if (err instanceof CompatError) throw err;
  if (err instanceof core.MemoryStoreError) {
    switch (err.kind) {
      case "invalid_request":
      case "archived":
        throw invalid(err.message);
      case "not_found": {
        const label =
          err.resource === "memory" ? "Memory" : err.resource === "memory_version" ? "Memory version" : "Memory store";
        throw notFound(label, err.resourceId ?? "");
      }
      case "path_conflict":
        throw new CompatError(409, "memory_path_conflict_error", err.message, {
          conflicting_memory_id: err.conflict?.memoryId ?? "",
          conflicting_path: err.conflict?.path ?? "",
        });
      case "precondition_failed":
        throw new CompatError(409, "memory_precondition_failed_error", err.message);
      case "busy":
        throw new CompatError(409, "conflict_error", err.message);
      case "unavailable":
        throw new CompatError(503, "api_error", err.message);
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

function wrapSync<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    mapError(err);
  }
}

function renderStore(s: core.CoreMemoryStore): Json {
  return {
    id: s.id,
    archived_at: s.archivedAt,
    created_at: s.createdAt,
    description: s.description,
    metadata: s.metadata,
    name: s.name,
    type: "memory_store",
    updated_at: s.updatedAt,
  };
}

function renderMemory(m: core.CoreMemory): Json {
  return {
    id: m.id,
    content: m.content,
    content_sha256: m.contentSha256,
    content_size_bytes: m.contentSizeBytes,
    created_at: m.createdAt,
    memory_store_id: m.storeId,
    memory_version_id: m.versionId,
    path: m.path,
    type: "memory",
    updated_at: m.updatedAt,
  };
}

function renderActor(actor: core.MemoryActor): Json {
  if (actor.type === "dream_actor") {
    return { type: "api_actor", api_key_id: `dream:${actor.dream_id}` };
  }
  return actor as unknown as Json;
}

function renderVersion(v: core.CoreMemoryVersion): Json {
  return {
    id: v.id,
    content: v.content,
    content_sha256: v.contentSha256,
    content_size_bytes: v.contentSizeBytes,
    created_at: v.createdAt,
    created_by: renderActor(v.createdBy),
    memory_id: v.memoryId,
    memory_store_id: v.storeId,
    operation: v.operation,
    path: v.path,
    redacted_at: v.redactedAt,
    ...(v.redactedBy ? { redacted_by: renderActor(v.redactedBy) } : {}),
    type: "memory_version",
  };
}

export function memoryPath(raw: unknown, field = "path"): string {
  return wrapSync(() => core.normalizeMemoryPath(raw, { field, requireLeadingSlash: true }).rel);
}

// ---- stores ----

export async function getStore(ctx: MemCtx, id: string): Promise<Json> {
  return renderStore(await wrap(() => core.getMemoryStore(ctx, id)));
}

export async function createStore(ctx: MemCtx, body: Json): Promise<Json> {
  return renderStore(
    await wrap(() =>
      core.createMemoryStore(ctx, {
        name: body.name,
        description: body.description,
        metadata: body.metadata,
        requireName: true,
      }),
    ),
  );
}

export async function updateStore(ctx: MemCtx, id: string, body: Json): Promise<Json> {
  return renderStore(
    await wrap(() =>
      core.updateMemoryStore(ctx, id, {
        name: body.name,
        description: body.description,
        metadata: body.metadata,
        replaceMetadata: false,
        allowClearName: false,
      }),
    ),
  );
}

export async function archiveStore(ctx: MemCtx, id: string): Promise<Json> {
  return renderStore(await wrap(() => core.archiveMemoryStore(ctx, id)));
}

export async function deleteStore(ctx: MemCtx, id: string): Promise<Json> {
  const out = await wrap(() => core.deleteMemoryStore(ctx, id));
  return { id: out.id, type: "memory_store_deleted" };
}

export interface StoreListQuery {
  limit: number;
  page?: string;
  includeArchived: boolean;
  createdGte?: string;
  createdLte?: string;
}

export async function listStores(ctx: MemCtx, q: StoreListQuery): Promise<Json> {
  const out = await wrap(() =>
    core.listMemoryStores(ctx, {
      limit: q.limit,
      after: q.page,
      includeArchived: q.includeArchived,
      createdGte: q.createdGte,
      createdLte: q.createdLte,
    }),
  );
  return { data: out.stores.map(renderStore), next_page: out.next };
}

export async function importStore(
  ctx: MemCtx,
  src: Json,
  memories: Array<{ path: string; content: string; created_at?: unknown }>,
  actor: Actor,
): Promise<void> {
  await wrap(() => core.importMemoryStore(ctx, src, memories, actor));
}

// ---- memories ----

export type View = "basic" | "full";

export function viewParam(raw: string | undefined, def: View): View {
  if (raw === undefined || raw === "") return def;
  if (raw !== "basic" && raw !== "full") throw invalid("view must be 'basic' or 'full'");
  return raw;
}

export async function createMemory(ctx: MemCtx, storeId: string, body: Json, view: View, actor: Actor): Promise<Json> {
  return renderMemory(
    await wrap(() =>
      core.createMemory(
        ctx,
        storeId,
        {
          path: body.path,
          content: body.content,
          requireLeadingSlash: true,
          maxBytes: MAX_MEMORY_BYTES,
          includeContent: view === "full",
        },
        actor,
      ),
    ),
  );
}

export async function getMemory(ctx: MemCtx, storeId: string, memoryId: string, view: View): Promise<Json> {
  return renderMemory(await wrap(() => core.getMemory(ctx, storeId, memoryId, view === "full")));
}

export async function updateMemory(ctx: MemCtx, storeId: string, memoryId: string, body: Json, view: View, actor: Actor): Promise<Json> {
  let expectedSha256: string | null = null;
  if (body.precondition !== undefined && body.precondition !== null) {
    const p = body.precondition as Json;
    if (typeof p !== "object" || p.type !== "content_sha256") throw invalid("precondition.type must be 'content_sha256'");
    expectedSha256 = wrapSync(() => core.validateSha256(p.content_sha256, "precondition.content_sha256"));
  }
  return renderMemory(
    await wrap(() =>
      core.updateMemory(
        ctx,
        storeId,
        memoryId,
        {
          path: body.path,
          content: body.content,
          requireLeadingSlash: true,
          maxBytes: MAX_MEMORY_BYTES,
          expectedSha256,
          includeContent: view === "full",
        },
        actor,
      ),
    ),
  );
}

export async function deleteMemory(ctx: MemCtx, storeId: string, memoryId: string, expectedSha: string | undefined, actor: Actor): Promise<Json> {
  await wrap(() => core.deleteMemory(ctx, storeId, memoryId, { expectedSha256: expectedSha }, actor));
  return { id: memoryId, type: "memory_deleted" };
}

export interface MemoryListQuery {
  limit?: number;
  page?: string;
  pathPrefix?: string;
  depth?: string;
  view: View;
}

export async function listMemories(ctx: MemCtx, storeId: string, q: MemoryListQuery): Promise<Json> {
  const out = await wrap(() =>
    core.listMemoriesByPath(ctx, storeId, {
      limit: q.limit,
      page: q.page,
      pathPrefix: q.pathPrefix,
      depth: q.depth,
      includeContent: q.view === "full",
    }),
  );
  return {
    data: out.items.map((item) =>
      (item as core.CoreMemoryPrefix).prefix ? ({ path: item.path, type: "memory_prefix" } as Json) : renderMemory(item as core.CoreMemory),
    ),
    next_page: out.nextPage,
  };
}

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

export async function listVersions(ctx: MemCtx, storeId: string, q: VersionListQuery): Promise<Json> {
  const out = await wrap(() =>
    core.listMemoryVersions(ctx, storeId, {
      limit: q.limit,
      page: q.page,
      includeContent: q.view === "full",
      memoryId: q.memoryId,
      operation: q.operation,
      sessionId: q.sessionId,
      apiKeyId: q.apiKeyId,
      serviceAccountId: q.serviceAccountId,
      createdGte: q.createdGte,
      createdLte: q.createdLte,
    }),
  );
  return { data: out.versions.map(renderVersion), next_page: out.nextPage };
}

export async function getVersion(ctx: MemCtx, storeId: string, versionId: string, view: View): Promise<Json> {
  return renderVersion(await wrap(() => core.getMemoryVersion(ctx, storeId, versionId, view === "full")));
}

/** Redaction would have to scrub content from camelFS history, which camelRun cannot rewrite: refused, never faked. */
export async function redactVersion(ctx: MemCtx, storeId: string, versionId: string): Promise<never> {
  await getVersion(ctx, storeId, versionId, "basic");
  throw notSupported(
    "redacting a memory version: a memory store's content history is kept as camelFS commits, which camelRun cannot " +
      "rewrite, so the content cannot be scrubbed from one version. Delete the memory store to remove its memories and history",
  );
}

// ---- sessions: attach, mount and sync ----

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

export async function prepareMemoryMounts(ctx: MemCtx, inputs: MemoryAttachInput[]): Promise<PreparedMount[]> {
  return wrap(() => core.prepareMemoryMounts(ctx, inputs));
}

export function memoryWorkspace(
  base: Parameters<typeof core.memoryWorkspace>[0],
  mounts: PreparedMount[],
): ReturnType<typeof core.memoryWorkspace> {
  return wrapSync(() => core.memoryWorkspace(base, mounts));
}

export async function mountMemoryStores(
  ctx: MemCtx,
  repo: AgentRepo,
  sessionId: string,
  mounts: PreparedMount[],
): Promise<MemoryMountsState> {
  return wrap(() => core.mountMemoryStores(ctx, repo, sessionId, mounts, { maxMemoryBytes: MAX_MEMORY_BYTES }));
}

export function memoryNote(resources: Json[], linked: boolean): string {
  const lines = resources.map((r) => {
    const parts = [`- ${String(r.name)}: ${linked ? "" : "/workspace"}${String(r.mount_path)}/ (${String(r.access)})`];
    if (r.memory_store_id) parts.push(`  Store ID: ${String(r.memory_store_id)}`);
    if (r.description) parts.push(`  Description: ${String(r.description)}`);
    if (r.instructions) parts.push(`  Instructions: ${String(r.instructions)}`);
    return parts.join("\n");
  });
  const where = linked
    ? "Memory stores are attached to this session, each a directory under /mnt/memory/ (the same files are in your " +
      "workspace at /workspace/mnt/memory/<name>/). Read and write them with your file tools, the shell, or the " +
      "direct memory_list, memory_read, memory_write, and memory_delete tools. "
    : "Memory stores are attached to this session. Managed Agents mounts them under /mnt/memory/; here each one is a directory " +
      "in your workspace at /workspace/mnt/memory/<name>/ (the same path below /workspace). Read and write them with your " +
      "file tools or the direct memory_list, memory_read, memory_write, and memory_delete tools. ";
  return [
    where +
      "A memory is a UTF-8 text file of at most 100 kB; other files are not kept. Changes in a read_write store " +
      "are saved to the store when your turn ends (direct memory_write/memory_delete tools persist immediately); " +
      "changes others made to the store appear here when a turn starts. Never store secrets in them.",
    ...lines,
  ].join("\n");
}

/** Whether the request's `anthropic-beta` header names both betas, which Managed Agents refuses on memory store calls. */
export function bothBetas(header: string | null | undefined): boolean {
  const betas = (header ?? "").split(",").map((b) => b.trim());
  return betas.includes(MEMORY_BETA) && betas.includes(MANAGED_AGENTS_BETA);
}
