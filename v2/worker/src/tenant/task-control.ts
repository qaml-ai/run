// TenantDO side of task control: the task notification secret (lib/task-notify.ts) and the list of work a
// kill switch stops (task-control.ts `cancelAllTasks`). Each function takes the instance as `t` (see ./context.ts).
import type { Tenant } from "./context.ts";
import { openSecret, randomId, sealSecret, vaultKeys } from "../crypto.ts";
import { requireProfile } from "./accounts.ts";
import { ensureAdmissionQueueSchema } from "./admission-queue.ts";
import { pruneExpiredLeases } from "./agents.ts";

/** At most this many agents and this many swarms per `cancel_all` call (each is one or two subrequests). */
export const CANCEL_ALL_MAX_AGENTS = 400;
export const CANCEL_ALL_MAX_SWARMS = 100;

/**
 * One row (`id = 1`): the sealed task notification secret. Its own table with a plain `sealed_secret` column, so the
 * vault re-seal sweep covers it like `webhooks.sealed_secret` (lib/vault-reseal-sites.ts).
 */
function ensureNotifySecretTable(t: Tenant): void {
  t.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS task_notify_secrets (
    id INTEGER PRIMARY KEY CHECK (id = 1), sealed_secret TEXT NOT NULL, created_at INTEGER NOT NULL)`);
}

const readSealed = (t: Tenant): string | null =>
  t.ctx.storage.sql.exec<{ sealed_secret: string }>("SELECT sealed_secret FROM task_notify_secrets WHERE id = 1").toArray()[0]?.sealed_secret ?? null;

/** The sealed task notification secret, created on first use (no await between the read and the insert-or-ignore). */
export async function getTaskNotifySecret(t: Tenant): Promise<string> {
  requireProfile(t);
  ensureNotifySecretTable(t);
  const existing = readSealed(t);
  if (existing) return existing;
  const sealed = await sealSecret(randomId("whsec", 24), vaultKeys(t.env));
  t.ctx.storage.sql.exec("INSERT OR IGNORE INTO task_notify_secrets (id, sealed_secret, created_at) VALUES (1, ?1, ?2)", sealed, Date.now());
  return readSealed(t)!;
}

/** The secret in the clear, for its owner (`GET /v2/webhooks/notify-secret`: the account key or the `admin` scope). */
export async function revealTaskNotifySecret(t: Tenant): Promise<{ secret: string }> {
  return { secret: await openSecret(await getTaskNotifySecret(t), vaultKeys(t.env)) };
}

/** A new secret; deliveries from now on are signed with it (`POST /v2/webhooks/notify-secret/rotate`). */
export async function rotateTaskNotifySecret(t: Tenant): Promise<{ secret: string }> {
  requireProfile(t);
  ensureNotifySecretTable(t);
  const secret = randomId("whsec", 24);
  const sealed = await sealSecret(secret, vaultKeys(t.env));
  t.ctx.storage.sql.exec("INSERT OR REPLACE INTO task_notify_secrets (id, sealed_secret, created_at) VALUES (1, ?1, ?2)", sealed, Date.now());
  return { secret };
}

/**
 * Agents that started a durable workflow (`workflow_agents`): a workflow waiting on a step or paused at its budget holds
 * no busy slot, so the kill switch finds it here. Marked before the workflow starts (agent/workflows.ts); cleared by
 * `cancel_all` once it has stopped an agent's open workflows (same-millisecond and newer marks stay conservatively,
 * cleared on a later `cancel_all`).
 */
const lastTaskClock = new WeakMap<Tenant, number>();
function taskClockNow(t: Tenant): number {
  const now = Math.max(Date.now(), lastTaskClock.get(t) ?? 0);
  lastTaskClock.set(t, now);
  return now;
}

function ensureWorkflowAgentsTable(t: Tenant): void {
  t.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS workflow_agents (agent_id TEXT PRIMARY KEY, marked_at INTEGER NOT NULL, v3_mark TEXT)`);
}

