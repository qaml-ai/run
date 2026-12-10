/**
 * Core dreaming / consolidation jobs on camelRun.
 *
 * One sink type (`memory_store`), one behavior (branch -> edit on branch -> merge back -> dreamer conflict
 * resolution), and one durable runner shared by:
 * - Idle dreaming (`camelrun:dream` alarm on `AgentDO`)
 * - Manual agent dreaming (`POST /v2/agents/:id/dream`)
 * - Explicit dream jobs (`POST /v2/dreams`, plus thin CMA `/v1/dreams*` adapter)
 *
 * No Worker or DO `waitUntil` is used for the dream loop: `createDream` writes the job record to TenantDO and
 * enqueues a checkpointed SQLite alarm job on the runner `AgentDO` (the owning agent, or `dream-runner:<tenantId>`).
 */
import { getAgentStub } from "./agent/shared.ts";
import { randomId } from "./crypto.ts";
import { withFundingReport } from "./funding-guard.ts";
import { getHistoryStoreOrNull } from "./history-stores.ts";
import {
  AGENT_DEFAULT_STORE_PREFIX,
  getAgentDefaultMemoryStoreId,
  getStoreDocOrNull,
  type MemoryActor,
  type MemoryCtx,
} from "./memory-stores.ts";
import { assertModelNotRetired } from "./model-availability.ts";
import {
  assertModelCostResolved,
  assertPlatformModelPriced,
  concreteModelId,
  getModelContextWindow,
  parsePiModelRef,
  prefetchedCredentialsFor,
  resolveTenantByokProvider,
} from "./pi/models.ts";
import { assertPlatformFunds, requestsDefaultModel } from "./starter-credit.ts";
import { assertByokInfraFunds, platformCreditReserve } from "./tenant/shared.ts";
import type { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type Env, type ProviderCredentials } from "./types.ts";

type Tenant = ReturnType<typeof getTenantStub>;

export const NS_DREAM = "core.dream";
/** `<targetStoreId>:<sourceKey>` -> `{ seq?: number; versions?: Record<string, string>; updatedAt?: string }`. */
export const NS_DREAM_WATERMARK = "core.dream_watermark";
export const DREAM_ID_RE = /^drm_[A-Za-z0-9]{1,64}$/;
export const DREAM_RUNNER_PREFIX = "dream-runner:";

/**
 * Technical bound on conflict-resolution merge rounds so a heavily contended store cannot loop forever.
 */
export const MAX_DREAM_MERGE_ATTEMPTS = 3;

export interface DreamCtx {
  env: Env;
  tenantId: string;
  tenant: Tenant;
}

export type DreamStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export type DreamStopReason = "completed" | "budget" | "chunk_cap";

export type DreamTrigger = "job" | "agent_manual" | "agent_idle";

export type DreamInput =
  | { type: "memory_store"; memoryStoreId: string }
  | { type: "sessions"; agentIds: string[] }
  | { type: "history_store"; historyStoreId: string };

export interface DreamUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
}

export interface DreamErrorInfo {
  type: string;
  message: string;
}

export interface CoreDreamJob {
  id: string;
  status: DreamStatus;
  trigger: DreamTrigger;
  runnerAgentId: string;
  agentId: string | null;
  inputs: DreamInput[];
  /** Single sink type: always a core memory store ID (`memstore_...`). */
  targetStoreId: string;
  model: string;
  keyScope: string | null;
  instructions: string | null;
  budgetUsd: number | null;
  /** Audit trail of the camelFS branch -> edit -> merge lifecycle. */
  branchRef: string | null;
  baseCommit: string | null;
  dreamHead: string | null;
  mergeCommit: string | null;
  chunks: number;
  remaining: boolean;
  unprocessedChunks: number;
  unreadSessions: number;
  unreadNotes: number;
  stopReason: DreamStopReason | null;
  consolidatedThrough: Record<string, string | number>;
  usage: DreamUsage;
  error: DreamErrorInfo | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
}

export interface DreamJobSpec {
  id: string;
  tenantId: string;
  trigger: DreamTrigger;
  agentId: string | null;
  inputs: DreamInput[];
  targetStoreId: string;
  model: string;
  keyScope: string | null;
  instructions: string | null;
  budgetUsd: number | null;
  actor: MemoryActor;
  /** Set when triggered by idle dreaming so `last_dreamed_seq` advances on completion. */
  idleTargetSeq?: number;
}

