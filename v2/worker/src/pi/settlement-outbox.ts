import { logSettlementFailure, type SettleUsageInput } from "../settlement.ts";
import { drainSqlOutbox, outboxBackoffMs } from "../lib/sql-outbox.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import type { CostSource, Env } from "../types.ts";
import { accrueAgentTime, calculateAgentTimeCostUsd, calculateVmCostUsd } from "./models.ts";
import { readFirstToolMs } from "./run-speed.ts";
import { concreteModelId } from "../model-ids.ts";

/**
 * AgentDO settlement outbox.
 *
 * Every platform charge an agent owes (a run, a stand-alone compaction, a dream) is first written here as a
 * "charge owed" row — in the SAME SQLite transaction that makes the run terminal — and only then delivered to
 * TenantDO. The row is deleted when TenantDO acknowledges; until then the periodic job retries it with backoff.
 * `ref_id` is the idempotency key on both sides: one row here, one `credit_ledger` row in TenantDO.
 */
export const SETTLEMENT_OUTBOX_SCHEMA = `
  CREATE TABLE IF NOT EXISTS settlements (
    ref_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    input_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    next_attempt_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_settlements_due ON settlements(next_attempt_at);
`;

/** `pending_cost`: a charge whose amount TenantDO reads from OpenRouter afterwards (owePendingCost). */
export type SettlementKind = "run" | "compaction" | "dream" | "vm" | "search" | "browser" | "pending_cost";

export interface OwedSettlement {
  refId: string;
  tenantId: string;
  kind: SettlementKind;
  /**
   * The settlement input as the engine knew it when the work finished. For a BYOK run `costUsd` is the catalog
   * cost and `byok` is set; `deliverSettlement` sends the VM-time cost instead and TenantDO applies infra credit.
   */
  input: Omit<SettleUsageInput, "refId"> & {
    /**
     * What `vmMs` cost at each command's instance type (lib/vm-size.ts), already in `costUsd`: a BYOK run is repriced
     * from it. Kept here, not sent to TenantDO. Absent on rows from before per-size prices (all at standard-1).
     */
    vmUsd?: number;
  };
}

type SettlementRow = {
  ref_id: string;
  tenant_id: string;
  kind: string;
  input_json: string;
  attempts: number;
};

/** Deliveries claimed by one drain are invisible to another for this long (an in-flight RPC never runs twice). */
export const SETTLEMENT_CLAIM_MS = 60_000;
/**
 * Retry backoff: 1 s · 2^attempts, capped at one hour. During a long TenantDO outage every AgentDO holding an owed
 * row wakes at most hourly (a billed alarm per wake), and the charge is never dropped.
 */
/** A row that reached this many failed attempts (~1.1 h of retries) is reported once as `settlement_stuck`. */
const SETTLEMENT_STUCK_ATTEMPTS = 12;

export function settlementBackoffMs(attempts: number): number {
  return outboxBackoffMs(attempts);
}

/**
 * MONEY: close a run's open `running` segment straight in SQLite (agent time up to `now` goes into usage_json and
 * the segment marker is cleared), for terminal transitions written as raw UPDATEs rather than via the tracker.
 * Call it immediately before such an UPDATE; a no-op when no segment is open (queued, input_required, already closed).
 */
export function closeRunAgentSegmentSql(sql: SqlStorage, runId: string, now = Date.now()): void {
  const usage = closedSegmentUsage(sql, runId, now);
  if (usage !== null) sql.exec("UPDATE runs SET usage_json = ?1, agent_seg_started_at = NULL WHERE id = ?2", usage, runId);
}

/** MONEY: compute the same closed segment for callers that can save it in their terminal UPDATE. */
export function closedSegmentUsage(sql: SqlStorage, runId: string, now: number): string | null {
  const row = sql
    .exec<{ usage_json: string; started_at: number; agent_seg_started_at: number | null }>(
      "SELECT usage_json, started_at, agent_seg_started_at FROM runs WHERE id = ?1 AND status = 'running' AND agent_seg_started_at IS NOT NULL",
      runId,
    )
    .toArray()[0];
  if (!row || row.agent_seg_started_at === null) return null;
  let usage: { agentMs?: number; costUsd: number; firstTokenMs?: number; firstToolMs?: number };
  try {
    usage = JSON.parse(row.usage_json) as typeof usage;
  } catch {
    usage = { costUsd: 0 };
  }
  // V2-L44. The crash-loop breaker can close a run before the tracker reopens.
  if (usage.firstToolMs === undefined && usage.firstTokenMs !== undefined) {
    try {
      usage.firstToolMs = readFirstToolMs(sql, runId, row.started_at);
    } catch {
      // Unavailable Pi state must never block settlement.
    }
  }
  usage.costUsd = Number(usage.costUsd ?? 0);
  accrueAgentTime(usage, row.agent_seg_started_at, now);
  return JSON.stringify(usage);
}

