/**
 * Core dream jobs on camelRun (TenantDO job records + `dream-core.ts` chunked consolidation into core memory stores).
 *
 * Generalizes dreaming beyond a single agent's `/workspace/MEMORY.md` (`POST /v2/agents/:id/dream` + idle alarms,
 * which keep working unchanged) into first-class asynchronous consolidation jobs shared by:
 * - Native v2 API (`/v2/dreams*`)
 * - Claude Managed Agents adapter (`compat/anthropic/dreams.ts`, `/v1/dreams*`)
 *
 * Reuses `dream-core.ts` prompts, chunking, budget math, `cleanMemoryDoc`, `DREAM_MAX_CHUNKS`, `completePiModel`,
 * platform credit / BYOK admission, and `settleUsageNow` billing.
 */
import { getAgentStub } from "./agent/shared.ts";
import { randomId } from "./crypto.ts";
import { withFundingReport } from "./funding-guard.ts";
import { getHistoryStoreOrNull, listHistoryStoreMembers } from "./history-stores.ts";
import {
  createMemoryStore,
  getStoreDocOrNull,
  listMemoriesByPath,
  upsertMemoryByPath,
  type CoreMemory,
  type CoreMemoryPrefix,
  type MemoryActor,
  type MemoryCtx,
} from "./memory-stores.ts";
import { assertModelNotRetired } from "./model-availability.ts";
import {
  cleanMemoryDoc,
  DREAM_MAX_CHUNKS,
  dreamChunkBudgetChars,
  dreamChunks,
  dreamItemLine,
  dreamMemoryStoreSystemPrompt,
  dreamMemoryStoreUserPrompt,
} from "./pi/dream-core.ts";
import {
  assertModelCostResolved,
  assertPlatformModelPriced,
  completePiModel,
  concreteModelId,
  getModelContextWindow,
  parsePiModelRef,
  resolveTenantByokProvider,
} from "./pi/models.ts";
import { settleUsageNow } from "./settlement.ts";
import { assertPlatformFunds, requestsDefaultModel } from "./starter-credit.ts";
import { assertByokInfraFunds, platformCreditReserve } from "./tenant/shared.ts";
import type { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type Env, type ProviderCredentials } from "./types.ts";

type Json = Record<string, unknown>;
type Tenant = ReturnType<typeof getTenantStub>;

export const NS_DREAM = "core.dream";
export const DREAM_ID_RE = /^drm_[A-Za-z0-9]{1,64}$/;
const MAX_INPUTS = 16;
const MAX_AGENTS_PER_INPUT = 100;
const MAX_INSTRUCTIONS_LEN = 16_384;
const CONSOLIDATED_PATH = "/MEMORY.md";

export interface DreamCtx {
  env: Env;
  tenantId: string;
  tenant: Tenant;
}

export type DreamStatus = "pending" | "running" | "completed" | "failed" | "canceled";

export type DreamInput =
  | { type: "memory_store"; memoryStoreId: string }
  | { type: "agents"; agentIds: string[]; sessionIds?: string[] }
  | { type: "history_store"; historyStoreId: string };

export type DreamOutputBehavior =
  | { type: "create_new" }
  | { type: "update_existing"; memoryStoreId?: string };

export interface DreamOutput {
  type: "memory_store";
  memoryStoreId: string;
}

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
  inputs: DreamInput[];
  model: string;
  /** Original model identifier supplied by caller (e.g. `claude-sonnet-5-5` for CMA). */
  modelDisplayId: string;
  modelSpeed: "standard" | "fast";
  instructions: string | null;
  outputBehavior: DreamOutputBehavior;
  outputs: DreamOutput[];
  budgetUsd: number | null;
  chunks: number;
  usage: DreamUsage;
  error: DreamErrorInfo | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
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

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZabcdefghijkmnopqrstuvwxyz";
let idCounter = 0;

export function dreamId(): string {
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
  return `drm_01${time}${counter}${rand}`;
}

async function loadDreamDoc(ctx: DreamCtx, id: string): Promise<CoreDreamJob> {
  if (!DREAM_ID_RE.test(id)) throw notFoundErr(`Dream '${id}' not found`, id);
  const doc = (await ctx.tenant.compatGet(NS_DREAM, id)) as CoreDreamJob | null;
  if (!doc) throw notFoundErr(`Dream '${id}' not found`, id);
  return doc;
}