export interface DreamWatermarkDoc {
  seq?: number;
  /** Per-note `path -> versionId` map for incremental memory-store consolidation. */
  versions?: Record<string, string>;
  maxUpdatedAt?: string;
}

export type DreamStoreErrorKind = "invalid_request" | "not_found" | "conflict";

export class DreamStoreError extends Error {
  readonly kind: DreamStoreErrorKind;
  readonly status: number;
  readonly resourceId?: string;
  readonly param?: string;

  constructor(
    kind: DreamStoreErrorKind,
    status: number,
    message: string,
    extra?: { resourceId?: string; param?: string },
  ) {
    super(message);
    this.name = "DreamStoreError";
    this.kind = kind;
    this.status = status;
    this.resourceId = extra?.resourceId;
    this.param = extra?.param;
  }
}

export function dreamErrorToApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (!(err instanceof DreamStoreError)) throw err;
  if (err.kind === "not_found") return new ApiError(404, "dream_not_found", err.message);
  if (err.kind === "conflict") return new ApiError(409, "conflict", err.message);
  return new ApiError(400, "invalid_request", err.message);
}

const invalidErr = (msg: string, param?: string) =>
  new DreamStoreError("invalid_request", 400, msg, param ? { param } : undefined);

const notFoundErr = (msg: string, id?: string) =>
  new DreamStoreError("not_found", 404, msg, id ? { resourceId: id } : undefined);

export function dreamRunnerAgentId(tenantId: string, agentId?: string | null): string {
  return agentId || `${DREAM_RUNNER_PREFIX}${tenantId}`;
}

export function emptyDreamUsage(): DreamUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: 0,
  };
}

export async function saveDreamDoc(ctx: DreamCtx, job: CoreDreamJob): Promise<void> {
  await ctx.tenant.compatPut(NS_DREAM, job.id, job as unknown as Record<string, unknown>);
}

export async function loadDreamDoc(ctx: DreamCtx, id: string): Promise<CoreDreamJob> {
  if (!DREAM_ID_RE.test(id)) throw notFoundErr(`Dream '${id}' not found`, id);
  const doc = (await ctx.tenant.compatGet(NS_DREAM, id)) as CoreDreamJob | null;
  if (!doc) throw notFoundErr(`Dream '${id}' not found`, id);
  return doc;
}

export async function getDream(ctx: DreamCtx, id: string): Promise<CoreDreamJob> {
  return loadDreamDoc(ctx, id);
}

export function dreamWatermarkKey(targetStoreId: string, sourceKey: string): string {
  return `${targetStoreId}:${sourceKey}`;
}

export async function readDreamWatermark(
  ctx: DreamCtx,
  targetStoreId: string,
  sourceKey: string,
): Promise<DreamWatermarkDoc | null> {
  const doc = await ctx.tenant.compatGet(NS_DREAM_WATERMARK, dreamWatermarkKey(targetStoreId, sourceKey));
  return doc ? (doc as unknown as DreamWatermarkDoc) : null;
}

export async function writeDreamWatermark(
  ctx: DreamCtx,
  targetStoreId: string,
  sourceKey: string,
  watermark: DreamWatermarkDoc,
): Promise<void> {
  await ctx.tenant.compatPut(
    NS_DREAM_WATERMARK,
    dreamWatermarkKey(targetStoreId, sourceKey),
    watermark as unknown as Record<string, unknown>,
    targetStoreId,
  );
}

/**
 * Checks BYOK vs platform credit admission before starting a dream job or model call.
 */
