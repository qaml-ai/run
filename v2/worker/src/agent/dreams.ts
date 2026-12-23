/**
 * Checkpointed AgentDO alarm runner for unified dreaming (`v2/worker/src/dreams.ts`).
 *
 * One consolidation runner shared by:
 * - Idle dreaming (`camelrun:dream` alarm -> `startIdleAgentDream`)
 * - Manual agent dreaming (`POST /v2/agents/:id/dream` -> `runAgentDreamNow`)
 * - Explicit dream jobs (`POST /v2/dreams` and CMA `/v1/dreams` -> `enqueueDreamJob`)
 *
 * Durability invariants:
 * - Zero Worker or DO `waitUntil` for the dream loop: every phase and chunk is persisted in SQLite (`dream_jobs`,
 *   `dream_chunks`) and driven by `AlarmJobs` (`camelrun_dream_step`).
 * - Deterministic billing `refId`: `dream:${job.id}:${i}` per chunk, `dream:${job.id}:merge:${attempt}` per conflict
 *   resolution. Written synchronously into `settlements` inside the chunk-completion transaction, with the settlement
 *   alarm pre-armed before delivery and zero swallowed `.catch(() => {})`.
 * - Single behavior (no core modes): branch target store at `refs/dreams/<job.id>` -> edit on branch -> 3-way merge
 *   back into target store -> dreamer-led conflict resolution on concurrent main edits (never holding `withStoreLock`
 *   across an LLM call).
 */
import type { Agent } from "./context.ts";
import { getAgentStub } from "./shared.ts";
import { ensureDefaultMemoryStore, readDefaultMemoryStoreId, readMemoryMounts } from "./workspace.ts";
import { CamelFsClient } from "../camelfs.ts";
import {
  checkDreamFunding,
  createDream,
  emptyDreamUsage,
  MAX_DREAM_MERGE_ATTEMPTS,
  NS_DREAM,
  readDreamWatermark,
  saveDreamDoc,
  writeDreamWatermark,
  type CoreDreamJob,
  type DreamJobSpec,
  type DreamStopReason,
  type DreamUsage,
  type DreamWatermarkDoc,
} from "../dreams.ts";
import { listHistoryStoreMembers, type HistoryCtx } from "../history-stores.ts";
import type { AlarmJobOutcome } from "../lib/alarm-jobs.ts";
import { assertWorkspaceWritable } from "../lib/workspace-access.ts";
import {
  DEFAULT_MEMORY_FILE_PATH,
  getMemoryByPath,
  isAgentWorkspaceMemoryImported,
  listMemoriesByPath,
  loadStoreDoc,
  mergeDreamBranchIntoStore,
  normalizeMemoryPath,
  readStoreFileAt,
  readStoreTreeAt,
  upsertMemoryByPath,
  WORKSPACE_MEMORY_FILE_PATH,
  type CoreMemory,
  type CoreMemoryPrefix,
  type MemoryCtx,
} from "../memory-stores.ts";
import { parsePiModelRef, storedModelId } from "../model-ids.ts";
import {
  DREAM_MAX_CHUNKS,
  dreamChunkBudgetChars,
  dreamChunks,
  dreamConflictSystemPrompt,
  dreamConflictUserPrompt,
  dreamItemLine,
  dreamStoreSystemPrompt,
  dreamStoreUserPrompt,
  parseDreamBranchEdits,
  parseDreamConflictResolutions,
} from "../pi/dream-core.ts";
import { EMPTY_STOP_ERROR, extractAssistantText } from "../pi/length-guard.ts";
import { streamPiModel, getModelContextWindow, type MeteredResponse } from "../pi/models.ts";
import { deliverDueSettlements, enqueueSettlement, settlementDueAt } from "../pi/settlement-outbox.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { ApiError, extractApiError } from "../types.ts";

export const DREAM_STEP_JOB_FN = "camelrun_dream_step";
export const DREAM_SETTLEMENT_JOB = "camelrun:dream_settlements";
export const DREAM_SETTLEMENT_JOB_FN = "camelrun_dream_settlements";

const dreamStepJobId = (jobId: string) => `dream_step:${jobId}`;

/** Per-DO in-memory guard so an alarm wake and a synchronous driver never step the same job simultaneously. */
const activeDreamSteps = new Set<string>();

type DreamPhase = "prepare" | "chunk" | "merge" | "resolve_conflict" | "done";

type DreamJobRow = {
  id: string;
  tenant_id: string;
  status: string;
  phase: string;
  spec_json: string;
  branch_ref: string | null;
  base_commit: string | null;
  dream_head: string | null;
  merge_commit: string | null;
  total_chunks: number;
  next_chunk: number;
  remaining: number;
  unprocessed_chunks: number;
  unread_sessions: number;
  unread_notes: number;
  stop_reason: string | null;
  plan_overflow_json: string | null;
  merge_attempts: number;
  conflict_paths_json: string | null;
  watermarks_json: string;
  usage_json: string;
  error_json: string | null;
  created_at: number;
  updated_at: number;
  ended_at: number | null;
};

type DreamChunkRow = {
  job_id: string;
  chunk_index: number;
  kind: string;
  status: string;
  lines_json: string;
  watermarks_json: string | null;
  meta_json: string | null;
  response_text: string | null;
  ref_id: string;
  commit_hash: string | null;
  usage_json: string | null;
  error_text: string | null;
};

interface DreamChunkMeta {
  agentIds: string[];
  noteCount: number;
}

interface DreamPlanOverflow {
  more: boolean;
  overflowChunks: number;
  overflowAgents: string[];
  overflowNotes: number;
}

interface PendingWatermarks {
  /** Agent `agentId` -> highest seq included in this pass. */
  agentSeqs: Record<string, number>;
  /** Memory store `storeId` -> per-path versionId map + maxUpdatedAt for notes included in this pass. */
  storeWatermarks: Record<string, { versions: Record<string, string>; maxUpdatedAt: string }>;
}

interface ConflictState {
  mainHead: string;
  paths: string[];
}

const ensuredDreamTablesGen = new WeakMap<Agent, number>();

/**
 * Lazily creates `dream_jobs` and `dream_chunks` in this AgentDO's SQLite database so agents that never
 * run dream jobs pay zero extra schema writes on boot.
 */
function ensureDreamTables(t: Agent): SqlStorage {
  const sql = t.ctx.storage.sql;
  if (ensuredDreamTablesGen.get(t) === t.storageGeneration) return sql;
  sql.exec(`
    CREATE TABLE IF NOT EXISTS dream_jobs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      status TEXT NOT NULL,
      phase TEXT NOT NULL,
      spec_json TEXT NOT NULL,
      branch_ref TEXT,
      base_commit TEXT,
      dream_head TEXT,
      merge_commit TEXT,
      total_chunks INTEGER NOT NULL DEFAULT 0,
      next_chunk INTEGER NOT NULL DEFAULT 0,
      remaining INTEGER NOT NULL DEFAULT 0,
      unprocessed_chunks INTEGER NOT NULL DEFAULT 0,
      unread_sessions INTEGER NOT NULL DEFAULT 0,
      unread_notes INTEGER NOT NULL DEFAULT 0,
      stop_reason TEXT,
      plan_overflow_json TEXT,
      merge_attempts INTEGER NOT NULL DEFAULT 0,
      conflict_paths_json TEXT,
      watermarks_json TEXT NOT NULL DEFAULT '{}',
      usage_json TEXT NOT NULL DEFAULT '{"inputTokens":0,"outputTokens":0,"cacheReadTokens":0,"cacheCreationTokens":0,"costUsd":0}',
      error_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      ended_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS dream_chunks (
      job_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'consolidate',
      status TEXT NOT NULL DEFAULT 'pending',
      lines_json TEXT NOT NULL,
      watermarks_json TEXT,
      meta_json TEXT,
      response_text TEXT,
      ref_id TEXT NOT NULL,
      commit_hash TEXT,
      usage_json TEXT,
      error_text TEXT,
      created_at INTEGER NOT NULL,
      completed_at INTEGER,
      PRIMARY KEY (job_id, chunk_index)
    );
  `);
  // Expand existing DO SQLite schemas safely with guarded ALTER TABLE ADD COLUMN.
  const jobCols = new Set(sql.exec<{ name: string }>("PRAGMA table_info(dream_jobs)").toArray().map((c) => c.name));
  if (!jobCols.has("unprocessed_chunks")) sql.exec("ALTER TABLE dream_jobs ADD COLUMN unprocessed_chunks INTEGER NOT NULL DEFAULT 0");
  if (!jobCols.has("unread_sessions")) sql.exec("ALTER TABLE dream_jobs ADD COLUMN unread_sessions INTEGER NOT NULL DEFAULT 0");
  if (!jobCols.has("unread_notes")) sql.exec("ALTER TABLE dream_jobs ADD COLUMN unread_notes INTEGER NOT NULL DEFAULT 0");
  if (!jobCols.has("stop_reason")) sql.exec("ALTER TABLE dream_jobs ADD COLUMN stop_reason TEXT");
  if (!jobCols.has("plan_overflow_json")) sql.exec("ALTER TABLE dream_jobs ADD COLUMN plan_overflow_json TEXT");

  const chunkCols = new Set(sql.exec<{ name: string }>("PRAGMA table_info(dream_chunks)").toArray().map((c) => c.name));
  if (!chunkCols.has("watermarks_json")) sql.exec("ALTER TABLE dream_chunks ADD COLUMN watermarks_json TEXT");
  if (!chunkCols.has("meta_json")) sql.exec("ALTER TABLE dream_chunks ADD COLUMN meta_json TEXT");
  if (!chunkCols.has("response_text")) sql.exec("ALTER TABLE dream_chunks ADD COLUMN response_text TEXT");
  ensuredDreamTablesGen.set(t, t.storageGeneration);
  return sql;
}