async function saveDreamDoc(ctx: DreamCtx, doc: CoreDreamJob): Promise<void> {
  await ctx.tenant.compatPut(NS_DREAM, doc.id, doc as unknown as Json);
}

export async function getDream(ctx: DreamCtx, id: string): Promise<CoreDreamJob> {
  return loadDreamDoc(ctx, id);
}

export interface CreateDreamInput {
  inputs: DreamInput[];
  model: string;
  modelDisplayId?: string;
  modelSpeed?: "standard" | "fast";
  instructions?: string | null;
  outputBehavior?: DreamOutputBehavior;
  budgetUsd?: number | null;
}

export async function createDream(
  ctx: DreamCtx,
  exec: Pick<ExecutionContext, "waitUntil">,
  input: CreateDreamInput,
  actor: MemoryActor,
): Promise<CoreDreamJob> {
  if (!Array.isArray(input.inputs) || input.inputs.length < 1 || input.inputs.length > MAX_INPUTS) {
    throw invalidErr(`inputs must contain 1 to ${MAX_INPUTS} entries`, "inputs");
  }
  const instructions =
    input.instructions === undefined || input.instructions === null
      ? null
      : typeof input.instructions === "string"
        ? input.instructions.length <= MAX_INSTRUCTIONS_LEN
          ? input.instructions
          : (() => {
              throw invalidErr(`instructions must be at most ${MAX_INSTRUCTIONS_LEN} characters`, "instructions");
            })()
        : (() => {
            throw invalidErr("instructions must be a string", "instructions");
          })();

  const budgetUsd =
    input.budgetUsd === undefined || input.budgetUsd === null
      ? null
      : typeof input.budgetUsd === "number" && Number.isFinite(input.budgetUsd) && input.budgetUsd > 0
        ? input.budgetUsd
        : (() => {
            throw invalidErr("budgetUsd must be a positive number", "budgetUsd");
          })();

  const outputBehavior: DreamOutputBehavior = input.outputBehavior ?? { type: "create_new" };
  if (outputBehavior.type !== "create_new" && outputBehavior.type !== "update_existing") {
    throw invalidErr("outputBehavior.type must be 'create_new' or 'update_existing'", "outputBehavior");
  }

  // Validate every input exists in this tenant and is usable before creating the job.
  const memCtx: MemoryCtx = { env: ctx.env, tenantId: ctx.tenantId, tenant: ctx.tenant };
  let firstInputStoreId: string | null = null;
  for (const item of input.inputs) {
    if (item.type === "memory_store") {
      const store = await getStoreDocOrNull(memCtx, item.memoryStoreId);
      if (!store) throw notFoundErr(`Memory store '${item.memoryStoreId}' not found`, item.memoryStoreId);
      if (store.store.archived_at) {
        throw invalidErr(`Memory store '${item.memoryStoreId}' is archived and cannot be used as a dream input`, "inputs");
      }
      if (!firstInputStoreId) firstInputStoreId = item.memoryStoreId;
    } else if (item.type === "history_store") {
      const hs = await getHistoryStoreOrNull({ env: ctx.env, tenantId: ctx.tenantId, tenant: ctx.tenant }, item.historyStoreId);
      if (!hs) throw notFoundErr(`History store '${item.historyStoreId}' not found`, item.historyStoreId);
    } else if (item.type === "agents") {
      if (!Array.isArray(item.agentIds) || item.agentIds.length < 1 || item.agentIds.length > MAX_AGENTS_PER_INPUT) {
        throw invalidErr(`agents input must include 1 to ${MAX_AGENTS_PER_INPUT} agent ids`, "inputs");
      }
      for (const aid of item.agentIds) {
        const resolved = await ctx.tenant.resolveAgent(aid);
        if (!resolved) throw notFoundErr(`Agent '${aid}' not found`, aid);
      }
    }
  }

  if (outputBehavior.type === "update_existing") {
    const targetId = outputBehavior.memoryStoreId ?? firstInputStoreId;
    if (!targetId) {
      throw invalidErr("update_existing requires an input memory_store or explicit memoryStoreId", "outputBehavior");
    }
    const target = await getStoreDocOrNull(memCtx, targetId);
    if (!target) throw notFoundErr(`Memory store '${targetId}' not found`, targetId);
    if (target.store.archived_at) {
      throw invalidErr(`Target memory store '${targetId}' is archived`, "outputBehavior");
    }
  }

  let requestedModel = input.model.trim();
  if (!requestedModel || requestedModel.length > 256) {
    throw invalidErr("model must be a string of 1 to 256 characters", "model");
  }
  if (requestsDefaultModel(requestedModel)) {
    requestedModel = (await ctx.tenant.getMe()).defaultModel;
  }
  const resolvedModel = concreteModelId(requestedModel, ctx.env);
  assertModelNotRetired(resolvedModel, ctx.env);
  const ref = parsePiModelRef(resolvedModel, ctx.env);
  if (ref.provider !== "mock") {
    const contextWindow = getModelContextWindow(resolvedModel);
    if (!contextWindow) {
      throw new ApiError(502, "dream_model_window_unknown", `Dreaming needs the context window of ${resolvedModel}, which is not known`);
    }
  }

  const now = new Date().toISOString();
  const id = dreamId();
  const job: CoreDreamJob = {
    id,
    status: "pending",
    inputs: input.inputs,
    model: resolvedModel,
    modelDisplayId: input.modelDisplayId ?? input.model,
    modelSpeed: input.modelSpeed ?? "standard",
    instructions,
    outputBehavior,
    outputs: [],
    budgetUsd,
    chunks: 0,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0 },
    error: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    endedAt: null,
  };
  await saveDreamDoc(ctx, job);
  exec.waitUntil(executeDreamJob(ctx, id, actor));
  return job;
}