export async function checkDreamFunding(
  ctx: DreamCtx,
  model: string,
  keyScope: string | null = null,
): Promise<{ isByok: boolean; prefetchedCredentials?: Record<string, ProviderCredentials | null> }> {
  const mock = parsePiModelRef(model, ctx.env).provider === "mock";
  const resolved = await resolveTenantByokProvider(ctx.env, ctx.tenantId, model, undefined, keyScope);
  assertPlatformModelPriced(model, resolved.isByok, ctx.env);
  await assertModelCostResolved(ctx.env, ctx.tenantId, model, resolved.isByok);
  if (!mock && resolved.isByok && !platformCreditReserve(ctx.env, ctx.tenantId)) {
    await assertByokInfraFunds(ctx.env, ctx.tenantId);
  }
  if (!mock && !resolved.isByok && !platformCreditReserve(ctx.env, ctx.tenantId)) {
    const profile = await ctx.tenant.getProfile();
    await withFundingReport(
      ctx.env,
      { tenantId: ctx.tenantId, model, billing: "platform", surface: "run" },
      () => assertPlatformFunds(profile, model),
    );
  }
  return {
    isByok: resolved.isByok,
    prefetchedCredentials: prefetchedCredentialsFor(ctx.env, model, keyScope, resolved.prefetchedProvider),
  };
}

async function resolveStoreIdOrAgentAlias(
  ctx: DreamCtx,
  rawId: string,
  createIfMissing: boolean,
): Promise<string> {
  const trimmed = rawId.trim();
  if (!trimmed.startsWith(AGENT_DEFAULT_STORE_PREFIX)) {
    return trimmed;
  }
  const agentRef = trimmed.slice(AGENT_DEFAULT_STORE_PREFIX.length).trim();
  if (!agentRef) throw invalidErr(`Invalid memory store alias '${rawId}'`);
  const agent = await ctx.tenant.resolveAgent(agentRef);
  if (!agent) throw notFoundErr(`Agent '${agentRef}' not found`, agentRef);
  if (createIfMissing) {
    const ensured = await getAgentStub(ctx.env, agent.id).ensureDefaultMemoryStore();
    return ensured.store.id;
  }
  const existing = await getAgentDefaultMemoryStoreId(ctx, agent.id);
  if (!existing) {
    const ensured = await getAgentStub(ctx.env, agent.id).ensureDefaultMemoryStore();
    return ensured.store.id;
  }
  return existing;
}

export interface CreateDreamInput {
  inputs: DreamInput[];
  targetStoreId?: string | null;
  agentId?: string | null;
  model?: string | null;
  keyScope?: string | null;
  instructions?: string | null;
  budgetUsd?: number | null;
  trigger?: DreamTrigger;
  idleTargetSeq?: number;
  /** Skip enqueueing the alarm job (used when `runAgentDreamNow` drives the job immediately on the same AgentDO). */
  deferEnqueue?: boolean;
}

