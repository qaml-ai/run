/**
 * Agent deletion as a durable task (`lib/durable-task.ts`): `DELETE /v2/agents/:idOrKey` marks the agent deleting
 * (new runs are refused with `409 agent_deleting`), starts the Workflow `delete-agent-<agentId>` and answers `202`
 * with a status URL. The Workflow then, one retried step at a time:
 *
 * 1. cancels runs and closes browser sessions;
 * 2. flushes every owed settlement to TenantDO, retried until all are delivered (money is never dropped);
 * 3. stops each VM with its final checkpoint, one step per VM, retried, and the error reported when it keeps failing;
 * 4. wipes the agent's storage (after one last flush), keeping only a tombstone;
 * 5. removes the tenant's index entry (with its folded key, `agent_key_lc`) and turns off the channels bound to the
 *    agent (`agent_deleted`; they were turned off as the deletion began too);
 * 6. deletes the repos provisioned for the agent (`repos.owner_agent_id`) that no other agent, definition or channel
 *    uses, with their lineages (`TenantDO.deleteAgentOwnedRepos`); a repo the caller supplied is never deleted, and
 *    `keepRepo` (in the params, so retries and restarts see it) skips the step;
 * 7. records the outcome on the tombstone.
 *
 * Each step is an RPC into the agent's object, which may still run code from before these steps (deferred updates):
 * every step asks `agentDeletionSupport` first and refuses retryably until the object has them.
 */
import * as Effect from "effect/Effect";
import type { AgentDO } from "./agent-do.ts";
import { AGENT_DELETION_VERSION, type AgentDeletionRecord } from "./agent-deletion-record.ts";
import { durableTask, durableTaskId, type DurableTaskStatus } from "./lib/durable-task.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import { ApiError, type Env, type RpcStub } from "./types.ts";

/** The agent's object (as `getAgentStub`; not imported, so AgentDO can import this module). */
export const getAgentStub = (env: Env, agentId: string) => env.AGENT_DO.get(env.AGENT_DO.idFromName(agentId)) as unknown as RpcStub<AgentDO>;

export interface AgentDeletionParams {
  v: 1;
  tenantId: string;
  agentId: string;
  agentKey: string | null;
  requestedAt: number;
  /** Skip the owned-repo step (`DELETE /v2/agents/:id?keepRepo=true`). Kept in the params: retries and restarts see it. */
  keepRepo?: boolean;
}

export interface AgentDeletionStatus {
  object: "agent_deletion";
  agentId: string;
  agentKey: string | null;
  /** deleting: in progress (a step may be retrying; see `error`); deleted: done; failed: retries ran out, DELETE again. */
  status: "deleting" | "deleted" | "failed";
  deletionId: string;
  statusUrl: string;
  requestedAt: number | null;
  deletedAt: number | null;
  /** The Workflow instance's own state (`complete`, `running`, `errored`, ...), or null when it is gone. */
  workflowState: DurableTaskStatus["state"] | null;
  error: { message: string } | null;
  /** Whether the repo provisioned for the agent is kept (absent when its object predates the option). */
  keepRepo?: boolean;
}

const agentDeletionId = (agentId: string) => durableTaskId("delete-agent", agentId);
const agentDeletionStatusUrl = (agentId: string) => `/v2/agents/${encodeURIComponent(agentId)}/deletion`;

/** The object's capability, or a retryable refusal: code from before these steps has no such method. */
export async function requireDeletionSupport(env: Env, agentId: string): Promise<void> {
  let version: number;
  try {
    version = (await getAgentStub(env, agentId).agentDeletionSupport()).version;
  } catch (error) {
    if (!isMissingRpcMethod(error, "agentDeletionSupport")) throw error;
    throw new ApiError(
      503,
      "agent_update_pending",
      "This agent's object still runs the previous release, which cannot delete asynchronously; retry shortly",
    );
  }
  if (!(version >= AGENT_DELETION_VERSION)) {
    throw new ApiError(503, "agent_update_pending", `This agent's object runs deletion steps v${version}; v${AGENT_DELETION_VERSION} is needed. Retry shortly`);
  }
}



/**
 * Marks the agent deleting and starts (or joins) its deletion. The engine is checked first, so an agent is never
 * marked deleting with nothing to finish it. A deletion whose retries ran out is restarted.
 */
