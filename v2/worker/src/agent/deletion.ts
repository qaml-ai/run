// AgentDO deletion.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import type { Agent } from "./context.ts";
import { CamelFsClient } from "../camelfs.ts";
import { cleanupAgentMemoryStoresOnDeletion, syncAgentMemoryStoreRefs } from "../memory-stores.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { GITHUB_TOKENS_WRITTEN_KV, NS_GITHUB_TOKEN } from "../lib/github-repos.ts";
import { withTimeout } from "../lib/reliable.ts";
import { readReservedLineage } from "./workspace.ts";
import { emitRunFollowups } from "./followup.ts";
import { runFollowupEnabled } from "../run-followup.ts";
import { flushAllSettlements, hasUnreconciledRuns, reconcileUnsettledRuns } from "../pi/settlement-outbox.ts";
import { ApiError, extractApiError } from "../types.ts";
import type { AgentDeletionRecord } from "../agent-deletion-record.ts";
import { waitForAllBillableWork } from "./maintenance.ts";
import { flushOutlivingWebhooks } from "./delivery.ts";
import { drainAgentObsRecords } from "../observability/call-capture.ts";
import { releaseUnusedPreacquiredHint } from "./runs.ts";
import { rejectAllWorkflowWaiters } from "./workflows.ts";

export function assertNotDeleting(t: Agent): void {
  if (t.destroying) throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
}

/** The persisted deletion marker (null when the agent is not being deleted). Reads nothing else, creates nothing. */
function readDeletion(t: Agent): AgentDeletionRecord | null {
  const sql = t.ctx.storage.sql;
  if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_deletion'").toArray().length === 0) return null;
  // keep_repo came later: a marker written by older code has no such column (its keepRepo is unknown).
  const hasKeepRepo = sql.exec<{ name: string }>("PRAGMA table_info(agent_deletion)").toArray().some((c) => c.name === "keep_repo");
  const row = sql.exec<{
    tenant_id: string; agent_id: string; agent_key: string | null; instance_id: string; state: string;
    requested_at: number; wiped_at: number | null; completed_at: number | null; keep_repo?: number | null;
  }>(`SELECT tenant_id, agent_id, agent_key, instance_id, state, requested_at, wiped_at, completed_at${hasKeepRepo ? ", keep_repo" : ""}
        FROM agent_deletion WHERE id = 1`).toArray()[0];
  if (!row) return null;
  return {
    v: 1,
    tenantId: row.tenant_id,
    agentId: row.agent_id,
    agentKey: row.agent_key,
    instanceId: row.instance_id,
    state: row.state === "deleted" ? "deleted" : row.state === "wiped" ? "wiped" : "deleting",
    requestedAt: row.requested_at,
    wipedAt: row.wiped_at,
    completedAt: row.completed_at,
    ...(row.keep_repo !== undefined && row.keep_repo !== null ? { keepRepo: row.keep_repo === 1 } : {}),
  };
}