/** Write a charge-owed row. Call it inside the transaction that commits the terminal state it bills. */
export function enqueueSettlement(sql: SqlStorage, owed: OwedSettlement, now = Date.now()): void {
  sql.exec(
    `INSERT OR IGNORE INTO settlements (ref_id, tenant_id, kind, input_json, created_at, next_attempt_at, attempts)
     VALUES (?1, ?2, ?3, ?4, ?5, ?5, 0)`,
    owed.refId,
    owed.tenantId,
    owed.kind,
    JSON.stringify(owed.input),
    now,
  );
}

/**
 * Terminal runs older than this at the moment the `settlement_enqueued_at` column is created are declared
 * reconciled rather than re-sent. Anything newer that has no charge-owed row is sent through the outbox; TenantDO
 * dedupes on `ref_id`, so a run that WAS settled inline before the outbox existed costs one no-op RPC and nothing else.
 */
const SETTLEMENT_RECONCILE_WINDOW_MS = 7 * 24 * 3_600_000;
/** Rows reconciled per periodic tick; the alarm re-arms while any remain. */
const SETTLEMENT_RECONCILE_BATCH = 25;

/**
 * Add `runs.settlement_enqueued_at` (the per-run "its charge has been accounted for" stamp) and backfill it for
 * runs that ended before the reconcile window. Idempotent; call from the DO's schema setup.
 */
export function ensureRunSettlementColumn(sql: SqlStorage, now = Date.now()): void {
  const columns = sql.exec<{ name: string }>("PRAGMA table_info(runs)").toArray();
  if (columns.some((column) => column.name === "settlement_enqueued_at")) return;
  sql.exec("ALTER TABLE runs ADD COLUMN settlement_enqueued_at INTEGER");
  sql.exec(
    `UPDATE runs SET settlement_enqueued_at = COALESCE(ended_at, ?1)
     WHERE status IN ('completed', 'failed', 'cancelled') AND (ended_at IS NULL OR ended_at < ?2)`,
    now,
    now - SETTLEMENT_RECONCILE_WINDOW_MS,
  );
}

export function hasUnreconciledRuns(sql: SqlStorage): boolean {
  return sql
    .exec("SELECT 1 FROM runs WHERE status IN ('completed', 'failed', 'cancelled') AND settlement_enqueued_at IS NULL LIMIT 1")
    .toArray().length > 0;
}

export interface RunBillingContext {
  tenantId: string;
  agentId: string;
  agentKey: string;
  fallbackModel: () => Promise<string>;
}

/** Funding identity of the run that opened a browser, including after the run settles. */
export function readRunBilling(sql: SqlStorage, runId: string) {
  return sql.exec<{ model: string | null; byok: number | null }>(
    "SELECT billing_model AS model, json_extract(usage_json, '$.byok') AS byok FROM runs WHERE id = ?1", runId,
  ).toArray()[0];
}

type UnsettledRunRow = {
  billing_model: string | null;
  id: string;
  status: string;
  usage_json: string;
  actor: string | null;
  ended_at: number | null;
  batched_into: string | null;
};

/**
 * MONEY: the net under every path that makes a run terminal without going through `finishTrackedRun` (abort of a
 * paused run, input expiry, an isolate lost between the terminal write and its charge-owed row before the outbox
 * existed). Every terminal run with no `settlement_enqueued_at` gets one: a charge-owed row if it has billable usage,
 * a stamp either way. Returns the refIds enqueued. Batched follower runs carry their leader's text, never usage.
 */
