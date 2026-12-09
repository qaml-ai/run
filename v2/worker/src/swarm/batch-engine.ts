/**
 * Durable batch / swarm orchestrator hosted on unconfigured `AgentDO` instances (`swarm:<tenantId>:<swarmId>`),
 * following the same pattern as `dream-runner:<tenantId>` (`agent/dreams.ts`).
 *
 * Durability guarantees:
 * - Every swarm metadata row (`swarm_meta`) and item row (`swarm_items`) is persisted in DO SQLite before
 *   any child agent is created or run.
 * - While `status === 'running'`, an `AlarmJobs` job (`camelrun_swarm_tick`) stays armed so a deploy or
 *   DO eviction resumes `driveSwarm` automatically: finished items are skipped, in-flight items reattach
 *   by their deterministic `idempotency_key` (never started twice), and pending items continue draining.
 * - Real-time spend (`spent_usd`) is persisted after every settled child and synced to `TenantDO.swarms_index`.
 */
import type { Agent } from "../agent/context.ts";
import { trackAuxiliaryWork } from "../agent/maintenance.ts";
import { getAgentStub } from "../agent/shared.ts";
import { sha256Hex } from "../crypto.ts";
import type { AlarmJobOutcome } from "../lib/alarm-jobs.ts";
import { apiError } from "../lib/error-codes.ts";
import { logEvent } from "../lib/reliable.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { extractApiError, type AgentConfig, type RunUsage } from "../types.ts";
import {
  cleanupEphemeralAgent,
  createSwarmBudgetController,
  executeSwarmChild,
  type SwarmParentContext,
} from "./child-runner.ts";
import {
  isTerminalSwarmStatus,
  normalizeItemTimeoutSeconds,
  normalizeOptionalSpendLimit,
  normalizeSwarmConcurrency,
  normalizeSwarmPrompt,
  normalizeSwarmTarget,
  SWARM_MAX_ITEMS,
  SWARM_MAX_WALL_MS,
  SWARM_PAGE_DEFAULT_LIMIT,
  SWARM_PAGE_MAX_LIMIT,
  truncateSummary,
  type SwarmAggregateUsage,
  type SwarmBranchMode,
  type SwarmCreateInput,
  type SwarmDetail,
  type SwarmItemRecord,
  type SwarmItemStatus,
  type SwarmProgress,
  type SwarmStatus,
  type SwarmSummary,
  type SwarmTarget,
} from "./types.ts";

export const SWARM_TICK_JOB = "camelrun:swarm_tick";
export const SWARM_TICK_JOB_FN = "camelrun_swarm_tick";
const SWARM_TICK_INTERVAL_MS = 30_000;

interface SwarmStoredConfig {
  target: SwarmTarget | null;
  concurrency: number;
  outputSchema: Record<string, unknown> | null;
  timeoutSeconds: number;
  branch?: SwarmBranchMode;
  fork?: boolean;
  keepAgents: boolean;
  metadata: Record<string, unknown> | null;
  parentContext?: {
    parentAgentId: string;
    parentKey: string;
    parentConfig: AgentConfig;
  } | null;
}

type SwarmMetaRow = {
  swarm_id: string;
  tenant_id: string;
  idempotency_key: string | null;
  status: SwarmStatus;
  config_json: string;
  total_items: number;
  spend_limit_usd: number | null;
  item_spend_limit_usd: number | null;
  spent_usd: number;
  budget_exceeded: number;
  created_at: number;
  started_at: number;
  ended_at: number | null;
  cancelled_at: number | null;
  error_json: string | null;
};

type SwarmItemRow = {
  idx: number;
  status: SwarmItemStatus;
  prompt: string;
  target_json: string | null;
  metadata_json: string | null;
  output_schema_json: string | null;
  spend_limit_usd: number | null;
  timeout_seconds: number | null;
  branch: string | null;
  fork: number;
  keep_agent: number | null;
  child_agent_id: string | null;
  child_agent_key: string | null;
  child_run_id: string | null;
  idempotency_key: string;
  text: string | null;
  output_json: string | null;
  summary: string | null;
  usage_json: string | null;
  cost_usd: number;
  files_changed_json: string | null;
  error_json: string | null;
  started_at: number | null;
  ended_at: number | null;
  attempts: number;
};

interface SwarmRuntime {
  drivePromise: Promise<void> | null;
  abortController: AbortController | null;
  runningAgents: Map<number, { agentId: string; agentKey: string; ephemeral: boolean }>;
}

const swarmRuntimes = new WeakMap<Agent, SwarmRuntime>();

function getRuntime(t: Agent): SwarmRuntime {
  let rt = swarmRuntimes.get(t);
  if (!rt) {
    rt = { drivePromise: null, abortController: null, runningAgents: new Map() };
    swarmRuntimes.set(t, rt);
  }
  return rt;
}