/** True when this AgentDO has a pending or running dream job (reads nothing if tables were never created). */
export function hasActiveDreamJob(sql: SqlStorage): boolean {
  if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dream_jobs'").toArray().length === 0) {
    return false;
  }
  return sql.exec("SELECT 1 FROM dream_jobs WHERE status IN ('pending', 'running') LIMIT 1").toArray().length > 0;
}

/** Earliest epoch ms when the next idle dream pass may fire after a partial (`remaining: true`) pass. */
export function readDreamIdleCooldownUntil(t: Agent): number {
  const raw = t.ctx.storage.sql
    .exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'dream_idle_cooldown_until' LIMIT 1`)
    .toArray()[0]?.v;
  const n = Number(raw ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function readLocalDreamRow(sql: SqlStorage, jobId: string): DreamJobRow | null {
  return sql
    .exec<DreamJobRow>(
      `SELECT id, tenant_id, status, phase, spec_json, branch_ref, base_commit, dream_head, merge_commit,
              total_chunks, next_chunk, remaining, unprocessed_chunks, unread_sessions, unread_notes,
              stop_reason, plan_overflow_json, merge_attempts, conflict_paths_json, watermarks_json,
              usage_json, error_json, created_at, updated_at, ended_at
         FROM dream_jobs WHERE id = ?1`,
      jobId,
    )
    .toArray()[0] ?? null;
}

function cloneWatermarks(wm: PendingWatermarks): PendingWatermarks {
  const storeWatermarks: PendingWatermarks["storeWatermarks"] = {};
  for (const [sid, info] of Object.entries(wm.storeWatermarks)) {
    storeWatermarks[sid] = {
      versions: { ...info.versions },
      maxUpdatedAt: info.maxUpdatedAt,
    };
  }
  return {
    agentSeqs: { ...wm.agentSeqs },
    storeWatermarks,
  };
}

function parsePlanOverflow(raw: string | null, fallbackMore: boolean): DreamPlanOverflow {
  if (raw) {
    try {
      const p = JSON.parse(raw) as Partial<DreamPlanOverflow>;
      return {
        more: Boolean(p.more),
        overflowChunks: Number(p.overflowChunks ?? 0),
        overflowAgents: Array.isArray(p.overflowAgents) ? p.overflowAgents.filter((a): a is string => typeof a === "string") : [],
        overflowNotes: Number(p.overflowNotes ?? 0),
      };
    } catch {
      // fall through
    }
  }
  return { more: fallbackMore, overflowChunks: fallbackMore ? 1 : 0, overflowAgents: [], overflowNotes: 0 };
}

function effectiveOverflowChunks(overflow: DreamPlanOverflow): number {
  return overflow.more ? Math.max(overflow.overflowChunks, 1) : overflow.overflowChunks;
}

function setRuntimeKv(sql: SqlStorage, key: string, value: string): void {
  sql.exec(
    `INSERT INTO runtime_kv (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
    key,
    value,
  );
}

function parseChunkMeta(raw: string | null): DreamChunkMeta {
  if (!raw) return { agentIds: [], noteCount: 0 };
  try {
    const p = JSON.parse(raw) as Partial<DreamChunkMeta>;
    return {
      agentIds: Array.isArray(p.agentIds) ? p.agentIds.filter((a): a is string => typeof a === "string") : [],
      noteCount: Number(p.noteCount ?? 0),
    };
  } catch {
    return { agentIds: [], noteCount: 0 };
  }
}

function parseUsage(raw: string): DreamUsage {
  try {
    const parsed = JSON.parse(raw) as Partial<DreamUsage>;
    return {
      inputTokens: Number(parsed.inputTokens ?? 0),
      outputTokens: Number(parsed.outputTokens ?? 0),
      cacheReadTokens: Number(parsed.cacheReadTokens ?? 0),
      cacheCreationTokens: Number(parsed.cacheCreationTokens ?? 0),
      costUsd: Number(parsed.costUsd ?? 0),
    };
  } catch {
    return emptyDreamUsage();
  }
}

function parseWatermarks(raw: string): PendingWatermarks {
  try {
    const p = JSON.parse(raw) as Partial<PendingWatermarks>;
    return {
      agentSeqs: p.agentSeqs ?? {},
      storeWatermarks: p.storeWatermarks ?? {},
    };
  } catch {
    return { agentSeqs: {}, storeWatermarks: {} };
  }
}

function summarizeConsolidatedThrough(wm: PendingWatermarks): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [aid, seq] of Object.entries(wm.agentSeqs)) {
    out[`agent:${aid}`] = seq;
  }
  for (const [sid, info] of Object.entries(wm.storeWatermarks)) {
    if (info.maxUpdatedAt) out[`memory_store:${sid}`] = info.maxUpdatedAt;
  }
  return out;
}

/** Pre-arms the settlement retry alarm before attempting immediate settlement delivery (never swallowed). */
async function armSettlementAlarm(t: Agent): Promise<void> {
  if (t.destroying) return;
  if (t.readConfigOrNull()) {
    await t.scheduleNextAlarm();
    return;
  }
  const due = settlementDueAt(t.ctx.storage.sql);
  if (due !== null) {
    await t.alarmJobs.push({
      id: DREAM_SETTLEMENT_JOB,
      fn: DREAM_SETTLEMENT_JOB_FN,
      time: Math.max(Date.now() + 250, due),
      retry: "retry",
    });
  }
}

/** Drains due settlements on an unconfigured dream-runner AgentDO and re-arms if any remain. */
export async function drainDreamRunnerSettlements(t: Agent): Promise<AlarmJobOutcome> {
  if (t.destroying) return;
  const generation = t.storageGeneration;
  await deliverDueSettlements(
    t.env,
    t.ctx.storage.sql,
    Date.now(),
    () => t.destroying || t.storageGeneration !== generation,
  );
  if (t.destroying || t.storageGeneration !== generation) return;
  const due = settlementDueAt(t.ctx.storage.sql);
  return due !== null ? { rescheduleAt: Math.max(Date.now() + 250, due) } : undefined;
}

/**
 * Enqueues a checkpointed dream job into this AgentDO's SQLite database and arms its durable alarm job.
 * Zero `waitUntil`: the row and alarm are committed before returning.
 */
export async function enqueueDreamJob(t: Agent, spec: DreamJobSpec): Promise<{ id: string; queued: true }> {
  t.ensureSql();
  const sql = ensureDreamTables(t);
  const now = Date.now();
  sql.exec(
    `INSERT OR IGNORE INTO dream_jobs
      (id, tenant_id, status, phase, spec_json, total_chunks, next_chunk, remaining, merge_attempts, watermarks_json, usage_json, created_at, updated_at)
     VALUES (?1, ?2, 'pending', 'prepare', ?3, 0, 0, 0, 0, '{}', ?4, ?5, ?5)`,
    spec.id,
    spec.tenantId,
    JSON.stringify(spec),
    JSON.stringify(emptyDreamUsage()),
    now,
  );
  await t.alarmJobs.push({
    id: dreamStepJobId(spec.id),
    fn: DREAM_STEP_JOB_FN,
    time: now,
    payload: { jobId: spec.id },
    retry: "retry",
  });
  return { id: spec.id, queued: true };
}

/** Cancels a local checkpointed dream job and removes its pending alarm step. */
export async function cancelLocalDreamJob(t: Agent, jobId: string): Promise<{ cancelled: boolean }> {
  t.ensureSql();
  const sql = ensureDreamTables(t);
  const row = readLocalDreamRow(sql, jobId);
  await t.alarmJobs.cancel(dreamStepJobId(jobId));
  if (!row) return { cancelled: false };
  if (row.status === "completed" || row.status === "failed" || row.status === "cancelled") {
    return { cancelled: row.status === "cancelled" };
  }
  const now = Date.now();
  sql.exec(
    `UPDATE dream_jobs SET status = 'cancelled', phase = 'done', updated_at = ?1, ended_at = COALESCE(ended_at, ?1) WHERE id = ?2`,
    now,
    jobId,
  );
  return { cancelled: true };
}

/** Inspects local SQLite checkpoint rows (used by tests to verify durability & per-chunk checkpoints). */
export async function inspectLocalDreamJob(t: Agent, jobId: string): Promise<{
  job: DreamJobRow | null;
  chunks: DreamChunkRow[];
}> {
  t.ensureSql();
  const sql = ensureDreamTables(t);
  const job = readLocalDreamRow(sql, jobId);
  const chunks = sql
    .exec<DreamChunkRow>(
      `SELECT job_id, chunk_index, kind, status, lines_json, watermarks_json, meta_json, response_text, ref_id, commit_hash, usage_json, error_text
         FROM dream_chunks WHERE job_id = ?1 ORDER BY chunk_index ASC`,
      jobId,
    )
    .toArray();
  return { job, chunks };
}