export async function reconcileUnsettledRuns(
  sql: SqlStorage,
  billing: RunBillingContext,
  now = Date.now(),
  limit = SETTLEMENT_RECONCILE_BATCH,
): Promise<string[]> {
  const rows = sql
    .exec<UnsettledRunRow>(
      `SELECT id, status, usage_json, actor, ended_at, batched_into, billing_model FROM runs
       WHERE status IN ('completed', 'failed', 'cancelled') AND settlement_enqueued_at IS NULL
       ORDER BY ended_at LIMIT ?1`,
      limit,
    )
    .toArray();
  const enqueued: string[] = [];
  let fallbackModel: string | undefined;
  for (const row of rows) {
    let usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; vmMs?: number; agentMs?: number; costUsd?: number; costSource?: CostSource; byok?: boolean } = {};
    try {
      usage = JSON.parse(row.usage_json) as typeof usage;
    } catch {
      usage = {};
    }
    const inputTokens = Number(usage.inputTokens ?? 0);
    const outputTokens = Number(usage.outputTokens ?? 0);
    const vmMs = Number(usage.vmMs ?? 0);
    const agentMs = Number(usage.agentMs ?? 0);
    const costUsd = Number(usage.costUsd ?? 0);
    const billable = row.batched_into === null && (inputTokens > 0 || outputTokens > 0 || vmMs > 0 || agentMs > 0 || costUsd > 0);
    const refId = `run:${row.id}`;
    if (billable) {
      const needsDefault = requestsDefaultModel(row.billing_model);
      if (needsDefault) fallbackModel ??= await billing.fallbackModel();
      enqueueSettlement(sql, {
        refId,
        tenantId: billing.tenantId,
        kind: "run",
        input: {
          model: concreteModelId(needsDefault ? fallbackModel : row.billing_model!),
          inputTokens,
          outputTokens,
          cacheReadTokens: Number(usage.cacheReadTokens ?? 0),
          vmMs,
          agentMs,
          costUsd,
          ...(usage.costSource ? { costSource: usage.costSource } : {}),
          note: `Agent ${billing.agentKey} (${billing.agentId})`,
          agentId: billing.agentId,
          ...(row.actor ? { actor: row.actor } : {}),
          ...(usage.byok === true ? { byok: true } : {}),
        },
      }, now);
      enqueued.push(refId);
      console.warn(JSON.stringify({
        event: "settlement_reconciled",
        tenantId: billing.tenantId,
        agentId: billing.agentId,
        refId,
        status: row.status,
        endedAt: row.ended_at,
        costUsd,
      }));
    }
    sql.exec("UPDATE runs SET settlement_enqueued_at = ?1 WHERE id = ?2", now, row.id);
  }
  return enqueued;
}

export function settlementDueAt(sql: SqlStorage): number | null {
  const row = sql.exec<{ due: number | null }>("SELECT MIN(next_attempt_at) AS due FROM settlements").one();
  return row.due;
}

/**
 * Settle one owed row with TenantDO. Throws when anything fails so the caller keeps the row and retries; nothing
 * here is swallowed.
 *
 * MONEY: a BYOK run pays its provider itself, so the platform bills only VM and agent time. That infra cost is sent as the
 * settlement's `costUsd` with `byok: true`; TenantDO draws it from the tenant's infra credit and clamps the remainder
 * to the balance, all in the one transaction that writes the ledger row (no separate credit read, no balance read).
 */
async function deliverSettlement(env: Env, owed: OwedSettlement, sql: SqlStorage, stopping: () => boolean): Promise<void> {
  const tenantStub = getTenantStub(env, owed.tenantId);
  // Older engines sometimes queued an alias. Recover the original run's snapshot where possible.
  let model = owed.input.model;
  if (requestsDefaultModel(model)) {
    const snapshot = owed.kind === "run" && owed.refId.startsWith("run:")
      ? readRunBilling(sql, owed.refId.slice(4))?.model : null;
    model = snapshot && !requestsDefaultModel(snapshot) ? snapshot : (await tenantStub.getMe()).defaultModel;
    if (stopping()) return;
  }
  model = concreteModelId(model, env);
  if (model !== owed.input.model) {
    // Persist the repair before delivery so a setting change between retries cannot change the charge.
    sql.exec("UPDATE settlements SET input_json = ?1 WHERE ref_id = ?2", JSON.stringify({ ...owed.input, model }), owed.refId);
  }
  if (owed.kind === "pending_cost") {
    await tenantStub.owePendingCost({
      refId: owed.refId,
      model,
      generationId: owed.input.generationId ?? null,
      ...(owed.input.note ? { note: owed.input.note } : {}),
      ...(owed.input.agentId ? { agentId: owed.input.agentId } : {}),
      ...(owed.input.actor ? { actor: owed.input.actor } : {}),
    });
    return;
  }
  let costUsd = owed.input.costUsd;
  if (owed.kind === "run" && owed.input.byok === true) {
    // VM time at each command's instance type (vmUsd); a row from before per-size prices ran at standard-1, the only
    // size then.
    const vmUsd = owed.input.vmUsd ?? calculateVmCostUsd(owed.input.vmMs, "standard-1");
    costUsd = Number((vmUsd + calculateAgentTimeCostUsd(owed.input.agentMs ?? 0)).toFixed(8));
  }
  const { vmUsd: _vmUsd, ...input } = owed.input;
  await tenantStub.settleUsage({ ...input, model, refId: owed.refId, costUsd });
}

