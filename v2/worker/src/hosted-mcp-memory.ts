/**
 * Hosted MCP tools for core memory stores, history stores, and dreams:
 * `memory_stores_read`, `memory_stores_write`, `history_stores_read`,
 * `history_stores_write`, `dreams_read`, and `dreams_write`.
 *
 * Thin Zod + scope + bounded-JSON adapters over Response-free core functions in
 * `memory-stores.ts`, `history-stores.ts`, `dreams.ts`, and `AgentDO.triggerDream`,
 * registered from `hosted-mcp.ts` via a single `registerMemoryTools(...)` call.
 */
import { z } from "zod";
import { getAgentStub } from "./agent/shared.ts";
import { assertTenantScope } from "./auth.ts";
import {
  archiveDream,
  cancelDream,
  createDream,
  dreamErrorToApiError,
  formatDream,
  getDream,
  listDreams,
  parseDreamInputs,
  type DreamCtx,
} from "./dreams.ts";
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
  type HistoryCtx,
} from "./history-stores.ts";
import { lazy } from "./lib/lazy.ts";
import { apiError } from "./lib/reliable.ts";
import {
  archiveMemoryStore,
  createMemory,
  createMemoryStore,
  deleteMemory,
  deleteMemoryStore,
  formatMemory,
  formatMemoryStore,
  formatMemoryVersion,
  getMemory,
  getMemoryStore,
  getMemoryVersion,
  listMemoriesPage,
  listMemoryStores,
  listMemoryVersions,
  memoryActorOf,
  memoryErrorToApiError,
  resolveStoreParam,
  updateMemory,
  updateMemoryStore,
  type MemoryCtx,
} from "./memory-stores.ts";
import type { getTenantStub } from "./tenant-rpc.ts";
import type { AuthContext, Env } from "./types.ts";

/** Hard UTF-8 byte cap on one JSON reply (kept under half of MCP clients' ~88-100 KB cutoffs). */
export const MAX_MEMORY_MCP_REPLY_BYTES = 40_000;

const utf8 = new TextEncoder();
const jsonBytes = (value: unknown): number => utf8.encode(JSON.stringify(value)).byteLength;
const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

function headOf(s: string, n: number): string {
  if (n <= 0) return "";
  const end = Math.min(n, s.length);
  return end > 0 && isHighSurrogate(s.charCodeAt(end - 1)) ? s.slice(0, end - 1) : s.slice(0, end);
}

const HEAD_KEYS = [
  "ok",
  "deleted",
  "id",
  "storeId",
  "agentId",
  "agentKey",
  "externalId",
  "searchedAgents",
  "skippedAgents",
  "limit",
  "cursor",
  "nextCursor",
  "total",
  "truncated",
  "hint",
  "prefixes",
] as const;

