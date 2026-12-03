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
 * 6. records the outcome on the tombstone.
 *
 * Each step is an RPC into the agent's object, which may still run code from before these steps (deferred updates):
 * every step asks `agentDeletionSupport` first and refuses retryably until the object has them.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { AgentDO } from "./agent-do.ts";
import { AGENT_DELETION_VERSION, type AgentDeletionRecord } from "./agent-deletion-record.ts";
import { fromApiError, ServiceUnavailableError, toApiError, type DomainError } from "./effect/errors.ts";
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
}

export const agentDeletionId = (agentId: string) => durableTaskId("delete-agent", agentId);
export const agentDeletionStatusUrl = (agentId: string) => `/v2/agents/${encodeURIComponent(agentId)}/deletion`;

/** The object's capability, or a retryable refusal: code from before these steps has no such method. */
export async function requireDeletionSupport(env: Env, agentId: string): Promise<void> {
  return runDeletion(requireDeletionSupportEffect(env, agentId));
}

const requireDeletionSupportEffect = Effect.fn("AgentDeletion.requireSupport")(function*(env: Env, agentId: string) {
  const version = yield* Effect.tryPromise({
    try: async () => (await getAgentStub(env, agentId).agentDeletionSupport()).version,
    catch: (error) => {
      if (!isMissingRpcMethod(error, "agentDeletionSupport")) throw error;
      return new ServiceUnavailableError({
        code: "agent_update_pending",
        message: "This agent's object still runs the previous release, which cannot delete asynchronously; retry shortly",
      });
    },
  });
  if (!(version >= AGENT_DELETION_VERSION)) {
    return yield* new ServiceUnavailableError({
      code: "agent_update_pending",
      message: `This agent's object runs deletion steps v${version}; v${AGENT_DELETION_VERSION} is needed. Retry shortly`,
    });
  }
});

type DeletionInput = { tenantId: string; agentId: string; agentKey?: string | null };
/**
 * Marks the agent deleting and starts (or joins) its deletion. The engine is checked first, so an agent is never
 * marked deleting with nothing to finish it. A deletion whose retries ran out is restarted.
 */
export async function startAgentDeletion(
  env: Env,
  input: DeletionInput,
): Promise<AgentDeletionStatus> {
  return runDeletion(startAgentDeletionEffect(env, input));
}

const startAgentDeletionEffect = Effect.fn("AgentDeletion.start")(function*(env: Env, input: DeletionInput) {
  const task = yield* openDeletionTask(env);
  yield* requireDeletionSupportEffect(env, input.agentId);
  const deletionId = yield* Effect.promise(() => agentDeletionId(input.agentId));
  const agent = getAgentStub(env, input.agentId);
  const requestedAt = yield* Clock.currentTimeMillis;
  const record = yield* Effect.promise(() => agent.beginDeletion({
    v: 1, tenantId: input.tenantId, agentId: input.agentId, instanceId: deletionId, requestedAt,
  }));
  // Its channels turn off now, not when the index entry goes at the end (the agent already refuses their turns).
  yield* Effect.promise(async () => {
    try {
      await getTenantStub(env, input.tenantId).disableAgentChannels(input.agentId);
    } catch (error) {
      // A TenantDO still on older code: the last step (deleteAgentIndex) turns them off.
      if (!isMissingRpcMethod(error, "disableAgentChannels")) throw error;
    }
  });
  const params: AgentDeletionParams = {
    v: 1, tenantId: record.tenantId, agentId: record.agentId, agentKey: record.agentKey, requestedAt: record.requestedAt,
  };
  const started = yield* Effect.promise(() => task.start(deletionId, params));
  let state: DurableTaskStatus | null = null;
  if (!started.created) {
    state = yield* Effect.promise(() => task.status(deletionId));
    if (state && (state.state === "errored" || state.state === "terminated")) {
      yield* Effect.promise(() => task.restart(deletionId));
      state = yield* Effect.promise(() => task.status(deletionId));
    }
  }
  return render(structuredClone(record), state);
});

const openDeletionTask = Effect.fn("AgentDeletion.openTask")((env: Env) => Effect.try({
  try: () => durableTask<AgentDeletionParams>(env, "agent_deletion"),
  catch: (error) => {
    if (error instanceof ApiError) return fromApiError(error);
    throw error;
  },
}));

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
  };
}

/**
 * The deletion of `agentId` for `tenantId`, or null when there is none (never deleted, another tenant's, or an
 * object still on code without the marker). Read from the agent's tombstone plus the Workflow instance.
 */
export async function readAgentDeletion(env: Env, tenantId: string, agentId: string): Promise<AgentDeletionStatus | null> {
  return runDeletion(readAgentDeletionEffect(env, tenantId, agentId));
}

const readAgentDeletionEffect = Effect.fn("AgentDeletion.read")(function*(env: Env, tenantId: string, agentId: string) {
  const result = yield* Effect.promise(async () => {
    try {
      return await getAgentStub(env, agentId).getDeletion();
    } catch (error) {
      if (isMissingRpcMethod(error, "getDeletion")) return null;
      throw error;
    }
  });
  if (!result || result.tenantId !== tenantId) return null;
  const record = structuredClone(result);
  let task: DurableTaskStatus | null = null;
  if (record.state !== "deleted") {
    const deletion = yield* openDeletionTask(env);
    task = yield* Effect.promise(() => deletion.status(record.instanceId));
  }
  return render(record, task);
});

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
  return Effect.runPromise(waitForAgentDeletionEffect(first, read, maxMs));
}

const waitForAgentDeletionEffect = Effect.fn("AgentDeletion.wait")(function*(
  first: AgentDeletionStatus,
  read: (statusUrl: string) => Promise<AgentDeletionStatus>,
  maxMs: number,
) {
  const until = (yield* Clock.currentTimeMillis) + maxMs;
  let last = first;
  while (last.status === "deleting" && (yield* Clock.currentTimeMillis) < until) {
    yield* Effect.sleep(250);
    const statusUrl = last.statusUrl;
    last = yield* Effect.promise(() => read(statusUrl));
  }
  return last;
});

function runDeletion<A, E extends DomainError>(effect: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.mapError(toApiError)));
}