export function markWorkflowAgent(t: Tenant, agentId: string, mark?: string): void {
  ensureWorkflowAgentsTable(t);
  t.ctx.storage.sql.exec(`INSERT OR REPLACE INTO workflow_agents (agent_id, marked_at, v3_mark) VALUES (?1, ?2, ?3)`,
    agentId, taskClockNow(t), mark ?? null);
}

// Keep the kill-switch mark untouched. A start racing this notification always wins, including
// starts in the same millisecond. Legacy marks stay conservative until the next workflow starts.
export function workflowsIdle(t: Tenant, agentId: string, mark: string): void {
  t.ctx.storage.sql.exec("UPDATE workflow_agents SET v3_mark='' WHERE agent_id=? AND v3_mark=?", agentId, mark);
}

export function clearWorkflowAgents(t: Tenant, agentIds: readonly string[], listedAt: number): void {
  ensureWorkflowAgentsTable(t);
  // Strict `<` keeps marks written in the same millisecond as `listActiveWork`; a later `cancel_all` clears them.
  for (const id of agentIds) t.ctx.storage.sql.exec(`DELETE FROM workflow_agents WHERE agent_id = ?1 AND marked_at < ?2`, id, listedAt);
}

export interface ActiveWork {
  /**
   * Agents with a run holding a busy slot or waiting in the admission queue (their own queued runs go with them), or
   * with a durable workflow that may still be open.
   */
  agents: Array<{ id: string; key: string | null }>;
  /** Swarms still running. */
  swarmIds: string[];
  /** More agents or swarms than one call stops: call again (with `agentCursor` for the agents). */
  more: boolean;
  /** The last agent listed: pass it back so the next call starts after it, whether or not its leases are gone yet. */
  agentCursor: string | null;
  /** When this was listed (`clearWorkflowAgents` keeps marks newer than it). */
  listedAt: number;
}

/** This tenant's running and queued work, for `cancelAllTasks`. Reads only this tenant's tables. */
export async function listActiveWork(t: Tenant, opts: { afterAgentId?: string } = {}): Promise<ActiveWork> {
  requireProfile(t);
  const sql = t.ctx.storage.sql;
  const now = taskClockNow(t);
  pruneExpiredLeases(t, now);
  ensureAdmissionQueueSchema(sql);
  ensureWorkflowAgentsTable(t);
  const agentRows = sql.exec<{ id: string; key: string | null }>(
    // Stateless runs (POST /v2/runs) lease as srun_*: no agent to stop, and they end on their own.
    `SELECT w.agent_id AS id, a.agent_key AS key FROM (
       SELECT agent_id FROM active_leases WHERE expires_at > ?1 AND substr(agent_id, 1, 5) != 'srun_'
       UNION SELECT agent_id FROM admission_queue WHERE state = 'queued'
       UNION SELECT agent_id FROM workflow_agents
     ) w LEFT JOIN agents_index a ON a.id = w.agent_id
     WHERE w.agent_id > ?3
     ORDER BY w.agent_id LIMIT ?2`,
    now, CANCEL_ALL_MAX_AGENTS + 1, opts.afterAgentId ?? "",
  ).toArray();
  const hasSwarms = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'swarms_index'").toArray().length > 0;
  const swarmRows = hasSwarms
    ? sql.exec<{ id: string }>(
        "SELECT id FROM swarms_index WHERE status = 'running' ORDER BY created_at LIMIT ?1", CANCEL_ALL_MAX_SWARMS + 1,
      ).toArray()
    : [];
  const agents = agentRows.slice(0, CANCEL_ALL_MAX_AGENTS).map((r) => ({ id: r.id, key: r.key ?? null }));
  return {
    agents,
    agentCursor: agentRows.length > CANCEL_ALL_MAX_AGENTS ? agents[agents.length - 1]!.id : null,
    swarmIds: swarmRows.slice(0, CANCEL_ALL_MAX_SWARMS).map((r) => r.id),
    more: agentRows.length > CANCEL_ALL_MAX_AGENTS || swarmRows.length > CANCEL_ALL_MAX_SWARMS,
    listedAt: now,
  };
}