function writeDeletion(t: Agent, record: AgentDeletionRecord, opts?: { freshTable?: boolean }): void {
  const sql = t.ctx.storage.sql;
  sql.exec(`CREATE TABLE IF NOT EXISTS agent_deletion (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      tenant_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      agent_key TEXT,
      instance_id TEXT NOT NULL,
      state TEXT NOT NULL,
      requested_at INTEGER NOT NULL,
      wiped_at INTEGER,
      completed_at INTEGER,
      keep_repo INTEGER
    )`);
  if (!opts?.freshTable) {
    const columns = sql.exec<{ name: string }>("PRAGMA table_info(agent_deletion)").toArray();
    if (!columns.some((c) => c.name === "keep_repo")) sql.exec("ALTER TABLE agent_deletion ADD COLUMN keep_repo INTEGER");
  }
  sql.exec(
    `INSERT OR REPLACE INTO agent_deletion (id, tenant_id, agent_id, agent_key, instance_id, state, requested_at, wiped_at, completed_at, keep_repo)
       VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
    record.tenantId, record.agentId, record.agentKey, record.instanceId, record.state, record.requestedAt,
    record.wipedAt, record.completedAt, record.keepRepo === undefined ? null : record.keepRepo ? 1 : 0,
  );
}

function requireDeletion(t: Agent): AgentDeletionRecord {
  const record = readDeletion(t);
  if (!record) throw new ApiError(409, "agent_not_deleting", "This agent has no deletion in progress");
  return record;
}

/**
 * Marks the agent deleting (persisted, so it survives eviction): from here every new run, input, upsert, fork and
 * schedule is refused with `409 agent_deleting`, and active runs are cancelled. Idempotent: a second call returns
 * the first marker. The deletion Workflow does the rest.
 */
export async function beginDeletion(t: Agent, input: { v: 1; tenantId: string; agentId: string; instanceId: string; requestedAt: number; keepRepo?: boolean }): Promise<AgentDeletionRecord> {
  const existing = readDeletion(t);
  if (existing) {
    if (existing.tenantId !== input.tenantId) throw new ApiError(404, "not_found", "Agent not found");
    return existing;
  }
  t.ensureSql();
  const cfg = t.readConfigOrNull();
  if (!cfg) await deleteUnboundGitHubTokens(t, input.tenantId, input.agentId);
  if (!cfg || cfg.id !== input.agentId) throw new ApiError(404, "not_found", "Agent not found");
  if (cfg.tenantId !== input.tenantId) throw new ApiError(404, "not_found", "Agent not found");
  const record: AgentDeletionRecord = {
    v: 1, tenantId: cfg.tenantId, agentId: cfg.id, agentKey: cfg.key ?? null, instanceId: input.instanceId,
    state: "deleting", requestedAt: input.requestedAt, wipedAt: null, completedAt: null,
    keepRepo: input.keepRepo === true,
  };
  // Allowlisted tenants only: the last finished runs are classified before the history goes (a delete soon after a
  // run is the `deleted` signal). Runs still active are cancelled by the deletion and left out.
  if (runFollowupEnabled(t.env, cfg.tenantId)) emitRunFollowups(t, { source: "live", deletedAt: input.requestedAt });
  writeDeletion(t, record);
  t.destroying = true;
  rejectAllWorkflowWaiters(t, new ApiError(409, "agent_deleting", "Agent deletion is in progress"));
  t.stopAllWorkflows();
  // Active runs stop now; the first step cancels again and waits for them.
  t.ctx.waitUntil(t.abortRuns().catch((error) => {
    console.error({ message: "cancelling runs at deletion start failed", agentId: cfg.id, error: error instanceof Error ? error.message : String(error) });
  }));
  return record;
}

/**
 * An agent whose config was never written (its upsert failed after sealing, or its object was evicted mid-seal) has no
 * deletion to run, but may hold sealed GitHub token rows (`github_tokens_written`, agent/lifecycle.ts): they go when
 * its deletion is asked for. They are unreferenced (no binding names them) and the ids are random, so the deletion
 * request's tenant and agent ids are enough to find them.
 */
async function deleteUnboundGitHubTokens(t: Agent, tenantId: string, agentId: string): Promise<void> {
  const flagged = () => t.ctx.storage.sql.exec(`SELECT 1 FROM runtime_kv WHERE k = ?1 LIMIT 1`, GITHUB_TOKENS_WRITTEN_KV).toArray().length > 0;
  if (!flagged()) return;
  // Under blockConcurrencyWhile, so an upsert configuring the agent meanwhile cannot have its new tokens deleted: the
  // checks are made again inside. A callback that throws would reset the object, so the failure comes back as a value.
  const failure = await t.ctx.blockConcurrencyWhile(async (): Promise<unknown> => {
    if (t.readConfigOrNull() || !flagged()) return null;
    try {
      await withTimeout(getTenantStub(t.env, tenantId).compatDeleteByParent(NS_GITHUB_TOKEN, agentId), UNBOUND_TOKENS_TIMEOUT_MS, "delete unbound GitHub tokens");
      t.ctx.storage.sql.exec(`DELETE FROM runtime_kv WHERE k = ?1`, GITHUB_TOKENS_WRITTEN_KV);
      return null;
    } catch (error) {
      return error ?? new Error("deleting the GitHub tokens failed");
    }
  });
  // Not swallowed: the caller (cleanupClaim) keeps the index row so the deletion can be retried.
  if (failure) {
    console.error({ message: "deleting an unconfigured agent's GitHub tokens failed", agentId, error: failure instanceof Error ? failure.message : String(failure) });
    throw new ApiError(503, "github_tokens_cleanup_failed", "The agent's GitHub tokens could not be deleted yet; retry the deletion");
  }
}

const UNBOUND_TOKENS_TIMEOUT_MS = 10_000;

/** What a status read needs: the marker, without creating any table on an object that never existed. */
export async function getDeletion(t: Agent): Promise<AgentDeletionRecord | null> {
  return readDeletion(t);
}

async function closeSessionsForRecord(t: Agent, record: AgentDeletionRecord): Promise<{ v: 1; cancelledRunIds: string[] }> {
  if (record.state !== "deleting") return { v: 1, cancelledRunIds: [] };
  t.destroying = true;
  rejectAllWorkflowWaiters(t, new ApiError(409, "agent_deleting", "Agent deletion is in progress"));
  t.ensureSql();
  const { cancelledRunIds } = await t.abortRuns();
  await t.ensurePiEngine().browserSessions().closeAll("agent_deleted");
  // Ensure any outlivesAgent webhook raised while closing sessions is durably persisted before returning.
  await flushOutlivingWebhooks(t);
  return { v: 1, cancelledRunIds };
}

/** Step 1: runs cancelled, browser sessions closed (their browser time is owed before the flush). Errors propagate. */
export async function deletionCloseSessions(t: Agent): Promise<{ v: 1; cancelledRunIds: string[] }> {
  return closeSessionsForRecord(t, requireDeletion(t));
}

/**
 * MONEY: reconciles every terminal run and delivers every owed settlement to TenantDO. Throws
 * `503 settlement_pending` while any cannot be delivered; the Workflow retries it until it can. Nothing is dropped.
 */
async function flushOwedSettlements(t: Agent): Promise<void> {
  await waitForAllBillableWork(t);
  const cfg = t.readConfigOrNull();
  if (cfg) {
    for (const hint of t.preRunHints.values()) releaseUnusedPreacquiredHint(t, cfg.tenantId, hint);
    const billing = {
      tenantId: cfg.tenantId,
      agentId: cfg.id,
      agentKey: cfg.key,
      fallbackModel: async () => (await t.ensurePiEngine().resolveDefaultConfig(cfg)).model,
    };
    while (hasUnreconciledRuns(t.ctx.storage.sql)) {
      await reconcileUnsettledRuns(t.ctx.storage.sql, billing, Date.now());
    }
  }
  const { remaining } = await flushAllSettlements(t.env, t.ctx.storage.sql, Date.now());
  if (remaining > 0) {
    throw new ApiError(
      503,
      "settlement_pending",
      `${remaining} usage charge(s) of this agent could not be delivered yet; the deletion retries until they are`,
    );
  }
}

async function flushSettlementsForRecord(t: Agent, record: AgentDeletionRecord): Promise<{ v: 1; flushed: true }> {
  if (record.state === "deleting") {
    t.destroying = true;
    t.ensureSql();
    await flushOwedSettlements(t);
  }
  return { v: 1, flushed: true };
}

/** Step 2. */
export async function deletionFlushSettlements(t: Agent): Promise<{ v: 1; flushed: true }> {
  return flushSettlementsForRecord(t, requireDeletion(t));
}

function listVmsForRecord(t: Agent, record: AgentDeletionRecord): { v: 1; vmIds: string[] } {
  if (record.state !== "deleting") return { v: 1, vmIds: [] };
  t.ensureSql();
  const vmIds = t.ctx.storage.sql.exec<{ vm_id: string }>("SELECT DISTINCT vm_id FROM vm_session ORDER BY vm_id").toArray().map((r) => r.vm_id);
  return { v: 1, vmIds };
}

/** Step 3a: the VMs to stop, as concrete ids. */
export async function deletionListVms(t: Agent): Promise<{ v: 1; vmIds: string[] }> {
  return listVmsForRecord(t, requireDeletion(t));
}

async function stopVmForRecord(t: Agent, record: AgentDeletionRecord, vmId: string): Promise<{ v: 1; vmId: string; state: string }> {
  if (record.state !== "deleting") return { v: 1, vmId, state: "gone" };
  t.ensureSql();
  const cfg = t.readConfigOrNull();
  const row = t.ctx.storage.sql
    .exec<{ lineage: string }>("SELECT lineage FROM vm_session WHERE vm_id = ?1 LIMIT 1", vmId)
    .toArray()[0];
  // Prefer the session's own lineage; fall back to the agent's current or reserved lineage for pre-migration rows.
  const lineage = row?.lineage || cfg?.lineage || readReservedLineage(t);
  let state = "gone";
  if (cfg && lineage) {
    try {
      state = (await new CamelFsClient(t.env, cfg.tenantId).stopVm(vmId, lineage)).state;
    } catch (error) {
      const api = extractApiError(error);
      if (!(api?.status === 404 || api?.code === "not_found")) throw error;
    }
    if (state === "running") {
      throw new ApiError(409, "vm_busy", `VM ${vmId} is still running a command; its stop is retried`);
    }
  }
  t.ctx.storage.sql.exec("DELETE FROM vm_session WHERE vm_id = ?1", vmId);
  return { v: 1, vmId, state };
}

/**
 * Step 3b, one per VM: stopped with its final checkpoint. A VM the lineage no longer has is already gone; any other
 * failure, or a VM still running a command, throws so the Workflow retries it and reports the error.
 */
export async function deletionStopVm(t: Agent, vmId: string): Promise<{ v: 1; vmId: string; state: string }> {
  return stopVmForRecord(t, requireDeletion(t), vmId);
}

async function wipeForRecord(
  t: Agent,
  record: AgentDeletionRecord,
  opts?: { finishDirectly?: boolean },
): Promise<{ v: 1; wipedAt: number }> {
  if (record.wipedAt !== null) {
    if (opts?.finishDirectly && record.completedAt === null) {
      writeDeletion(t, { ...record, state: "deleted", completedAt: Date.now() });
    }
    return { v: 1, wipedAt: record.wipedAt };
  }
  t.destroying = true;
  rejectAllWorkflowWaiters(t, new ApiError(409, "agent_deleting", "Agent deletion is in progress"));
  t.ensureSql();
  if (t.piEngine) {
    await t.piEngine.dispose().catch((error) => {
      console.error({ message: "disposing the pi engine on delete failed", agentId: record.agentId, error: error instanceof Error ? error.message : String(error) });
    });
    t.piEngine = null;
  }
  await flushOwedSettlements(t);
  await flushOutlivingWebhooks(t);
  await drainAgentObsRecords({ sql: t.ctx.storage.sql, env: t.env, tenantId: record.tenantId }).catch(() => {});
  const cfgBeforeWipe = t.readConfigOrNull();
  if (cfgBeforeWipe) {
    const attachedIds = (cfgBeforeWipe.memoryStores ?? []).map((b) => b.storeId);
    if (record.keepRepo === true) {
      // Keep the agent's default memory store when keepRepo is requested, but drop this agent's own attachment refs.
      if (attachedIds.length > 0) {
        await syncAgentMemoryStoreRefs(
          { env: t.env, tenantId: cfgBeforeWipe.tenantId, tenant: getTenantStub(t.env, cfgBeforeWipe.tenantId) },
          cfgBeforeWipe.id,
          attachedIds,
          [],
        );
      }
    } else {
      await cleanupAgentMemoryStoresOnDeletion(
        { env: t.env, tenantId: cfgBeforeWipe.tenantId, tenant: getTenantStub(t.env, cfgBeforeWipe.tenantId) },
        cfgBeforeWipe.id,
        attachedIds,
      );
    }
  }
  // Native `githubRepos`: every sealed token the agent wrote (lib/github-repos.ts) goes with it, attached or not.
  // By the deletion record: a create whose config was never written may still have sealed tokens.
  const hasGitHubTokens =
    Boolean(cfgBeforeWipe?.githubRepos?.length) ||
    t.ctx.storage.sql.exec(`SELECT 1 FROM runtime_kv WHERE k = ?1 LIMIT 1`, GITHUB_TOKENS_WRITTEN_KV).toArray().length > 0;
  if (hasGitHubTokens) {
    await getTenantStub(t.env, record.tenantId).compatDeleteByParent(NS_GITHUB_TOKEN, record.agentId);
  }
  // A repository still being created (provisionRepoEarly runs under waitUntil) settles first: recorded, it is the
  // tenant's owned-repo step's to delete; refused or failed, its reserved lineage is deleted just below. Without this
  // wait a fast ephemeral worker could be wiped before its repository row lands, leaving that row with no owner.
  await t.repoProvisioning?.catch(() => {});
  await deleteUnrecordedLineage(t);
  await t.alarmJobs.clearAlarm();
  await t.ctx.storage.deleteAll();
  t.alarmJobs.forget();
  resetAfterWipe(t);
  const now = Date.now();
  writeDeletion(
    t,
    opts?.finishDirectly
      ? { ...record, state: "deleted", wipedAt: now, completedAt: now }
      : { ...record, state: "wiped", wipedAt: now },
    { freshTable: true },
  );
  return { v: 1, wipedAt: now };
}

/**
 * Step 4: a last flush (anything settled during teardown), then storage is wiped. Only the deletion marker is kept,
 * as a tombstone: it answers status reads and keeps this id refused forever. Idempotent.
 */
export async function deletionWipe(t: Agent): Promise<{ v: 1; wipedAt: number }> {
  return wipeForRecord(t, requireDeletion(t));
}

/** Step 6 (after the tenant index entry is gone): the tombstone says the deletion finished. */
export async function deletionFinish(t: Agent): Promise<{ v: 1; completedAt: number }> {
  const record = requireDeletion(t);
  if (record.completedAt !== null) return { v: 1, completedAt: record.completedAt };
  if (record.wipedAt === null) throw new ApiError(409, "agent_not_wiped", "The agent's storage has not been wiped yet");
  const completedAt = Date.now();
  writeDeletion(t, { ...record, state: "deleted", completedAt });
  return { v: 1, completedAt };
}

/**
 * Single-RPC fast-path teardown for ephemeral workflow/swarm workers (collapses 6 DO RPCs into 1).
 * If VMs are running and a durable deletion engine is configured, stops after `beginDeletion` +
 * `deletionFlushSettlements` and returns `{ handedOff: true }` so the caller starts `AGENT_DELETION_WORKFLOW`.
 */
export async function deleteEphemeralNow(
  t: Agent,
  input: { tenantId: string; agentId: string; instanceId: string; keepRepo?: boolean },
): Promise<{ handedOff: boolean }> {
  const record = await beginDeletion(t, { v: 1, ...input, requestedAt: Date.now() });
  await closeSessionsForRecord(t, record);
  await flushSettlementsForRecord(t, record);
  const { vmIds } = listVmsForRecord(t, record);
  if (vmIds.length > 0 && t.env.DURABLE_TASK_ENGINE) {
    return { handedOff: true };
  }
  for (const vmId of vmIds) {
    await stopVmForRecord(t, record, vmId);
  }
  await wipeForRecord(t, record, { finishDirectly: true });
  return { handedOff: false };
}

function resetAfterWipe(t: Agent): void {
  t.storageGeneration++;
  t.firstRunReportSeq = null;
  t.cachedConfig = null;
  t.preRunHints.clear();
  t.lastDreamedSeq = 0;
  t.lastIdleCompactedSeq = 0;
  t.lastEventSeq = 0;
  t.eventSeqReservedUntil = 0;
  t.eventSeqLoaded = false;
  t.ephemeralEvents = [];
  t.lastRunActivityAt.clear();
  t.outlivingWebhookWork.clear();
  t.sqlReady = false;
}

/**
 * The lineage the agent created for its repository (workspace.createReservedLineage) when no repository records it
 * (the agent was deleted between the two): deleted with the agent, since the tenant's owned-repo step cannot see it.
 * A recorded one is the repository's, deleted (or kept) with it. A lineage already gone is fine; any other failure
 * throws, and the step is retried before the storage that names it is wiped.
 */
async function deleteUnrecordedLineage(t: Agent): Promise<void> {
  const cfg = t.readConfigOrNull();
  const lineage = readReservedLineage(t);
  if (!cfg || !lineage || cfg.repoId) return;
  try {
    await new CamelFsClient(t.env, cfg.tenantId).deleteLineage(lineage);
  } catch (error) {
    const api = extractApiError(error);
    if (!(api?.status === 404 || api?.code === "not_found")) throw error;
  }
}