function ensureSwarmSql(t: Agent): void {
  t.ensureSql();
  t.ctx.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS swarm_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      swarm_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      idempotency_key TEXT,
      status TEXT NOT NULL,
      config_json TEXT NOT NULL,
      total_items INTEGER NOT NULL,
      spend_limit_usd REAL,
      item_spend_limit_usd REAL,
      spent_usd REAL NOT NULL DEFAULT 0,
      budget_exceeded INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      cancelled_at INTEGER,
      error_json TEXT
    );
    CREATE TABLE IF NOT EXISTS swarm_items (
      idx INTEGER PRIMARY KEY,
      status TEXT NOT NULL,
      prompt TEXT NOT NULL,
      target_json TEXT,
      metadata_json TEXT,
      output_schema_json TEXT,
      spend_limit_usd REAL,
      timeout_seconds INTEGER,
      branch TEXT,
      fork INTEGER NOT NULL DEFAULT 0,
      keep_agent INTEGER,
      child_agent_id TEXT,
      child_agent_key TEXT,
      child_run_id TEXT,
      idempotency_key TEXT NOT NULL,
      text TEXT,
      output_json TEXT,
      summary TEXT,
      usage_json TEXT,
      cost_usd REAL NOT NULL DEFAULT 0,
      files_changed_json TEXT,
      error_json TEXT,
      started_at INTEGER,
      ended_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_swarm_items_status ON swarm_items(status, idx ASC);
  `);
}

function readMetaOrNull(t: Agent): SwarmMetaRow | null {
  const hasTable = t.ctx.storage.sql
    .exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'swarm_meta' LIMIT 1`)
    .toArray().length > 0;
  if (!hasTable) return null;
  return (
    t.ctx.storage.sql
      .exec<SwarmMetaRow>(`SELECT * FROM swarm_meta WHERE id = 1 LIMIT 1`)
      .toArray()[0] ?? null
  );
}

function readProgressAndUsage(t: Agent, totalItems: number): { progress: SwarmProgress; usage: SwarmAggregateUsage } {
  const progress: SwarmProgress = {
    total: totalItems,
    pending: 0,
    running: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    skipped: 0,
  };
  const counts = t.ctx.storage.sql
    .exec<{ status: SwarmItemStatus; cnt: number }>(`SELECT status, COUNT(*) AS cnt FROM swarm_items GROUP BY status`)
    .toArray();
  for (const row of counts) {
    if (row.status in progress) {
      progress[row.status] = Number(row.cnt);
    }
  }

  const agg = t.ctx.storage.sql
    .exec<{
      cost_usd: number | null;
      input_tokens: number | null;
      output_tokens: number | null;
      cache_read_tokens: number | null;
      cache_write_tokens: number | null;
      vm_ms: number | null;
      agent_ms: number | null;
    }>(`
      SELECT
        COALESCE(SUM(cost_usd), 0) AS cost_usd,
        COALESCE(SUM(CAST(json_extract(usage_json, '$.inputTokens') AS INTEGER)), 0) AS input_tokens,
        COALESCE(SUM(CAST(json_extract(usage_json, '$.outputTokens') AS INTEGER)), 0) AS output_tokens,
        COALESCE(SUM(CAST(json_extract(usage_json, '$.cacheReadTokens') AS INTEGER)), 0) AS cache_read_tokens,
        COALESCE(SUM(CAST(json_extract(usage_json, '$.cacheWriteTokens') AS INTEGER)), 0) AS cache_write_tokens,
        COALESCE(SUM(CAST(json_extract(usage_json, '$.vmMs') AS INTEGER)), 0) AS vm_ms,
        COALESCE(SUM(CAST(json_extract(usage_json, '$.agentMs') AS INTEGER)), 0) AS agent_ms
      FROM swarm_items
    `)
    .toArray()[0];

  const costUsd = Number((Number(agg?.cost_usd ?? 0)).toFixed(8));
  return {
    progress,
    usage: {
      inputTokens: Number(agg?.input_tokens ?? 0),
      outputTokens: Number(agg?.output_tokens ?? 0),
      cacheReadTokens: Number(agg?.cache_read_tokens ?? 0),
      cacheWriteTokens: Number(agg?.cache_write_tokens ?? 0),
      costUsd,
      vmMs: Number(agg?.vm_ms ?? 0),
      agentMs: Number(agg?.agent_ms ?? 0),
    },
  };
}