export async function startAgentDeletion(
  env: Env,
  input: { tenantId: string; agentId: string; agentKey?: string | null; keepRepo?: boolean },
): Promise<AgentDeletionStatus> {
  const task = durableTask<AgentDeletionParams>(env, "agent_deletion");
  await requireDeletionSupport(env, input.agentId);
  const deletionId = await agentDeletionId(input.agentId);
  const record = await getAgentStub(env, input.agentId).beginDeletion({
    v: 1, tenantId: input.tenantId, agentId: input.agentId, instanceId: deletionId, requestedAt: Date.now(),
    keepRepo: input.keepRepo === true,
  });
  // A repeated DELETE joins the deletion under way, which keeps its own choice: a different one is refused, not
  // silently ignored.
  if (record.keepRepo !== undefined && record.keepRepo !== (input.keepRepo === true)) {
    throw new ApiError(
      409,
      "deletion_keep_repo_conflict",
      `This agent's deletion is already under way with keepRepo=${record.keepRepo}; it cannot change`,
    );
  }
  // Its channels turn off now, not when the index entry goes at the end (the agent already refuses their turns).
  try {
    await getTenantStub(env, input.tenantId).disableAgentChannels(input.agentId);
  } catch (error) {
    // A TenantDO still on older code: the last step (deleteAgentIndex) turns them off.
    if (!isMissingRpcMethod(error, "disableAgentChannels")) throw error;
  }
  const params: AgentDeletionParams = {
    v: 1, tenantId: record.tenantId, agentId: record.agentId, agentKey: record.agentKey, requestedAt: record.requestedAt,
    // The object's record is the authority (a restart after a failure keeps the first choice); an object from before
    // the option has none, so the request's is used.
    keepRepo: record.keepRepo ?? input.keepRepo === true,
  };
  const started = await task.start(deletionId, params);
  let state: DurableTaskStatus | null = null;
  if (!started.created) {
    state = await task.status(deletionId);
    if (state && (state.state === "errored" || state.state === "terminated")) {
      await task.restart(deletionId);
      state = await task.status(deletionId);
    }
  }
  return render(structuredClone(record), state);
}

function render(record: AgentDeletionRecord, task: DurableTaskStatus | null): AgentDeletionStatus {
  const done = record.state === "deleted" || task?.state === "complete";
  const failed = !done && (task?.state === "errored" || task?.state === "terminated");
  return {
    object: "agent_deletion",
    agentId: record.agentId,
    agentKey: record.agentKey,
    status: done ? "deleted" : failed ? "failed" : "deleting",
    deletionId: record.instanceId,
    statusUrl: agentDeletionStatusUrl(record.agentId),
    requestedAt: record.requestedAt,
    deletedAt: record.completedAt ?? (task?.state === "complete" ? ((task.output as { deletedAt?: number } | null)?.deletedAt ?? null) : null),
    workflowState: task?.state ?? null,
    error: task?.error ? { message: task.error.message } : null,
    ...(record.keepRepo !== undefined ? { keepRepo: record.keepRepo } : {}),
  };
}

/**
 * The deletion of `agentId` for `tenantId`, or null when there is none (never deleted, another tenant's, or an
 * object still on code without the marker). Read from the agent's tombstone plus the Workflow instance.
 */
export async function readAgentDeletion(env: Env, tenantId: string, agentId: string): Promise<AgentDeletionStatus | null> {
  let record: AgentDeletionRecord | null;
  try {
    record = await getAgentStub(env, agentId).getDeletion();
  } catch (error) {
    if (isMissingRpcMethod(error, "getDeletion")) return null;
    throw error;
  }
  if (!record || record.tenantId !== tenantId) return null;
  record = structuredClone(record);
  let task: DurableTaskStatus | null = null;
  if (record.state !== "deleted") {
    task = await durableTask(env, "agent_deletion").status(record.instanceId);
  }
  return render(record, task);
}

/**
 * How long a compatibility facade waits for a deletion its vendor API reports as synchronous. The vendor object
 * (session) is gone at once either way and the agent refuses new runs; the wait only lets a short teardown finish
 * before the answer. A deletion that `failed` is an error, never reported as deleted.
 */
export const FACADE_DELETE_WAIT_MS = 5_000;

export async function waitForAgentDeletion(
  first: AgentDeletionStatus,
  read: (statusUrl: string) => Promise<AgentDeletionStatus>,
  maxMs = FACADE_DELETE_WAIT_MS,
): Promise<AgentDeletionStatus> {
  const until = Date.now() + maxMs;
  let last = first;
  while (last.status === "deleting" && Date.now() < until) {
    await Effect.runPromise(Effect.sleep(250));
    last = await read(last.statusUrl);
  }
  return last;
}