function parseRow(row: SettlementRow): OwedSettlement {
  return {
    refId: row.ref_id,
    tenantId: row.tenant_id,
    kind: row.kind as SettlementKind,
    input: JSON.parse(row.input_json) as OwedSettlement["input"],
  };
}

async function deliverSettlementRows(
  env: Env,
  sql: SqlStorage,
  rows: SettlementRow[],
  now: number,
  stopping: () => boolean,
): Promise<void> {
  await drainSqlOutbox({
    sql,
    table: "settlements",
    keyWhere: "ref_id = ?",
    keyParams: (row) => [row.ref_id],
    rows,
    now,
    stopping,
    claimMs: SETTLEMENT_CLAIM_MS,
    deliver: (row) => deliverSettlement(env, parseRow(row), sql, stopping),
    onFailure: (row, attempt, error) => {
      const owed = parseRow(row);
      const nextAttemptAt = Date.now() + settlementBackoffMs(attempt);
      logSettlementFailure({
        // `attempts` only grows, so the stuck report fires exactly once per row; hourly retries continue.
        event: attempt === SETTLEMENT_STUCK_ATTEMPTS ? "settlement_stuck" : "settlement_retry_scheduled",
        source: `agent:${owed.kind}`,
        tenantId: owed.tenantId,
        refId: owed.refId,
        costUsd: owed.input.costUsd,
        attempt,
        nextAttemptAt,
        error,
        analytics: env.ANALYTICS,
      });
      return nextAttemptAt;
    },
  });
}

/**
 * Drain due rows (or one specific `refId`). Each row is claimed first (its `next_attempt_at` moves out by
 * `SETTLEMENT_CLAIM_MS`), delivered, then deleted on success or rescheduled with exponential backoff on failure.
 * `stopping()` guards every write after an await against a destroyed or reset object.
 */
export async function deliverDueSettlements(
  env: Env,
  sql: SqlStorage,
  now: number,
  stopping: () => boolean,
  options: { refId?: string; limit?: number } = {},
): Promise<void> {
  const limit = options.limit ?? 10;
  const rows = options.refId
    ? sql
        .exec<SettlementRow>(
          "SELECT ref_id, tenant_id, kind, input_json, attempts FROM settlements WHERE ref_id = ?1 AND next_attempt_at <= ?2",
          options.refId,
          now,
        )
        .toArray()
    : sql
        .exec<SettlementRow>(
          "SELECT ref_id, tenant_id, kind, input_json, attempts FROM settlements WHERE next_attempt_at <= ?1 ORDER BY next_attempt_at LIMIT ?2",
          now,
          limit,
        )
        .toArray();
  await deliverSettlementRows(env, sql, rows, now, stopping);
}

/**
 * Attempt to deliver every row currently in the settlement outbox, ignoring `next_attempt_at` backoff/claim times.
 * Intended for teardown (`destroyAgent`) before `deleteAll()`: each row is tried once in bounded batches, deleted
 * on success, or rescheduled with backoff on failure. Returns how many rows still remain undelivered.
 */
export async function flushAllSettlements(
  env: Env,
  sql: SqlStorage,
  now = Date.now(),
  batchSize = 10,
): Promise<{ remaining: number }> {
  const rows = sql
    .exec<SettlementRow>(
      "SELECT ref_id, tenant_id, kind, input_json, attempts FROM settlements ORDER BY created_at",
    )
    .toArray();
  if (rows.length === 0) return { remaining: 0 };
  for (let i = 0; i < rows.length; i += batchSize) {
    await deliverSettlementRows(env, sql, rows.slice(i, i + batchSize), now, () => false);
  }
  const remaining = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM settlements").one().n;
  return { remaining };
}
