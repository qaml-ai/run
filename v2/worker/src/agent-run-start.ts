import { requestTraceParent } from "./lib/traceparent.ts";
import { getAgentStub } from "./agent/shared.ts";
import { randomId } from "./crypto.ts";
import { restoreVerifySpec, verifyHasRedactedValue } from "./lib/redact.ts";
import { logEvent, withTimeout } from "./lib/reliable.ts";
import { normalizeRunVerify } from "./lib/run-verify.ts";
import { DEFAULT_MODEL_ID } from "./model-ids.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, parseAdmissionMode, type Env, type RunRecord, type StartRunHints, type StartRunInput } from "./types.ts";

/** Bound for awaiting a preacquired concurrency slot release on an error/refusal path before falling back to the 600 s TTL. */
const PREACQUIRED_SLOT_RELEASE_TIMEOUT_MS = 2_000;

/**
 * Releases a preacquired concurrency slot on an error or refusal path with a short bounded timeout,
 * preventing isolate eviction from pinning a slot until its 600 s lease TTL expires without hanging
 * the response on a slow TenantDO. Logs a structured warning on failure/timeout and never throws.
 */
export async function releasePreacquiredSlot(
  tenant: { releaseSlot(runId: string): Promise<unknown> },
  runId: string,
  context: { tenantId?: string; reason: string },
  timeoutMs = PREACQUIRED_SLOT_RELEASE_TIMEOUT_MS,
): Promise<boolean> {
  try {
    // A closure, not the RPC promise: an RPC promise is callable, and withTimeout would call it with an AbortSignal.
    await withTimeout(() => tenant.releaseSlot(runId), timeoutMs, "release preacquired slot");
    return true;
  } catch (err) {
    logEvent(
      "preacquired_slot_release_failed",
      {
        runId,
        ...(context.tenantId ? { tenantId: context.tenantId } : {}),
        reason: context.reason,
        error: err,
      },
      { level: "warn" },
    );
    return false;
  }
}

/** What `TenantDO.authorizeAndPrepareRun` (or OAuth slot prep) returns that a run start needs. */
export interface PreparedRun {
  origin?: StartRunHints["origin"];
  agentId: string;
  balanceUsd?: number;
  billing?: StartRunHints["prefetchedBilling"];
  defaultModel?: string;
  slotAcquired?: boolean;
  activeBusyAgents?: number;
  prefetchedProvider?: StartRunHints["prefetchedProvider"];
  runAdmitted?: boolean;
}

export type RunCredentials = { origin?: import("./admission-events.ts").AdmissionOrigin } & (
  | { kind: "tenant" | "agent"; tenantId: string; tokenHash: string; agentId?: string }
  | { kind: "oauth"; tenantId: string; grantId: string });

type StartFn = (stub: ReturnType<typeof getAgentStub>, hints: StartRunHints) => Promise<RunRecord>;

async function prepareCredsRun(
  env: Env,
  creds: RunCredentials,
  idOrKey: string,
  body: StartRunInput,
  preacquireRunId?: string,
): Promise<PreparedRun> {
  const tenantStub = getTenantStub(env, creds.tenantId);
  if (creds.kind !== "oauth") {
    return tenantStub.authorizeAndPrepareRun({
      origin: creds.origin,
      actor: body.actor,
      credKind: creds.kind,
      tokenHash: creds.tokenHash,
      agentIdFromToken: creds.kind === "agent" ? creds.agentId : undefined,
      idOrKey,
      defaultModel: env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID,
      ...(body.keyScope !== undefined ? { keyScopeOverride: body.keyScope?.trim() || null } : {}),
      operation: "run",
      includeProviderCredentials: true,
      preacquireRunId,
      ...(body.admission !== "reject" ? { allowQueue: true } : {}),
    });
  }
  const entry = await tenantStub.resolveAgent(idOrKey);
  if (!entry) throw new ApiError(404, "agent_not_found", `Agent '${idOrKey}' not found`);
  if (!preacquireRunId || body.admission !== "reject") {
    const profile = await tenantStub.getProfile();
    return {
      agentId: entry.id,
      balanceUsd: profile?.balanceUsd,
      defaultModel: profile?.effectiveDefaultModel ?? profile?.defaultModel,
    };
  }
  const lease = await tenantStub.acquireSlot(preacquireRunId, entry.id, undefined, undefined, { consumeRateToken: true, origin: creds.origin });
  return {
    agentId: entry.id,
    slotAcquired: true,
    activeBusyAgents: lease.active,
    balanceUsd: lease.balanceUsd,
    defaultModel: lease.defaultModel,
  };
}

