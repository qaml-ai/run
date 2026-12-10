/**
 * Core history stores on camelRun (TenantDO membership + AgentDO FTS5 transcript indexes).
 *
 * Shared primitive behind:
 * - Native v2 API (`/v2/history-stores*`)
 * - Agent-loop cross-session history tools (folded into `pi/history-extension.ts`)
 * - OpenAI Agents adapter (`compat/openai/history-stores.ts`)
 *
 * A history store groups a tenant's agents/sessions so callers and agents can search and read verbatim turns across
 * sessions, reusing each AgentDO's existing contentless FTS5 index (`pi/history-core.ts`, `agent/history.ts`).
 */
import { getAgentStub } from "./agent/shared.ts";
import { validateStoreDescription, validateStoreMetadata, validateStoreName } from "./memory-stores.ts";
import { HistoryToolError, type HistorySearchHit } from "./pi/history-core.ts";
import type { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type Env } from "./types.ts";

type Json = Record<string, unknown>;
type Tenant = ReturnType<typeof getTenantStub>;

export const NS_HISTSTORE = "core.histstore";
/** `<storeId>:<agentId>` (parent `<storeId>`) -> `HistoryStoreMemberDoc`. */
export const NS_HISTSTORE_MEMBER = "core.histstore_member";
export const HISTORY_STORE_ID_RE = /^hist_[A-Za-z0-9]{1,64}$/;
const MAX_SEARCH_AGENTS = 50;
const SEARCH_CONCURRENCY = 8;

export interface HistoryCtx {
  env: Env;
  tenantId: string;
  tenant: Tenant;
}

export type HistoryStoreErrorKind = "invalid_request" | "not_found";

export class HistoryStoreError extends Error {
  readonly kind: HistoryStoreErrorKind;
  readonly status: number;
  readonly resource?: "history_store" | "member";
  readonly resourceId?: string;
  readonly param?: string;

  constructor(
    kind: HistoryStoreErrorKind,
    status: number,
    message: string,
    extra?: { resource?: "history_store" | "member"; resourceId?: string; param?: string },
  ) {
    super(message);
    this.name = "HistoryStoreError";
    this.kind = kind;
    this.status = status;
    this.resource = extra?.resource;
    this.resourceId = extra?.resourceId;
    this.param = extra?.param;
  }
}

export function historyErrorToApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof HistoryToolError) return new ApiError(400, "invalid_request", err.message);
  if (!(err instanceof HistoryStoreError)) throw err;
  if (err.kind === "invalid_request") return new ApiError(400, "invalid_request", err.message);
  if (err.resource === "member") return new ApiError(404, "history_store_member_not_found", err.message);
  return new ApiError(404, "history_store_not_found", err.message);
}

const invalidErr = (message: string, param?: string) =>
  new HistoryStoreError("invalid_request", 400, message, param ? { param } : undefined);

const notFoundErr = (resource: "history_store" | "member", id: string) =>
  new HistoryStoreError(
    "not_found",
    404,
    `${resource === "history_store" ? "History store" : "History store member"} '${id}' not found`,
    { resource, resourceId: id },
  );

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZabcdefghijkmnopqrstuvwxyz";
let idCounter = 0;

export function histStoreId(): string {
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
  return `hist_01${time}${counter}${rand}`;
}