const PROTECTED_ITEM_KEYS = new Set([
  "id",
  "storeId",
  "memoryId",
  "versionId",
  "agentId",
  "agentKey",
  "path",
  "revision",
  "status",
  "operation",
  "position",
  "runId",
  "role",
  "createdAt",
  "updatedAt",
  "archivedAt",
  "endedAt",
  "attachedAt",
  "contentSha256",
  "contentSizeBytes",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function binarySearchPrefix(
  str: string,
  apply: (candidate: string) => void,
  fits: () => boolean,
): string {
  let lo = 0;
  let hi = Math.max(0, str.length - 1);
  let best = "";
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = `${headOf(str, mid)}…`;
    apply(candidate);
    if (fits()) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  apply(best);
  return best;
}

function keysByBytesDesc(obj: Record<string, unknown>, keys: readonly string[]): string[] {
  if (keys.length <= 1) return [...keys];
  return keys
    .map((k) => [k, jsonBytes(obj[k])] as const)
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k);
}

function shrinkObjectToFit(
  obj: Record<string, unknown>,
  keyPrefix: string,
  notes: Record<string, string>,
  fits: () => boolean,
): void {
  const stringKeys = Object.keys(obj)
    .filter((k) => typeof obj[k] === "string" && (obj[k] as string).length > 0)
    .sort((a, b) => (obj[b] as string).length - (obj[a] as string).length);

  for (const prop of stringKeys) {
    if (fits()) return;
    if (PROTECTED_ITEM_KEYS.has(prop) && (obj[prop] as string).length <= 256) continue;
    const raw = obj[prop] as string;
    const noteKey = `${keyPrefix}.${prop}`;
    const origLen = raw.length;
    const kept = binarySearchPrefix(
      raw,
      (cand) => {
        obj[prop] = cand;
        notes[noteKey] = `kept ${Math.max(0, cand.length - 1)} of ${origLen} chars`;
      },
      fits,
    );
    if (!kept) obj[prop] = "";
    notes[noteKey] = `kept ${Math.max(0, kept.length - 1)} of ${origLen} chars`;
  }

  // If nested non-protected subfields (e.g. error, metadata, consolidatedThrough) still overflow, clip/omit largest.
  while (!fits()) {
    const candidates = keysByBytesDesc(
      obj,
      Object.keys(obj).filter((k) => !PROTECTED_ITEM_KEYS.has(k) && obj[k] !== undefined && obj[k] !== null),
    );
    if (candidates.length === 0) break;
    const prop = candidates[0]!;
    if (isPlainObject(obj[prop]) && typeof obj[prop].message === "string" && obj[prop].message.length > 200) {
      const msg = obj[prop].message;
      obj[prop] = { ...obj[prop], message: `${headOf(msg, 200)}…` };
      notes[`${keyPrefix}.${prop}`] = "clipped message";
    } else {
      delete obj[prop];
      notes[`${keyPrefix}.${prop}`] = "omitted (exceeded reply cap)";
    }
  }
}

/**
 * Ensures any Hosted MCP reply is valid compact JSON strictly `<= maxBytes`, placing pagination
 * and status metadata (`nextCursor`, `total`, `truncated`, `hint`) before payload objects/arrays.
 */
export function boundMemoryJsonReply(
  reply: Record<string, unknown>,
  opts?: { maxBytes?: number; restHint?: string },
): Record<string, unknown> {
  const maxBytes = opts?.maxBytes ?? MAX_MEMORY_MCP_REPLY_BYTES;
  const head: Record<string, unknown> = {};
  const body: Record<string, unknown> = {};
  for (const k of HEAD_KEYS) if (reply[k] !== undefined) head[k] = reply[k];
  for (const [k, v] of Object.entries(reply)) if (!(k in head) && v !== undefined) body[k] = v;

  const notes: Record<string, string> = isPlainObject(head.truncated)
    ? { ...(head.truncated as Record<string, string>) }
    : {};

  const assemble = (): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const k of HEAD_KEYS) {
      if (k === "truncated") {
        if (Object.keys(notes).length > 0) out.truncated = notes;
      } else if (k === "hint") {
        const hint = head.hint ?? (Object.keys(notes).length > 0 ? opts?.restHint : undefined);
        if (hint !== undefined) out.hint = hint;
      } else if (head[k] !== undefined) {
        out[k] = head[k];
      }
    }
    return Object.assign(out, body);
  };

  const fits = () => jsonBytes(assemble()) <= maxBytes;
  const initial = assemble();
  if (jsonBytes(initial) <= maxBytes) return initial;

  // 1. Shrink top-level string values (e.g. transcript read `text`, dream `summary`).
  for (const key of keysByBytesDesc(body, Object.keys(body))) {
    if (fits()) break;
    const val = body[key];
    if (typeof val !== "string" || val.length === 0) continue;
    const origLen = val.length;
    const kept = binarySearchPrefix(
      val,
      (cand) => {
        body[key] = cand;
        notes[key] = `kept ${Math.max(0, cand.length - 1)} of ${origLen} chars`;
      },
      fits,
    );
    if (!kept) body[key] = "";
    notes[key] = `kept ${Math.max(0, kept.length - 1)} of ${origLen} chars`;
  }

  // 2. Shrink nested object payloads (e.g. `memory`, `version`, `dream`, `store`).
  for (const key of keysByBytesDesc(body, Object.keys(body))) {
    if (fits()) break;
    const val = body[key];
    if (!isPlainObject(val)) continue;
    const copy: Record<string, unknown> = { ...val };
    body[key] = copy;
    shrinkObjectToFit(copy, key, notes, fits);
  }

  // 3. Slim list arrays losslessly first (drop inline `content` / clip bulky item text), then binary-search prefix count.
  for (const key of keysByBytesDesc(body, Object.keys(body))) {
    if (fits()) break;
    const val = body[key];
    if (!Array.isArray(val) || val.length === 0) continue;
    const origLen = val.length;
    const items = val.map((item) => (isPlainObject(item) ? { ...item } : item));
    body[key] = items;

    let strippedContent = false;
    for (const item of items) {
      if (isPlainObject(item) && typeof item.content === "string") {
        item.content = null;
        strippedContent = true;
      }
    }
    if (strippedContent) {
      notes[key] = `omitted inline content across ${origLen} items to fit ${maxBytes}B cap; read individual items or pass includeContent: false`;
      if (fits()) break;
    }

    let clippedStrings = false;
    for (const item of items) {
      if (!isPlainObject(item)) continue;
      for (const field of ["snippet", "text", "instructions", "description"] as const) {
        if (typeof item[field] === "string" && (item[field] as string).length > 200) {
          item[field] = `${headOf(item[field] as string, 200)}…`;
          clippedStrings = true;
        }
      }
    }
    if (clippedStrings && !strippedContent) {
      notes[key] = `clipped item text fields across ${origLen} items to fit ${maxBytes}B cap`;
    }
    if (fits()) break;

    let lo = 1;
    let hi = items.length - 1;
    let bestCount = 0;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      body[key] = items.slice(0, mid);
      notes[key] = `kept ${mid} of ${origLen} items to fit ${maxBytes}B cap (call again with smaller limit)`;
      if (fits()) {
        bestCount = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (bestCount > 0) {
      body[key] = items.slice(0, bestCount);
      notes[key] = `kept ${bestCount} of ${origLen} items to fit ${maxBytes}B cap; re-fetch this page from the same cursor with limit <= ${bestCount} so nothing is skipped`;
    } else if (isPlainObject(items[0])) {
      const first = { ...items[0] };
      body[key] = [first];
      shrinkObjectToFit(first, `${key}[0]`, notes, fits);
      notes[key] = `kept 1 of ${origLen} items (trimmed to fit ${maxBytes}B cap)`;
      if (!fits()) {
        body[key] = [];
        notes[key] = `0 of ${origLen} items kept (single item exceeded ${maxBytes}B cap; reduce limit)`;
      }
    } else {
      body[key] = [];
      notes[key] = `0 of ${origLen} items kept (single item exceeded ${maxBytes}B cap; reduce limit)`;
    }
  }

  // 4. Fallback for oversized `prefixes` or remaining non-head properties.
  if (!fits() && Array.isArray(head.prefixes) && head.prefixes.length > 0) {
    const all = head.prefixes;
    const origLen = all.length;
    let lo = 0;
    let hi = origLen - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      head.prefixes = all.slice(0, mid);
      notes.prefixes = `kept ${mid} of ${origLen} prefixes to fit ${maxBytes}B cap`;
      if (fits()) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    head.prefixes = all.slice(0, best);
    notes.prefixes = `kept ${best} of ${origLen} prefixes to fit ${maxBytes}B cap`;
  }

  while (!fits()) {
    const rest = keysByBytesDesc(body, Object.keys(body));
    if (rest.length === 0) break;
    const k = rest[0]!;
    delete body[k];
    notes[k] = "omitted (exceeded reply cap)";
  }

  return assemble();
}

