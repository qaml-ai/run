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
import { CamelFsClient } from "../camelfs.ts";
import {
  cleanupSwarmImportToken,
  importGitHubRepoToCamelFs,
  stopSwarmImportVm,
  stopVmFlushed,
} from "../camelfs/github-import.ts";
import { sha256Hex } from "../crypto.ts";
import type { AlarmJobOutcome } from "../lib/alarm-jobs.ts";
import {
  assertCollectBranch, collectChildFiles, deleteCollectedChildBranch, normalizeCollectOptions, sanitizeCollectChildSlug,
} from "../lib/child-collect.ts";
import { API_ERROR_CODES, apiError } from "../lib/error-codes.ts";
import { boundFilesChanged } from "../lib/files-changed.ts";
import { redactSecretObject, redactVerifySpec } from "../lib/redact.ts";
import { logEvent } from "../lib/reliable.ts";
import { computeRepoDiff } from "../lib/repo-diff.ts";
import {
  assertNoSwarmRepoConflicts,
  normalizeSwarmRepoInput,
  redactSwarmRepoConfig,
  type NormalizedSwarmRepo,
  type SwarmRepoConfig,
} from "../lib/swarm-repo.ts";
import { openConfigHeaders, sealConfigHeaders } from "../lib/tool-header-seal.ts";
import { assertModelNotRetired } from "../model-ids.ts";
import { callTenantRpcOrPending, getTenantStub } from "../tenant-rpc.ts";
import { extractApiError, type Env, type QueueMessagePayload, type RunUsage } from "../types.ts";
import { boundedJson, normalizeTaskNotify, taskNotifyMessage, type TaskNotify } from "../lib/task-notify.ts";
import { deliverDueAppWebhooks } from "../agent/delivery.ts";
import {
  cleanupEphemeralAgent,
  createSwarmBudgetController,
  executeSwarmChild,
  projectParentConfig,
  validateSwarmWorkerConfig,
  type SwarmParentContext,
  type SwarmProjectedParentConfig,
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
  SWARM_RETENTION_MS,
  SWARM_SYNC_MAX_ITEMS,
  SWARM_TOOL_SUMMARY_MAX_CHARS,
  SWARM_WAVE_MAX_ITEMS,
  truncateSummary,
  type SwarmAggregateUsage,
  type SwarmBranchMode,
  type SwarmCreateInput,
  type SwarmDetail,
  type SwarmItemDiffStat,
  type SwarmItemRecord,
  type SwarmItemSkippedFile,
  type SwarmItemStatus,
  type SwarmPrepareState,
  type SwarmProgress,
  type SwarmStatus,
  type SwarmSummary,
  type SwarmTarget,
  type SwarmWorkerConfig,
} from "./types.ts";

export const SWARM_TICK_JOB = "camelrun:swarm_tick";
export const SWARM_TICK_JOB_FN = "camelrun_swarm_tick";
export const SWARM_CLEANUP_JOB = "camelrun:swarm_cleanup";
export const SWARM_CLEANUP_JOB_FN = "camelrun_swarm_cleanup";
const SWARM_TICK_INTERVAL_MS = 30_000;
const SWARM_WAVE_RESCHEDULE_MS = 100;

interface SwarmStoredConfig {
  target: SwarmTarget | null;
  concurrency: number;
  outputSchema: Record<string, unknown> | null;
  timeoutSeconds: number;
  branch?: SwarmBranchMode;
  collect?: string[];
  collectTo?: string;
  hostRepo?: { repoId: string; lineage: string; branch: string };
  fork?: boolean;
  keepAgents: boolean;
  repo?: SwarmRepoConfig | null;
  metadata: Record<string, unknown> | null;
  /** The swarm's own completion notification (lib/task-notify.ts); absent on swarms created before it. */
  notify?: TaskNotify | null;
  parentContext?: {
    parentAgentId: string;
    parentKey: string;
    parentConfig: SwarmProjectedParentConfig;
    forbidSelfTarget?: boolean;
  } | null;
}

type SwarmMetaRow = {
  swarm_id: string;
  tenant_id: string;
  idempotency_key: string | null;
  status: SwarmStatus;
  prepare_state?: SwarmPrepareState | null;
  import_vm_ms?: number | null;
  import_cost_usd?: number | null;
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
  collect_json?: string | null;
  collect_to?: string | null;
  collected_json?: string | null;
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
  repo_id?: string | null;
  lineage?: string | null;
  fork_commit?: string | null;
  fork_tree?: string | null;
  head_commit?: string | null;
  diff_stat_json?: string | null;
  skipped_json?: string | null;
};

interface SwarmRuntime {
  drivePromise: Promise<void> | null;
  abortController: AbortController | null;
  runningAgents: Map<number, { agentId: string; agentKey: string; ephemeral: boolean }>;
  importVm: { vmId: string; lineage: string } | null;
}

const swarmRuntimes = new WeakMap<Agent, SwarmRuntime>();

function getRuntime(t: Agent): SwarmRuntime {
  let rt = swarmRuntimes.get(t);
  if (!rt) {
    rt = { drivePromise: null, abortController: null, runningAgents: new Map(), importVm: null };
    swarmRuntimes.set(t, rt);
  }
  return rt;
}

const MAX_GITHUB_IMPORT_ATTEMPTS = 3;
const swarmColsReady = new WeakSet<Agent>();