async function isCanceled(ctx: DreamCtx, id: string): Promise<boolean> {
  const fresh = (await ctx.tenant.compatGet(NS_DREAM, id)) as CoreDreamJob | null;
  return !fresh || fresh.status === "canceled";
}

async function executeDreamJob(ctx: DreamCtx, id: string, actor: MemoryActor): Promise<void> {
  const memCtx: MemoryCtx = { env: ctx.env, tenantId: ctx.tenantId, tenant: ctx.tenant };
  let job = (await ctx.tenant.compatGet(NS_DREAM, id)) as CoreDreamJob | null;
  if (!job || job.status !== "pending") return;

  job = { ...job, status: "running", updatedAt: new Date().toISOString() };
  await saveDreamDoc(ctx, job);

  try {
    // 1. Resolve model credentials & platform credit admission
    const ref = parsePiModelRef(job.model, ctx.env);
    let isByok = false;
    let prefetchedCredentials: Record<string, ProviderCredentials | null> | undefined;
    if (ref.provider !== "mock") {
      const resolved = await resolveTenantByokProvider(ctx.env, ctx.tenantId, job.model, undefined, null);
      isByok = resolved.isByok;
      prefetchedCredentials = { [ref.provider]: resolved.prefetchedProvider?.credentials ?? null };
      const profile = await ctx.tenant.getProfile();
      if (isByok && !platformCreditReserve(ctx.env, ctx.tenantId)) {
        await assertByokInfraFunds(ctx.env, ctx.tenantId, profile?.balanceUsd);
      }
      if (!isByok) {
        await withFundingReport(ctx.env, { tenantId: ctx.tenantId, model: job.model, billing: "platform", surface: "dream_job" }, () =>
          assertPlatformFunds(profile, job!.model, Boolean(platformCreditReserve(ctx.env, ctx.tenantId))),
        );
      }
      assertPlatformModelPriced(job.model, isByok, ctx.env);
      await assertModelCostResolved(ctx.env, ctx.tenantId, job.model, isByok);
    }

    if (await isCanceled(ctx, id)) return;

    // 2. Collect input lines from all sources
    const sourceLines: string[] = [];
    let firstInputStoreId: string | null = null;
    let firstInputMemories: CoreMemory[] = [];
    for (const item of job.inputs) {
      if (item.type === "memory_store") {
        const listed = await listMemoriesByPath(memCtx, item.memoryStoreId, { limit: 20, includeContent: true });
        const mems = listed.items.filter((x): x is CoreMemory => !(x as CoreMemoryPrefix).prefix);
        if (!firstInputStoreId) {
          firstInputStoreId = item.memoryStoreId;
          firstInputMemories = mems;
        }
        for (const m of mems) {
          if (m.content && m.content.trim()) {
            sourceLines.push(`[memory ${m.path}]\n${m.content.trim()}`);
          }
        }
      } else if (item.type === "agents" || item.type === "history_store") {
        let agentIds: string[];
        if (item.type === "agents") {
          agentIds = item.agentIds;
        } else {
          const members = await listHistoryStoreMembers({ env: ctx.env, tenantId: ctx.tenantId, tenant: ctx.tenant }, item.historyStoreId, { limit: 20 });
          agentIds = members.members.map((m) => m.agentId);
        }
        for (const aid of agentIds) {
          const hist = await getAgentStub(ctx.env, aid).getHistory({ limit: 100 }).catch(() => null);
          if (!hist) continue;
          for (const msg of hist.messages) {
            const c = msg.content as { text?: string; toolName?: string } | undefined;
            const text = typeof c?.text === "string" ? c.text : "";
            if (!text.trim() || (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "tool")) continue;
            sourceLines.push(
              dreamItemLine({
                seq: msg.seq,
                role: msg.role,
                createdAt: msg.createdAt,
                text,
                toolName: c?.toolName,
              }),
            );
          }
        }
      }
    }

    if (await isCanceled(ctx, id)) return;

    // 3. Resolve or create the output memory store and record it on the job
    let outputStoreId: string;
    if (job.outputBehavior.type === "update_existing") {
      outputStoreId = job.outputBehavior.memoryStoreId ?? firstInputStoreId!;
    } else {
      const srcDoc = firstInputStoreId ? await getStoreDocOrNull(memCtx, firstInputStoreId) : null;
      const baseName = srcDoc?.store.name ? `${srcDoc.store.name} (dream)` : `Dream ${job.id}`;
      const created = await createMemoryStore(memCtx, {
        name: baseName.slice(0, 255),
        description: `Consolidated by dream ${job.id}`,
        metadata: { dream_id: job.id },
      });
      outputStoreId = created.id;
      for (const m of firstInputMemories) {
        if (m.path !== CONSOLIDATED_PATH && m.content !== null) {
          await upsertMemoryByPath(memCtx, outputStoreId, { path: m.path, content: m.content }, actor).catch(() => {});
        }
      }
    }

    job = { ...job, outputs: [{ type: "memory_store", memoryStoreId: outputStoreId }], updatedAt: new Date().toISOString() };
    await saveDreamDoc(ctx, job);

    if (await isCanceled(ctx, id)) return;

    // 4. Chunked consolidation reusing `dream-core.ts`
    const existingConsolidated = firstInputMemories.find((m) => m.path === CONSOLIDATED_PATH)?.content ?? "";
    const contextWindow = getModelContextWindow(job.model) ?? 128_000;
    const budget = dreamChunkBudgetChars({ contextWindow, maxTokens: 16_000 }, existingConsolidated.length);
    const allChunks = dreamChunks(sourceLines, budget);
    const chunks = allChunks.slice(0, DREAM_MAX_CHUNKS);
    const more = allChunks.length > chunks.length;

    let memory = existingConsolidated;
    const systemPrompt = dreamMemoryStoreSystemPrompt(job.instructions);
    for (let i = 0; i < chunks.length; i++) {
      if (await isCanceled(ctx, id)) return;
      const completion = await completePiModel({
        env: ctx.env,
        tenantId: ctx.tenantId,
        agentId: job.id,
        definitionSlug: "",
        billingMode: isByok ? "byok" : "platform",
        model: job.model,
        keyScope: null,
        prefetchedCredentials,
        instructions: systemPrompt,
        messages: [
          {
            role: "user",
            content: dreamMemoryStoreUserPrompt(memory, chunks[i]!, i + 1, chunks.length, more),
            timestamp: Date.now(),
          },
        ],
      });

      const chunkCostUsd = isByok ? 0 : completion.costUsd;
      if (completion.inputTokens > 0 || completion.outputTokens > 0 || chunkCostUsd > 0) {
        await settleUsageNow(
          ctx.env,
          ctx.tenantId,
          {
            refId: `dream:${job.id}:${i}:${randomId("drm", 6)}`,
            responseCount: 1,
            model: job.model,
            inputTokens: completion.inputTokens,
            outputTokens: completion.outputTokens,
            cacheReadTokens: completion.cacheReadTokens ?? 0,
            vmMs: 0,
            costUsd: chunkCostUsd,
            note: `Dream ${job.id}`,
            ...(isByok ? { byok: true } : {}),
          },
          `Dream ${job.id}`,
        ).catch(() => {});
      }

      const nextDoc = cleanMemoryDoc(completion.text);
      if (nextDoc) memory = nextDoc;

      const latest = (await ctx.tenant.compatGet(NS_DREAM, id)) as CoreDreamJob | null;
      if (!latest) return;
      job = {
        ...latest,
        chunks: latest.chunks + 1,
        usage: {
          inputTokens: latest.usage.inputTokens + completion.inputTokens,
          outputTokens: latest.usage.outputTokens + completion.outputTokens,
          cacheReadTokens: latest.usage.cacheReadTokens + (completion.cacheReadTokens ?? 0),
          cacheCreationTokens: latest.usage.cacheCreationTokens,
          costUsd: Number((latest.usage.costUsd + completion.costUsd).toFixed(8)),
        },
        updatedAt: new Date().toISOString(),
      };
      await saveDreamDoc(ctx, job);
      if (job.status === "canceled") return;
      if (job.budgetUsd !== null && job.usage.costUsd >= job.budgetUsd) break;
    }

    if (await isCanceled(ctx, id)) return;

    const finalDoc = (memory.trim() || "# Consolidated Memory") + "\n";
    await upsertMemoryByPath(memCtx, outputStoreId, { path: CONSOLIDATED_PATH, content: finalDoc }, actor);

    const latest = (await ctx.tenant.compatGet(NS_DREAM, id)) as CoreDreamJob | null;
    if (!latest || latest.status === "canceled") return;
    const endedAt = new Date().toISOString();
    await saveDreamDoc(ctx, { ...latest, status: "completed", updatedAt: endedAt, endedAt });
  } catch (err) {
    const latest = (await ctx.tenant.compatGet(NS_DREAM, id)) as CoreDreamJob | null;
    if (!latest || latest.status === "canceled") return;
    const endedAt = new Date().toISOString();
    const api = err instanceof ApiError ? err : null;
    await saveDreamDoc(ctx, {
      ...latest,
      status: "failed",
      error: {
        type: api?.code ?? "internal_error",
        message: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
      },
      updatedAt: endedAt,
      endedAt,
    }).catch(() => {});
  }
}