async function prepareAndStart(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  creds: RunCredentials,
  idOrKey: string,
  body: StartRunInput,
  startFn?: StartFn,
): Promise<RunRecord> {
  const preacquireRunId = body.whileRunning !== "steer" && !body.idempotencyKey?.trim() ? randomId("run", 8) : undefined;
  const prep = await prepareCredsRun(env, creds, idOrKey, body, preacquireRunId);
  return startPreparedRun(
    env,
    ctx,
    creds.tenantId,
    { ...prep, origin: creds.origin },
    preacquireRunId,
    (stub, hints) => {
      // Older AgentDOs default to rejection and need an explicit opt-in to wait.
      if (body.whileRunning !== "steer" && body.wait !== false && body.admission !== "reject") {
        hints.waitForQueued = true;
      }
      return startFn ? startFn(stub, hints) : stub.startRun({ ...body, admission: body.admission ?? "queue" }, hints);
    },
  );
}

/**
 * Starts a run prepared by `authorizeAndPrepareRun` (`POST /v2/agents/:idOrKey/runs` and Managed Agents) or
 * prepares and starts one directly from `RunCredentials` (`tenant`, `agent`, or `oauth`), releasing any slot on error.
 */
export async function startPreparedRun(
  env: Env, ctx: Pick<ExecutionContext, "waitUntil">, tenantId: string,
  prep: PreparedRun, preacquireRunId: string | undefined, start: StartFn,
): Promise<RunRecord>;
export async function startPreparedRun(
  env: Env, ctx: Pick<ExecutionContext, "waitUntil">, creds: RunCredentials,
  idOrKey: string, body: StartRunInput,
): Promise<RunRecord>;
export async function startPreparedRun(
  env: Env,
  _ctx: Pick<ExecutionContext, "waitUntil">,
  tenantOrCreds: string | RunCredentials,
  prepOrIdOrKey: PreparedRun | string,
  runIdOrBody: string | StartRunInput | undefined,
  start?: StartFn,
): Promise<RunRecord> {
  if (typeof tenantOrCreds !== "string") {
    return prepareAndStart(env, _ctx, tenantOrCreds, prepOrIdOrKey as string, runIdOrBody as StartRunInput);
  }
  const tenantId = tenantOrCreds;
  const prep = prepOrIdOrKey as PreparedRun;
  const preacquireRunId = runIdOrBody as string | undefined;

  try {
    return await start!(getAgentStub(env, prep.agentId), {
      traceParent: requestTraceParent(),
      ...(prep.origin && { origin: prep.origin }),
      runId: preacquireRunId,
      preacquiredSlot: Boolean(prep.slotAcquired),
      defaultModel: prep.defaultModel,
      prefetchedProvider: prep.prefetchedProvider,
      prefetchedBilling: prep.billing,
      prefetchedBalanceUsd: prep.balanceUsd,
      ...(prep.activeBusyAgents !== undefined ? { activeBusyAgents: prep.activeBusyAgents } : {}),
      ...(prep.runAdmitted && preacquireRunId ? { runAdmitted: true } : {}),
    });
  } catch (err) {
    if (prep.slotAcquired && preacquireRunId) {
      await releasePreacquiredSlot(getTenantStub(env, tenantId), preacquireRunId, {
        tenantId,
        reason: "start_run_failed",
      });
    }
    throw err;
  }
}

/**
 * Validates and starts a run on `idOrKey` using resolved `RunCredentials` (shared by `POST /v2/agents/:idOrKey/runs`
 * and Hosted MCP). Restores any redacted `verify` env placeholders from the agent's saved default verify spec.
 */
export async function startAgentRun(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  creds: RunCredentials,
  idOrKey: string,
  body: StartRunInput,
): Promise<RunRecord> {
  const admission = parseAdmissionMode(body.admission);
  if (body.actor !== undefined && creds.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "A tenant credential is required to set the run actor");
  }
  if (body.keyScope !== undefined && creds.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "A tenant credential is required to override keyScope");
  }
  return prepareAndStart(env, ctx, creds, idOrKey, body, async (stub, hints) => {
    let runBody = body;
    if (body.verify !== undefined) {
      const normalized = normalizeRunVerify(body.verify);
      if (normalized && body.whileRunning !== "steer" && verifyHasRedactedValue(normalized)) {
        const current = await stub.getState();
        runBody = { ...body, verify: restoreVerifySpec(normalized, [current.verify], { requireSameCommandAndCwd: true }) };
      }
    }
    return stub.startRun({ ...runBody, admission }, hints);
  });
}