async function syncJobToTenant(
  t: Agent,
  tenantId: string,
  jobId: string,
  patch: Partial<CoreDreamJob>,
): Promise<CoreDreamJob | null> {
  const tenant = getTenantStub(t.env, tenantId);
  const cur = (await tenant.compatGet(NS_DREAM, jobId)) as CoreDreamJob | null;
  if (!cur) return null;
  if (cur.status === "cancelled") return cur;
  const next: CoreDreamJob = {
    ...cur,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  await saveDreamDoc({ env: t.env, tenantId, tenant }, next);
  return next;
}

async function isJobCancelled(t: Agent, tenantId: string, jobId: string): Promise<boolean> {
  const row = t.ctx.storage.sql
    .exec<{ status: string }>(`SELECT status FROM dream_jobs WHERE id = ?1`, jobId)
    .toArray()[0];
  if (!row || row.status === "cancelled") return true;
  const tenant = getTenantStub(t.env, tenantId);
  const doc = (await tenant.compatGet(NS_DREAM, jobId)) as CoreDreamJob | null;
  if (!doc || doc.status === "cancelled") {
    const now = Date.now();
    t.ctx.storage.sql.exec(
      `UPDATE dream_jobs SET status = 'cancelled', phase = 'done', updated_at = ?1, ended_at = COALESCE(ended_at, ?1) WHERE id = ?2`,
      now,
      jobId,
    );
    return true;
  }
  return false;
}

function readLocalConsolidatedThrough(t: Agent): number {
  return Number(
    t.ctx.storage.sql
      .exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'dream_consolidated_through' LIMIT 1`)
      .toArray()[0]?.v ?? 0,
  );
}

interface TaggedLine {
  line: string;
  agentId?: string;
  seq?: number;
  storeId?: string;
  path?: string;
  versionId?: string;
  updatedAt?: string;
}

/**
 * Paginates every unseen note and verbatim message from all dream inputs (never truncating to 20 memories
 * or 100 messages). Stops once `budget * DREAM_MAX_CHUNKS` characters have been collected for this pass,
 * recording `more = true` so subsequent passes continue cleanly from the watermark.
 */
async function collectDreamLines(
  t: Agent,
  spec: DreamJobSpec,
  budget: number,
): Promise<{
  chunks: string[][];
  chunkWatermarks: PendingWatermarks[];
  chunkMeta: DreamChunkMeta[];
  overflow: DreamPlanOverflow;
  watermarks: PendingWatermarks;
}> {
  const tenant = getTenantStub(t.env, spec.tenantId);
  const dreamCtx = { env: t.env, tenantId: spec.tenantId, tenant };
  const memCtx: MemoryCtx = { env: t.env, tenantId: spec.tenantId, tenant };
  const histCtx: HistoryCtx = { env: t.env, tenantId: spec.tenantId, tenant };
  const localCfg = t.readConfigOrNull();
  const localDefaultStoreId = readDefaultMemoryStoreId(t);
  const maxPassChars = budget * DREAM_MAX_CHUNKS;

  const tagged: TaggedLine[] = [];
  let totalChars = 0;
  let more = false;
  const existingStoreWatermarks = new Map<string, DreamWatermarkDoc>();
  const visitedAgents = new Set<string>();

  const collectAgentHistory = async (aid: string): Promise<void> => {
    if (more || visitedAgents.has(aid)) return;
    visitedAgents.add(aid);
    const isSelfDefault =
      Boolean(localCfg && localCfg.id === aid) &&
      (spec.targetStoreId === localDefaultStoreId || spec.agentId === aid);
    let doneThrough = 0;
    if (isSelfDefault) {
      doneThrough = readLocalConsolidatedThrough(t);
    } else {
      const wm = await readDreamWatermark(dreamCtx, spec.targetStoreId, `agent:${aid}`);
      doneThrough = Number(wm?.seq ?? 0);
    }

    // Paginate full verbatim history (including compacted turns and tool calls) via `getHistory` until exhausted.
    const readHistoryPage =
      localCfg && localCfg.id === aid
        ? (after: number) => t.getHistory({ after, limit: 200 })
        : (after: number) => getAgentStub(t.env, aid).getHistory({ after, limit: 200 });
    let after = doneThrough;
    for (;;) {
      let page: Awaited<ReturnType<typeof readHistoryPage>>;
      try {
        page = await readHistoryPage(after);
      } catch (err) {
        // A member agent deleted after being attached to a history store is skipped cleanly.
        if (extractApiError(err)?.status === 404) break;
        throw err;
      }
      if (!page.messages.length) break;
      for (const m of page.messages) {
        if (m.seq <= after) continue;
        const c = m.content as {
          text?: string;
          toolCalls?: Array<{ name: string; argumentsJson: string }>;
          toolName?: string;
        };
        let text = c.text ?? "";
        if (m.role === "assistant" && c.toolCalls?.length) {
          text = [text, ...c.toolCalls.map((tc) => `[tool call ${tc.name}] ${tc.argumentsJson.slice(0, 500)}`)].filter(Boolean).join("\n");
        }
        if (!text.trim() || (m.role !== "user" && m.role !== "assistant" && m.role !== "tool")) continue;
        const line = dreamItemLine({
          seq: m.seq,
          role: m.role,
          createdAt: m.createdAt,
          text,
          toolName: c.toolName,
        });
        tagged.push({ line, agentId: aid, seq: m.seq });
        totalChars += line.length + 2;
      }
      if (page.nextAfter <= after || page.messages.length < 200) break;
      after = page.nextAfter;
      if (totalChars > maxPassChars) {
        more = true;
        break;
      }
    }
  };

  for (const input of spec.inputs) {
    if (more) break;
    if (input.type === "memory_store") {
      const wm = (await readDreamWatermark(dreamCtx, spec.targetStoreId, `store:${input.memoryStoreId}`)) ?? {};
      existingStoreWatermarks.set(input.memoryStoreId, wm);
      const seenVersions = wm.versions ?? {};
      let pageCursor: string | undefined;
      for (;;) {
        const page = await listMemoriesByPath(memCtx, input.memoryStoreId, {
          limit: 20,
          page: pageCursor,
          includeContent: true,
        });
        for (const item of page.items) {
          if ((item as CoreMemoryPrefix).prefix) continue;
          const m = item as CoreMemory;
          // When consolidating the target store itself, `/MEMORY.md` is already provided as `<memory>`.
          if (input.memoryStoreId === spec.targetStoreId && m.path === DEFAULT_MEMORY_FILE_PATH) continue;
          // Skip notes already consolidated at this exact version.
          if (seenVersions[m.path] === m.versionId) continue;
          const line = `[memory ${m.path} (${m.updatedAt})]:\n${m.content ?? ""}`;
          tagged.push({
            line,
            storeId: input.memoryStoreId,
            path: m.path,
            versionId: m.versionId,
            updatedAt: m.updatedAt,
          });
          totalChars += line.length + 2;
          if (totalChars > maxPassChars) {
            more = true;
            break;
          }
        }
        if (more || !page.nextPage) break;
        pageCursor = page.nextPage;
      }
    } else if (input.type === "sessions") {
      for (const aid of input.agentIds) {
        if (more) break;
        await collectAgentHistory(aid);
      }
    } else if (input.type === "history_store") {
      // Paginate every attached member of the history store read-only (no membership side effects).
      let memberCursor: string | undefined;
      for (;;) {
        const page = await listHistoryStoreMembers(histCtx, input.historyStoreId, {
          limit: 100,
          after: memberCursor,
          order: "asc",
        });
        for (const member of page.members) {
          if (more) break;
          await collectAgentHistory(member.agentId);
        }
        if (more || !page.next) break;
        memberCursor = page.next;
      }
    }
  }

  const allChunks = dreamChunks(tagged.map((x) => x.line), budget);
  const chunks = allChunks.slice(0, DREAM_MAX_CHUNKS);
  const overflowChunks = Math.max(0, allChunks.length - chunks.length);
  more ||= overflowChunks > 0;

  // Compute cumulative watermarks per chunk so merge advances the cursor ONLY through chunks that actually committed.
  const cumulative: PendingWatermarks = { agentSeqs: {}, storeWatermarks: {} };
  const chunkWatermarks: PendingWatermarks[] = [];
  const chunkMeta: DreamChunkMeta[] = [];
  let offset = 0;
  for (const chunk of chunks) {
    const chunkAgents = new Set<string>();
    let chunkNotes = 0;
    for (let j = 0; j < chunk.length; j++) {
      const item = tagged[offset + j]!;
      if (item.agentId && item.seq !== undefined) {
        cumulative.agentSeqs[item.agentId] = Math.max(cumulative.agentSeqs[item.agentId] ?? 0, item.seq);
        chunkAgents.add(item.agentId);
      }
      if (item.storeId && item.path && item.versionId) {
        const prev = existingStoreWatermarks.get(item.storeId);
        const entry =
          cumulative.storeWatermarks[item.storeId] ?? {
            versions: { ...(prev?.versions ?? {}) },
            maxUpdatedAt: prev?.maxUpdatedAt ?? "",
          };
        entry.versions[item.path] = item.versionId;
        if (item.updatedAt && item.updatedAt > entry.maxUpdatedAt) {
          entry.maxUpdatedAt = item.updatedAt;
        }
        cumulative.storeWatermarks[item.storeId] = entry;
        chunkNotes += 1;
      }
    }
    offset += chunk.length;
    chunkWatermarks.push(cloneWatermarks(cumulative));
    chunkMeta.push({ agentIds: [...chunkAgents], noteCount: chunkNotes });
  }

  // Track overflow items beyond DREAM_MAX_CHUNKS for honest unread counts.
  const overflowAgents = new Set<string>();
  let overflowNotes = 0;
  for (let i = offset; i < tagged.length; i++) {
    const item = tagged[i]!;
    if (item.agentId) overflowAgents.add(item.agentId);
    if (item.storeId) overflowNotes += 1;
  }

  return {
    chunks,
    chunkWatermarks,
    chunkMeta,
    overflow: {
      more,
      overflowChunks,
      overflowAgents: [...overflowAgents],
      overflowNotes,
    },
    watermarks: cloneWatermarks(cumulative),
  };
}

interface DreamCharge {
  tenantId: string;
  model: string;
  agentId: string | null;
  refId: string;
  completion: MeteredResponse;
  isByok: boolean;
  note: string;
}

/**
 * Durably records a dream LLM call's usage into AgentDO's `settlements` outbox inside a SQLite transaction,
 * pre-arms the retry alarm, and attempts immediate delivery without swallowing errors.
 */
async function settleDreamCallDurably(
  t: Agent,
  opts: DreamCharge & { onInTx: () => void },
): Promise<void> {
  const sql = t.ctx.storage.sql;
  const dreamCostUsd = opts.isByok ? 0 : opts.completion.costUsd;
  const now = Date.now();
  const billable =
    opts.completion.inputTokens > 0 || opts.completion.outputTokens > 0 || dreamCostUsd > 0;
  const pendingCost = (opts.completion.costPending || opts.completion.costUnknown) && !opts.isByok;

  t.ctx.storage.transactionSync(() => {
    if (pendingCost) {
      enqueueSettlement(
        sql,
        {
          refId: `${opts.refId}:pending`,
          tenantId: opts.tenantId,
          kind: "pending_cost",
          input: {
            model: opts.model,
            inputTokens: 0,
            outputTokens: 0,
            vmMs: 0,
            costUsd: 0,
            generationId: opts.completion.costPending?.generationId ?? null,
            note: opts.note,
            ...(opts.agentId ? { agentId: opts.agentId } : {}),
          },
        },
        now,
      );
    }
    if (billable) {
      enqueueSettlement(
        sql,
        {
          refId: opts.refId,
          tenantId: opts.tenantId,
          kind: "dream",
          input: {
            responseCount: 0,
            model: opts.model,
            inputTokens: opts.completion.inputTokens,
            outputTokens: opts.completion.outputTokens,
            cacheReadTokens: opts.completion.cacheReadTokens,
            vmMs: 0,
            costUsd: dreamCostUsd,
            ...(opts.completion.costSource ? { costSource: opts.completion.costSource } : {}),
            note: opts.note,
            ...(opts.agentId ? { agentId: opts.agentId } : {}),
            ...(opts.isByok ? { byok: true } : {}),
          },
        },
        now,
      );
    }
    opts.onInTx();
  });

  // Pre-arm the settlement alarm BEFORE attempting immediate flush so eviction mid-flush never strands an owed row.
  await armSettlementAlarm(t);

  const generation = t.storageGeneration;
  const stopping = () => t.destroying || t.storageGeneration !== generation;
  if (billable) {
    await deliverDueSettlements(t.env, sql, Date.now(), stopping, { refId: opts.refId });
  }
  if (pendingCost) {
    await deliverDueSettlements(t.env, sql, Date.now(), stopping, { refId: `${opts.refId}:pending` });
  }
}

function accumulateDreamUsage(
  cur: DreamUsage,
  completion: MeteredResponse,
  isByok: boolean,
): { nextUsage: DreamUsage; chunkUsageJson: string } {
  const cost = isByok ? 0 : completion.costUsd;
  const cacheReadTokens = completion.cacheReadTokens ?? 0;
  return {
    nextUsage: {
      inputTokens: cur.inputTokens + completion.inputTokens,
      outputTokens: cur.outputTokens + completion.outputTokens,
      cacheReadTokens: cur.cacheReadTokens + cacheReadTokens,
      cacheCreationTokens: cur.cacheCreationTokens,
      costUsd: Number((cur.costUsd + cost).toFixed(8)),
    },
    chunkUsageJson: JSON.stringify({
      inputTokens: completion.inputTokens,
      outputTokens: completion.outputTokens,
      cacheReadTokens,
      costUsd: cost,
    }),
  };
}

async function runAndSettleDreamModelCall(
  t: Agent,
  params: {
    dreamCtx: { env: Agent["env"]; tenantId: string; tenant: ReturnType<typeof getTenantStub> };
    spec: DreamJobSpec;
    row: DreamJobRow;
    refId: string;
    note: string;
    curUsage: DreamUsage;
    instructions: string;
    buildUserContent: () => Promise<string>;
    onBilledInTx: (text: string, chunkUsageJson: string, nextUsage: DreamUsage) => void;
  },
): Promise<{ text: string; usage: DreamUsage } | null> {
  const { dreamCtx, spec, row } = params;
  const jobId = row.id;
  const funding = await checkDreamFunding(dreamCtx, spec.model, spec.keyScope);
  if (await isJobCancelled(t, spec.tenantId, jobId)) return null;

  const userContent = await params.buildUserContent();
  const stream = streamPiModel({
    env: t.env,
    tenantId: spec.tenantId,
    agentId: spec.agentId ?? `dream:${jobId}`,
    definitionSlug: "",
    billingMode: funding.isByok ? "byok" : "platform",
    model: spec.model,
    keyScope: spec.keyScope,
    prefetchedCredentials: funding.prefetchedCredentials,
    instructions: params.instructions,
    messages: [{ role: "user", content: userContent, timestamp: Date.now() }],
  });

  const charge = {
    tenantId: spec.tenantId, model: spec.model, agentId: spec.agentId,
    refId: params.refId, isByok: funding.isByok, note: params.note,
  };
  let completion: MeteredResponse | undefined;
  try {
    for await (const chunk of stream) {
      if (chunk.type === "metered" || chunk.type === "done") completion = chunk;
    }
  } catch (err) {
    if (!completion) throw err;
    // MONEY: V2-L33. Commit the failed status and the debt together. Never checkpoint
    // the failed response as a billed chunk that could be resumed and written to memory.
    const failure = completion.message.errorMessage === EMPTY_STOP_ERROR
      ? new ApiError(502, "dream_empty", "The model answered an empty consolidation. Nothing was written.")
      : err;
    await failDreamJob(t, row, failure, { ...charge, completion });
    return null;
  }
  if (!completion) throw new ApiError(502, "model_error", "Model stream ended without a terminal message");
  const text = extractAssistantText(completion.message);
  const { nextUsage, chunkUsageJson } = accumulateDreamUsage(params.curUsage, completion, funding.isByok);
  // MONEY: settle durably before committing or completing the step so crashes never double-bill.
  await settleDreamCallDurably(t, {
    ...charge, completion,
    onInTx: () => params.onBilledInTx(text, chunkUsageJson, nextUsage),
  });

  if (await isJobCancelled(t, spec.tenantId, jobId)) {
    await syncJobToTenant(t, spec.tenantId, jobId, { usage: nextUsage });
    return null;
  }
  return { text, usage: nextUsage };
}

async function failDreamJob(
  t: Agent, row: DreamJobRow, err: unknown,
  charge?: DreamCharge,
): Promise<void> {
  const sql = t.ctx.storage.sql;
  const now = Date.now();
  const api = err instanceof ApiError ? err : null;
  const errorInfo = {
    type: api?.code ?? "dream_failed",
    message: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
    ...(api?.starterCreditModel ? { starterCreditModel: api.starterCreditModel } : {}),
  };
  const overflow = parsePlanOverflow(row.plan_overflow_json, row.remaining === 1);
  const overflowCount = effectiveOverflowChunks(overflow);
  // Nothing merged on a failed job: every planned chunk remains unprocessed and no watermark advances.
  const unprocessedChunks = row.total_chunks + overflowCount;
  const remaining = unprocessedChunks > 0 || overflow.more;
  const usage = charge
    ? accumulateDreamUsage(parseUsage(row.usage_json), charge.completion, charge.isByok).nextUsage
    : undefined;
  const markFailed = () => {
    sql.exec(
      `UPDATE dream_jobs
          SET status = 'failed',
              phase = 'done',
              remaining = ?1,
              unprocessed_chunks = ?2,
              stop_reason = NULL,
              error_json = ?3,
              updated_at = ?4,
              ended_at = ?4,
              usage_json = COALESCE(?6, usage_json)
        WHERE id = ?5`,
      remaining ? 1 : 0,
      unprocessedChunks,
      JSON.stringify(errorInfo),
      now,
      row.id,
      usage ? JSON.stringify(usage) : null,
    );
  };
  if (charge) await settleDreamCallDurably(t, { ...charge, onInTx: markFailed });
  else markFailed();
  // If an idle dream failed, respect the idle cooldown so periodic alarms do not tight-loop on retries.
  const spec = JSON.parse(row.spec_json) as DreamJobSpec;
  const localCfg = t.readConfigOrNull();
  if (spec.trigger === "agent_idle" && localCfg && !t.destroying) {
    const idleMs = Math.max(1_000, (localCfg.dreaming?.idleSeconds ?? 3600) * 1000);
    setRuntimeKv(sql, "dream_idle_cooldown_until", String(now + idleMs));
  }
  await syncJobToTenant(t, row.tenant_id, row.id, {
    status: "failed",
    ...(usage ? { usage } : {}),
    remaining,
    unprocessedChunks,
    stopReason: null,
    error: errorInfo,
    endedAt: new Date(now).toISOString(),
  });
}

async function advanceWatermarks(t: Agent, spec: DreamJobSpec, wm: PendingWatermarks): Promise<void> {
  const tenant = getTenantStub(t.env, spec.tenantId);
  const dreamCtx = { env: t.env, tenantId: spec.tenantId, tenant };
  const localCfg = t.readConfigOrNull();
  const localDefaultStoreId = readDefaultMemoryStoreId(t);

  for (const [aid, seq] of Object.entries(wm.agentSeqs)) {
    if (
      localCfg &&
      localCfg.id === aid &&
      (spec.targetStoreId === localDefaultStoreId || spec.agentId === aid)
    ) {
      const prev = readLocalConsolidatedThrough(t);
      const nextSeq = Math.max(prev, seq);
      setRuntimeKv(t.ctx.storage.sql, "dream_consolidated_through", String(nextSeq));
    }
    const existing = await readDreamWatermark(dreamCtx, spec.targetStoreId, `agent:${aid}`);
    const nextSeq = Math.max(Number(existing?.seq ?? 0), seq);
    await writeDreamWatermark(dreamCtx, spec.targetStoreId, `agent:${aid}`, { seq: nextSeq });
  }

  for (const [sid, info] of Object.entries(wm.storeWatermarks)) {
    await writeDreamWatermark(dreamCtx, spec.targetStoreId, `store:${sid}`, {
      versions: info.versions,
      maxUpdatedAt: info.maxUpdatedAt,
    });
  }
}

/**
 * Executes exactly ONE checkpointed phase/chunk of a dream job. Returns `{ done: false }` when more steps
 * remain, or `{ done: true }` once the job reaches a terminal state (`completed`, `failed`, `cancelled`).
 */
export async function stepDreamJob(t: Agent, jobId: string): Promise<{ done: boolean }> {
  t.ensureSql();
  const sql = ensureDreamTables(t);

  if (activeDreamSteps.has(jobId)) {
    return { done: false };
  }
  activeDreamSteps.add(jobId);
  try {
    const row = readLocalDreamRow(sql, jobId);
    if (!row) return { done: true };
    if (row.status === "completed" || row.status === "failed" || row.status === "cancelled") {
      return { done: true };
    }
    if (await isJobCancelled(t, row.tenant_id, jobId)) {
      return { done: true };
    }

    const spec = JSON.parse(row.spec_json) as DreamJobSpec;
    spec.model = storedModelId(spec.model, t.env);
    const tenant = getTenantStub(t.env, spec.tenantId);
    const dreamCtx = { env: t.env, tenantId: spec.tenantId, tenant };
    const memCtx: MemoryCtx = { env: t.env, tenantId: spec.tenantId, tenant };
    const cfs = new CamelFsClient(t.env, spec.tenantId);

    try {
      const phase = row.phase as DreamPhase;

      if (phase === "prepare") {
        let doc = await loadStoreDoc(memCtx, spec.targetStoreId);
        if (doc.store.archived_at) {
          throw new ApiError(409, "memory_store_archived", `Target memory store '${spec.targetStoreId}' is archived`);
        }

        // Defense in depth: if the target store is an agent's default store whose legacy `/workspace/MEMORY.md`
        // import has not completed yet, complete that import BEFORE branching `baseCommit` so a dream can never
        // overwrite an unimported workspace MEMORY.md.
        const ownerAgentId = doc.store.metadata?.["camelrun.owner_agent_id"];
        if (ownerAgentId && !(await isAgentWorkspaceMemoryImported(memCtx, ownerAgentId))) {
          const localCfg = t.readConfigOrNull();
          if (localCfg && localCfg.id === ownerAgentId) {
            await ensureDefaultMemoryStore(t);
          } else {
            await getAgentStub(t.env, ownerAgentId).ensureDefaultMemoryStore();
          }
          doc = await loadStoreDoc(memCtx, spec.targetStoreId);
        }

        // Branch the target memory store in camelFS from its current primary ref head.
        const refs = await cfs.listRefs(doc.lineage, doc.ref);
        const primaryRef = refs.refs.find((r) => r.name === doc.ref);
        if (!primaryRef) {
          throw new ApiError(502, "dream_failed", `Primary ref '${doc.ref}' not found on store '${spec.targetStoreId}'`);
        }
        const baseCommit = primaryRef.commit;
        const branchRef = `refs/dreams/${jobId}`;
        await cfs.updateRef(doc.lineage, { ref: branchRef, commit: baseCommit });

        const existingMemory = (await readStoreFileAt(cfs, doc.lineage, baseCommit, WORKSPACE_MEMORY_FILE_PATH)) ?? "";
        const ref = parsePiModelRef(spec.model, t.env);
        const contextWindow = getModelContextWindow(spec.model) ?? (ref.provider === "mock" ? 128_000 : null);
        if (!contextWindow) {
          throw new ApiError(502, "dream_model_window_unknown", `Dreaming needs the context window of ${spec.model}, which is not known`);
        }
        const budget = dreamChunkBudgetChars({ contextWindow, maxTokens: 16_000 }, existingMemory.length);
        const { chunks, chunkWatermarks, chunkMeta, overflow, watermarks } = await collectDreamLines(t, spec, budget);
        const plannedOverflowChunks = effectiveOverflowChunks(overflow);

        const now = Date.now();
        t.ctx.storage.transactionSync(() => {
          for (let i = 0; i < chunks.length; i++) {
            sql.exec(
              `INSERT OR IGNORE INTO dream_chunks
                (job_id, chunk_index, kind, status, lines_json, watermarks_json, meta_json, ref_id, created_at)
               VALUES (?1, ?2, 'consolidate', 'pending', ?3, ?4, ?5, ?6, ?7)`,
              jobId,
              i,
              JSON.stringify(chunks[i]!),
              JSON.stringify(chunkWatermarks[i]!),
              JSON.stringify(chunkMeta[i]!),
              `dream:${jobId}:${i}`,
              now,
            );
          }
          sql.exec(
            `UPDATE dream_jobs
                SET status = 'running',
                    phase = ?1,
                    branch_ref = ?2,
                    base_commit = ?3,
                    dream_head = ?3,
                    total_chunks = ?4,
                    next_chunk = 0,
                    remaining = ?5,
                    unprocessed_chunks = ?6,
                    plan_overflow_json = ?7,
                    watermarks_json = ?8,
                    updated_at = ?9
              WHERE id = ?10`,
            chunks.length > 0 ? "chunk" : "merge",
            branchRef,
            baseCommit,
            chunks.length,
            overflow.more ? 1 : 0,
            chunks.length + plannedOverflowChunks,
            JSON.stringify(overflow),
            JSON.stringify(watermarks),
            now,
            jobId,
          );
        });

        await syncJobToTenant(t, spec.tenantId, jobId, {
          status: "running",
          branchRef,
          baseCommit,
          dreamHead: baseCommit,
          remaining: overflow.more,
          unprocessedChunks: chunks.length + plannedOverflowChunks,
        });
        return { done: false };
      }

      if (phase === "chunk") {
        const chunkIdx = row.next_chunk;
        if (chunkIdx >= row.total_chunks) {
          sql.exec(`UPDATE dream_jobs SET phase = 'merge', updated_at = ?1 WHERE id = ?2`, Date.now(), jobId);
          return { done: false };
        }
        const chunkRow = sql
          .exec<DreamChunkRow>(
            `SELECT job_id, chunk_index, kind, status, lines_json, watermarks_json, meta_json, response_text, ref_id, commit_hash, usage_json, error_text
               FROM dream_chunks WHERE job_id = ?1 AND chunk_index = ?2`,
            jobId,
            chunkIdx,
          )
          .toArray()[0];

        if (!chunkRow || (chunkRow.status === "completed" && chunkRow.commit_hash !== null)) {
          const nextIdx = chunkIdx + 1;
          sql.exec(
            `UPDATE dream_jobs SET next_chunk = ?1, phase = ?2, updated_at = ?3 WHERE id = ?4`,
            nextIdx,
            nextIdx >= row.total_chunks ? "merge" : "chunk",
            Date.now(),
            jobId,
          );
          return { done: false };
        }

        const doc = await loadStoreDoc(memCtx, spec.targetStoreId);
        const branchRef = row.branch_ref!;
        const dreamHead = row.dream_head ?? row.base_commit!;

        const branchTree = await readStoreTreeAt(cfs, doc.lineage, dreamHead);
        let nextUsage = parseUsage(row.usage_json);
        let completionText: string;

        if (chunkRow.status === "billed" && chunkRow.response_text !== null) {
          // Mid-chunk resume after durable settlement but before branch write:
          // reuse persisted model text so we neither double-bill nor skip the chunk.
          if (await isJobCancelled(t, spec.tenantId, jobId)) return { done: true };
          completionText = chunkRow.response_text;
        } else {
          const modelCall = await runAndSettleDreamModelCall(t, {
            dreamCtx,
            spec,
            row,
            refId: chunkRow.ref_id,
            note: `Dream ${jobId} chunk ${chunkIdx}`,
            curUsage: nextUsage,
            instructions: dreamStoreSystemPrompt(spec.instructions),
            buildUserContent: async () => {
              const existingMemory = branchTree.has(WORKSPACE_MEMORY_FILE_PATH)
                ? (await readStoreFileAt(cfs, doc.lineage, dreamHead, WORKSPACE_MEMORY_FILE_PATH)) ?? ""
                : "";
              const existingPaths = [...branchTree.keys()].sort().map((p) => `/${p}`);
              const lines = JSON.parse(chunkRow.lines_json) as string[];
              return dreamStoreUserPrompt({
                existingMemory,
                existingPaths,
                chunk: lines,
                part: chunkIdx + 1,
                parts: row.total_chunks,
                more: row.remaining === 1,
              });
            },
            onBilledInTx: (text, chunkUsageJson, updatedUsage) => {
              const now = Date.now();
              sql.exec(
                `UPDATE dream_chunks SET status = 'billed', response_text = ?1, usage_json = ?2, completed_at = ?3 WHERE job_id = ?4 AND chunk_index = ?5`,
                text,
                chunkUsageJson,
                now,
                jobId,
                chunkIdx,
              );
              sql.exec(
                `UPDATE dream_jobs SET usage_json = ?1, updated_at = ?2 WHERE id = ?3`,
                JSON.stringify(updatedUsage),
                now,
                jobId,
              );
            },
          });
          if (!modelCall) return { done: true };
          nextUsage = modelCall.usage;
          completionText = modelCall.text;
        }

        const edits = parseDreamBranchEdits(completionText);
        if (edits.puts.length === 0 && edits.deletes.length === 0) {
          throw new ApiError(502, "dream_empty", "The model answered an empty consolidation; nothing was written");
        }

        const normalizedPuts = edits.puts.map((p) => ({
          path: normalizeMemoryPath(p.path, { requireLeadingSlash: true }).rel,
          content: p.content,
          mode: 0o644,
        }));
        const normalizedDeletes = edits.deletes
          .map((d) => normalizeMemoryPath(d, { requireLeadingSlash: true }).rel)
          .filter((rel) => branchTree.has(rel));

        const writeOut = await cfs.write(doc.lineage, {
          ref: branchRef,
          expectedCommit: dreamHead,
          author: `dream:${jobId}`,
          message: `dream ${jobId}: chunk ${chunkIdx + 1}/${row.total_chunks}`,
          ...(normalizedPuts.length > 0 ? { puts: normalizedPuts } : {}),
          ...(normalizedDeletes.length > 0 ? { deletes: normalizedDeletes } : {}),
          suppressEvent: true,
        });

        const nextIdx = chunkIdx + 1;
        // Budget check runs after chunk `i` commits, so every pass always makes forward progress of at least 1 chunk.
        const budgetReached = spec.budgetUsd !== null && nextUsage.costUsd >= spec.budgetUsd;
        const stoppedByBudget = budgetReached && nextIdx < row.total_chunks;
        const nextPhase: DreamPhase = nextIdx >= row.total_chunks || budgetReached ? "merge" : "chunk";
        const overflow = parsePlanOverflow(row.plan_overflow_json, row.remaining === 1);
        const overflowCount = effectiveOverflowChunks(overflow);
        const remainingInPass = Math.max(0, row.total_chunks - nextIdx);
        const nextUnprocessed = remainingInPass + overflowCount;
        const nextRemaining = nextUnprocessed > 0 || overflow.more;
        const nextStopReason = stoppedByBudget ? "budget" : row.stop_reason;

        const now = Date.now();
        t.ctx.storage.transactionSync(() => {
          sql.exec(
            `UPDATE dream_chunks SET status = 'completed', commit_hash = ?1, completed_at = COALESCE(completed_at, ?2) WHERE job_id = ?3 AND chunk_index = ?4`,
            writeOut.commit,
            now,
            jobId,
            chunkIdx,
          );
          sql.exec(
            `UPDATE dream_jobs
                SET dream_head = ?1,
                    next_chunk = ?2,
                    phase = ?3,
                    remaining = ?4,
                    unprocessed_chunks = ?5,
                    stop_reason = ?6,
                    updated_at = ?7
              WHERE id = ?8`,
            writeOut.commit,
            nextIdx,
            nextPhase,
            nextRemaining ? 1 : 0,
            nextUnprocessed,
            nextStopReason,
            now,
            jobId,
          );
        });

        await syncJobToTenant(t, spec.tenantId, jobId, {
          dreamHead: writeOut.commit,
          chunks: nextIdx,
          remaining: nextRemaining,
          unprocessedChunks: nextUnprocessed,
          usage: nextUsage,
        });
        return { done: false };
      }

      if (phase === "merge") {
        const branchRef = row.branch_ref!;
        const baseCommit = row.base_commit!;
        const dreamHead = row.dream_head ?? baseCommit;
        let mergeCommit = baseCommit;
        let writtenVersions: Record<string, string> = {};

        const allChunkRows = sql
          .exec<{ status: string; commit_hash: string | null; watermarks_json: string | null; meta_json: string | null }>(
            `SELECT status, commit_hash, watermarks_json, meta_json
               FROM dream_chunks WHERE job_id = ?1 AND kind = 'consolidate' ORDER BY chunk_index ASC`,
            jobId,
          )
          .toArray();
        const completedRows = allChunkRows.filter((c) => c.status === "completed" && c.commit_hash !== null);
        const skippedRows = allChunkRows.filter((c) => c.status !== "completed" || c.commit_hash === null);
        const completedChunks = completedRows.length;

        if (row.total_chunks === 0 || completedChunks === 0) {
          // Nothing consolidated in this pass: ensure `/MEMORY.md` exists if this is a brand-new agent dream pass.
          if (spec.trigger !== "job" && row.total_chunks === 0) {
            const existing = await getMemoryByPath(memCtx, spec.targetStoreId, DEFAULT_MEMORY_FILE_PATH, false);
            if (!existing) {
              await upsertMemoryByPath(
                memCtx,
                spec.targetStoreId,
                { path: DEFAULT_MEMORY_FILE_PATH, content: "# Consolidated Agent Memory\n" },
                { type: "dream_actor", dream_id: jobId },
              );
            }
          }
          const freshDoc = await loadStoreDoc(memCtx, spec.targetStoreId);
          const refs = await cfs.listRefs(freshDoc.lineage, freshDoc.ref);
          mergeCommit = refs.refs.find((r) => r.name === freshDoc.ref)?.commit ?? baseCommit;
        } else {
          const merged = await mergeDreamBranchIntoStore(memCtx, spec.targetStoreId, {
            baseCommit,
            dreamHead,
            branchRef,
            dreamId: jobId,
            actor: { type: "dream_actor", dream_id: jobId },
          });

          if (merged.conflicted) {
            if (row.merge_attempts >= MAX_DREAM_MERGE_ATTEMPTS) {
              throw new ApiError(
                409,
                "dream_merge_conflict",
                `Dream '${jobId}' could not merge after ${MAX_DREAM_MERGE_ATTEMPTS} conflict-resolution attempts (conflicting paths: ${merged.conflicts.join(", ")})`,
              );
            }
            const conflictState: ConflictState = { mainHead: merged.mainHead, paths: merged.conflicts };
            sql.exec(
              `UPDATE dream_jobs SET phase = 'resolve_conflict', conflict_paths_json = ?1, updated_at = ?2 WHERE id = ?3`,
              JSON.stringify(conflictState),
              Date.now(),
              jobId,
            );
            return { done: false };
          }
          mergeCommit = merged.mergeCommit;
          writtenVersions = merged.writtenVersions;
        }

        // Advance watermarks ONLY through the last chunk that actually committed and merged.
        let watermarks: PendingWatermarks;
        if (completedChunks === 0) {
          watermarks = { agentSeqs: {}, storeWatermarks: {} };
        } else {
          const lastCompleted = completedRows[completedChunks - 1]!;
          if (lastCompleted.watermarks_json) {
            watermarks = parseWatermarks(lastCompleted.watermarks_json);
          } else if (completedChunks === row.total_chunks) {
            // Backwards-compat fallback only for pre-deploy in-flight rows that finished every planned chunk.
            watermarks = parseWatermarks(row.watermarks_json);
          } else {
            watermarks = { agentSeqs: {}, storeWatermarks: {} };
          }
        }

        // Compute honest unread-work counts from unexecuted chunks + overflow beyond DREAM_MAX_CHUNKS.
        const overflow = parsePlanOverflow(row.plan_overflow_json, row.remaining === 1);
        const overflowCount = effectiveOverflowChunks(overflow);
        const unprocessedChunks = skippedRows.length + overflowCount;
        const finalRemaining = unprocessedChunks > 0 || overflow.more;
        const unreadAgentSet = new Set<string>(overflow.overflowAgents);
        let unreadNotes = overflow.overflowNotes;
        for (const skipped of skippedRows) {
          const meta = parseChunkMeta(skipped.meta_json);
          for (const aid of meta.agentIds) unreadAgentSet.add(aid);
          unreadNotes += meta.noteCount;
        }
        const unreadSessions = unreadAgentSet.size;
        const stopReason: DreamStopReason =
          skippedRows.length > 0 && (row.stop_reason === "budget" || spec.budgetUsd !== null)
            ? "budget"
            : finalRemaining
              ? "chunk_cap"
              : "completed";

        // Mark files written by this merge into the target store itself as seen at their merged versionId,
        // so an immediate follow-up dream doesn't re-consolidate its own newly authored multi-file output.
        if (
          completedChunks > 0 &&
          Object.keys(writtenVersions).length > 0 &&
          spec.inputs.some((i) => i.type === "memory_store" && i.memoryStoreId === spec.targetStoreId)
        ) {
          const existingStoreWm = await readDreamWatermark(dreamCtx, spec.targetStoreId, `store:${spec.targetStoreId}`);
          const entry =
            watermarks.storeWatermarks[spec.targetStoreId] ?? {
              versions: { ...(existingStoreWm?.versions ?? {}) },
              maxUpdatedAt: existingStoreWm?.maxUpdatedAt ?? new Date().toISOString(),
            };
          for (const [p, vid] of Object.entries(writtenVersions)) {
            if (p !== DEFAULT_MEMORY_FILE_PATH) entry.versions[p] = vid;
          }
          watermarks.storeWatermarks[spec.targetStoreId] = entry;
        }
        await advanceWatermarks(t, spec, watermarks);

        // If this AgentDO mounts the target store (e.g. `/workspace/MEMORY.md` view of its default store),
        // project the merged `/MEMORY.md` into the workspace and mark `memory_file_written`.
        const localCfg = t.readConfigOrNull();
        let shouldRescheduleIdle = false;
        if (localCfg && !t.destroying) {
          const defaultStoreId = readDefaultMemoryStoreId(t);
          if (spec.targetStoreId === defaultStoreId || spec.agentId === localCfg.id) {
            const hasMemoryFile =
              DEFAULT_MEMORY_FILE_PATH in writtenVersions ||
              Boolean(await getMemoryByPath(memCtx, spec.targetStoreId, DEFAULT_MEMORY_FILE_PATH, false));
            if (hasMemoryFile) setRuntimeKv(sql, "memory_file_written", "1");
          }
          const mounts = readMemoryMounts(t);
          if (mounts?.mounts.some((m) => m.storeId === spec.targetStoreId && !m.gone)) {
            await t.syncMemoryMounts("turn_start");
          }
          if (spec.trigger === "agent_idle") {
            const mergedAgentSeq = watermarks.agentSeqs[localCfg.id];
            if (finalRemaining) {
              // Advance `lastDreamedSeq` ONLY to what actually merged (never blindly to `idleTargetSeq`),
              // and arm a sensible idle cooldown so the follow-up pass picks up unread chunks without a tight loop.
              if (mergedAgentSeq !== undefined) {
                t.lastDreamedSeq = Math.max(t.lastDreamedSeq, mergedAgentSeq);
                setRuntimeKv(sql, "last_dreamed_seq", String(t.lastDreamedSeq));
              }
              const idleMs = Math.max(1_000, (localCfg.dreaming?.idleSeconds ?? 3600) * 1000);
              setRuntimeKv(sql, "dream_idle_cooldown_until", String(Date.now() + idleMs));
              shouldRescheduleIdle = Boolean(localCfg.dreaming?.enabled);
            } else {
              sql.exec(`DELETE FROM runtime_kv WHERE k = 'dream_idle_cooldown_until'`);
              const nextDreamedSeq = Math.max(t.lastDreamedSeq, mergedAgentSeq ?? 0, spec.idleTargetSeq ?? 0);
              if (nextDreamedSeq > t.lastDreamedSeq) {
                t.lastDreamedSeq = nextDreamedSeq;
                setRuntimeKv(sql, "last_dreamed_seq", String(t.lastDreamedSeq));
              }
            }
          }
          if (spec.agentId === localCfg.id) {
            t.recordAndBroadcastEvent(null, "dream_completed", {
              dreamId: jobId,
              storeId: spec.targetStoreId,
              path: WORKSPACE_MEMORY_FILE_PATH,
              commit: mergeCommit,
              branchRef,
              chunks: completedChunks,
              consolidatedThrough: watermarks.agentSeqs[localCfg.id] ?? readLocalConsolidatedThrough(t),
              remaining: finalRemaining,
              unprocessedChunks,
              unreadSessions,
              unreadNotes,
              stopReason,
            });
          }
        }

        const now = Date.now();
        sql.exec(
          `UPDATE dream_jobs
              SET status = 'completed',
                  phase = 'done',
                  merge_commit = ?1,
                  next_chunk = ?2,
                  remaining = ?3,
                  unprocessed_chunks = ?4,
                  unread_sessions = ?5,
                  unread_notes = ?6,
                  stop_reason = ?7,
                  updated_at = ?8,
                  ended_at = ?8
            WHERE id = ?9`,
          mergeCommit,
          completedChunks,
          finalRemaining ? 1 : 0,
          unprocessedChunks,
          unreadSessions,
          unreadNotes,
          stopReason,
          now,
          jobId,
        );
        await syncJobToTenant(t, spec.tenantId, jobId, {
          status: "completed",
          mergeCommit,
          chunks: completedChunks,
          remaining: finalRemaining,
          unprocessedChunks,
          unreadSessions,
          unreadNotes,
          stopReason,
          consolidatedThrough: summarizeConsolidatedThrough(watermarks),
          usage: parseUsage(row.usage_json),
          endedAt: new Date(now).toISOString(),
        });
        // Re-arm periodic alarm AFTER marking this job completed so `hasActiveDreamJob` is false and the next
        // idle pass is scheduled cleanly for after `dream_idle_cooldown_until`.
        if (shouldRescheduleIdle && !t.destroying) {
          await t.scheduleNextAlarm();
        }
        return { done: true };
      }

      if (phase === "resolve_conflict") {
        // Never holds `withStoreLock` while invoking the model.
        const conflictState = row.conflict_paths_json
          ? (JSON.parse(row.conflict_paths_json) as ConflictState)
          : null;
        if (!conflictState || conflictState.paths.length === 0) {
          sql.exec(`UPDATE dream_jobs SET phase = 'merge', conflict_paths_json = NULL, updated_at = ?1 WHERE id = ?2`, Date.now(), jobId);
          return { done: false };
        }

        const doc = await loadStoreDoc(memCtx, spec.targetStoreId);
        const baseCommit = row.base_commit!;
        const dreamHead = row.dream_head ?? baseCommit;
        const mainHead = conflictState.mainHead;
        const branchRef = row.branch_ref!;
        const attempt = row.merge_attempts;
        const refId = `dream:${jobId}:merge:${attempt}`;
        const conflictChunkIndex = 100_000 + attempt;

        const existingConflictChunk = sql
          .exec<{ status: string; response_text: string | null; commit_hash: string | null }>(
            `SELECT status, response_text, commit_hash
               FROM dream_chunks WHERE job_id = ?1 AND chunk_index = ?2`,
            jobId,
            conflictChunkIndex,
          )
          .toArray()[0];

        let nextUsage = parseUsage(row.usage_json);
        let resolutionText: string;

        if (existingConflictChunk?.status === "billed" && existingConflictChunk.response_text !== null && existingConflictChunk.commit_hash === null) {
          if (await isJobCancelled(t, spec.tenantId, jobId)) return { done: true };
          resolutionText = existingConflictChunk.response_text;
        } else {
          const modelCall = await runAndSettleDreamModelCall(t, {
            dreamCtx,
            spec,
            row,
            refId,
            note: `Dream ${jobId} conflict resolution ${attempt}`,
            curUsage: nextUsage,
            instructions: dreamConflictSystemPrompt(),
            buildUserContent: async () => {
              const conflicts = await Promise.all(
                conflictState.paths.map(async (rel) => {
                  const [base, main, dream] = await Promise.all([
                    readStoreFileAt(cfs, doc.lineage, baseCommit, rel),
                    readStoreFileAt(cfs, doc.lineage, mainHead, rel),
                    readStoreFileAt(cfs, doc.lineage, dreamHead, rel),
                  ]);
                  return { path: `/${rel}`, base, main, dream };
                }),
              );
              return dreamConflictUserPrompt(conflicts);
            },
            onBilledInTx: (text, chunkUsageJson, updatedUsage) => {
              const now = Date.now();
              sql.exec(
                `INSERT OR REPLACE INTO dream_chunks
                  (job_id, chunk_index, kind, status, lines_json, response_text, ref_id, usage_json, created_at, completed_at)
                 VALUES (?1, ?2, 'conflict', 'billed', ?3, ?4, ?5, ?6, ?7, ?7)`,
                jobId,
                conflictChunkIndex,
                JSON.stringify(conflictState.paths),
                text,
                refId,
                chunkUsageJson,
                now,
              );
              sql.exec(
                `UPDATE dream_jobs SET usage_json = ?1, updated_at = ?2 WHERE id = ?3`,
                JSON.stringify(updatedUsage),
                now,
                jobId,
              );
            },
          });
          if (!modelCall) return { done: true };
          nextUsage = modelCall.usage;
          resolutionText = modelCall.text;
        }

        const resolved = parseDreamConflictResolutions(resolutionText, conflictState.paths);
        if (resolved.puts.length === 0 && resolved.deletes.length === 0) {
          throw new ApiError(502, "dream_empty", "The model answered an empty merge resolution");
        }

        // Rebase: carry main-only concurrent edits onto the dream branch along with the resolved conflicts,
        // and advance base_commit = mainHead so the next merge sees a clean diff against mainHead.
        const [baseTree, mainTree, dreamTree] = await Promise.all([
          readStoreTreeAt(cfs, doc.lineage, baseCommit),
          readStoreTreeAt(cfs, doc.lineage, mainHead),
          readStoreTreeAt(cfs, doc.lineage, dreamHead),
        ]);
        const conflictSet = new Set(conflictState.paths);

        const branchPuts = new Map<string, string>();
        const branchDeletes = new Set<string>();

        // 1. Copy concurrent main-only changes (paths dream didn't touch) onto the dream branch.
        const mainPutPaths: string[] = [];
        for (const rel of new Set([...baseTree.keys(), ...mainTree.keys()])) {
          if (conflictSet.has(rel)) continue;
          const bHash = baseTree.get(rel)?.hash;
          const mHash = mainTree.get(rel)?.hash;
          const dHash = dreamTree.get(rel)?.hash;
          if (mHash === bHash || dHash !== bHash) continue;
          if (mHash !== undefined) {
            mainPutPaths.push(rel);
          } else if (dreamTree.has(rel)) {
            branchDeletes.add(rel);
          }
        }
        if (mainPutPaths.length > 0) {
          const contents = await Promise.all(
            mainPutPaths.map((rel) => readStoreFileAt(cfs, doc.lineage, mainHead, rel)),
          );
          for (let i = 0; i < mainPutPaths.length; i++) {
            const content = contents[i];
            if (content !== null) branchPuts.set(mainPutPaths[i]!, content);
          }
        }

        // 2. Apply dreamer's conflict resolutions.
        for (const p of resolved.puts) {
          const rel = normalizeMemoryPath(p.path, { requireLeadingSlash: true }).rel;
          branchDeletes.delete(rel);
          branchPuts.set(rel, p.content);
        }
        for (const d of resolved.deletes) {
          const rel = normalizeMemoryPath(d, { requireLeadingSlash: true }).rel;
          branchPuts.delete(rel);
          if (dreamTree.has(rel)) branchDeletes.add(rel);
        }

        const writeOut = await cfs.write(doc.lineage, {
          ref: branchRef,
          expectedCommit: dreamHead,
          author: `dream:${jobId}`,
          message: `dream ${jobId}: resolve merge conflicts (attempt ${attempt + 1})`,
          ...(branchPuts.size > 0
            ? { puts: [...branchPuts.entries()].map(([path, content]) => ({ path, content, mode: 0o644 })) }
            : {}),
          ...(branchDeletes.size > 0 ? { deletes: [...branchDeletes] } : {}),
          suppressEvent: true,
        });

        const now = Date.now();
        t.ctx.storage.transactionSync(() => {
          sql.exec(
            `UPDATE dream_chunks SET status = 'completed', commit_hash = ?1 WHERE job_id = ?2 AND chunk_index = ?3`,
            writeOut.commit,
            jobId,
            conflictChunkIndex,
          );
          sql.exec(
            `UPDATE dream_jobs
                SET base_commit = ?1,
                    dream_head = ?2,
                    merge_attempts = ?3,
                    phase = 'merge',
                    conflict_paths_json = NULL,
                    updated_at = ?4
              WHERE id = ?5`,
            mainHead,
            writeOut.commit,
            attempt + 1,
            now,
            jobId,
          );
        });

        await syncJobToTenant(t, spec.tenantId, jobId, {
          baseCommit: mainHead,
          dreamHead: writeOut.commit,
          usage: nextUsage,
        });
        return { done: false };
      }

      return { done: true };
    } catch (err) {
      await failDreamJob(t, row, err);
      return { done: true };
    }
  } finally {
    activeDreamSteps.delete(jobId);
  }
}

/** AlarmJobs dispatch target for `DREAM_STEP_JOB_FN`. Runs one checkpointed phase/chunk and re-arms until done. */
export async function runDreamStepJob(t: Agent, payload: unknown): Promise<AlarmJobOutcome> {
  if (t.destroying) return;
  const jobId = (payload as { jobId?: unknown } | undefined)?.jobId;
  if (typeof jobId !== "string" || !jobId) return;
  const { done } = await stepDreamJob(t, jobId);
  if (done || t.destroying) return;
  return { rescheduleAt: Date.now() };
}

function createAgentDream(
  dreamCtx: { env: Agent["env"]; tenantId: string; tenant: ReturnType<typeof getTenantStub> },
  cfg: ReturnType<Agent["requireConfig"]>,
  targetStoreId: string,
  extra: { trigger: "agent_idle" | "agent_manual"; idleTargetSeq?: number; deferEnqueue?: boolean },
) {
  return createDream(
    dreamCtx,
    {
      inputs: [{ type: "sessions", agentIds: [cfg.id] }],
      targetStoreId,
      agentId: cfg.id,
      model: cfg.model,
      keyScope: cfg.keyScope ?? null,
      instructions: cfg.dreaming?.instructions ?? null,
      budgetUsd: cfg.dreaming?.budgetUsd ?? null,
      ...extra,
    },
    { type: "session_actor", session_id: cfg.id },
  );
}

/**
 * Idle dreaming entry point (`camelrun:dream` alarm): enqueues a checkpointed dream job targeting this
 * agent's implicit default memory store.
 */
export async function startIdleAgentDream(t: Agent, latestSeq?: number): Promise<{ dreamId: string; storeId: string } | null> {
  if (t.destroying) return null;
  t.ensureSql();
  const cfg = await t.ensurePiEngine().resolveDefaultConfig(t.requireConfig());
  const tenant = getTenantStub(t.env, cfg.tenantId);
  const dreamCtx = { env: t.env, tenantId: cfg.tenantId, tenant };

  // Avoid queuing duplicate idle dreams while one is already pending/running on this agent.
  if (hasActiveDreamJob(t.ctx.storage.sql)) return null;

  const ensured = await ensureDefaultMemoryStore(t, { mountWorkspace: Boolean(cfg.repoId) });
  const job = await createAgentDream(dreamCtx, cfg, ensured.store.id, {
    trigger: "agent_idle",
    ...(latestSeq !== undefined ? { idleTargetSeq: latestSeq } : {}),
  });
  return { dreamId: job.id, storeId: ensured.store.id };
}

/**
 * Synchronous manual trigger (`POST /v2/agents/:id/dream` and `consolidateDream`): runs the exact same
 * checkpointed runner (`stepDreamJob`) on this AgentDO against the agent's implicit default memory store
 * and syncs the `/workspace/MEMORY.md` view.
 */
export async function runAgentDreamNow(t: Agent): Promise<{
  ok: boolean;
  path: string;
  commit: string;
  summary: string;
  chunks: number;
  consolidatedThrough: number;
  remaining: boolean;
  unprocessedChunks: number;
  unreadSessions: number;
  unreadNotes: number;
  stopReason: DreamStopReason;
  dreamId: string;
  storeId: string;
}> {
  if (t.destroying) {
    throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
  }
  t.ensureSql();
  const cfg = await t.ensurePiEngine().resolveDefaultConfig(t.requireConfig());
  // Before creating a store/branch or calling a model: refuse a read-only MEMORY.md and enforce funding gate.
  assertWorkspaceWritable(cfg.workspace, { puts: [{ path: WORKSPACE_MEMORY_FILE_PATH }] });
  const tenant = getTenantStub(t.env, cfg.tenantId);
  const dreamCtx = { env: t.env, tenantId: cfg.tenantId, tenant };
  await checkDreamFunding(dreamCtx, cfg.model, cfg.keyScope ?? null);

  const ensured = await ensureDefaultMemoryStore(t, { mountWorkspace: true });
  const job = await createAgentDream(dreamCtx, cfg, ensured.store.id, {
    trigger: "agent_manual",
    deferEnqueue: true,
  });

  await enqueueDreamJob(t, {
    id: job.id,
    tenantId: cfg.tenantId,
    trigger: "agent_manual",
    agentId: cfg.id,
    inputs: job.inputs,
    targetStoreId: ensured.store.id,
    model: job.model,
    keyScope: cfg.keyScope ?? null,
    instructions: job.instructions,
    budgetUsd: job.budgetUsd,
    actor: { type: "session_actor", session_id: cfg.id },
  });

  // Step synchronously through the exact same checkpointed alarm state machine until terminal.
  for (let guard = 0; guard < DREAM_MAX_CHUNKS + MAX_DREAM_MERGE_ATTEMPTS * 2 + 8; guard++) {
    const { done } = await stepDreamJob(t, job.id);
    if (done) break;
  }
  await t.alarmJobs.cancel(dreamStepJobId(job.id));

  const finalRow = readLocalDreamRow(t.ctx.storage.sql, job.id);
  if (!finalRow || finalRow.status === "failed") {
    const errInfo = finalRow?.error_json ? (JSON.parse(finalRow.error_json) as { type?: string; message?: string; starterCreditModel?: string }) : null;
    const code = errInfo?.type ?? "dream_failed";
    const msg = errInfo?.message ?? "Dream consolidation failed";
    if (code === "dream_empty") throw new ApiError(502, "dream_empty", msg);
    if (code === "dream_merge_conflict") throw new ApiError(409, "dream_merge_conflict", msg);
    if (code === "dream_model_window_unknown") throw new ApiError(502, "dream_model_window_unknown", msg);
    if (code === "insufficient_credits") {
      throw new ApiError(402, "insufficient_credits", msg, errInfo?.starterCreditModel ? { starterCreditModel: errInfo.starterCreditModel } : undefined);
    }
    throw new ApiError(502, "dream_failed", msg);
  }
  if (finalRow.status === "cancelled") {
    throw new ApiError(409, "dream_cancelled", "Dream consolidation was cancelled");
  }

  const memCtx: MemoryCtx = { env: t.env, tenantId: cfg.tenantId, tenant };
  const cfs = new CamelFsClient(t.env, cfg.tenantId);
  const [mem, wsCommit] = await Promise.all([
    getMemoryByPath(memCtx, ensured.store.id, DEFAULT_MEMORY_FILE_PATH, true),
    t.ensureAgentRepository().then(async (repo) => {
      const refs = await cfs.listRefs(repo.lineage, repo.branch);
      return refs.refs.find((r) => r.name === repo.branch)?.commit ?? finalRow.merge_commit ?? "";
    }),
  ]);
  const summary = (mem?.content ?? "# Consolidated Agent Memory").trim();

  return {
    ok: true,
    path: WORKSPACE_MEMORY_FILE_PATH,
    commit: wsCommit,
    summary,
    chunks: finalRow.next_chunk,
    consolidatedThrough: readLocalConsolidatedThrough(t),
    remaining: finalRow.remaining === 1,
    unprocessedChunks: finalRow.unprocessed_chunks ?? 0,
    unreadSessions: finalRow.unread_sessions ?? 0,
    unreadNotes: finalRow.unread_notes ?? 0,
    stopReason: (finalRow.stop_reason as DreamStopReason | null) ?? (finalRow.remaining === 1 ? "chunk_cap" : "completed"),
    dreamId: job.id,
    storeId: ensured.store.id,
  };
}
