/**
 * The swarm operations `/v2/swarms*` (swarm/routes.ts) and Hosted MCP (`fan_out`, `task_status`, `task_result`,
 * `task_item`, `task_cancel`, hosted-mcp-swarm.ts) share: every check (validation, abuse admission, target preflight,
 * funding, idempotency, tenant ownership) lives here once, so the two surfaces cannot drift.
 */
import { getAgentStub } from "../agent/shared.ts";
import { randomId } from "../crypto.ts";
import { apiError } from "../lib/error-codes.ts";
import { assertSetupFunding } from "../setup-funding.ts";
import { getTenantStub, isMissingRpcMethod } from "../tenant-rpc.ts";
import { extractApiError, type AuthContext, type Env } from "../types.ts";
import { assertMayRunDefinitionWorkers } from "./definition-access.ts";
import { validateSwarmCreateInput } from "./batch-engine.ts";
import {
  normalizeSwarmTarget,
  swarmDoName,
  type SwarmCreateInput,
  type SwarmDetail,
  type SwarmIndexEntry,
  type SwarmSummary,
  type SwarmTarget,
} from "./types.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

export async function callSwarmRpc<T>(method: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isMissingRpcMethod(err, method)) {
      throw apiError("do_update_pending", "Swarm service is rolling out on this Durable Object; retry shortly");
    }
    throw err;
  }
}

async function preflightTarget(tenant: TenantStub, target: SwarmTarget, auth: AuthContext): Promise<{ model?: string; keyScope?: string | null }> {
  const norm = normalizeSwarmTarget(target);
  if (norm.kind === "agent") {
    const existing = await tenant.resolveAgent(norm.agentIdOrKey);
    if (!existing) throw apiError("agent_not_found", `Target agent '${norm.agentIdOrKey}' not found`);
    return { model: existing.model || undefined, keyScope: existing.keyScope ?? null };
  }
  if (norm.kind === "definition") {
    const def = await tenant.getDefinition(norm.definition);
    if (!def) throw apiError("definition_not_found", `Agent definition '${norm.definition}' not found`);
    assertMayRunDefinitionWorkers(auth, norm.definition, def.config as { credentials?: unknown });
    const defCfg = def.config as { model?: string; keyScope?: string | null };
    return {
      model: norm.overrides.model ?? defCfg.model,
      keyScope: norm.overrides.keyScope !== undefined ? norm.overrides.keyScope : (defCfg.keyScope ?? null),
    };
  }
  return { model: norm.config.model, keyScope: norm.config.keyScope ?? null };
}

/**
 * `POST /v2/swarms`: validates ALL fields (items, concurrency, budgets, timeouts, wait cap, worker configs, SSRF, notify)
 * before registering in TenantDO so an invalid request never leaves a phantom `swarms_index` row; then abuse admission,
 * every distinct target and its funding (402 before anything is written), the idempotency key, and the start.
 */