type ToolAnn = { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean; idempotentHint?: boolean };
type RegisterFn = <S extends z.ZodRawShape>(
  name: string,
  title: string,
  description: string,
  inputSchema: z.ZodObject<S>,
  annotations: ToolAnn,
  handler: (args: z.infer<z.ZodObject<S>>, extra: { signal: AbortSignal }) => Promise<unknown>,
  options: { scope: string | readonly string[]; disallowOAuth?: boolean; skipCap?: boolean },
) => void;

export interface MemoryToolDeps {
  env: Env;
  auth: AuthContext;
  tenantStub: ReturnType<typeof getTenantStub>;
  register: RegisterFn;
}

function requireNonEmpty(value: string | undefined, field: string, action: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) throw apiError("invalid_request", `'${field}' is required for action '${action}'`);
  return trimmed;
}

function requireDeleteConfirm(confirm: boolean | undefined, action: string): void {
  if (confirm !== true) {
    throw apiError("confirmation_required", `${action} permanently deletes data; call again with confirm: true`);
  }
}

async function runMemory<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw memoryErrorToApiError(err);
  }
}

async function runHistory<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw historyErrorToApiError(err);
  }
}

async function runDream<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw dreamErrorToApiError(err);
  }
}

const READ_ANN: ToolAnn = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_DESTRUCTIVE_ANN: ToolAnn = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const DREAMS_WRITE_ANN: ToolAnn = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