function rowToItemRecord(row: SwarmItemRow): SwarmItemRecord {
  return {
    index: row.idx,
    status: row.status,
    metadata: row.metadata_json ? (JSON.parse(row.metadata_json) as Record<string, unknown>) : null,
    agentId: row.child_agent_id,
    agentKey: row.child_agent_key,
    runId: row.child_run_id,
    text: row.text,
    output: row.output_json ? (JSON.parse(row.output_json) as unknown) : null,
    summary: row.summary,
    usage: row.usage_json ? (JSON.parse(row.usage_json) as RunUsage) : null,
    costUsd: Number((Number(row.cost_usd ?? 0)).toFixed(8)),
    branch: row.branch,
    filesChanged: row.files_changed_json ? (JSON.parse(row.files_changed_json) as string[]) : [],
    error: row.error_json ? (JSON.parse(row.error_json) as { code: string; message: string }) : null,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

function buildSummary(t: Agent, meta: SwarmMetaRow): SwarmSummary {
  const cfg = JSON.parse(meta.config_json) as SwarmStoredConfig;
  const { progress, usage } = readProgressAndUsage(t, meta.total_items);
  return {
    id: meta.swarm_id,
    status: meta.status,
    idempotencyKey: meta.idempotency_key,
    target: cfg.target,
    concurrency: cfg.concurrency,
    progress,
    costUsd: usage.costUsd,
    spendLimitUsd: meta.spend_limit_usd,
    itemSpendLimitUsd: meta.item_spend_limit_usd,
    budgetExceeded: meta.budget_exceeded === 1,
    usage,
    metadata: cfg.metadata,
    createdAt: meta.created_at,
    startedAt: meta.started_at,
    endedAt: meta.ended_at,
    cancelledAt: meta.cancelled_at,
    error: meta.error_json ? (JSON.parse(meta.error_json) as { code: string; message: string }) : null,
  };
}

export interface StartSwarmParams {
  swarmId: string;
  tenantId: string;
  input: SwarmCreateInput;
  parentContext?: SwarmParentContext | null;
}

export async function startSwarm(t: Agent, params: StartSwarmParams): Promise<SwarmSummary | SwarmDetail> {
  ensureSwarmSql(t);
  const existing = readMetaOrNull(t);
  if (existing) {
    if (existing.tenant_id !== params.tenantId) {
      throw apiError("swarm_not_found", `Swarm '${params.swarmId}' not found`);
    }
    if (params.input.wait === true && existing.status === "running") {
      await driveSwarm(t);
      return getSwarm(t, { tenantId: params.tenantId, includeItems: true, limit: Math.min(existing.total_items, SWARM_PAGE_MAX_LIMIT) });
    }
    if (params.input.wait === true) {
      return getSwarm(t, { tenantId: params.tenantId, includeItems: true, limit: Math.min(existing.total_items, SWARM_PAGE_MAX_LIMIT) });
    }
    return buildSummary(t, existing);
  }

  const { input } = params;
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw apiError("invalid_request", "`items` must be a non-empty array");
  }
  if (input.items.length > SWARM_MAX_ITEMS) {
    throw apiError(
      "swarm_too_many_items",
      `Swarm has ${input.items.length} items; the maximum per swarm is ${SWARM_MAX_ITEMS}`,
    );
  }

  const concurrency = normalizeSwarmConcurrency(input.concurrency);
  const spendLimitUsd = normalizeOptionalSpendLimit(input.spendLimitUsd ?? input.budgetUsd, "spendLimitUsd");
  const itemSpendLimitUsd = normalizeOptionalSpendLimit(input.itemSpendLimitUsd, "itemSpendLimitUsd");
  const timeoutSeconds = normalizeItemTimeoutSeconds(input.timeoutSeconds);
  const keepAgents = Boolean(input.keepAgents ?? input.keepAgent ?? false);
  const defaultTarget = input.target !== undefined ? input.target : null;
  if (defaultTarget !== null) {
    normalizeSwarmTarget(defaultTarget);
  }

  const normalizedItems = input.items.map((raw, idx) => {
    if (typeof raw === "string") {
      if (!defaultTarget) {
        throw apiError("invalid_request", `Item ${idx} has no \`target\` and swarm has no default \`target\``);
      }
      return {
        idx,
        prompt: normalizeSwarmPrompt(raw),
        target: null as SwarmTarget | null,
        metadata: null as Record<string, unknown> | null,
        outputSchema: null as Record<string, unknown> | null,
        spendLimitUsd: null as number | null,
        timeoutSeconds: null as number | null,
        branch: null as string | null,
        fork: false,
        keepAgent: null as boolean | null,
      };
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw apiError("invalid_request", `Item ${idx} must be a string or object`);
    }
    const itemTarget = raw.target ?? null;
    if (itemTarget !== null) {
      normalizeSwarmTarget(itemTarget);
    } else if (!defaultTarget) {
      throw apiError("invalid_request", `Item ${idx} requires a \`target\` when top-level \`target\` is omitted`);
    }
    const itemSpend = normalizeOptionalSpendLimit(raw.spendLimitUsd, `items[${idx}].spendLimitUsd`);
    const itemTimeout =
      raw.timeoutSeconds !== undefined ? normalizeItemTimeoutSeconds(raw.timeoutSeconds) : null;
    return {
      idx,
      prompt: normalizeSwarmPrompt(raw),
      target: itemTarget,
      metadata: raw.metadata && typeof raw.metadata === "object" && !Array.isArray(raw.metadata) ? raw.metadata : null,
      outputSchema:
        raw.outputSchema && typeof raw.outputSchema === "object" && !Array.isArray(raw.outputSchema)
          ? raw.outputSchema
          : null,
      spendLimitUsd: itemSpend ?? null,
      timeoutSeconds: itemTimeout,
      branch: typeof raw.branch === "string" && raw.branch.trim() ? raw.branch.trim() : null,
      fork: Boolean(raw.fork || raw.forkRepo),
      keepAgent: typeof raw.keepAgent === "boolean" ? raw.keepAgent : null,
    };
  });

  const now = Date.now();
  const storedConfig: SwarmStoredConfig = {
    target: defaultTarget,
    concurrency,
    outputSchema:
      input.outputSchema && typeof input.outputSchema === "object" && !Array.isArray(input.outputSchema)
        ? input.outputSchema
        : null,
    timeoutSeconds,
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
    ...(input.fork || input.forkRepo ? { fork: true } : {}),
    keepAgents,
    metadata: input.metadata && typeof input.metadata === "object" && !Array.isArray(input.metadata) ? input.metadata : null,
    parentContext: params.parentContext
      ? {
          parentAgentId: params.parentContext.parentAgentId,
          parentKey: params.parentContext.parentKey,
          parentConfig: params.parentContext.parentConfig,
        }
      : null,
  };

  // Precompute deterministic per-item idempotency keys before opening SQLite tx.
  const itemKeys = await Promise.all(
    normalizedItems.map(async (item) => {
      const h = (await sha256Hex(`${params.tenantId}:${params.swarmId}:${item.idx}`)).slice(0, 20);
      return `swm_${h}_i${item.idx}`;
    }),
  );

  t.ctx.storage.transactionSync(() => {
    t.ctx.storage.sql.exec(
      `INSERT INTO swarm_meta (
         id, swarm_id, tenant_id, idempotency_key, status, config_json, total_items,
         spend_limit_usd, item_spend_limit_usd, spent_usd, budget_exceeded,
         created_at, started_at, ended_at, cancelled_at, error_json
       ) VALUES (1, ?1, ?2, ?3, 'running', ?4, ?5, ?6, ?7, 0, 0, ?8, ?8, NULL, NULL, NULL)`,
      params.swarmId,
      params.tenantId,
      input.idempotencyKey?.trim() || null,
      JSON.stringify(storedConfig),
      normalizedItems.length,
      spendLimitUsd ?? null,
      itemSpendLimitUsd ?? null,
      now,
    );

    for (let i = 0; i < normalizedItems.length; i++) {
      const item = normalizedItems[i]!;
      t.ctx.storage.sql.exec(
        `INSERT INTO swarm_items (
           idx, status, prompt, target_json, metadata_json, output_schema_json,
           spend_limit_usd, timeout_seconds, branch, fork, keep_agent, idempotency_key
         ) VALUES (?1, 'pending', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
        item.idx,
        item.prompt,
        item.target ? JSON.stringify(item.target) : null,
        item.metadata ? JSON.stringify(item.metadata) : null,
        item.outputSchema ? JSON.stringify(item.outputSchema) : null,
        item.spendLimitUsd,
        item.timeoutSeconds,
        item.branch,
        item.fork ? 1 : 0,
        item.keepAgent === null ? null : item.keepAgent ? 1 : 0,
        itemKeys[i]!,
      );
    }

    t.alarmJobs.pushSync({
      id: SWARM_TICK_JOB,
      fn: SWARM_TICK_JOB_FN,
      time: now + SWARM_TICK_INTERVAL_MS,
      retry: "retry",
    });
  });

  await t.alarmJobs.rearm().catch((err) => {
    logEvent("swarm_alarm_arm_failed", { swarmId: params.swarmId, error: err }, { level: "warn" });
  });

  if (input.wait === true) {
    await driveSwarm(t);
    return getSwarm(t, {
      tenantId: params.tenantId,
      includeItems: true,
      limit: Math.min(normalizedItems.length, SWARM_PAGE_MAX_LIMIT),
    });
  }

  // Launch background execution immediately while alarm provides durable recovery across evictions.
  t.ctx.waitUntil(driveSwarm(t).catch((err) => {
    logEvent("swarm_background_drive_failed", { swarmId: params.swarmId, error: err }, { level: "warn" });
  }));

  const meta = readMetaOrNull(t)!;
  return buildSummary(t, meta);
}

export async function getSwarm(
  t: Agent,
  opts: {
    tenantId: string;
    includeItems?: boolean;
    limit?: number;
    cursor?: string;
    status?: string;
  },
): Promise<SwarmDetail> {
  t.ensureSql();
  const meta = readMetaOrNull(t);
  if (!meta || meta.tenant_id !== opts.tenantId) {
    throw apiError("swarm_not_found", "Swarm not found");
  }

  // If the swarm was interrupted by an eviction/deploy and hasn't been ticked yet, resume eagerly on read.
  const rt = getRuntime(t);
  if (meta.status === "running" && !rt.drivePromise) {
    t.ctx.waitUntil(driveSwarm(t).catch(() => {}));
  }

  const summary = buildSummary(t, meta);
  if (opts.includeItems === false) {
    return { ...summary, items: [], nextCursor: null };
  }

  const rawLimit = opts.limit ?? SWARM_PAGE_DEFAULT_LIMIT;
  const limit = Math.max(1, Math.min(SWARM_PAGE_MAX_LIMIT, Math.floor(rawLimit)));
  let startIdx = 0;
  if (opts.cursor !== undefined && opts.cursor !== "") {
    const parsed = Number(opts.cursor);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw apiError("invalid_cursor", "`cursor` must be a non-negative integer item offset");
    }
    startIdx = parsed;
  }

  const statusFilter = opts.status?.trim() || null;
  if (
    statusFilter &&
    !["pending", "running", "completed", "failed", "cancelled", "skipped"].includes(statusFilter)
  ) {
    throw apiError("invalid_request", `Invalid item status filter '${statusFilter}'`);
  }

  const rows = statusFilter
    ? t.ctx.storage.sql
        .exec<SwarmItemRow>(
          `SELECT * FROM swarm_items WHERE status = ?1 AND idx >= ?2 ORDER BY idx ASC LIMIT ?3`,
          statusFilter,
          startIdx,
          limit + 1,
        )
        .toArray()
    : t.ctx.storage.sql
        .exec<SwarmItemRow>(
          `SELECT * FROM swarm_items WHERE idx >= ?1 ORDER BY idx ASC LIMIT ?2`,
          startIdx,
          limit + 1,
        )
        .toArray();

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? String(rows[limit]!.idx) : null;

  return {
    ...summary,
    items: page.map(rowToItemRecord),
    nextCursor,
  };
}

export async function getSwarmItem(
  t: Agent,
  tenantId: string,
  index: number,
): Promise<SwarmItemRecord> {
  t.ensureSql();
  const meta = readMetaOrNull(t);
  if (!meta || meta.tenant_id !== tenantId) {
    throw apiError("swarm_not_found", "Swarm not found");
  }
  if (!Number.isInteger(index) || index < 0) {
    throw apiError("invalid_request", "Item index must be a non-negative integer");
  }
  const row = t.ctx.storage.sql
    .exec<SwarmItemRow>(`SELECT * FROM swarm_items WHERE idx = ?1 LIMIT 1`, index)
    .toArray()[0];
  if (!row) {
    throw apiError("swarm_item_not_found", `Swarm item ${index} not found`);
  }
  return rowToItemRecord(row);
}

export async function cancelSwarm(t: Agent, tenantId: string): Promise<SwarmSummary> {
  t.ensureSql();
  const meta = readMetaOrNull(t);
  if (!meta || meta.tenant_id !== tenantId) {
    throw apiError("swarm_not_found", "Swarm not found");
  }
  if (isTerminalSwarmStatus(meta.status)) {
    return buildSummary(t, meta);
  }

  const now = Date.now();
  const cfg = JSON.parse(meta.config_json) as SwarmStoredConfig;
  const rt = getRuntime(t);

  // Collect running children from SQLite + in-memory map before updating rows.
  const runningRows = t.ctx.storage.sql
    .exec<{ idx: number; child_agent_id: string | null; child_agent_key: string | null; target_json: string | null; keep_agent: number | null }>(
      `SELECT idx, child_agent_id, child_agent_key, target_json, keep_agent FROM swarm_items WHERE status = 'running'`,
    )
    .toArray();

  t.ctx.storage.transactionSync(() => {
    t.ctx.storage.sql.exec(
      `UPDATE swarm_meta SET status = 'cancelled', cancelled_at = ?1, ended_at = ?1 WHERE id = 1 AND status = 'running'`,
      now,
    );
    t.ctx.storage.sql.exec(
      `UPDATE swarm_items
          SET status = 'cancelled',
              ended_at = ?1,
              error_json = COALESCE(error_json, ?2)
        WHERE status IN ('pending', 'running')`,
      now,
      JSON.stringify({ code: "swarm_cancelled", message: "Swarm was cancelled" }),
    );
  });

  // Abort active worker loop immediately.
  rt.abortController?.abort(apiError("swarm_cancelled", "Swarm was cancelled"));

  // Abort running child agents and clean up ephemeral ones.
  const toAbort = new Map<string, { agentKey: string; ephemeral: boolean; keep: boolean }>();
  for (const row of runningRows) {
    if (row.child_agent_id) {
      const target = row.target_json ? (JSON.parse(row.target_json) as SwarmTarget) : cfg.target;
      const isEphemeral = target !== null && normalizeSwarmTarget(target).kind !== "agent";
      const keep = row.keep_agent !== null ? row.keep_agent === 1 : cfg.keepAgents;
      toAbort.set(row.child_agent_id, { agentKey: row.child_agent_key ?? row.child_agent_id, ephemeral: isEphemeral, keep });
    }
  }
  for (const active of rt.runningAgents.values()) {
    if (!toAbort.has(active.agentId)) {
      toAbort.set(active.agentId, { agentKey: active.agentKey, ephemeral: active.ephemeral, keep: cfg.keepAgents });
    }
  }

  await Promise.all(
    [...toAbort.entries()].map(async ([agentId, info]) => {
      await getAgentStub(t.env, agentId).abortRuns().catch(() => {});
      if (info.ephemeral && !info.keep) {
        await cleanupEphemeralAgent(t.env, tenantId, agentId, info.agentKey);
      }
    }),
  );

  await t.alarmJobs.cancel(SWARM_TICK_JOB).catch(() => {});

  const updated = readMetaOrNull(t)!;
  const summary = buildSummary(t, updated);
  await syncSwarmIndex(t, summary);
  return summary;
}

export async function runSwarmTickAlarm(t: Agent): Promise<AlarmJobOutcome> {
  const meta = readMetaOrNull(t);
  if (!meta || meta.status !== "running") return;
  await driveSwarm(t);
  const after = readMetaOrNull(t);
  if (after && after.status === "running") {
    return { rescheduleAt: Date.now() + SWARM_TICK_INTERVAL_MS };
  }
  return;
}

async function syncSwarmIndex(t: Agent, summary: SwarmSummary): Promise<void> {
  const meta = readMetaOrNull(t);
  if (!meta) return;
  try {
    await getTenantStub(t.env, meta.tenant_id).updateSwarmIndex({
      id: summary.id,
      status: summary.status,
      completedItems: summary.progress.completed,
      failedItems: summary.progress.failed,
      costUsd: summary.costUsd,
      endedAt: summary.endedAt,
    });
  } catch (err) {
    logEvent("swarm_index_sync_failed", { swarmId: summary.id, error: err }, { level: "warn" });
  }
}

/**
 * Main durable execution loop for a swarm. Guarded by `rt.drivePromise` so concurrent callers/alarms
 * share one loop. Safe to call after any DO eviction or restart.
 */
export function driveSwarm(t: Agent): Promise<void> {
  const rt = getRuntime(t);
  if (rt.drivePromise) return rt.drivePromise;

  const work = trackAuxiliaryWork(t, async () => {
    const meta = readMetaOrNull(t);
    if (!meta || meta.status !== "running") return;

    const cfg = JSON.parse(meta.config_json) as SwarmStoredConfig;
    const tenantStub = getTenantStub(t.env, meta.tenant_id);
    const abortController = new AbortController();
    rt.abortController = abortController;

    // Fetch tenant's default model once per drive pass to avoid N redundant `getMe()` calls.
    let cachedDefaultModel: string | undefined;
    try {
      cachedDefaultModel = (await tenantStub.getMe()).defaultModel;
    } catch {
      cachedDefaultModel = undefined;
    }

    const abortInFlightChildren = () => {
      for (const active of rt.runningAgents.values()) {
        void getAgentStub(t.env, active.agentId).abortRuns().catch(() => {});
      }
    };

    const budget =
      meta.spend_limit_usd !== null
        ? createSwarmBudgetController(meta.spend_limit_usd, {
            initialSpentUsd: meta.spent_usd,
            onSpend: (totalSpent) => {
              t.ctx.storage.sql.exec(`UPDATE swarm_meta SET spent_usd = ?1 WHERE id = 1`, totalSpent);
              if (totalSpent >= meta.spend_limit_usd!) {
                t.ctx.storage.sql.exec(`UPDATE swarm_meta SET budget_exceeded = 1 WHERE id = 1`);
              }
            },
            onRunaway: () => {
              t.ctx.storage.sql.exec(`UPDATE swarm_meta SET budget_exceeded = 1 WHERE id = 1`);
              abortInFlightChildren();
            },
          })
        : undefined;

    const wallDeadline = meta.started_at + SWARM_MAX_WALL_MS;
    const markRemainingSkippedBudget = () => {
      const now = Date.now();
      t.ctx.storage.transactionSync(() => {
        t.ctx.storage.sql.exec(`UPDATE swarm_meta SET budget_exceeded = 1 WHERE id = 1`);
        t.ctx.storage.sql.exec(
          `UPDATE swarm_items
              SET status = 'skipped',
                  ended_at = ?1,
                  error_json = ?2
            WHERE status = 'pending'`,
          now,
          JSON.stringify({
            code: "swarm_budget_exceeded",
            message: `Swarm spend budget reached ($${(budget?.getSpentUsd() ?? meta.spent_usd).toFixed(6)} spent of $${meta.spend_limit_usd!.toFixed(6)} limit)`,
          }),
        );
      });
    };

    const executeOneItem = async (row: SwarmItemRow): Promise<void> => {
      const liveMeta = readMetaOrNull(t);
      if (!liveMeta || liveMeta.status !== "running" || abortController.signal.aborted) return;

      if (Date.now() >= wallDeadline) {
        abortController.abort(apiError("swarm_timeout", "Swarm exceeded 6-hour wall-clock limit"));
        return;
      }

      // Check budget before launching a brand-new item (items already `running` reattach to collect results).
      if (row.status === "pending" && budget?.isExhausted()) {
        markRemainingSkippedBudget();
        return;
      }

      const startedAt = row.started_at ?? Date.now();
      t.ctx.storage.sql.exec(
        `UPDATE swarm_items SET status = 'running', started_at = COALESCE(started_at, ?1), attempts = attempts + 1 WHERE idx = ?2 AND status IN ('pending', 'running')`,
        startedAt,
        row.idx,
      );

      const itemTarget = row.target_json ? (JSON.parse(row.target_json) as SwarmTarget) : cfg.target;
      if (!itemTarget) {
        t.ctx.storage.sql.exec(
          `UPDATE swarm_items SET status = 'failed', ended_at = ?1, error_json = ?2 WHERE idx = ?3`,
          Date.now(),
          JSON.stringify({ code: "invalid_request", message: "Item target is missing" }),
          row.idx,
        );
        return;
      }

      const outputSchema = row.output_schema_json
        ? (JSON.parse(row.output_schema_json) as Record<string, unknown>)
        : cfg.outputSchema;
      const itemSpendLimit = row.spend_limit_usd ?? meta.item_spend_limit_usd ?? undefined;
      const itemTimeoutSeconds = Math.min(
        row.timeout_seconds ?? cfg.timeoutSeconds,
        Math.max(5, Math.floor((wallDeadline - Date.now()) / 1000)),
      );
      const keepAgent = row.keep_agent !== null ? row.keep_agent === 1 : cfg.keepAgents;

      let ephemeralAgentToCleanup: { agentId: string; agentKey: string } | null = null;
      try {
        const res = await executeSwarmChild({
          env: t.env,
          tenantId: meta.tenant_id,
          target: itemTarget,
          prompt: row.prompt,
          idempotencyKey: row.idempotency_key,
          ephemeralKey: row.child_agent_key ?? row.idempotency_key,
          cachedDefaultModel,
          budget,
          signal: abortController.signal,
          parentContext: cfg.parentContext ?? undefined,
          options: {
            outputSchema,
            spendLimitUsd: itemSpendLimit,
            timeoutSeconds: itemTimeoutSeconds,
            branch: (row.branch ?? cfg.branch) as SwarmBranchMode | undefined,
            fork: row.fork === 1 || cfg.fork === true,
            keepAgent,
          },
          onChildStarted: (info) => {
            rt.runningAgents.set(row.idx, {
              agentId: info.agentId,
              agentKey: info.agentKey,
              ephemeral: info.ephemeral,
            });
            t.ctx.storage.sql.exec(
              `UPDATE swarm_items SET child_agent_id = ?1, child_agent_key = ?2, child_run_id = ?3, branch = COALESCE(?4, branch) WHERE idx = ?5`,
              info.agentId,
              info.agentKey,
              info.runId,
              info.branch,
              row.idx,
            );
          },
        });

        rt.runningAgents.delete(row.idx);
        if (res.ephemeral && !keepAgent) {
          ephemeralAgentToCleanup = { agentId: res.agentId, agentKey: res.agentKey };
        }

        const now = Date.now();
        const itemStatus: SwarmItemStatus =
          res.status === "completed"
            ? "completed"
            : res.status === "cancelled"
              ? "cancelled"
              : "failed";
        const { summary } = truncateSummary(res.text);
        const itemError =
          res.error ??
          (itemStatus === "failed"
            ? { code: "child_run_failed", message: `Child run ended with status '${res.status}'` }
            : null);

        // Persist result BEFORE cleaning up the ephemeral agent!
        t.ctx.storage.transactionSync(() => {
          t.ctx.storage.sql.exec(
            `UPDATE swarm_items
                SET status = ?1,
                    child_agent_id = ?2,
                    child_agent_key = ?3,
                    child_run_id = ?4,
                    text = ?5,
                    output_json = ?6,
                    summary = ?7,
                    usage_json = ?8,
                    cost_usd = ?9,
                    branch = COALESCE(?10, branch),
                    files_changed_json = ?11,
                    error_json = ?12,
                    ended_at = ?13
              WHERE idx = ?14 AND status = 'running'`,
            itemStatus,
            res.agentId,
            res.agentKey,
            res.runId,
            res.text,
            res.output !== null && res.output !== undefined ? JSON.stringify(res.output) : null,
            summary,
            JSON.stringify(res.usage),
            res.costUsd,
            res.branch,
            JSON.stringify(res.filesChanged ?? []),
            itemError ? JSON.stringify(itemError) : null,
            now,
            row.idx,
          );
          if (!budget && res.costUsd > 0) {
            t.ctx.storage.sql.exec(
              `UPDATE swarm_meta SET spent_usd = ROUND(spent_usd + ?1, 8) WHERE id = 1`,
              res.costUsd,
            );
          }
        });

        if (budget?.isExhausted()) {
          markRemainingSkippedBudget();
        }
      } catch (err) {
        rt.runningAgents.delete(row.idx);
        const api = extractApiError(err);
        const code = api?.code ?? "item_failed";
        const message = api?.message ?? (err instanceof Error ? err.message : String(err));
        const now = Date.now();

        if (code === "swarm_budget_exceeded") {
          t.ctx.storage.sql.exec(
            `UPDATE swarm_items SET status = 'skipped', ended_at = ?1, error_json = ?2 WHERE idx = ?3 AND status IN ('pending', 'running')`,
            now,
            JSON.stringify({ code, message }),
            row.idx,
          );
          markRemainingSkippedBudget();
        } else if (code === "swarm_cancelled" || abortController.signal.aborted) {
          t.ctx.storage.sql.exec(
            `UPDATE swarm_items SET status = 'cancelled', ended_at = ?1, error_json = ?2 WHERE idx = ?3 AND status IN ('pending', 'running')`,
            now,
            JSON.stringify({ code: "swarm_cancelled", message }),
            row.idx,
          );
        } else {
          t.ctx.storage.sql.exec(
            `UPDATE swarm_items SET status = 'failed', ended_at = ?1, error_json = ?2 WHERE idx = ?3 AND status IN ('pending', 'running')`,
            now,
            JSON.stringify({ code, message }),
            row.idx,
          );
        }
      } finally {
        if (ephemeralAgentToCleanup) {
          await cleanupEphemeralAgent(
            t.env,
            meta.tenant_id,
            ephemeralAgentToCleanup.agentId,
            ephemeralAgentToCleanup.agentKey,
          );
        }
      }
    };

    try {
      // Pull previously `running` items first (reattach after eviction), then `pending` items in order.
      const workRows = t.ctx.storage.sql
        .exec<SwarmItemRow>(
          `SELECT * FROM swarm_items
            WHERE status IN ('running', 'pending')
            ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, idx ASC`,
        )
        .toArray();

      if (workRows.length > 0) {
        const width = Math.max(1, Math.min(cfg.concurrency, workRows.length));
        let cursor = 0;
        const workerLoop = async (): Promise<void> => {
          while (true) {
            if (abortController.signal.aborted) return;
            const current = readMetaOrNull(t);
            if (!current || current.status !== "running") return;
            const i = cursor++;
            if (i >= workRows.length) return;
            const candidate = workRows[i]!;
            // Re-check row status in SQLite in case budget skip or cancel already finalized it.
            const freshRow = t.ctx.storage.sql
              .exec<SwarmItemRow>(`SELECT * FROM swarm_items WHERE idx = ?1 LIMIT 1`, candidate.idx)
              .toArray()[0];
            if (!freshRow || (freshRow.status !== "pending" && freshRow.status !== "running")) continue;
            await executeOneItem(freshRow);
          }
        };
        await Promise.all(Array.from({ length: width }, () => workerLoop()));
      }

      // Finalize swarm status if all items reached terminal states (or wall timeout hit).
      const finalMeta = readMetaOrNull(t);
      if (finalMeta && finalMeta.status === "running") {
        const remaining = t.ctx.storage.sql
          .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM swarm_items WHERE status IN ('pending', 'running')`)
          .toArray()[0]?.cnt ?? 0;

        if (Date.now() >= wallDeadline && remaining > 0) {
          const now = Date.now();
          t.ctx.storage.transactionSync(() => {
            t.ctx.storage.sql.exec(
              `UPDATE swarm_items SET status = 'failed', ended_at = ?1, error_json = ?2 WHERE status IN ('pending', 'running')`,
              now,
              JSON.stringify({ code: "swarm_timeout", message: "Swarm exceeded 6-hour wall-clock limit" }),
            );
            t.ctx.storage.sql.exec(
              `UPDATE swarm_meta SET status = 'failed', ended_at = ?1, error_json = ?2 WHERE id = 1`,
              now,
              JSON.stringify({ code: "swarm_timeout", message: "Swarm exceeded 6-hour wall-clock limit" }),
            );
          });
        } else if (remaining === 0) {
          const now = Date.now();
          const finalStatus: SwarmStatus = finalMeta.cancelled_at !== null ? "cancelled" : "completed";
          t.ctx.storage.sql.exec(
            `UPDATE swarm_meta SET status = ?1, ended_at = ?2 WHERE id = 1 AND status = 'running'`,
            finalStatus,
            now,
          );
        }
      }

      const settledMeta = readMetaOrNull(t);
      if (settledMeta && isTerminalSwarmStatus(settledMeta.status)) {
        await t.alarmJobs.cancel(SWARM_TICK_JOB).catch(() => {});
        await syncSwarmIndex(t, buildSummary(t, settledMeta));
      }
    } finally {
      rt.abortController = null;
      rt.drivePromise = null;
    }
  });

  rt.drivePromise = work;
  return work;
}