export async function createDream(
  ctx: DreamCtx,
  input: CreateDreamInput,
  actor: MemoryActor,
): Promise<CoreDreamJob> {
  if (!Array.isArray(input.inputs) || input.inputs.length === 0) {
    throw invalidErr("inputs must be a non-empty array", "inputs");
  }

  const memCtx: MemoryCtx = { env: ctx.env, tenantId: ctx.tenantId, tenant: ctx.tenant };
  const normalizedInputs: DreamInput[] = [];
  let firstInputStoreId: string | null = null;
  let singleSessionAgentId: string | null = null;
  let totalSessionAgents = 0;

  for (const item of input.inputs) {
    if (!item || typeof item !== "object") {
      throw invalidErr("Each entry in inputs must be an object", "inputs");
    }
    if (item.type === "memory_store") {
      if (typeof item.memoryStoreId !== "string" || !item.memoryStoreId.trim()) {
        throw invalidErr("memory_store input requires memoryStoreId", "inputs");
      }
      const storeId = await resolveStoreIdOrAgentAlias(ctx, item.memoryStoreId, false);
      const doc = await getStoreDocOrNull(memCtx, storeId);
      if (!doc) throw notFoundErr(`Memory store '${item.memoryStoreId}' not found`, item.memoryStoreId);
      if (doc.store.archived_at) {
        throw invalidErr(`Memory store '${storeId}' is archived and cannot be used as a dream input`);
      }
      if (!firstInputStoreId) firstInputStoreId = storeId;
      normalizedInputs.push({ type: "memory_store", memoryStoreId: storeId });
    } else if (item.type === "sessions") {
      if (!Array.isArray(item.agentIds) || item.agentIds.length === 0) {
        throw invalidErr("sessions input requires a non-empty agentIds array", "inputs");
      }
      const seen = new Set<string>();
      const resolvedIds: string[] = [];
      for (const rawAid of item.agentIds) {
        if (typeof rawAid !== "string" || !rawAid.trim()) {
          throw invalidErr("sessions.agentIds entries must be non-empty strings", "inputs");
        }
        const entry = await ctx.tenant.resolveAgent(rawAid.trim());
        if (!entry) throw notFoundErr(`Agent '${rawAid.trim()}' not found`, rawAid.trim());
        if (!seen.has(entry.id)) {
          seen.add(entry.id);
          resolvedIds.push(entry.id);
        }
      }
      totalSessionAgents += resolvedIds.length;
      if (resolvedIds.length === 1 && !singleSessionAgentId) singleSessionAgentId = resolvedIds[0]!;
      normalizedInputs.push({ type: "sessions", agentIds: resolvedIds });
    } else if (item.type === "history_store") {
      if (typeof item.historyStoreId !== "string" || !item.historyStoreId.trim()) {
        throw invalidErr("history_store input requires historyStoreId", "inputs");
      }
      const histId = item.historyStoreId.trim();
      const histStore = await getHistoryStoreOrNull({ env: ctx.env, tenantId: ctx.tenantId, tenant: ctx.tenant }, histId);
      if (!histStore) {
        throw new ApiError(404, "history_store_not_found", `History store '${histId}' not found`);
      }
      normalizedInputs.push({ type: "history_store", historyStoreId: histStore.id });
    } else {
      throw invalidErr(`Unsupported dream input type '${String((item as { type?: unknown }).type)}'`, "inputs");
    }
  }

  let resolvedAgentId: string | null = null;
  if (input.agentId && input.agentId.trim()) {
    const entry = await ctx.tenant.resolveAgent(input.agentId.trim());
    if (!entry) throw notFoundErr(`Agent '${input.agentId.trim()}' not found`, input.agentId.trim());
    resolvedAgentId = entry.id;
  }

  let targetStoreId: string;
  if (input.targetStoreId && input.targetStoreId.trim()) {
    targetStoreId = await resolveStoreIdOrAgentAlias(ctx, input.targetStoreId, true);
    const targetDoc = await getStoreDocOrNull(memCtx, targetStoreId);
    if (!targetDoc) throw notFoundErr(`Target memory store '${input.targetStoreId}' not found`, input.targetStoreId);
    if (targetDoc.store.archived_at) {
      throw invalidErr(`Target memory store '${targetStoreId}' is archived and cannot be modified`);
    }
  } else if (resolvedAgentId) {
    const ensured = await getAgentStub(ctx.env, resolvedAgentId).ensureDefaultMemoryStore();
    targetStoreId = ensured.store.id;
  } else if (firstInputStoreId) {
    targetStoreId = firstInputStoreId;
  } else if (totalSessionAgents === 1 && singleSessionAgentId) {
    resolvedAgentId = singleSessionAgentId;
    const ensured = await getAgentStub(ctx.env, singleSessionAgentId).ensureDefaultMemoryStore();
    targetStoreId = ensured.store.id;
  } else {
    throw invalidErr("targetStoreId or agentId is required when inputs contain no memory_store", "targetStoreId");
  }

  const rawModel = typeof input.model === "string" && input.model.trim() ? input.model.trim() : "camelrun/default";
  const resolvedModel = requestsDefaultModel(rawModel)
    ? concreteModelId((await ctx.tenant.getMe()).defaultModel, ctx.env)
    : concreteModelId(rawModel, ctx.env);
  assertModelNotRetired(resolvedModel, ctx.env);

  const modelRef = parsePiModelRef(resolvedModel, ctx.env);
  const contextWindow = getModelContextWindow(resolvedModel) ?? (modelRef.provider === "mock" ? 128_000 : null);
  if (!contextWindow) {
    throw new ApiError(502, "dream_model_window_unknown", `Dreaming needs the context window of ${resolvedModel}, which is not known`);
  }

  const keyScope = input.keyScope?.trim() || null;
  await checkDreamFunding(ctx, resolvedModel, keyScope);

  let instructions: string | null = null;
  if (input.instructions !== undefined && input.instructions !== null) {
    if (typeof input.instructions !== "string") throw invalidErr("instructions must be a string", "instructions");
    instructions = input.instructions;
  }

  let budgetUsd: number | null = null;
  if (input.budgetUsd !== undefined && input.budgetUsd !== null) {
    if (typeof input.budgetUsd !== "number" || !Number.isFinite(input.budgetUsd) || input.budgetUsd <= 0) {
      throw invalidErr("budgetUsd must be a positive number", "budgetUsd");
    }
    budgetUsd = input.budgetUsd;
  }

  const id = randomId("drm", 12);
  const now = new Date().toISOString();
  const runnerAgentId = dreamRunnerAgentId(ctx.tenantId, resolvedAgentId);
  const trigger: DreamTrigger = input.trigger ?? "job";

  const job: CoreDreamJob = {
    id,
    status: "pending",
    trigger,
    runnerAgentId,
    agentId: resolvedAgentId,
    inputs: normalizedInputs,
    targetStoreId,
    model: resolvedModel,
    keyScope,
    instructions,
    budgetUsd,
    branchRef: null,
    baseCommit: null,
    dreamHead: null,
    mergeCommit: null,
    chunks: 0,
    remaining: false,
    unprocessedChunks: 0,
    unreadSessions: 0,
    unreadNotes: 0,
    stopReason: null,
    consolidatedThrough: {},
    usage: emptyDreamUsage(),
    error: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    endedAt: null,
  };

  await saveDreamDoc(ctx, job);

  const spec: DreamJobSpec = {
    id,
    tenantId: ctx.tenantId,
    trigger,
    agentId: resolvedAgentId,
    inputs: normalizedInputs,
    targetStoreId,
    model: resolvedModel,
    keyScope,
    instructions,
    budgetUsd,
    actor,
    ...(input.idleTargetSeq !== undefined ? { idleTargetSeq: input.idleTargetSeq } : {}),
  };

  if (!input.deferEnqueue) {
    await getAgentStub(ctx.env, runnerAgentId).enqueueDreamJob(spec);
  }

  return job;
}