function ensureSwarmColumns(t: Agent, includeItems: boolean): void {
  if (swarmColsReady.has(t)) return;
  const sql = t.ctx.storage.sql;
  const ensure = (table: string, cols: ReadonlyArray<readonly [string, string]>) => {
    const have = new Set(sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((c) => c.name));
    for (const [n, d] of cols) if (!have.has(n)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${n} ${d}`);
  };
  ensure("swarm_meta", [["prepare_state", "TEXT"], ["import_vm_ms", "INTEGER NOT NULL DEFAULT 0"], ["import_cost_usd", "REAL NOT NULL DEFAULT 0"]]);
  if (includeItems) {
    ensure("swarm_items", [["done_seq", "INTEGER"], ["repo_id", "TEXT"], ["lineage", "TEXT"], ["fork_commit", "TEXT"], ["fork_tree", "TEXT"], ["head_commit", "TEXT"], ["diff_stat_json", "TEXT"], ["skipped_json", "TEXT"],
      ["collect_json", "TEXT"], ["collect_to", "TEXT"], ["collected_json", "TEXT"]]);
    sql.exec("CREATE INDEX IF NOT EXISTS idx_swarm_items_done_seq ON swarm_items(done_seq)");
  }
  swarmColsReady.add(t);
}

function ensureSwarmSql(t: Agent): void {
  t.ensureSql();
  const sql = t.ctx.storage.sql;
  sql.exec(`
    CREATE TABLE IF NOT EXISTS swarm_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      swarm_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      idempotency_key TEXT,
      status TEXT NOT NULL,
      prepare_state TEXT,
      import_vm_ms INTEGER NOT NULL DEFAULT 0,
      import_cost_usd REAL NOT NULL DEFAULT 0,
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
      collect_json TEXT,
      collect_to TEXT,
      collected_json TEXT,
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
      attempts INTEGER NOT NULL DEFAULT 0,
      done_seq INTEGER,
      repo_id TEXT,
      lineage TEXT,
      fork_commit TEXT,
      fork_tree TEXT,
      head_commit TEXT,
      diff_stat_json TEXT,
      skipped_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_swarm_items_status ON swarm_items(status, idx ASC);
  `);
  ensureSwarmColumns(t, true);
}

function readMetaOrNull(t: Agent): SwarmMetaRow | null {
  const sql = t.ctx.storage.sql;
  const hasTable = sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'swarm_meta' LIMIT 1`).toArray().length > 0;
  if (!hasTable) return null;
  if (!swarmColsReady.has(t)) {
    const hasItems = sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'swarm_items' LIMIT 1`).toArray().length > 0;
    ensureSwarmColumns(t, hasItems);
  }
  return (
    sql
      .exec<SwarmMetaRow>(`SELECT * FROM swarm_meta WHERE id = 1 LIMIT 1`)
      .toArray()[0] ?? null
  );
}

function readProgressAndUsage(t: Agent, totalItems: number, meta?: Pick<SwarmMetaRow, "import_vm_ms">): { progress: SwarmProgress; usage: SwarmAggregateUsage } {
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

  const importVmMs = Number(meta?.import_vm_ms ?? 0);
  // GitHub import VM time is unbilled for swarm spend limits and excluded from reported swarm costUsd.
  const costUsd = Number(Number(agg?.cost_usd ?? 0).toFixed(8));
  return {
    progress,
    usage: {
      inputTokens: Number(agg?.input_tokens ?? 0),
      outputTokens: Number(agg?.output_tokens ?? 0),
      cacheReadTokens: Number(agg?.cache_read_tokens ?? 0),
      cacheWriteTokens: Number(agg?.cache_write_tokens ?? 0),
      costUsd,
      vmMs: Number(agg?.vm_ms ?? 0) + importVmMs,
      agentMs: Number(agg?.agent_ms ?? 0),
    },
  };
}

function rowToItemRecord(row: SwarmItemRow): SwarmItemRecord {
  const rawFilesChanged = row.files_changed_json ? (JSON.parse(row.files_changed_json) as string[]) : [];
  const boundedFiles = boundFilesChanged(rawFilesChanged);
  const diffStat = row.diff_stat_json ? (JSON.parse(row.diff_stat_json) as SwarmItemDiffStat) : null;
  const skipped = row.skipped_json ? (JSON.parse(row.skipped_json) as SwarmItemSkippedFile[]) : undefined;
  return {
    index: row.idx,
    ...(row.collected_json != null ? { collected: JSON.parse(row.collected_json) as string[] } : {}),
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
    ...(row.repo_id ? { repoId: row.repo_id } : {}),
    ...(row.fork_commit ? { forkCommit: row.fork_commit } : {}),
    ...(row.head_commit ? { headCommit: row.head_commit } : {}),
    ...(diffStat ? { diffStat } : {}),
    ...(skipped && skipped.length > 0 ? { skipped } : {}),
    ...boundedFiles,
    error: row.error_json ? (JSON.parse(row.error_json) as { code: string; message: string }) : null,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

async function sealSwarmTarget(env: Env, tenantId: string, target: SwarmTarget | null): Promise<SwarmTarget | null> {
  if (!target || typeof target !== "object") return target;
  if ("config" in target && target.config && typeof target.config === "object") {
    const sealed = await sealConfigHeaders(env, tenantId, target.config);
    return { ...target, config: sealed };
  }
  if ("definition" in target) {
    const sealed = await sealConfigHeaders(env, tenantId, target as Partial<SwarmWorkerConfig>);
    return { ...target, ...sealed };
  }
  return target;
}

async function openSwarmTarget(env: Env, tenantId: string, target: SwarmTarget): Promise<SwarmTarget> {
  if (!target || typeof target !== "object") return target;
  if ("config" in target && target.config && typeof target.config === "object") {
    const opened = await openConfigHeaders(env, tenantId, target.config);
    return { ...target, config: opened };
  }
  if ("definition" in target) {
    const opened = await openConfigHeaders(env, tenantId, target as Partial<SwarmWorkerConfig>);
    return { ...target, ...opened };
  }
  return target;
}

function redactSwarmTarget(target: SwarmTarget | null): SwarmTarget | null {
  if (!target || typeof target !== "object") return target;
  const redacted = redactSecretObject(target) as Record<string, unknown>;
  // A worker's `verify.env` is write-only, as an agent's is (lib/redact.ts redactVerifySpec).
  const config = redacted.config as Record<string, unknown> | undefined;
  if (config && typeof config === "object" && config.verify) redacted.config = { ...config, verify: redactVerifySpec(config.verify) };
  if (redacted.verify) redacted.verify = redactVerifySpec(redacted.verify);
  return redacted as SwarmTarget;
}

function validateSwarmTargetConfig(env: Env, target: SwarmTarget): void {
  const norm = normalizeSwarmTarget(target);
  if (norm.kind === "agent") return;
  const config = norm.kind === "config" ? norm.config : norm.overrides;
  // Reject an explicit model at submission. A previously admitted batch can resume after a retirement.
  assertModelNotRetired(config.model);
  validateSwarmWorkerConfig(env, config);
}

/**
 * Validates every field of a `POST /v2/swarms` (or leader tool) request synchronously before any
 * `TenantDO.swarms_index` row or Swarm DO storage is written (prevents phantom index rows on 400).
 */
export function validateSwarmCreateInput(env: Env, input: SwarmCreateInput): {
  concurrency: number;
  spendLimitUsd: number | undefined;
  itemSpendLimitUsd: number | undefined;
  timeoutSeconds: number;
  keepAgents: boolean;
  defaultTarget: SwarmTarget | null;
  notify: TaskNotify | null;
  repo: NormalizedSwarmRepo | null;
  collect?: string[];
  collectTo?: string;
  hasCollect: boolean;
  normalizedItems: Array<{
    collect?: string[];
    collectTo?: string;
    idx: number;
    prompt: string;
    target: SwarmTarget | null;
    metadata: Record<string, unknown> | null;
    outputSchema: Record<string, unknown> | null;
    spendLimitUsd: number | null;
    timeoutSeconds: number | null;
    branch: string | null;
    fork: boolean;
    keepAgent: boolean | null;
  }>;
} {
  if (input.wait !== undefined && typeof input.wait !== "boolean") {
    throw apiError("invalid_request", "`wait` must be a boolean");
  }
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw apiError("invalid_request", "`items` must be a non-empty array");
  }
  if (input.items.length > SWARM_MAX_ITEMS) {
    throw apiError(
      "swarm_too_many_items",
      `Swarm has ${input.items.length} items; the maximum per swarm is ${SWARM_MAX_ITEMS}`,
    );
  }
  if (input.wait === true && input.items.length > SWARM_SYNC_MAX_ITEMS) {
    throw apiError(
      "invalid_request",
      `Synchronous \`wait: true\` supports up to ${SWARM_SYNC_MAX_ITEMS} items (got ${input.items.length}); omit \`wait\` (or set \`wait: false\`) and poll \`GET /v2/swarms/:id\` for larger swarms`,
    );
  }

  const concurrency = normalizeSwarmConcurrency(input.concurrency);
  const spendLimitUsd = normalizeOptionalSpendLimit(input.spendLimitUsd ?? input.budgetUsd, "spendLimitUsd");
  const itemSpendLimitUsd = normalizeOptionalSpendLimit(input.itemSpendLimitUsd, "itemSpendLimitUsd");
  const timeoutSeconds = normalizeItemTimeoutSeconds(input.timeoutSeconds);
  const keepAgents = Boolean(input.keepAgents ?? input.keepAgent ?? false);
  const notify = normalizeTaskNotify(env, input.notify);
  const repo = normalizeSwarmRepoInput(input.repo);
  const defaultTarget = input.target !== undefined ? input.target : null;
  if (defaultTarget !== null) {
    validateSwarmTargetConfig(env, defaultTarget);
  }

  const defaults = normalizeCollectOptions(input.collect, input.collectTo);
  const branch = typeof input.branch === "string" ? input.branch.trim() : undefined;
  const fork = Boolean(input.fork || input.forkRepo);
  assertCollectBranch(branch, fork, defaults.collect);
  const normalizedItems = input.items.map((raw, idx) => {
    if (typeof raw === "string") {
      if (!defaultTarget) {
        throw apiError("invalid_request", `Item ${idx} has no \`target\` and swarm has no default \`target\``);
      }
      return {
        idx,
        collect: undefined,
        collectTo: undefined,
        prompt: normalizeSwarmPrompt(raw),
        target: null as SwarmTarget | null,
        metadata: null as Record<string, unknown> | null,
        outputSchema: null as Record<string, unknown> | null,
        spendLimitUsd: null as number | null,
        timeoutSeconds: null as number | null,
        branch: null as string | null,
        fork: false,
        forkExplicitFalse: false,
        keepAgent: null as boolean | null,
      };
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw apiError("invalid_request", `Item ${idx} must be a string or object`);
    }
    const itemTarget = raw.target ?? null;
    if (itemTarget !== null) {
      validateSwarmTargetConfig(env, itemTarget);
    } else if (!defaultTarget) {
      throw apiError("invalid_request", `Item ${idx} requires a \`target\` when top-level \`target\` is omitted`);
    }
    // Validate an item prefix against inherited patterns, storing only explicit overrides.
    const options = normalizeCollectOptions(raw.collect ?? defaults.collect, raw.collectTo);
    const itemBranch = typeof raw.branch === "string" ? raw.branch.trim() || null : null;
    assertCollectBranch(itemBranch ?? branch, fork || Boolean(raw.fork || raw.forkRepo), options.collect);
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
      branch: itemBranch,
      collect: raw.collect == null ? undefined : options.collect,
      collectTo: options.collectTo,
      fork: Boolean(raw.fork || raw.forkRepo),
      forkExplicitFalse: raw.fork === false || raw.forkRepo === false,
      keepAgent: typeof raw.keepAgent === "boolean" ? raw.keepAgent : null,
    };
  });

  if (repo !== null) {
    assertNoSwarmRepoConflicts(input, repo, defaultTarget, normalizedItems);
  }

  return {
    concurrency,
    spendLimitUsd,
    itemSpendLimitUsd,
    timeoutSeconds,
    keepAgents,
    defaultTarget,
    notify,
    repo,
    ...defaults,
    hasCollect: Boolean(defaults.collect?.length || normalizedItems.some((item) => item.collect?.length)),
    normalizedItems: normalizedItems.map(({ forkExplicitFalse: _f, ...rest }) => rest),
  };
}