export interface CoreHistoryStore {
  id: string;
  name: string;
  description: string;
  metadata: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface CoreHistoryMember {
  id: string;
  storeId: string;
  agentId: string;
  agentKey: string;
  externalId?: string;
  attachedAt: string;
}

interface StoredHistoryStore extends Json {
  id: string;
  name: string;
  description: string;
  metadata: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

interface StoredHistoryMember extends Json {
  id: string;
  storeId: string;
  agentId: string;
  agentKey: string;
  externalId?: string;
  /** Legacy field name from earlier drafts; read-only fallback when present. */
  sessionId?: string;
  attachedAt: string;
}

function toCoreStore(doc: StoredHistoryStore): CoreHistoryStore {
  return {
    id: doc.id,
    name: doc.name ?? "",
    description: doc.description ?? "",
    metadata: (doc.metadata ?? {}) as Record<string, string>,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function toCoreMember(doc: StoredHistoryMember): CoreHistoryMember {
  const externalId = doc.externalId ?? doc.sessionId;
  return {
    id: doc.id,
    storeId: doc.storeId,
    agentId: doc.agentId,
    agentKey: doc.agentKey,
    ...(externalId ? { externalId } : {}),
    attachedAt: doc.attachedAt,
  };
}

function wrapValidation<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof Error) throw invalidErr(err.message);
    throw err;
  }
}

export async function getHistoryStoreOrNull(ctx: HistoryCtx, id: string): Promise<CoreHistoryStore | null> {
  if (!HISTORY_STORE_ID_RE.test(id)) return null;
  const doc = (await ctx.tenant.compatGet(NS_HISTSTORE, id)) as StoredHistoryStore | null;
  return doc ? toCoreStore(doc) : null;
}

export async function getHistoryStore(ctx: HistoryCtx, id: string): Promise<CoreHistoryStore> {
  const store = await getHistoryStoreOrNull(ctx, id);
  if (!store) throw notFoundErr("history_store", id);
  return store;
}

export async function assertHistoryStoresExist(ctx: HistoryCtx, storeIds: readonly string[]): Promise<void> {
  for (const id of storeIds) {
    await getHistoryStore(ctx, id);
  }
}

export async function createHistoryStore(
  ctx: HistoryCtx,
  input: { name?: unknown; description?: unknown; metadata?: unknown; maxNameLength?: number },
): Promise<CoreHistoryStore> {
  const name = wrapValidation(() => validateStoreName(input.name, { required: false, maxLen: input.maxNameLength ?? 255 }));
  const description = wrapValidation(() => validateStoreDescription(input.description));
  const metadata = wrapValidation(() => validateStoreMetadata(input.metadata));
  const id = histStoreId();
  const now = new Date().toISOString();
  const doc: StoredHistoryStore = { id, name, description, metadata, createdAt: now, updatedAt: now };
  await ctx.tenant.compatPut(NS_HISTSTORE, id, doc);
  return toCoreStore(doc);
}

export async function updateHistoryStore(
  ctx: HistoryCtx,
  id: string,
  input: {
    name?: unknown;
    description?: unknown;
    metadata?: unknown;
    replaceMetadata?: boolean;
    allowClearName?: boolean;
    maxNameLength?: number;
  },
): Promise<CoreHistoryStore> {
  const existing = await getHistoryStore(ctx, id);
  const maxLen = input.maxNameLength ?? 255;
  const name =
    input.name === undefined
      ? existing.name
      : input.name === null
        ? input.allowClearName
          ? ""
          : existing.name
        : wrapValidation(() => validateStoreName(input.name, { required: true, maxLen }));
  const description =
    input.description === undefined ? existing.description : wrapValidation(() => validateStoreDescription(input.description));
  let metadata = existing.metadata;
  if (input.metadata !== undefined) {
    if (input.metadata === null) {
      if (input.replaceMetadata) metadata = {};
    } else {
      metadata = wrapValidation(() => validateStoreMetadata(input.metadata, input.replaceMetadata ? {} : existing.metadata));
    }
  }
  const now = new Date().toISOString();
  const doc: StoredHistoryStore = {
    id,
    name,
    description,
    metadata,
    createdAt: existing.createdAt,
    updatedAt: now,
  };
  await ctx.tenant.compatPut(NS_HISTSTORE, id, doc);
  return toCoreStore(doc);
}

export async function listHistoryStores(
  ctx: HistoryCtx,
  q: { limit: number; after?: string; afterId?: string | null; order?: "asc" | "desc" },
): Promise<{ stores: CoreHistoryStore[]; next: string | null }> {
  const page = await ctx.tenant.compatList(NS_HISTSTORE, {
    limit: q.limit,
    ...(q.after ? { after: q.after } : {}),
    ...(q.afterId ? { afterId: q.afterId } : {}),
    order: q.order ?? "desc",
  });
  return {
    stores: page.docs.map((d) => toCoreStore(d as StoredHistoryStore)),
    next: page.next ?? null,
  };
}

export async function deleteHistoryStore(ctx: HistoryCtx, id: string): Promise<{ id: string }> {
  await getHistoryStore(ctx, id);
  await ctx.tenant.compatDeleteByParent(NS_HISTSTORE_MEMBER, id);
  await ctx.tenant.compatDelete(NS_HISTSTORE, id);
  return { id };
}

// ---- membership (agents / sessions) ----

const memberDocId = (storeId: string, agentId: string) => `${storeId}:${agentId}`;

export async function attachAgentToHistoryStore(
  ctx: HistoryCtx,
  storeId: string,
  member: { agentId: string; agentKey: string; externalId?: string },
): Promise<CoreHistoryMember> {
  await getHistoryStore(ctx, storeId);
  const id = memberDocId(storeId, member.agentId);
  const doc: StoredHistoryMember = {
    id,
    storeId,
    agentId: member.agentId,
    agentKey: member.agentKey,
    ...(member.externalId ? { externalId: member.externalId } : {}),
    attachedAt: new Date().toISOString(),
  };
  await ctx.tenant.compatPut(NS_HISTSTORE_MEMBER, id, doc, storeId);
  return toCoreMember(doc);
}

export async function detachAgentFromHistoryStore(ctx: HistoryCtx, storeId: string, agentId: string): Promise<{ agentId: string }> {
  await getHistoryStore(ctx, storeId);
  const id = memberDocId(storeId, agentId);
  const existing = await ctx.tenant.compatGet(NS_HISTSTORE_MEMBER, id);
  if (!existing) throw notFoundErr("member", agentId);
  await ctx.tenant.compatDelete(NS_HISTSTORE_MEMBER, id);
  return { agentId };
}

/** Idempotent detach used when updating agent config: removes the membership row if present without failing if store/member is already gone. */
export async function detachAgentFromHistoryStoreIfPresent(ctx: HistoryCtx, storeId: string, agentId: string): Promise<void> {
  await ctx.tenant.compatDelete(NS_HISTSTORE_MEMBER, memberDocId(storeId, agentId));
}

export async function listHistoryStoreMembers(
  ctx: HistoryCtx,
  storeId: string,
  q: { limit: number; after?: string; afterId?: string | null; order?: "asc" | "desc" },
): Promise<{ members: CoreHistoryMember[]; next: string | null }> {
  await getHistoryStore(ctx, storeId);
  const page = await ctx.tenant.compatList(NS_HISTSTORE_MEMBER, {
    parent: storeId,
    limit: q.limit,
    ...(q.after ? { after: q.after } : {}),
    ...(q.afterId ? { afterId: q.afterId } : {}),
    order: q.order ?? "desc",
  });
  return {
    members: page.docs.map((d) => toCoreMember(d as StoredHistoryMember)),
    next: page.next ?? null,
  };
}

// ---- cross-session FTS5 search & read ----

export interface CrossSessionSearchHit extends HistorySearchHit {
  storeId: string;
  agentId: string;
  agentKey: string;
  externalId?: string;
}

export interface CrossSessionSearchQuery {
  query: string;
  limit?: number;
  role?: string;
  after?: string;
  before?: string;
  excludeAgentId?: string;
}

export async function searchHistoryStore(
  ctx: HistoryCtx,
  storeId: string,
  q: CrossSessionSearchQuery,
): Promise<{ hits: CrossSessionSearchHit[]; searchedAgents: number; skippedAgents: number }> {
  const query = typeof q.query === "string" ? q.query.trim() : "";
  if (!query) throw invalidErr("`query` is required", "query");
  const limit = Math.max(1, Math.min(30, Math.floor(q.limit ?? 10)));
  const { members } = await listHistoryStoreMembers(ctx, storeId, { limit: MAX_SEARCH_AGENTS, order: "desc" });
  const targets = q.excludeAgentId ? members.filter((m) => m.agentId !== q.excludeAgentId) : members;
  if (targets.length === 0) return { hits: [], searchedAgents: 0, skippedAgents: 0 };

  const allHits: CrossSessionSearchHit[] = [];
  let searchedAgents = 0;
  let skippedAgents = 0;
  let nextIdx = 0;
  await Promise.all(
    Array.from({ length: Math.min(SEARCH_CONCURRENCY, targets.length) }, async () => {
      while (nextIdx < targets.length) {
        const m = targets[nextIdx++]!;
        try {
          const res = await getAgentStub(ctx.env, m.agentId).searchTranscript({
            query,
            limit,
            ...(q.role ? { role: q.role } : {}),
            ...(q.after ? { after: q.after } : {}),
            ...(q.before ? { before: q.before } : {}),
          });
          searchedAgents++;
          for (const h of res.hits) {
            allHits.push({
              ...h,
              storeId,
              agentId: m.agentId,
              agentKey: m.agentKey,
              ...(m.externalId ? { externalId: m.externalId } : {}),
            });
          }
        } catch (err) {
          if (err instanceof HistoryToolError) throw err;
          skippedAgents++;
        }
      }
    }),
  );

  // SQLite FTS5 bm25() returns lower (more negative) scores for better matches.
  allHits.sort((a, b) => a.score - b.score || b.createdAt - a.createdAt);
  return { hits: allHits.slice(0, limit), searchedAgents, skippedAgents };
}

export async function readHistoryStoreAgent(
  ctx: HistoryCtx,
  storeId: string,
  agentId: string,
  args: { position?: number; runId?: string; before?: number; limit?: number; maxCharsPerMessage?: number },
): Promise<{ agentId: string; agentKey: string; externalId?: string; text: string }> {
  await getHistoryStore(ctx, storeId);
  const raw = (await ctx.tenant.compatGet(NS_HISTSTORE_MEMBER, memberDocId(storeId, agentId))) as StoredHistoryMember | null;
  if (!raw) throw notFoundErr("member", agentId);
  const member = toCoreMember(raw);
  const text = await getAgentStub(ctx.env, member.agentId).readTranscript(args);
  return {
    agentId: member.agentId,
    agentKey: member.agentKey,
    ...(member.externalId ? { externalId: member.externalId } : {}),
    text,
  };
}

// ---- shared REST / MCP projections & route helpers ----

export function formatHistoryStore(s: CoreHistoryStore): Json {
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    metadata: s.metadata,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

export function formatHistoryMember(m: CoreHistoryMember): Json {
  return {
    storeId: m.storeId,
    agentId: m.agentId,
    agentKey: m.agentKey,
    ...(m.externalId ? { externalId: m.externalId } : {}),
    attachedAt: m.attachedAt,
  };
}

export async function attachAgentRefToHistoryStore(
  ctx: HistoryCtx,
  storeId: string,
  input: { agentId?: unknown; agentKey?: unknown; externalId?: unknown },
): Promise<CoreHistoryMember> {
  const ref =
    typeof input.agentId === "string" && input.agentId.trim()
      ? input.agentId.trim()
      : typeof input.agentKey === "string" && input.agentKey.trim()
        ? input.agentKey.trim()
        : "";
  if (!ref) throw new ApiError(400, "invalid_request", "'agentId' or 'agentKey' is required");
  const resolved = await ctx.tenant.resolveAgent(ref);
  if (!resolved) throw new ApiError(404, "agent_not_found", `No agent '${ref}'`);
  return attachAgentToHistoryStore(ctx, storeId, {
    agentId: resolved.id,
    agentKey: resolved.key,
    ...(typeof input.externalId === "string" && input.externalId.trim() ? { externalId: input.externalId.trim() } : {}),
  });
}