export async function cancelDream(ctx: DreamCtx, id: string): Promise<CoreDreamJob> {
  const doc = await loadDreamDoc(ctx, id);
  if (doc.status === "cancelled") return doc;
  if (doc.status === "completed" || doc.status === "failed") {
    throw invalidErr(`Dream '${id}' is already ${doc.status} and cannot be cancelled`);
  }
  const now = new Date().toISOString();
  const next: CoreDreamJob = { ...doc, status: "cancelled", updatedAt: now, endedAt: doc.endedAt ?? now };
  await saveDreamDoc(ctx, next);
  await getAgentStub(ctx.env, doc.runnerAgentId).cancelLocalDreamJob(id);
  return next;
}

export async function archiveDream(ctx: DreamCtx, id: string): Promise<CoreDreamJob> {
  const doc = await loadDreamDoc(ctx, id);
  if (doc.archivedAt) return doc;
  if (doc.status === "pending" || doc.status === "running") {
    throw invalidErr(`Dream '${id}' is ${doc.status}; cancel it or wait for it to finish before archiving`);
  }
  const now = new Date().toISOString();
  const next: CoreDreamJob = { ...doc, archivedAt: now, updatedAt: now };
  await saveDreamDoc(ctx, next);
  return next;
}

function parseTime(raw: string, name: string): number {
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throw invalidErr(`${name} must be an RFC 3339 time`, name);
  return ms;
}

export interface ListDreamsQuery {
  limit: number;
  after?: string;
  includeArchived?: boolean;
  statuses?: string[];
  createdGt?: string;
  createdLt?: string;
  createdGte?: string;
  createdLte?: string;
}

const VALID_STATUSES = new Set<string>(["pending", "running", "completed", "failed", "cancelled"]);