const memoryToolSchemas = lazy(() => {
  const dreamInputItemSchema = z.strictObject({
    type: z.enum(["memory_store", "sessions", "agent", "history_store"]).describe("Input source type"),
    memoryStoreId: z.string().min(1).optional().describe("Store id or agent:<keyOrId> (when type is memory_store)"),
    agentIds: z.array(z.string().min(1)).min(1).optional().describe("Agent ids or keys (when type is sessions)"),
    agentId: z.string().min(1).optional().describe("Agent id or key (when type is agent)"),
    historyStoreId: z.string().min(1).optional().describe("History store id (when type is history_store)"),
  });

  return {
    memoryStoresRead: z.object({
      action: z.enum(["list_stores", "get_store", "list_memories", "get_memory", "list_versions", "get_version"]),
      storeId: z.string().min(1).optional().describe("Memory store id or agent:<agentKeyOrId>"),
      memoryId: z.string().min(1).optional().describe("Memory id (mem_...); optional filter for list_versions"),
      versionId: z.string().min(1).optional().describe("Memory version id (memver_...)"),
      prefix: z.string().optional().describe("Path prefix filter for list_memories (e.g. /prefs)"),
      depth: z.enum(["0", "1"]).optional().describe("0 = all matching memories (default), 1 = immediate children + prefixes"),
      operation: z.enum(["created", "modified", "deleted"]).optional().describe("Filter list_versions by operation"),
      includeContent: z.boolean().optional().describe("Include content (default false on lists, true on get)"),
      includeArchived: z.boolean().optional().describe("Include archived stores in list_stores (default false)"),
      limit: z.number().int().min(1).max(100).optional().describe("Page size (1-100; max 20 when includeContent is true)"),
      cursor: z.string().min(1).optional().describe("nextCursor from previous page"),
    }),
    memoryStoresWrite: z.object({
      action: z.enum([
        "create_store",
        "update_store",
        "archive_store",
        "delete_store",
        "create_memory",
        "update_memory",
        "delete_memory",
      ]),
      storeId: z.string().min(1).optional().describe("Memory store id or agent:<agentKeyOrId>"),
      memoryId: z.string().min(1).optional().describe("Memory id (mem_...)"),
      name: z.string().nullable().optional().describe("Store name (1-255 chars)"),
      description: z.string().nullable().optional().describe("Store description (up to 1024 chars)"),
      metadata: z.record(z.string(), z.string().nullable()).nullable().optional().describe("Up to 16 key/value pairs (null deletes key)"),
      path: z.string().min(1).optional().describe("Memory path (e.g. /prefs/theme.md)"),
      content: z.string().nullable().optional().describe("Memory text content"),
      includeContent: z.boolean().optional().describe("Include content in reply (default true)"),
      expectedRevision: z.number().int().min(0).nullable().optional().describe("Optimistic concurrency revision guard"),
      expectedSha256: z.string().nullable().optional().describe("Optimistic concurrency SHA-256 hex guard"),
      confirm: z.boolean().optional().describe("Must be true for delete_store and delete_memory"),
    }),
    historyStoresRead: z.object({
      action: z.enum(["list", "get", "list_agents", "search", "read"]),
      storeId: z.string().min(1).optional().describe("History store id (hist_...)"),
      agentId: z.string().min(1).optional().describe("Attached agent id (agt_...) for read"),
      agentKey: z.string().min(1).optional().describe("Attached agent key (resolved to agentId) for read"),
      query: z.string().min(1).optional().describe("FTS5 search query for search"),
      role: z.enum(["user", "assistant", "tool", "compaction"]).optional().describe("Filter search by role"),
      after: z.string().min(1).optional().describe("Lower time bound for search (ISO-8601)"),
      before: z
        .union([z.string().min(1), z.number().int().min(0)])
        .optional()
        .describe("Upper time bound (ISO-8601 string) for search, or entry position (int) for read"),
      position: z.number().int().min(0).optional().describe("Transcript entry position to read around"),
      runId: z.string().min(1).optional().describe("Filter read to a single run id"),
      maxCharsPerMessage: z.number().int().min(1).optional().describe("Max chars per message in read"),
      limit: z.number().int().min(1).max(100).optional().describe("Page/result limit (1-100; search caps at 30)"),
      cursor: z.string().min(1).optional().describe("nextCursor from previous page"),
    }),
    historyStoresWrite: z.object({
      action: z.enum(["create", "update", "delete", "attach_agent", "detach_agent"]),
      storeId: z.string().min(1).optional().describe("History store id (hist_...)"),
      name: z.string().nullable().optional().describe("Store name (1-255 chars)"),
      description: z.string().nullable().optional().describe("Store description (up to 1024 chars)"),
      metadata: z.record(z.string(), z.string().nullable()).nullable().optional().describe("Up to 16 key/value pairs (null deletes key)"),
      agentId: z.string().min(1).optional().describe("Agent id (agt_...)"),
      agentKey: z.string().min(1).optional().describe("Agent key (alternative to agentId)"),
      externalId: z.string().min(1).optional().describe("Optional external session identifier"),
      confirm: z.boolean().optional().describe("Must be true for delete"),
    }),
    dreamsRead: z.object({
      action: z.enum(["list", "get"]),
      dreamId: z.string().min(1).optional().describe("Dream job id (drm_...)"),
      limit: z.number().int().min(1).max(100).optional().describe("Page size for list (1-100, default 20)"),
      cursor: z.string().min(1).optional().describe("nextCursor from previous list"),
      includeArchived: z.boolean().optional().describe("Include archived dreams in list (default false)"),
      statuses: z
        .array(z.enum(["pending", "running", "completed", "failed", "cancelled"]))
        .optional()
        .describe("Filter list by dream status"),
      createdGt: z.string().min(1).optional().describe("Filter created after RFC 3339 timestamp"),
      createdLt: z.string().min(1).optional().describe("Filter created before RFC 3339 timestamp"),
      createdGte: z.string().min(1).optional().describe("Filter created at or after RFC 3339 timestamp"),
      createdLte: z.string().min(1).optional().describe("Filter created at or before RFC 3339 timestamp"),
    }),
    dreamsWrite: z.object({
      action: z.enum(["create", "cancel", "archive", "trigger_agent"]),
      dreamId: z.string().min(1).optional().describe("Dream job id (drm_...) for cancel or archive"),
      agent: z.string().min(1).optional().describe("Agent key or id (agt_...) for trigger_agent or runner binding"),
      agentId: z.string().min(1).optional().describe("Alias for agent"),
      inputs: z.array(dreamInputItemSchema).min(1).optional().describe("Input sources for create"),
      targetStoreId: z.string().min(1).nullable().optional().describe("Target memory store id or agent:<keyOrId>"),
      model: z.string().min(1).nullable().optional().describe("Model id (default camelrun/default)"),
      keyScope: z.string().min(1).nullable().optional().describe("Optional BYOK key scope"),
      instructions: z.string().nullable().optional().describe("Consolidation instructions"),
      budgetUsd: z.number().positive().nullable().optional().describe("Optional spend budget in USD"),
    }),
  };
});