export async function createSwarm(
  env: Env, auth: AuthContext, body: SwarmCreateInput, opts: { idempotencyKey?: string } = {},
): Promise<{ swarm: SwarmSummary | SwarmDetail; created: boolean }> {
  const tenantId = auth.tenantId;
  const validated = validateSwarmCreateInput(env, body);
  const tenant = getTenantStub(env, tenantId);
  const idempotencyKey = body.idempotencyKey?.trim() || opts.idempotencyKey;
  if (idempotencyKey) {
    // A retry of a swarm already started returns it, even once the swarm has spent the account's credit.
    const existing = await tenant.findSwarmByIdempotencyKey(idempotencyKey).catch((err: unknown) => {
      if (isMissingRpcMethod(err, "findSwarmByIdempotencyKey")) return null;
      throw err;
    });
    if (existing) {
      // Only a swarm that exists is returned, in one Durable Object call that never creates one (no read-then-start
      // window). A swarm that is gone (its start failed, or it is being deleted) falls through to every check below; the
      // index row is left alone, so a concurrent first create keeps it, and registerSwarm converges on the same id.
      const stub = getAgentStub(env, swarmDoName(tenantId, existing.id));
      const current = await (body.wait === true
        ? callSwarmRpc("waitSwarm", () => stub.waitSwarm(tenantId))
        : callSwarmRpc("getSwarm", () => stub.getSwarm({ tenantId, includeItems: false })).then(({ items: _i, nextCursor: _n, ...summary }) => summary)
      ).catch((err: unknown) => {
        if (extractApiError(err)?.code === "swarm_not_found") return null;
        throw err;
      });
      if (current) return { swarm: current, created: false };
    }
  }
  await tenant.assertAbuseAdmission();

  const fundingTargets = new Map<string, { model?: string; keyScope?: string | null }>();
  const recordFundingTarget = (info: { model?: string; keyScope?: string | null }) => {
    const key = `${info.model ?? ""}\0${info.keyScope ?? ""}`;
    if (!fundingTargets.has(key)) fundingTargets.set(key, info);
  };
  if (validated.defaultTarget !== null) recordFundingTarget(await preflightTarget(tenant, validated.defaultTarget, auth));
  const checkedTargets = new Set<string>();
  for (const item of validated.normalizedItems) {
    if (item.target === null) continue;
    const key = JSON.stringify(item.target);
    if (checkedTargets.has(key)) continue;
    checkedTargets.add(key);
    recordFundingTarget(await preflightTarget(tenant, item.target, auth));
  }

  let cachedDefaultModel: string | undefined;
  for (const ft of fundingTargets.values()) {
    let model = ft.model;
    if (!model || model === "default") {
      if (cachedDefaultModel === undefined) cachedDefaultModel = (await tenant.getMe()).defaultModel;
      model = cachedDefaultModel;
    }
    await assertSetupFunding(env, tenantId, model, { surface: "swarm_create", keyScope: ft.keyScope ?? null });
  }

  const { entry, created } = await callSwarmRpc("registerSwarm", () =>
    tenant.registerSwarm({ id: randomId("swm", 8), idempotencyKey: idempotencyKey ?? null, totalItems: validated.normalizedItems.length }),
  );
  const swarm = await callSwarmRpc("startSwarm", () =>
    getAgentStub(env, swarmDoName(tenantId, entry.id)).startSwarm({
      swarmId: entry.id,
      tenantId,
      input: { ...body, ...(idempotencyKey ? { idempotencyKey } : {}) },
    }),
  );
  return { swarm, created };
}

/** The swarm's Durable Object, after checking the tenant owns a swarm by that id (404 `swarm_not_found`). */
export async function swarmStubFor(env: Env, tenantId: string, swarmId: string) {
  const idx = await callSwarmRpc("getSwarmIndex", () => getTenantStub(env, tenantId).getSwarmIndex(swarmId));
  if (!idx) throw apiError("swarm_not_found", `Swarm '${swarmId}' not found`);
  return getAgentStub(env, swarmDoName(tenantId, swarmId));
}

export async function listSwarmsFor(
  env: Env,
  tenantId: string,
  opts?: { limit?: number; status?: string | null },
): Promise<SwarmIndexEntry[]> {
  if (opts?.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 100)) {
    throw apiError("invalid_request", "`limit` must be an integer between 1 and 100");
  }
  const status = opts?.status?.trim() || null;
  if (status && !["running", "completed", "failed", "cancelled"].includes(status)) {
    throw apiError("invalid_request", `Invalid swarm status filter '${status}'`);
  }
  const tenant = getTenantStub(env, tenantId);
  return callSwarmRpc("listSwarms", () => tenant.listSwarms({ limit: opts?.limit, status }));
}

export async function cancelSwarmFor(env: Env, tenantId: string, swarmId: string): Promise<SwarmSummary> {
  const stub = await swarmStubFor(env, tenantId, swarmId);
  return callSwarmRpc("cancelSwarm", () => stub.cancelSwarm(tenantId));
}

export async function deleteSwarmFor(
  env: Env,
  tenantId: string,
  swarmId: string,
): Promise<{ deleted: true; id: string }> {
  const tenant = getTenantStub(env, tenantId);
  const idx = await callSwarmRpc("getSwarmIndex", () => tenant.getSwarmIndex(swarmId));
  if (!idx) throw apiError("swarm_not_found", `Swarm '${swarmId}' not found`);

  const swarmStub = getAgentStub(env, swarmDoName(tenantId, swarmId));
  const notFound = (err: unknown) => {
    if (err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "swarm_not_found") return;
    throw err;
  };
  // Stop it, unindex it, then drop its tables: an idempotent retry in between finds no index row and creates a new
  // swarm with every check, never a swarm under this id that the index no longer lists (and cancel_all cannot see).
  await callSwarmRpc("cancelSwarm", () => swarmStub.cancelSwarm(tenantId)).catch(notFound);
  await callSwarmRpc("deleteSwarmIndex", () => tenant.deleteSwarmIndex(swarmId));
  await callSwarmRpc("deleteSwarm", () => swarmStub.deleteSwarm(tenantId)).catch(notFound);
  return { deleted: true, id: swarmId };
}