function pendingImportRetryAt(meta: SwarmMetaRow): number | null {
  if (meta.prepare_state !== "pending") return null;
  const cfg = JSON.parse(meta.config_json) as SwarmStoredConfig;
  const retryAt = cfg.repo?.source === "github" ? cfg.repo.importRetryAt : undefined;
  return typeof retryAt === "number" && Number.isFinite(retryAt) ? retryAt : null;
}

function buildSummary(t: Agent, meta: SwarmMetaRow): SwarmSummary {
  const cfg = JSON.parse(meta.config_json) as SwarmStoredConfig;
  const { progress, usage } = readProgressAndUsage(t, meta.total_items, meta);
  const repoSummary = redactSwarmRepoConfig(cfg.repo);
  return {
    id: meta.swarm_id,
    status: meta.status,
    ...(meta.status === "running" && meta.prepare_state === "pending" ? { phase: "preparing" as const } : {}),
    ...(repoSummary ? { repo: repoSummary } : {}),
    idempotencyKey: meta.idempotency_key,
    target: redactSwarmTarget(cfg.target),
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
  resolvedRepo?: SwarmRepoConfig | null;
  hostRepo?: SwarmStoredConfig["hostRepo"];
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
  const {
    concurrency,
    spendLimitUsd,
    itemSpendLimitUsd,
    timeoutSeconds,
    keepAgents,
    defaultTarget,
    notify,
    normalizedItems,
    collect,
    collectTo,
  } = validateSwarmCreateInput(t.env, input);
  const resolvedRepo = params.resolvedRepo ?? null;
  const prepareState: SwarmPrepareState = resolvedRepo?.source === "github" ? "pending" : "done";

  // Seal tool and MCP auth headers before persisting into Swarm DO SQLite (#1447 invariant).
  const sealedDefaultTarget = await sealSwarmTarget(t.env, params.tenantId, defaultTarget);
  const sealedItemTargets = await Promise.all(
    normalizedItems.map((item) => sealSwarmTarget(t.env, params.tenantId, item.target)),
  );

  const now = Date.now();
  const storedConfig: SwarmStoredConfig = {
    target: sealedDefaultTarget,
    collect,
    collectTo,
    hostRepo: params.hostRepo,
    concurrency,
    outputSchema:
      input.outputSchema && typeof input.outputSchema === "object" && !Array.isArray(input.outputSchema)
        ? input.outputSchema
        : null,
    timeoutSeconds,
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
    ...(input.fork || input.forkRepo || resolvedRepo ? { fork: true } : {}),
    keepAgents,
    ...(resolvedRepo ? { repo: resolvedRepo } : {}),
    metadata: input.metadata && typeof input.metadata === "object" && !Array.isArray(input.metadata) ? input.metadata : null,
    ...(notify ? { notify } : {}),
    parentContext: params.parentContext
      ? {
          parentAgentId: params.parentContext.parentAgentId,
          parentKey: params.parentContext.parentKey,
          parentConfig: projectParentConfig(params.parentContext.parentConfig),
          ...(params.parentContext.forbidSelfTarget ? { forbidSelfTarget: true } : {}),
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

  // Two starts of the same swarm (a concurrent idempotent retry that passed every check) both awaited above: the one
  // that writes first wins, and the other returns that swarm rather than failing on swarm_meta's primary key.
  const raced = t.ctx.storage.transactionSync(() => {
    if (readMetaOrNull(t)) return true;
    t.ctx.storage.sql.exec(
      `INSERT INTO swarm_meta (
         id, swarm_id, tenant_id, idempotency_key, status, prepare_state, import_vm_ms, import_cost_usd, config_json, total_items,
         spend_limit_usd, item_spend_limit_usd, spent_usd, budget_exceeded,
         created_at, started_at, ended_at, cancelled_at, error_json
       ) VALUES (1, ?1, ?2, ?3, 'running', ?4, 0, 0, ?5, ?6, ?7, ?8, 0, 0, ?9, ?9, NULL, NULL, NULL)`,
      params.swarmId,
      params.tenantId,
      input.idempotencyKey?.trim() || null,
      prepareState,
      JSON.stringify(storedConfig),
      normalizedItems.length,
      spendLimitUsd ?? null,
      itemSpendLimitUsd ?? null,
      now,
    );

    for (let i = 0; i < normalizedItems.length; i++) {
      const item = normalizedItems[i]!;
      const sealedTarget = sealedItemTargets[i] ?? null;
      t.ctx.storage.sql.exec(
        `INSERT INTO swarm_items (
           idx, status, prompt, target_json, metadata_json, output_schema_json,
           spend_limit_usd, timeout_seconds, branch, fork, keep_agent, idempotency_key, collect_json, collect_to, collected_json
         ) VALUES (?1, 'pending', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
        item.idx,
        item.prompt,
        sealedTarget ? JSON.stringify(sealedTarget) : null,
        item.metadata ? JSON.stringify(item.metadata) : null,
        item.outputSchema ? JSON.stringify(item.outputSchema) : null,
        item.spendLimitUsd,
        item.timeoutSeconds,
        item.branch,
        item.fork ? 1 : 0,
        item.keepAgent === null ? null : item.keepAgent ? 1 : 0,
        itemKeys[i]!,
        item.collect ? JSON.stringify(item.collect) : null,
        item.collectTo ?? null,
        // Preserve the empty result even for items that fail before the worker returns.
        (item.collect ?? collect) !== undefined ? "[]" : null,
      );
    }

    t.alarmJobs.pushSync({
      id: SWARM_TICK_JOB,
      fn: SWARM_TICK_JOB_FN,
      time: now + SWARM_TICK_INTERVAL_MS,
      retry: "retry",
    });
    return false;
  });
  if (raced) {
    const winner = readMetaOrNull(t)!;
    if (winner.tenant_id !== params.tenantId) throw apiError("swarm_not_found", `Swarm '${params.swarmId}' not found`);
    return input.wait === true ? waitSwarm(t, params.tenantId) : buildSummary(t, winner);
  }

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

/**
 * A waiting retry of an existing swarm: drives it to the end (as `wait: true` does) and returns it with its items. Never
 * creates one: a swarm that is gone is `swarm_not_found`, so the caller goes through every create check again.
 */
export async function waitSwarm(t: Agent, tenantId: string): Promise<SwarmDetail> {
  t.ensureSql();
  const meta = readMetaOrNull(t);
  if (!meta || meta.tenant_id !== tenantId) throw apiError("swarm_not_found", "Swarm not found");
  if (meta.status === "running") await driveSwarm(t);
  return getSwarm(t, { tenantId, includeItems: true, limit: Math.min(meta.total_items, SWARM_PAGE_MAX_LIMIT) });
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
  if (meta.status === "running" && !rt.drivePromise && (pendingImportRetryAt(meta) ?? 0) <= Date.now()) {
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
    queueSwarmSettledInTx(t);
  });
  await armSwarmOutbox(t);

  const hasActiveLoop = rt.drivePromise !== null;
  // Abort active worker loop immediately.
  rt.abortController?.abort(apiError("swarm_cancelled", "Swarm was cancelled"));

  // Abort running child agents. When `driveSwarm` is active in this isolate, its `finally` block owns
  // ephemeral worker cleanup (avoids concurrent double-cleanup races); when no loop is active (e.g. post-eviction
  // orphan), clean up orphaned ephemeral workers inline.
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
      if (!hasActiveLoop && info.ephemeral && !info.keep) {
        await cleanupEphemeralAgent(t.env, tenantId, agentId, info.agentKey);
      }
    }),
  );

  await t.alarmJobs.cancel(SWARM_TICK_JOB).catch(() => {});
  const tenantStub = getTenantStub(t.env, tenantId);
  await cleanupSwarmImportToken(tenantStub, meta.swarm_id);
  if (rt.importVm) {
    await stopSwarmImportVm(t.env, tenantId, rt.importVm.vmId, rt.importVm.lineage);
  }
  if (meta.prepare_state === "pending" && cfg.repo?.source === "github") {
    await tenantStub.deleteSwarmOwnedRepos(meta.swarm_id).catch(() => {});
  }
  await scheduleSwarmRetentionCleanup(t);

  const updated = readMetaOrNull(t)!;
  const summary = buildSummary(t, updated);
  await syncSwarmIndex(t, summary);
  return summary;
}

async function scheduleSwarmRetentionCleanup(t: Agent): Promise<void> {
  try {
    t.alarmJobs.pushSync({
      id: SWARM_CLEANUP_JOB,
      fn: SWARM_CLEANUP_JOB_FN,
      time: Date.now() + SWARM_RETENTION_MS,
      retry: "retry",
    });
    await t.alarmJobs.rearm();
  } catch {
    // Best-effort retention cleanup scheduling.
  }
}

async function deleteSwarmOwnedReposForCleanup(tenantId: string, swarmId: string, env: Env): Promise<void> {
  const tenantStub = getTenantStub(env, tenantId);
  await cleanupSwarmImportToken(tenantStub, swarmId);
  await callTenantRpcOrPending("deleteSwarmOwnedRepos", () => tenantStub.deleteSwarmOwnedRepos(swarmId), "Tenant service");
}

export async function deleteSwarm(t: Agent, tenantId: string): Promise<{ deleted: true }> {
  t.ensureSql();
  const meta = readMetaOrNull(t);
  if (!meta || meta.tenant_id !== tenantId) {
    throw apiError("swarm_not_found", "Swarm not found");
  }
  if (!isTerminalSwarmStatus(meta.status)) {
    await cancelSwarm(t, tenantId);
  }
  const rt = getRuntime(t);
  if (rt.drivePromise) {
    await rt.drivePromise.catch(() => {});
  }
  await deleteSwarmOwnedReposForCleanup(tenantId, meta.swarm_id, t.env);
  await t.alarmJobs.cancel(SWARM_TICK_JOB).catch(() => {});
  await t.alarmJobs.cancel(SWARM_CLEANUP_JOB).catch(() => {});
  t.ctx.storage.transactionSync(() => {
    t.ctx.storage.sql.exec(`DROP TABLE IF EXISTS swarm_items`);
    t.ctx.storage.sql.exec(`DROP TABLE IF EXISTS swarm_meta`);
  });
  return { deleted: true };
}

export async function runSwarmCleanupAlarm(t: Agent): Promise<void> {
  const meta = readMetaOrNull(t);
  if (!meta || !isTerminalSwarmStatus(meta.status)) return;
  await deleteSwarmOwnedReposForCleanup(meta.tenant_id, meta.swarm_id, t.env);
  // The tenant's index row goes first (a retry of the job finds the tables still there): an idempotency key whose
  // swarm is gone must not name it any more.
  await getTenantStub(t.env, meta.tenant_id).deleteSwarmIndex(meta.swarm_id);
  t.ctx.storage.transactionSync(() => {
    t.ctx.storage.sql.exec(`DROP TABLE IF EXISTS swarm_items`);
    t.ctx.storage.sql.exec(`DROP TABLE IF EXISTS swarm_meta`);
  });
}

export async function runSwarmTickAlarm(t: Agent): Promise<AlarmJobOutcome> {
  const meta = readMetaOrNull(t);
  if (!meta || meta.status !== "running") return;
  await driveSwarm(t);
  const after = readMetaOrNull(t);
  if (after && after.status === "running") {
    if (after.prepare_state === "pending") {
      const retryAt = pendingImportRetryAt(after);
      return { rescheduleAt: retryAt && retryAt > Date.now() ? retryAt : Date.now() + SWARM_TICK_INTERVAL_MS };
    }
    const remaining =
      t.ctx.storage.sql
        .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM swarm_items WHERE status IN ('pending', 'running')`)
        .toArray()[0]?.cnt ?? 0;
    return { rescheduleAt: Date.now() + (remaining > 0 ? SWARM_WAVE_RESCHEDULE_MS : SWARM_TICK_INTERVAL_MS) };
  }
  return;
}

// ---- Settle events, completion cursor and compact views (Hosted MCP `fan_out`, `task_status`, `task_result`) ----

export const SWARM_OUTBOX_JOB = "camelrun:swarm_outbox";
export const SWARM_OUTBOX_JOB_FN = "camelrun_swarm_outbox";

/** The account webhook event for a settled swarm (`swarm.completed`, `swarm.failed`, `swarm.cancelled`). */
export const swarmEventType = (status: SwarmStatus): string => `swarm.${status}`;

/** `data` of a swarm's settle events: the handle, counts and cost (items: task_result / GET /v2/swarms/:id). */
export function swarmSettledPayload(summary: SwarmSummary): Record<string, unknown> {
  return {
    taskId: `swarm:${summary.id}`,
    kind: "swarm",
    swarmId: summary.id,
    status: summary.status,
    progress: {
      total: summary.progress.total,
      completed: summary.progress.completed,
      failed: summary.progress.failed,
      cancelled: summary.progress.cancelled,
      skipped: summary.progress.skipped,
    },
    costUsd: summary.costUsd,
    spendLimitUsd: summary.spendLimitUsd,
    budgetExceeded: summary.budgetExceeded,
    ...(summary.error ? { error: summary.error } : {}),
    ...(summary.metadata ? (boundedJson(summary.metadata) !== undefined ? { metadata: summary.metadata } : { metadataTruncated: true }) : {}),
  };
}

/**
 * Inside the transaction that settles the swarm: the account event (`swarm.<status>`, every account webhook that
 * subscribes) and, with `notify`, the swarm's own `task.<status>` notification, on this object's outbox. Event ids are
 * the swarm's and the status's, so settling twice adds nothing. A swarm DO has no agent config, so its outbox is
 * driven by the `camelrun_swarm_outbox` alarm job (`armSwarmOutbox`), not the agent's periodic alarm.
 */
function queueSwarmSettledInTx(t: Agent): void {
  const meta = readMetaOrNull(t);
  if (!meta || !isTerminalSwarmStatus(meta.status)) return;
  const summary = buildSummary(t, meta);
  const payload = swarmSettledPayload(summary);
  const now = Date.now();
  const insert = (id: string, message: unknown, required: number) => t.ctx.storage.sql.exec(
    "INSERT OR IGNORE INTO app_webhook_deliveries (id, message_json, next_attempt_at, required) VALUES (?, ?, ?, ?)",
    id, JSON.stringify(message), now, required,
  );
  const accountEventId = `evt_swarm_${meta.swarm_id}_${meta.status}`;
  // required 0, as run.completed: retried on 5xx, 429 and network errors up to APP_WEBHOOK_MAX_ATTEMPTS (about
  // 25 minutes), a receiver's other 4xx is final. Never uncapped: a dead endpoint must not keep this object waking.
  insert(accountEventId, {
    kind: "webhook", tenantId: meta.tenant_id, eventType: swarmEventType(meta.status), eventId: accountEventId,
    createdAt: now, payload,
  } satisfies QueueMessagePayload, 0);
  const cfg = JSON.parse(meta.config_json) as SwarmStoredConfig;
  if (cfg.notify?.webhook) {
    const message = taskNotifyMessage(meta.tenant_id, cfg.notify.webhook, `task.${meta.status}`, `evt_task_${meta.swarm_id}_${meta.status}`, payload);
    insert(message.eventId, message, 0);
  }
  t.alarmJobs.pushSync({ id: SWARM_OUTBOX_JOB, fn: SWARM_OUTBOX_JOB_FN, time: now, retry: "retry" });
}

async function armSwarmOutbox(t: Agent): Promise<void> {
  await t.alarmJobs.rearm().catch((err) => {
    logEvent("swarm_outbox_arm_failed", { error: err }, { level: "warn" });
  });
}

/** The swarm outbox job: deliver what is due, then come back for retries (backoff is in the rows). */
export async function runSwarmOutboxAlarm(t: Agent): Promise<AlarmJobOutcome> {
  await deliverDueAppWebhooks(t, Date.now(), () => t.destroying);
  const next = t.ctx.storage.sql
    .exec<{ due: number | null }>("SELECT MIN(next_attempt_at) AS due FROM app_webhook_deliveries")
    .one().due;
  return next === null ? undefined : { rescheduleAt: Math.max(Date.now() + 250, next) };
}

/** One row of a swarm's compact table (`task_result`) and of its completion feed (`task_status` newItems). */
export interface SwarmCompactItem {
  index: number;
  status: SwarmItemStatus;
  summary: string;
  costUsd: number;
  repoId?: string;
  branch?: string;
  collected?: string[];
  diffStat?: SwarmItemDiffStat;
  error?: { code: string; message: string };
}

function compactItem(
  row: Pick<SwarmItemRow, "idx" | "status" | "summary" | "text" | "output_json" | "cost_usd" | "error_json" | "repo_id" | "branch" | "diff_stat_json" | "collected_json">,
  maxChars: number,
): SwarmCompactItem {
  const error = row.error_json ? (JSON.parse(row.error_json) as { code: string; message: string }) : null;
  const source = row.summary || row.text || row.output_json || error?.message || "";
  const diffStat = row.diff_stat_json ? (JSON.parse(row.diff_stat_json) as SwarmItemDiffStat) : null;
  return {
    index: row.idx,
    ...(row.collected_json != null ? { collected: JSON.parse(row.collected_json) as string[] } : {}),
    status: row.status,
    summary: truncateSummary(source, maxChars).summary,
    costUsd: Number((Number(row.cost_usd ?? 0)).toFixed(8)),
    ...(row.repo_id ? { repoId: row.repo_id, ...(row.branch ? { branch: row.branch } : {}), ...(diffStat ? { diffStat } : {}) } : {}),
    ...(error ? { error: { code: error.code, message: truncateSummary(error.message, 300).summary } } : {}),
  };
}

// Only the head of a long reply or output is read: a compact row shows at most a few hundred characters of it.
const COMPACT_COLUMNS = "idx, status, summary, CASE WHEN summary IS NULL OR summary = '' THEN substr(text, 1, 1000) END AS text, "
  + "CASE WHEN (summary IS NULL OR summary = '') AND (text IS NULL OR text = '') THEN substr(output_json, 1, 1000) END AS output_json, cost_usd, error_json, repo_id, branch, diff_stat_json, collected_json";
/**
 * A page of compact items stays under this many JSON characters, so Hosted MCP's pretty-printed result (indentation
 * adds about a fifth) never reaches its 100,000-character cap and loses `nextCursor`.
 */
const COMPACT_PAGE_MAX_CHARS = 60_000;

/** How many of `items` fit in the page budget (always at least one, so a cursor moves). */
function fitPage(items: SwarmCompactItem[]): number {
  let chars = 2;
  for (let i = 0; i < items.length; i++) {
    chars += JSON.stringify(items[i]).length + 1;
    if (chars > COMPACT_PAGE_MAX_CHARS && i > 0) return i;
  }
  return items.length;
}

function assignDoneSeqs(t: Agent): void {
  ensureSwarmColumns(t, true);
  const sql = t.ctx.storage.sql;
  t.ctx.storage.transactionSync(() => {
    const pending = sql.exec<{ idx: number }>(
      "SELECT idx FROM swarm_items WHERE done_seq IS NULL AND status NOT IN ('pending', 'running') ORDER BY ended_at, idx",
    ).toArray();
    if (!pending.length) return;
    let next = Number(sql.exec<{ m: number | null }>("SELECT MAX(done_seq) AS m FROM swarm_items").one().m ?? 0);
    for (const { idx } of pending) sql.exec("UPDATE swarm_items SET done_seq = ?1 WHERE idx = ?2", ++next, idx);
  });
}

function readTenantMeta(t: Agent, tenantId: string): SwarmMetaRow {
  t.ensureSql();
  const meta = readMetaOrNull(t);
  if (!meta || meta.tenant_id !== tenantId) throw apiError("swarm_not_found", "Swarm not found");
  // Resume a swarm an eviction interrupted (as getSwarm does).
  if (meta.status === "running" && !getRuntime(t).drivePromise && (pendingImportRetryAt(meta) ?? 0) <= Date.now()) {
    t.ctx.waitUntil(driveSwarm(t).catch(() => {}));
  }
  return meta;
}

/**
 * The swarm's summary and the items settled after completion cursor `after` (oldest first, at most `limit`), compact.
 * `cursor` is the last item's sequence (pass it back); `more` says more settled items wait. Without `after`, no items
 * and the current cursor (0 is the start: every settled item).
 */
export async function getSwarmCompletions(
  t: Agent, opts: { tenantId: string; after?: number; limit?: number; summaryChars?: number },
): Promise<{ summary: SwarmSummary; items: SwarmCompactItem[]; cursor: number; more: boolean }> {
  const meta = readTenantMeta(t, opts.tenantId);
  assignDoneSeqs(t);
  if (opts.after === undefined) {
    // No cursor yet: where the feed stands now, so the next poll returns only what settles after it.
    const max = Number(t.ctx.storage.sql.exec<{ m: number | null }>("SELECT MAX(done_seq) AS m FROM swarm_items").one().m ?? 0);
    return { summary: buildSummary(t, meta), items: [], cursor: max, more: false };
  }
  const after = Math.max(0, Math.floor(opts.after));
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
  const rows = t.ctx.storage.sql.exec<Parameters<typeof compactItem>[0] & { done_seq: number }>(
    `SELECT ${COMPACT_COLUMNS}, done_seq FROM swarm_items WHERE done_seq > ?1 ORDER BY done_seq LIMIT ?2`, after, limit + 1,
  ).toArray();
  const compact = rows.slice(0, limit).map((r) => compactItem(r, opts.summaryChars ?? 200));
  const fit = fitPage(compact);
  return {
    summary: buildSummary(t, meta),
    items: compact.slice(0, fit),
    cursor: fit ? rows[fit - 1]!.done_seq : after,
    more: rows.length > fit,
  };
}

/** A page of the swarm's compact table by item index (`task_result`): 400-character summaries and costs. */
export async function getSwarmTable(
  t: Agent, opts: { tenantId: string; cursor?: number; limit?: number; status?: SwarmItemStatus },
): Promise<{ summary: SwarmSummary; items: SwarmCompactItem[]; nextCursor: number | null }> {
  const meta = readTenantMeta(t, opts.tenantId);
  const start = Math.max(0, Math.floor(opts.cursor ?? 0));
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
  const rows = (opts.status
    ? t.ctx.storage.sql.exec<Parameters<typeof compactItem>[0]>(
        `SELECT ${COMPACT_COLUMNS} FROM swarm_items WHERE status = ?1 AND idx >= ?2 ORDER BY idx LIMIT ?3`, opts.status, start, limit + 1)
    : t.ctx.storage.sql.exec<Parameters<typeof compactItem>[0]>(
        `SELECT ${COMPACT_COLUMNS} FROM swarm_items WHERE idx >= ?1 ORDER BY idx LIMIT ?2`, start, limit + 1)
  ).toArray();
  const compact = rows.slice(0, limit).map((r) => compactItem(r, SWARM_TOOL_SUMMARY_MAX_CHARS));
  const fit = fitPage(compact);
  return {
    summary: buildSummary(t, meta),
    items: compact.slice(0, fit),
    nextCursor: rows.length > fit ? rows[fit]!.idx : null,
  };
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

  let done = false;
  const work = trackAuxiliaryWork(t, async () => {
    try {
      let meta = readMetaOrNull(t);
      if (!meta || meta.status !== "running") return;

      let cfg = JSON.parse(meta.config_json) as SwarmStoredConfig;
      const tenantStub = getTenantStub(t.env, meta.tenant_id);
      const abortController = new AbortController();
      rt.abortController = abortController;

      // Async GitHub import phase (M1, M4, M5): keeps status='running' while prepare_state='pending'.
      if (meta.prepare_state === "pending" && cfg.repo?.source === "github") {
        const githubCfg = cfg.repo;
        if (githubCfg.importRetryAt && Date.now() < githubCfg.importRetryAt) return;

        const failImport = async (code: string, message: string): Promise<void> => {
          const now = Date.now(), errJson = JSON.stringify({ code, message });
          t.ctx.storage.transactionSync(() => {
            t.ctx.storage.sql.exec(`UPDATE swarm_meta SET status = 'failed', prepare_state = 'failed', ended_at = ?1, error_json = ?2 WHERE id = 1 AND status = 'running'`, now, errJson);
            t.ctx.storage.sql.exec(`UPDATE swarm_items SET status = 'skipped', ended_at = ?1, error_json = ?2 WHERE status IN ('pending', 'running')`, now, errJson);
            queueSwarmSettledInTx(t);
          });
          await armSwarmOutbox(t);
          await t.alarmJobs.cancel(SWARM_TICK_JOB).catch(() => {});
          await scheduleSwarmRetentionCleanup(t);
          const failedMeta = readMetaOrNull(t);
          if (failedMeta) await syncSwarmIndex(t, buildSummary(t, failedMeta));
        };

        const scheduleImportRetry = async (persistedAttempt: number): Promise<void> => {
          const retryAt = Date.now() + SWARM_TICK_INTERVAL_MS;
          const { importRetryAt: _r, ...baseCfg } = githubCfg;
          const retryCfg: SwarmStoredConfig = { ...cfg, repo: { ...baseCfg, importAttempt: persistedAttempt, importRetryAt: retryAt } };
          const updated = t.ctx.storage.sql.exec(
            `UPDATE swarm_meta SET config_json = ?1 WHERE id = 1 AND status = 'running'`,
            JSON.stringify(retryCfg),
          ).rowsWritten > 0;
          if (!updated) return;
          t.alarmJobs.pushSync({ id: SWARM_TICK_JOB, fn: SWARM_TICK_JOB_FN, time: retryAt, retry: "retry" });
          await t.alarmJobs.rearm().catch(() => {});
        };

        const attempt = (githubCfg.importAttempt ?? 0) + 1;
        if (attempt > MAX_GITHUB_IMPORT_ATTEMPTS) {
          await failImport("repository_clone_error", "GitHub repository import exceeded maximum attempts");
          return;
        }

        const { importRetryAt: _r, ...baseGithubCfg } = githubCfg;
        const nextCfg: SwarmStoredConfig = { ...cfg, repo: { ...baseGithubCfg, importAttempt: attempt } };
        t.ctx.storage.sql.exec(`UPDATE swarm_meta SET config_json = ?1 WHERE id = 1 AND status = 'running'`, JSON.stringify(nextCfg));
        cfg = nextCfg;

        let imported: Awaited<ReturnType<typeof importGitHubRepoToCamelFs>> | null = null;
        try {
          imported = await importGitHubRepoToCamelFs({
            env: t.env, tenantId: meta.tenant_id, swarmId: meta.swarm_id, repo: baseGithubCfg.github, ref: baseGithubCfg.ref, attempt, signal: abortController.signal,
            credential: baseGithubCfg.credentialId && baseGithubCfg.credentialKey ? { id: baseGithubCfg.credentialId, key: baseGithubCfg.credentialKey } : null,
            onVmStarted: (vmInfo) => { rt.importVm = vmInfo; },
          });
          rt.importVm = null;
          await cleanupSwarmImportToken(tenantStub, meta.swarm_id);
        } catch (err) {
          rt.importVm = null;
          await cleanupSwarmImportToken(tenantStub, meta.swarm_id);
          const cur = readMetaOrNull(t);
          if (!cur || cur.status !== "running" || abortController.signal.aborted) return;
          const api = extractApiError(err);
          if (api?.code === "concurrency_limit_exceeded") {
            await scheduleImportRetry(attempt - 1);
            return;
          }
          // F2: retry transient import errors on the 30 s tick up to MAX_GITHUB_IMPORT_ATTEMPTS so retries outlast DO rollouts.
          if ((!api || Boolean((API_ERROR_CODES as Record<string, { retryable?: boolean }>)[api.code]?.retryable)) && attempt < MAX_GITHUB_IMPORT_ATTEMPTS) {
            logEvent("swarm_github_import_retry", { swarmId: meta.swarm_id, attempt, code: api?.code ?? "network_error", error: err instanceof Error ? err.message : String(err) });
            await scheduleImportRetry(attempt);
            return;
          }
          await failImport(api?.code ?? "repository_clone_error", api?.message ?? (err instanceof Error ? err.message : String(err)));
          return;
        }

        const afterImportMeta = readMetaOrNull(t);
        if (!imported || !afterImportMeta || afterImportMeta.status !== "running" || abortController.signal.aborted) return;
        const finalizedCfg: SwarmStoredConfig = {
          ...cfg,
          repo: {
            ...baseGithubCfg,
            importAttempt: attempt,
            baseRepoId: imported.baseRepoId, baseLineage: imported.baseLineage, baseRef: imported.baseRef, baseCommit: imported.baseCommit, sourceSha: imported.sourceSha,
          },
        };
        t.ctx.storage.transactionSync(() => {
          t.ctx.storage.sql.exec(
            `UPDATE swarm_meta SET prepare_state = 'done', import_vm_ms = import_vm_ms + ?1, import_cost_usd = ROUND(import_cost_usd + ?2, 8), config_json = ?3 WHERE id = 1 AND status = 'running'`,
            imported.vmMs, imported.costUsd, JSON.stringify(finalizedCfg),
          );
        });
        meta = readMetaOrNull(t)!;
        if (!meta || meta.status !== "running") return;
        cfg = JSON.parse(meta.config_json) as SwarmStoredConfig;
        await syncSwarmIndex(t, buildSummary(t, meta));
      }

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
    let timedOut = false;
    const definitionCache = new Map<string, { slug: string; config: Partial<SwarmWorkerConfig> } | null>();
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
        timedOut = true;
        abortController.abort(apiError("swarm_timeout", "Swarm exceeded 6-hour wall-clock limit"));
        return;
      }

      // Check budget before launching a brand-new item (items already `running` reattach to collect results).
      if (row.status === "pending" && budget?.isExhausted()) {
        markRemainingSkippedBudget();
        return;
      }

      const startedAt = row.started_at ?? Date.now();
      const attempt = row.attempts + 1;
      t.ctx.storage.sql.exec(
        `UPDATE swarm_items SET status = 'running', started_at = COALESCE(started_at, ?1), attempts = attempts + 1 WHERE idx = ?2 AND status IN ('pending', 'running')`,
        startedAt,
        row.idx,
      );

      const rawItemTarget = row.target_json ? (JSON.parse(row.target_json) as SwarmTarget) : cfg.target;
      if (!rawItemTarget) {
        t.ctx.storage.sql.exec(
          `UPDATE swarm_items SET status = 'failed', ended_at = ?1, error_json = ?2 WHERE idx = ?3`,
          Date.now(),
          JSON.stringify({ code: "invalid_request", message: "Item target is missing" }),
          row.idx,
        );
        return;
      }
      const itemTarget = await openSwarmTarget(t.env, meta.tenant_id, rawItemTarget);

      const outputSchema = row.output_schema_json
        ? (JSON.parse(row.output_schema_json) as Record<string, unknown>)
        : cfg.outputSchema;
      const itemSpendLimit = row.spend_limit_usd ?? meta.item_spend_limit_usd ?? undefined;
      const itemTimeoutSeconds = Math.min(
        row.timeout_seconds ?? cfg.timeoutSeconds,
        Math.max(5, Math.floor((wallDeadline - Date.now()) / 1000)),
      );
      const keepAgent = row.keep_agent !== null ? row.keep_agent === 1 : cfg.keepAgents;
      const isForkItem = row.fork === 1 || cfg.fork === true || Boolean(cfg.repo);

      let ephemeralAgentToCleanup: { agentId: string; agentKey: string } | null = null;
      const itemCollect = row.collect_json ? JSON.parse(row.collect_json) as string[] : cfg.collect;
      const itemCollectTo = row.collect_to ?? cfg.collectTo;
      let collectedBranch: Parameters<typeof deleteCollectedChildBranch>[0] | undefined;
      let emptyForkToDelete: string | null = null;
      try {
        const res = await executeSwarmChild({
          env: t.env,
          tenantId: meta.tenant_id,
          target: itemTarget,
          prompt: row.prompt,
          idempotencyKey: row.idempotency_key,
          ephemeralKey: row.child_agent_key ?? row.idempotency_key,
          cachedDefaultModel,
          definitionCache,
          budget,
          signal: abortController.signal,
          parentContext: cfg.parentContext ?? undefined,
          options: {
            outputSchema,
            spendLimitUsd: itemSpendLimit,
            timeoutSeconds: itemTimeoutSeconds,
            branch: (row.branch ?? cfg.branch) as SwarmBranchMode | undefined,
            fork: isForkItem,
            keepAgent,
          },
          ...(isForkItem ? { swarmFork: { swarmId: meta.swarm_id, itemIndex: row.idx, attempt, ownerKind: keepAgent ? ("agent" as const) : ("swarm" as const), ...(cfg.repo?.baseRepoId ? { baseRepoId: cfg.repo.baseRepoId, baseLineage: cfg.repo.baseLineage, baseRef: cfg.repo.baseRef, baseCommit: cfg.repo.baseCommit } : {}) } } : {}),
          onWorkerProvisioned: async (info) => {
            if (info.ephemeral && !keepAgent) ephemeralAgentToCleanup = { agentId: info.agentId, agentKey: info.agentKey };
            if (!info.repoId) return;
            // B2 + M7: delete superseded retry fork and record fork provenance before child starts.
            const prev = t.ctx.storage.sql.exec<{ repo_id: string | null }>(`SELECT repo_id FROM swarm_items WHERE idx = ?1 LIMIT 1`, row.idx).toArray()[0];
            if (prev?.repo_id && prev.repo_id !== info.repoId) await tenantStub.deleteSwarmOwnedRepo(meta.swarm_id, prev.repo_id).catch(() => {});
            t.ctx.storage.sql.exec(
              `UPDATE swarm_items SET child_agent_id = COALESCE(child_agent_id, ?1), child_agent_key = COALESCE(child_agent_key, ?2), repo_id = ?3, lineage = COALESCE(?4, lineage), fork_commit = COALESCE(?5, fork_commit), fork_tree = COALESCE(?6, fork_tree), branch = COALESCE(?7, branch) WHERE idx = ?8`,
              info.agentId, info.agentKey, info.repoId, info.lineage ?? null, info.forkCommit ?? null, info.forkTree ?? null, info.branch, row.idx,
            );
          },
          onChildStarted: (info) => {
            if (info.ephemeral && !keepAgent) ephemeralAgentToCleanup = { agentId: info.agentId, agentKey: info.agentKey };
            rt.runningAgents.set(row.idx, { agentId: info.agentId, agentKey: info.agentKey, ephemeral: info.ephemeral });
            t.ctx.storage.sql.exec(
              `UPDATE swarm_items SET child_agent_id = ?1, child_agent_key = ?2, child_run_id = ?3, branch = COALESCE(?4, branch) WHERE idx = ?5`,
              info.agentId, info.agentKey, info.runId, info.branch, row.idx,
            );
          },
        });

        rt.runningAgents.delete(row.idx);
        if (res.ephemeral && !keepAgent) ephemeralAgentToCleanup = { agentId: res.agentId, agentKey: res.agentKey };

        let collectionError: { code: string; message: string } | null = null;
        if (res.status === "completed" && itemCollect?.length) {
          // Keep the settled child's spend and usage even if its file transfer fails.
          try {
            const parent = cfg.parentContext;
            const host = parent?.parentConfig.repoId
              ? { ...parent.parentConfig, agentId: parent.parentAgentId }
              : cfg.hostRepo;
            if (!host) throw apiError("collect_no_host_repo", "Cannot collect files: swarm has no shared repository");
            const childBranch = res.branch || host.branch;
            const result = await collectChildFiles({
              env: t.env, tenantId: meta.tenant_id, host,
              child: { agentId: res.agentId, repoId: res.repoId, lineage: res.lineage ?? null, branch: childBranch, commitPending: res.commitPending },
              patterns: itemCollect, collectTo: itemCollectTo,
              defaultSubdir: sanitizeCollectChildSlug(`${meta.swarm_id}-item-${row.idx}`, `item-${row.idx}`),
              signal: abortController.signal,
            });
            res.collected = result.collected;
            collectedBranch = {
              env: t.env, tenantId: meta.tenant_id, lineage: res.lineage ?? host.lineage,
              childBranch, hostBranch: host.branch, childAgentId: res.agentId,
            };
          } catch (err) {
            if (abortController.signal.aborted || timedOut) throw err;
            const api = extractApiError(err);
            collectionError = { code: api?.code ?? "item_failed", message: api?.message ?? (err instanceof Error ? err.message : String(err)) };
          }
        }

        // B1 + N3 + F9: flush VM delta only when pending, compute diffStat, fail closed on branch match, drop empty forks.
        const storedFork = t.ctx.storage.sql
          .exec<{ repo_id: string | null; lineage: string | null; fork_commit: string | null; fork_tree: string | null; branch: string | null }>(
            `SELECT repo_id, lineage, fork_commit, fork_tree, branch FROM swarm_items WHERE idx = ?1 LIMIT 1`, row.idx,
          ).toArray()[0];
        let finalRepoId = storedFork?.repo_id ?? null, finalForkCommit = storedFork?.fork_commit ?? null;
        const finalForkTree = storedFork?.fork_tree ?? null, finalLineage = storedFork?.lineage ?? null;
        const finalBranch = res.branch ?? storedFork?.branch ?? null;
        let finalHeadCommit: string | null = null, finalDiffStat: SwarmItemDiffStat | null = null;

        if (isForkItem && finalRepoId && finalLineage && finalForkCommit && finalForkTree) {
          const cfs = new CamelFsClient(t.env, meta.tenant_id);
          if (res.commitPending) {
            const { vmIds } = await getAgentStub(t.env, res.agentId).deletionListVms().catch(() => ({ vmIds: [] as string[] }));
            for (const vmId of vmIds) await stopVmFlushed(cfs, vmId, finalLineage, { attempts: 30, signal: abortController.signal }).catch(() => {});
          }
          const listed = await cfs.listRefs(finalLineage).catch(() => ({ refs: [] as Array<{ name: string; commit: string; tree: string }> }));
          const refRow = finalBranch ? listed.refs.find((r) => r.name === finalBranch) : undefined;
          if (refRow) {
            if (refRow.tree === finalForkTree && !keepAgent) {
              emptyForkToDelete = finalRepoId; finalRepoId = null; finalForkCommit = null;
            } else {
              finalHeadCommit = refRow.commit;
              if (refRow.tree === finalForkTree) finalDiffStat = { added: 0, modified: 0, deleted: 0, totalFiles: 0 };
              else {
                const diffRes = await computeRepoDiff(cfs, finalLineage, { from: finalForkCommit, to: refRow.commit, defaultRef: finalBranch ?? refRow.name, statOnly: true, excludeNoise: !res.skippedFiles?.length }).catch(() => null);
                if (diffRes) finalDiffStat = diffRes.summary;
              }
            }
          }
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
          collectionError ?? res.error ??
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
                    ended_at = ?13,
                    repo_id = ?14,
                    fork_commit = ?15,
                    head_commit = ?16,
                    diff_stat_json = ?17,
                    skipped_json = ?18,
                    collected_json = ?19
              WHERE idx = ?20 AND status = 'running'`,
            collectionError ? "failed" : itemStatus,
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
            finalRepoId,
            finalForkCommit,
            finalHeadCommit,
            finalDiffStat ? JSON.stringify(finalDiffStat) : null,
            res.skippedFiles?.length ? JSON.stringify(res.skippedFiles) : null,
            itemCollect !== undefined ? JSON.stringify(res.collected ?? []) : null,
            row.idx,
          );
          if (!budget && res.costUsd > 0) {
            t.ctx.storage.sql.exec(
              `UPDATE swarm_meta SET spent_usd = ROUND(spent_usd + ?1, 8) WHERE id = 1`,
              res.costUsd,
            );
          }
        });

        if (ephemeralAgentToCleanup && collectedBranch) {
          await cleanupEphemeralAgent(t.env, meta.tenant_id, res.agentId, res.agentKey);
          ephemeralAgentToCleanup = null;
          await deleteCollectedChildBranch(collectedBranch);
        }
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
        } else if (timedOut || code === "swarm_timeout") {
          t.ctx.storage.sql.exec(
            `UPDATE swarm_items SET status = 'failed', ended_at = ?1, error_json = ?2 WHERE idx = ?3 AND status IN ('pending', 'running')`,
            now,
            JSON.stringify({ code: "swarm_timeout", message: "Swarm exceeded 6-hour wall-clock limit" }),
            row.idx,
          );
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
        if (emptyForkToDelete && !keepAgent) {
          await tenantStub.deleteSwarmOwnedRepo(meta.swarm_id, emptyForkToDelete).catch(() => {});
        }
      }
    };

      // Pull previously `running` items first (reattach after eviction), then `pending` items in order,
      // capped at SWARM_WAVE_MAX_ITEMS (250) per invocation so large swarms never overrun Cloudflare's
      // 10,000 paid subrequest limit in a single invocation.
      const workRows = t.ctx.storage.sql
        .exec<SwarmItemRow>(
          `SELECT * FROM swarm_items
            WHERE status IN ('running', 'pending')
            ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, idx ASC
            LIMIT ?1`,
          SWARM_WAVE_MAX_ITEMS,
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

        if (timedOut || (Date.now() >= wallDeadline && remaining > 0)) {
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
            queueSwarmSettledInTx(t);
          });
          await armSwarmOutbox(t);
        } else if (remaining === 0) {
          const now = Date.now();
          const finalStatus: SwarmStatus = finalMeta.cancelled_at !== null ? "cancelled" : "completed";
          t.ctx.storage.transactionSync(() => {
            const changed = t.ctx.storage.sql.exec(
              `UPDATE swarm_meta SET status = ?1, ended_at = ?2 WHERE id = 1 AND status = 'running'`,
              finalStatus,
              now,
            ).rowsWritten > 0;
            if (changed) queueSwarmSettledInTx(t);
          });
          await armSwarmOutbox(t);
        } else {
          // More waves remain: sync intermediate progress and immediately reschedule next wave via AlarmJobs.
          await syncSwarmIndex(t, buildSummary(t, finalMeta));
          t.alarmJobs.pushSync({
            id: SWARM_TICK_JOB,
            fn: SWARM_TICK_JOB_FN,
            time: Date.now() + SWARM_WAVE_RESCHEDULE_MS,
            retry: "retry",
          });
          await t.alarmJobs.rearm().catch(() => {});
        }
      }

      const settledMeta = readMetaOrNull(t);
      if (settledMeta && isTerminalSwarmStatus(settledMeta.status)) {
        await t.alarmJobs.cancel(SWARM_TICK_JOB).catch(() => {});
        await scheduleSwarmRetentionCleanup(t);
        await syncSwarmIndex(t, buildSummary(t, settledMeta));
      }
    } finally {
      done = true;
      rt.importVm = null;
      rt.abortController = null;
      rt.drivePromise = null;
    }
  });

  if (!done) rt.drivePromise = work;
  return work;
}