export function registerMemoryTools(d: MemoryToolDeps): void {
  const tenantId = d.auth.tenantId;
  const memCtx: MemoryCtx = { env: d.env, tenantId, tenant: d.tenantStub };
  const histCtx: HistoryCtx = { env: d.env, tenantId, tenant: d.tenantStub };
  const dreamCtx: DreamCtx = { env: d.env, tenantId, tenant: d.tenantStub };
  const schemas = memoryToolSchemas();

  const resolveMemoryStoreId = (rawStoreId: string | undefined, action: string) =>
    resolveStoreParam(memCtx, requireNonEmpty(rawStoreId, "storeId", action));

  const resolveHistoryAgentId = async (
    agentId: string | undefined,
    agentKey: string | undefined,
    action: string,
  ): Promise<string> => {
    const trimmed = agentId?.trim() ?? "";
    if (trimmed) return trimmed;
    const key = requireNonEmpty(agentKey, "agentId or agentKey", action);
    const resolved = await d.tenantStub.resolveAgent(key);
    if (!resolved) throw apiError("agent_not_found", `No agent '${key}'`);
    return resolved.id;
  };

  // ---- Memory Stores (13 routes -> 2 tools) ----

  d.register(
    "memory_stores_read",
    "Read memory stores",
    "Read memory stores, memories, and immutable versions (storeId accepts memstore_... or agent:<keyOrId>). Actions: list_stores, get_store, list_memories, get_memory, list_versions, get_version.",
    schemas.memoryStoresRead,
    READ_ANN,
    async (args) => {
      switch (args.action) {
        case "list_stores": {
          const out = await runMemory(() =>
            listMemoryStores(memCtx, {
              limit: args.limit ?? 50,
              after: args.cursor,
              includeArchived: args.includeArchived ?? false,
            }),
          );
          return boundMemoryJsonReply(
            { nextCursor: out.next, stores: out.stores.map(formatMemoryStore) },
            { restHint: "Use GET /v2/memory-stores or pass a smaller limit." },
          );
        }
        case "get_store": {
          const storeId = await resolveMemoryStoreId(args.storeId, args.action);
          const store = await runMemory(() => getMemoryStore(memCtx, storeId));
          return boundMemoryJsonReply(
            { store: formatMemoryStore(store) },
            { restHint: `Use GET /v2/memory-stores/${storeId} for full metadata.` },
          );
        }
        case "list_memories": {
          const storeId = await resolveMemoryStoreId(args.storeId, args.action);
          const page = await runMemory(() =>
            listMemoriesPage(memCtx, storeId, {
              limit: args.limit,
              after: args.cursor,
              prefix: args.prefix,
              depth: args.depth,
              includeContent: args.includeContent ?? false,
            }),
          );
          return boundMemoryJsonReply(
            {
              storeId,
              nextCursor: page.nextCursor,
              ...(page.prefixes.length > 0 ? { prefixes: page.prefixes } : {}),
              memories: page.memories,
            },
            { restHint: "Call get_memory for a single note or pass a smaller limit." },
          );
        }
        case "get_memory": {
          const rawStoreId = requireNonEmpty(args.storeId, "storeId", args.action);
          const memoryId = requireNonEmpty(args.memoryId, "memoryId", args.action);
          const storeId = await resolveStoreParam(memCtx, rawStoreId);
          const memory = await runMemory(() => getMemory(memCtx, storeId, memoryId, args.includeContent ?? true));
          return boundMemoryJsonReply(
            { memory: formatMemory(memory) },
            { restHint: `Use GET /v2/memory-stores/${storeId}/memories/${memoryId} to fetch full content.` },
          );
        }
        case "list_versions": {
          const storeId = await resolveMemoryStoreId(args.storeId, args.action);
          const out = await runMemory(() =>
            listMemoryVersions(memCtx, storeId, {
              limit: args.limit,
              page: args.cursor,
              includeContent: args.includeContent ?? false,
              memoryId: args.memoryId,
              operation: args.operation,
            }),
          );
          return boundMemoryJsonReply(
            { storeId, nextCursor: out.nextPage, versions: out.versions.map(formatMemoryVersion) },
            { restHint: "Call get_version for a single version or pass a smaller limit." },
          );
        }
        case "get_version": {
          const rawStoreId = requireNonEmpty(args.storeId, "storeId", args.action);
          const versionId = requireNonEmpty(args.versionId, "versionId", args.action);
          const storeId = await resolveStoreParam(memCtx, rawStoreId);
          const version = await runMemory(() => getMemoryVersion(memCtx, storeId, versionId, args.includeContent ?? true));
          return boundMemoryJsonReply(
            { version: formatMemoryVersion(version) },
            { restHint: `Use GET /v2/memory-stores/${storeId}/versions/${versionId} for full content.` },
          );
        }
      }
    },
    { scope: ["agent:read", "repo:read"], skipCap: true },
  );

  d.register(
    "memory_stores_write",
    "Write memory stores",
    "Create, update, archive, or delete memory stores and memories (storeId accepts memstore_... or agent:<keyOrId>). Actions: create_store, update_store, archive_store, delete_store, create_memory, update_memory, delete_memory. Deletes require confirm: true.",
    schemas.memoryStoresWrite,
    WRITE_DESTRUCTIVE_ANN,
    async (args) => {
      const actor = memoryActorOf(d.auth);
      switch (args.action) {
        case "create_store": {
          const store = await runMemory(() =>
            createMemoryStore(memCtx, {
              name: args.name,
              description: args.description,
              metadata: args.metadata,
            }),
          );
          return boundMemoryJsonReply({ store: formatMemoryStore(store) });
        }
        case "update_store": {
          const storeId = await resolveMemoryStoreId(args.storeId, args.action);
          const store = await runMemory(() =>
            updateMemoryStore(memCtx, storeId, {
              name: args.name,
              description: args.description,
              metadata: args.metadata,
            }),
          );
          return boundMemoryJsonReply({ store: formatMemoryStore(store) });
        }
        case "archive_store": {
          const storeId = await resolveMemoryStoreId(args.storeId, args.action);
          const store = await runMemory(() => archiveMemoryStore(memCtx, storeId));
          return boundMemoryJsonReply({ store: formatMemoryStore(store) });
        }
        case "delete_store": {
          requireDeleteConfirm(args.confirm, args.action);
          const storeId = await resolveMemoryStoreId(args.storeId, args.action);
          const out = await runMemory(() => deleteMemoryStore(memCtx, storeId));
          return boundMemoryJsonReply({ ok: true, deleted: true, id: out.id });
        }
        case "create_memory": {
          const rawStoreId = requireNonEmpty(args.storeId, "storeId", args.action);
          const path = requireNonEmpty(args.path, "path", args.action);
          const storeId = await resolveStoreParam(memCtx, rawStoreId);
          const memory = await runMemory(() =>
            createMemory(
              memCtx,
              storeId,
              { path, content: args.content, includeContent: args.includeContent ?? true },
              actor,
            ),
          );
          return boundMemoryJsonReply(
            { memory: formatMemory(memory) },
            { restHint: `Use GET /v2/memory-stores/${storeId}/memories/${memory.id} to read full content.` },
          );
        }
        case "update_memory": {
          const rawStoreId = requireNonEmpty(args.storeId, "storeId", args.action);
          const memoryId = requireNonEmpty(args.memoryId, "memoryId", args.action);
          const storeId = await resolveStoreParam(memCtx, rawStoreId);
          const memory = await runMemory(() =>
            updateMemory(
              memCtx,
              storeId,
              memoryId,
              {
                path: args.path,
                content: args.content,
                expectedRevision: args.expectedRevision,
                expectedSha256: args.expectedSha256,
                includeContent: args.includeContent ?? true,
              },
              actor,
            ),
          );
          return boundMemoryJsonReply(
            { memory: formatMemory(memory) },
            { restHint: `Use GET /v2/memory-stores/${storeId}/memories/${memoryId} to read full content.` },
          );
        }
        case "delete_memory": {
          requireDeleteConfirm(args.confirm, args.action);
          const rawStoreId = requireNonEmpty(args.storeId, "storeId", args.action);
          const memoryId = requireNonEmpty(args.memoryId, "memoryId", args.action);
          const storeId = await resolveStoreParam(memCtx, rawStoreId);
          const out = await runMemory(() =>
            deleteMemory(
              memCtx,
              storeId,
              memoryId,
              {
                ...(args.expectedRevision !== undefined && args.expectedRevision !== null
                  ? { expectedRevision: args.expectedRevision }
                  : {}),
                ...(args.expectedSha256 ? { expectedSha256: args.expectedSha256 } : {}),
              },
              actor,
            ),
          );
          return boundMemoryJsonReply({ ok: true, deleted: true, id: out.id });
        }
      }
    },
    { scope: ["agent:write", "repo:write"], skipCap: true },
  );

  // ---- History Stores (10 routes -> 2 tools) ----

  d.register(
    "history_stores_read",
    "Read history stores",
    "List history stores, inspect attached agents, or search and read verbatim transcripts across sessions. Actions: list, get, list_agents, search, read.",
    schemas.historyStoresRead,
    READ_ANN,
    async (args) => {
      switch (args.action) {
        case "list": {
          const out = await runHistory(() =>
            listHistoryStores(histCtx, { limit: args.limit ?? 50, after: args.cursor }),
          );
          return boundMemoryJsonReply(
            { nextCursor: out.next, stores: out.stores.map(formatHistoryStore) },
            { restHint: "Use GET /v2/history-stores or pass a smaller limit." },
          );
        }
        case "get": {
          const storeId = requireNonEmpty(args.storeId, "storeId", args.action);
          const store = await runHistory(() => getHistoryStore(histCtx, storeId));
          return boundMemoryJsonReply({ store: formatHistoryStore(store) });
        }
        case "list_agents": {
          const storeId = requireNonEmpty(args.storeId, "storeId", args.action);
          const out = await runHistory(() =>
            listHistoryStoreMembers(histCtx, storeId, { limit: args.limit ?? 50, after: args.cursor }),
          );
          return boundMemoryJsonReply(
            { storeId, nextCursor: out.next, agents: out.members.map(formatHistoryMember) },
            { restHint: `Use GET /v2/history-stores/${storeId}/agents or pass a smaller limit.` },
          );
        }
        case "search": {
          const storeId = requireNonEmpty(args.storeId, "storeId", args.action);
          const query = requireNonEmpty(args.query, "query", args.action);
          if (args.before !== undefined && typeof args.before !== "string") {
            throw apiError("invalid_request", "'before' must be an ISO-8601 timestamp string for search");
          }
          const beforeStr = args.before;
          const out = await runHistory(() =>
            searchHistoryStore(histCtx, storeId, {
              query,
              limit: args.limit,
              role: args.role,
              after: args.after,
              before: beforeStr,
            }),
          );
          return boundMemoryJsonReply(out, {
            restHint: `Use POST /v2/history-stores/${storeId}/search or pass a smaller limit.`,
          });
        }
        case "read": {
          const storeId = requireNonEmpty(args.storeId, "storeId", args.action);
          if (args.before !== undefined && typeof args.before !== "number") {
            throw apiError("invalid_request", "'before' must be a non-negative integer position for read");
          }
          const beforePos = args.before;
          const targetAgentId = await resolveHistoryAgentId(args.agentId, args.agentKey, args.action);
          const out = await runHistory(() =>
            readHistoryStoreAgent(histCtx, storeId, targetAgentId, {
              ...(args.position !== undefined ? { position: args.position } : {}),
              ...(args.runId !== undefined ? { runId: args.runId } : {}),
              ...(beforePos !== undefined ? { before: beforePos } : {}),
              ...(args.limit !== undefined ? { limit: args.limit } : {}),
              ...(args.maxCharsPerMessage !== undefined ? { maxCharsPerMessage: args.maxCharsPerMessage } : {}),
            }),
          );
          return boundMemoryJsonReply(out, {
            restHint: "Call read again with a smaller limit, before position, or maxCharsPerMessage.",
          });
        }
      }
    },
    { scope: "agent:read", skipCap: true },
  );

  d.register(
    "history_stores_write",
    "Write history stores",
    "Create, update, or delete history stores, and attach or detach agents. Actions: create, update, delete, attach_agent, detach_agent. delete requires confirm: true.",
    schemas.historyStoresWrite,
    WRITE_DESTRUCTIVE_ANN,
    async (args) => {
      switch (args.action) {
        case "create": {
          const store = await runHistory(() =>
            createHistoryStore(histCtx, {
              name: args.name,
              description: args.description,
              metadata: args.metadata,
            }),
          );
          return boundMemoryJsonReply({ store: formatHistoryStore(store) });
        }
        case "update": {
          const storeId = requireNonEmpty(args.storeId, "storeId", args.action);
          const store = await runHistory(() =>
            updateHistoryStore(histCtx, storeId, {
              name: args.name,
              description: args.description,
              metadata: args.metadata,
            }),
          );
          return boundMemoryJsonReply({ store: formatHistoryStore(store) });
        }
        case "delete": {
          requireDeleteConfirm(args.confirm, args.action);
          const storeId = requireNonEmpty(args.storeId, "storeId", args.action);
          const out = await runHistory(() => deleteHistoryStore(histCtx, storeId));
          return boundMemoryJsonReply({ ok: true, deleted: true, id: out.id });
        }
        case "attach_agent": {
          const storeId = requireNonEmpty(args.storeId, "storeId", args.action);
          const member = await runHistory(() =>
            attachAgentRefToHistoryStore(histCtx, storeId, {
              agentId: args.agentId,
              agentKey: args.agentKey,
              externalId: args.externalId,
            }),
          );
          return boundMemoryJsonReply({ member: formatHistoryMember(member) });
        }
        case "detach_agent": {
          const storeId = requireNonEmpty(args.storeId, "storeId", args.action);
          const targetAgentId = await resolveHistoryAgentId(args.agentId, args.agentKey, args.action);
          const out = await runHistory(() => detachAgentFromHistoryStore(histCtx, storeId, targetAgentId));
          return boundMemoryJsonReply({ ok: true, deleted: true, agentId: out.agentId });
        }
      }
    },
    { scope: "agent:write", skipCap: true },
  );

  // ---- Dreams (6 routes -> 2 tools) ----

  d.register(
    "dreams_read",
    "Read dream jobs",
    "List or inspect memory consolidation dream jobs. Actions: list, get.",
    schemas.dreamsRead,
    READ_ANN,
    async (args) => {
      switch (args.action) {
        case "list": {
          const out = await runDream(() =>
            listDreams(dreamCtx, {
              limit: args.limit ?? 20,
              after: args.cursor,
              includeArchived: args.includeArchived ?? false,
              statuses: args.statuses,
              createdGt: args.createdGt,
              createdLt: args.createdLt,
              createdGte: args.createdGte,
              createdLte: args.createdLte,
            }),
          );
          return boundMemoryJsonReply(
            { nextCursor: out.next, dreams: out.dreams.map(formatDream) },
            { restHint: "Use GET /v2/dreams or pass a smaller limit." },
          );
        }
        case "get": {
          const dreamId = requireNonEmpty(args.dreamId, "dreamId", args.action);
          const dream = await runDream(() => getDream(dreamCtx, dreamId));
          return boundMemoryJsonReply(
            { dream: formatDream(dream) },
            { restHint: `Use GET /v2/dreams/${dreamId} for full job details.` },
          );
        }
      }
    },
    { scope: ["agent:read", "repo:read"], skipCap: true },
  );

  d.register(
    "dreams_write",
    "Run or manage dreams",
    "Create, cancel, or archive memory consolidation dreams, or trigger dreaming on one agent. Actions: create, cancel, archive, trigger_agent.",
    schemas.dreamsWrite,
    DREAMS_WRITE_ANN,
    async (args) => {
      switch (args.action) {
        case "create": {
          const inputs = parseDreamInputs(args.inputs);
          const dream = await runDream(() =>
            createDream(
              dreamCtx,
              {
                inputs,
                targetStoreId: args.targetStoreId ?? null,
                agentId: (args.agentId ?? args.agent)?.trim() || null,
                model: args.model ?? null,
                keyScope: args.keyScope ?? null,
                instructions: args.instructions ?? null,
                budgetUsd: args.budgetUsd ?? null,
                trigger: "job",
              },
              memoryActorOf(d.auth),
            ),
          );
          return boundMemoryJsonReply(
            { dream: formatDream(dream) },
            { restHint: `Use GET /v2/dreams/${dream.id} for full job details.` },
          );
        }
        case "cancel": {
          const dreamId = requireNonEmpty(args.dreamId, "dreamId", args.action);
          const dream = await runDream(() => cancelDream(dreamCtx, dreamId));
          return boundMemoryJsonReply({ dream: formatDream(dream) });
        }
        case "archive": {
          const dreamId = requireNonEmpty(args.dreamId, "dreamId", args.action);
          const dream = await runDream(() => archiveDream(dreamCtx, dreamId));
          return boundMemoryJsonReply({ dream: formatDream(dream) });
        }
        case "trigger_agent": {
          if (d.auth.kind !== "oauth") assertTenantScope(d.auth, "agent:run");
          const ref = requireNonEmpty(args.agent ?? args.agentId, "agent", args.action);
          const entry = await d.tenantStub.resolveAgent(ref);
          if (!entry) throw apiError("agent_not_found", `Agent '${ref}' not found`);
          const result = await getAgentStub(d.env, entry.id).triggerDream();
          return boundMemoryJsonReply(result as unknown as Record<string, unknown>, {
            restHint: "Dream completed; read the agent's default memory store for the full note.",
          });
        }
      }
    },
    { scope: ["agent:run", "agent:write"], skipCap: true },
  );
}