export async function cancelDream(ctx: DreamCtx, id: string): Promise<CoreDreamJob> {
  const doc = await loadDreamDoc(ctx, id);
  if (doc.status === "canceled") return doc;
  if (doc.status === "completed" || doc.status === "failed") {
    throw invalidErr(`Dream '${id}' is already ${doc.status} and cannot be canceled`);
  }
  const now = new Date().toISOString();
  const next: CoreDreamJob = { ...doc, status: "canceled", updatedAt: now, endedAt: doc.endedAt ?? now };
  await saveDreamDoc(ctx, next);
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

const VALID_STATUSES = new Set<string>(["pending", "running", "completed", "failed", "canceled"]);

export async function listDreams(ctx: DreamCtx, q: ListDreamsQuery): Promise<{ dreams: CoreDreamJob[]; next: string | null }> {
  const gt = q.createdGt ? parseTime(q.createdGt, "created_at[gt]") : null;
  const lt = q.createdLt ? parseTime(q.createdLt, "created_at[lt]") : null;
  const gte = q.createdGte ? parseTime(q.createdGte, "created_at[gte]") : null;
  const lte = q.createdLte ? parseTime(q.createdLte, "created_at[lte]") : null;
  const statusSet = q.statuses && q.statuses.length > 0 ? new Set(q.statuses) : null;
  if (statusSet) {
    for (const st of statusSet) {
      if (!VALID_STATUSES.has(st)) {
        throw invalidErr(`Invalid status '${st}'; expected one of pending, running, completed, failed, canceled`, "statuses");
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