export async function listDreams(ctx: DreamCtx, q: ListDreamsQuery): Promise<{ dreams: CoreDreamJob[]; next: string | null }> {
  const gt = q.createdGt ? parseTime(q.createdGt, "createdGt") : null;
  const lt = q.createdLt ? parseTime(q.createdLt, "createdLt") : null;
  const gte = q.createdGte ? parseTime(q.createdGte, "createdGte") : null;
  const lte = q.createdLte ? parseTime(q.createdLte, "createdLte") : null;
  const statusSet = q.statuses && q.statuses.length > 0 ? new Set(q.statuses) : null;
  if (statusSet) {
    for (const st of statusSet) {
      if (!VALID_STATUSES.has(st)) {
        throw invalidErr(`Invalid status '${st}'; expected one of pending, running, completed, failed, cancelled`, "statuses");
      }
    }
  }
  const includeArchived = q.includeArchived ?? false;
  const dreams: CoreDreamJob[] = [];
  let after = q.after;
  let next: string | null = null;
  for (let i = 0; i < 20 && dreams.length < q.limit; i++) {
    const page = await ctx.tenant.compatList(NS_DREAM, { limit: q.limit - dreams.length, after, order: "desc" });
    for (const raw of page.docs) {
      const d = raw as unknown as CoreDreamJob;
      const t = Date.parse(d.createdAt);
      if (!includeArchived && d.archivedAt) continue;
      if (statusSet && !statusSet.has(d.status)) continue;
      if (gt !== null && !(t > gt)) continue;
      if (lt !== null && !(t < lt)) continue;
      if (gte !== null && t < gte) continue;
      if (lte !== null && t > lte) continue;
      dreams.push(d);
    }
    next = page.next ?? null;
    after = page.next ?? undefined;
    if (!page.next) break;
  }
  return { dreams, next };
}

// ---- shared REST / MCP input parsing & projections ----

export function formatDream(d: CoreDreamJob): Record<string, unknown> {
  return {
    id: d.id,
    status: d.status,
    trigger: d.trigger,
    agentId: d.agentId,
    inputs: d.inputs,
    targetStoreId: d.targetStoreId,
    model: d.model,
    instructions: d.instructions,
    budgetUsd: d.budgetUsd,
    branchRef: d.branchRef,
    baseCommit: d.baseCommit,
    dreamHead: d.dreamHead,
    mergeCommit: d.mergeCommit,
    chunks: d.chunks,
    remaining: Boolean(d.remaining),
    unprocessedChunks: d.unprocessedChunks ?? 0,
    unreadSessions: d.unreadSessions ?? 0,
    unreadNotes: d.unreadNotes ?? 0,
    stopReason: d.stopReason ?? null,
    consolidatedThrough: d.consolidatedThrough,
    usage: d.usage,
    error: d.error,
    archivedAt: d.archivedAt,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    endedAt: d.endedAt,
  };
}

export function parseDreamInputs(raw: unknown): DreamInput[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ApiError(400, "invalid_request", "'inputs' must be a non-empty array");
  }
  const out: DreamInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ApiError(400, "invalid_request", "Each entry in 'inputs' must be an object");
    }
    const o = item as Record<string, unknown>;
    if (o.type === "memory_store") {
      if (typeof o.memoryStoreId !== "string" || !o.memoryStoreId.trim()) {
        throw new ApiError(400, "invalid_request", "memory_store input requires 'memoryStoreId'");
      }
      out.push({ type: "memory_store", memoryStoreId: o.memoryStoreId.trim() });
    } else if (o.type === "sessions") {
      if (!Array.isArray(o.agentIds) || o.agentIds.length === 0) {
        throw new ApiError(400, "invalid_request", "sessions input requires a non-empty 'agentIds' array");
      }
      const agentIds = (o.agentIds as unknown[]).map((a) => {
        if (typeof a !== "string" || !a.trim()) {
          throw new ApiError(400, "invalid_request", "sessions.agentIds must contain non-empty strings");
        }
        return a.trim();
      });
      out.push({ type: "sessions", agentIds });
    } else if (o.type === "agent") {
      if (typeof o.agentId !== "string" || !o.agentId.trim()) {
        throw new ApiError(400, "invalid_request", "agent input requires 'agentId'");
      }
      out.push({ type: "sessions", agentIds: [o.agentId.trim()] });
    } else if (o.type === "history_store") {
      if (typeof o.historyStoreId !== "string" || !o.historyStoreId.trim()) {
        throw new ApiError(400, "invalid_request", "history_store input requires 'historyStoreId'");
      }
      out.push({ type: "history_store", historyStoreId: o.historyStoreId.trim() });
    } else {
      throw new ApiError(400, "invalid_request", `Unsupported dream input type '${String(o.type)}'`);
    }
  }
  return out;
}
