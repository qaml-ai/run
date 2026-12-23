/**
 * The swarm operations `/v2/swarms*` (swarm/routes.ts) and Hosted MCP (`fan_out`, `task_status`, `task_result`,
 * `task_item`, `task_cancel`, hosted-mcp-swarm.ts) share: every check (validation, abuse admission, target preflight,
 * funding, idempotency, tenant ownership) lives here once, so the two surfaces cannot drift.
 */
import { getAgentStub } from "../agent/shared.ts";
import { CamelFsClient } from "../camelfs.ts";
import { resolveGitHubCredential } from "../credentials/github-use.ts";
import { randomId } from "../crypto.ts";
import { assertCollectBranch } from "../lib/child-collect.ts";
import { apiError } from "../lib/error-codes.ts";
import { computeRepoDiff } from "../lib/repo-diff.ts";
import { hasScope, assertScope } from "../lib/scopes.ts";
import { type SwarmRepoConfig } from "../lib/swarm-repo.ts";
import { retirementOf } from "../model-ids.ts";
import { assertSetupFunding } from "../setup-funding.ts";
import { getTenantStub, isMissingRpcMethod } from "../tenant-rpc.ts";
import { assertByokInfraFunds, type RepoRecord } from "../tenant/shared.ts";
import { extractApiError, type AuthContext, type Env } from "../types.ts";
import { assertMayRunDefinitionWorkers } from "./definition-access.ts";
import { validateSwarmCreateInput } from "./batch-engine.ts";
import {
  normalizeSwarmTarget,
  swarmDoName,
  type SwarmCreateInput,
  type SwarmDetail,
  type SwarmIndexEntry,
  type SwarmItemRecord,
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

type TargetPreflight = { model?: string; keyScope?: string | null; repoId?: string | null; branch?: string };

async function preflightTarget(
  tenant: TenantStub,
  target: SwarmTarget,
  auth: AuthContext,
): Promise<TargetPreflight> {
  const norm = normalizeSwarmTarget(target);
  if (norm.kind === "agent") {
    const existing = await tenant.resolveAgent(norm.agentIdOrKey);
    if (!existing) throw apiError("agent_not_found", `Target agent '${norm.agentIdOrKey}' not found`);
    return { model: existing.model || undefined, keyScope: existing.keyScope ?? null, repoId: existing.repoId ?? null, branch: existing.branch };
  }
  if (norm.kind === "definition") {
    const def = await tenant.getDefinition(norm.definition);
    if (!def) throw apiError("definition_not_found", `Agent definition '${norm.definition}' not found`);
    assertMayRunDefinitionWorkers(auth, norm.definition, def.config as { credentials?: unknown });
    const defCfg = def.config as TargetPreflight;
    return {
      model: norm.overrides.model ?? defCfg.model,
      branch: norm.overrides.branch ?? defCfg.branch,
      keyScope: norm.overrides.keyScope !== undefined ? norm.overrides.keyScope : (defCfg.keyScope ?? null),
      repoId: norm.overrides.repoId !== undefined ? norm.overrides.repoId : (defCfg.repoId ?? null),
    };
  }
  return { model: norm.config.model, keyScope: norm.config.keyScope ?? null, repoId: norm.config.repoId ?? null, branch: norm.config.branch };
}

async function resolveBaseRepoRef(
  cfs: CamelFsClient,
  baseRepo: RepoRecord,
  requestedRef?: string,
): Promise<{ ref: string; commit: string }> {
  const defaultRef = baseRepo.defaultRef || "refs/heads/main";
  if (!requestedRef && baseRepo.commit) {
    return { ref: defaultRef, commit: baseRepo.commit };
  }
  if (requestedRef && /^[0-9a-f]{64}$/i.test(requestedRef)) {
    const commit = requestedRef.toLowerCase();
    // F1: camelFS commits are 64-hex SHA-256 hashes; validate non-ref commits at create before dispatching workers.
    await cfs.ls(baseRepo.lineage, { at: commit, path: "", recursive: false });
    return { ref: defaultRef, commit };
  }
  const refs = (await cfs.listRefs(baseRepo.lineage)).refs ?? [];
  if (!requestedRef) {
    const match = refs.find((r) => r.name === defaultRef);
    return { ref: defaultRef, commit: match?.commit || baseRepo.commit || "" };
  }
  const match = refs.find(
    (r) => r.name === requestedRef || (!requestedRef.startsWith("refs/") && r.name === `refs/heads/${requestedRef}`),
  );
  if (match) return { ref: match.name, commit: match.commit };
  throw apiError("not_found", `Ref '${requestedRef}' not found on repository '${baseRepo.repoId}'`);
}

/**
 * `POST /v2/swarms`: validates ALL fields (items, concurrency, budgets, timeouts, wait cap, worker configs, SSRF, notify, repo)
 * before registering in TenantDO so an invalid request never leaves a phantom `swarms_index` row; then abuse admission,
 * every distinct target and repo preflight, funding (402 before anything is written), the idempotency key, and the start.
 */
export async function createSwarm(
  env: Env,
  auth: AuthContext,
  body: SwarmCreateInput,
  opts: { idempotencyKey?: string; publicOrigin: string },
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
  const explicitRepoIds = new Set<string>();
  let missingRepo = false;
  if (validated.repo?.kind === "camelfs") {
    explicitRepoIds.add(validated.repo.repoId);
  }
  const recordPreflight = (info: TargetPreflight, where: string) => {
    const key = `${info.model ?? ""}\0${info.keyScope ?? ""}`;
    if (!fundingTargets.has(key)) fundingTargets.set(key, { model: info.model, keyScope: info.keyScope });
    if (!info.repoId) missingRepo = true;
    if (info.repoId) {
      if (validated.repo && (validated.repo.kind !== "camelfs" || validated.repo.repoId !== info.repoId)) {
        throw apiError("invalid_request", `${where}: \`repoId\` ('${info.repoId}') conflicts with top-level \`repo\``);
      }
      explicitRepoIds.add(info.repoId);
    }
  };
  const checkedTargets = new Map<string, TargetPreflight>();
  const checkTarget = async (target: SwarmTarget, where: string) => {
    const key = JSON.stringify(target);
    const cached = checkedTargets.get(key);
    if (cached) return cached;
    const info = await preflightTarget(tenant, target, auth);
    recordPreflight(info, where);
    checkedTargets.set(key, info);
    return info;
  };
  const defaultInfo = validated.defaultTarget !== null ? await checkTarget(validated.defaultTarget, "target") : undefined;
  const fork = Boolean(body.fork || body.forkRepo || validated.repo);
  for (const item of validated.normalizedItems) {
    // Cache target lookups, but check each item's effective policy even when targets repeat.
    const info = item.target === null ? defaultInfo : await checkTarget(item.target, `items[${item.idx}].target`);
    const branch = item.branch ?? body.branch ?? info?.branch;
    assertCollectBranch(branch?.trim(), fork || item.fork, item.collect ?? validated.collect);
  }

  if (validated.hasCollect) {
    if (!explicitRepoIds.size) {
      throw apiError("collect_no_host_repo", "Cannot collect files: swarm has no shared repository (configure `repoId` on the target or definition)");
    }
    if (explicitRepoIds.size > 1 || missingRepo) {
      throw apiError("collect_cross_lineage_unsupported", "Cannot collect files across multiple distinct repositories");
    }
    assertScope(auth, "repo:write", "Collecting worker files requires the repo:write scope");
  }

  // B6: require `repo:read` whenever top-level `repo` or any target/item/definition `repoId` is given.
  if (validated.repo !== null || explicitRepoIds.size > 0) {
    assertScope(auth, "repo:read", "Swarms with a repository require the repo:read scope");
  }

  const validatedRepos = new Map<string, RepoRecord>();
  for (const repoId of explicitRepoIds) validatedRepos.set(repoId, await tenant.getRepo(repoId));

  const host = validated.hasCollect ? validatedRepos.values().next().value : undefined;
  let resolvedRepo: SwarmRepoConfig | null = null;
  if (validated.repo?.kind === "camelfs") {
    const baseRepo = validatedRepos.get(validated.repo.repoId)!;
    const { ref, commit } = await resolveBaseRepoRef(new CamelFsClient(env, tenantId), baseRepo, validated.repo.ref);
    resolvedRepo = { source: "camelfs", baseRepoId: baseRepo.repoId, baseLineage: baseRepo.lineage, baseRef: ref, baseCommit: commit };
  } else if (validated.repo?.kind === "github") {
    const cred = await resolveGitHubCredential({
      env, tenantId, tenantStub: tenant, auth, repo: validated.repo.repo, credential: validated.repo.credential, publicOrigin: opts.publicOrigin, mode: "swarm",
    });
    await assertByokInfraFunds(env, tenantId);
    resolvedRepo = {
      source: "github",
      github: validated.repo.repo,
      ...(validated.repo.ref ? { ref: validated.repo.ref } : {}),
      ...(cred ? { credentialKey: cred.key, credentialId: cred.id } : {}),
    };
  }

  let cachedDefaultModel: string | undefined;
  for (const ft of fundingTargets.values()) {
    let model = ft.model;
    if (!model || model === "default") {
      cachedDefaultModel ??= (await tenant.getMe()).defaultModel;
      model = cachedDefaultModel;
    }
    await assertSetupFunding(env, tenantId, retirementOf(model)?.replacement ?? model, { surface: "swarm_create", keyScope: ft.keyScope ?? null });
  }

  const { entry, created } = await callSwarmRpc("registerSwarm", () =>
    tenant.registerSwarm({ id: randomId("swm", 8), idempotencyKey: idempotencyKey ?? null, totalItems: validated.normalizedItems.length }),
  );
  const swarm = await callSwarmRpc("startSwarm", () =>
    getAgentStub(env, swarmDoName(tenantId, entry.id)).startSwarm({
      ...(host ? { hostRepo: { repoId: host.repoId, lineage: host.lineage, branch: host.defaultRef || "refs/heads/main" } } : {}),
      swarmId: entry.id, tenantId, input: { ...body, ...(idempotencyKey ? { idempotencyKey } : {}) }, resolvedRepo,
    }),
  );
  return { swarm, created };
}

/** Reads a swarm item and optionally computes its bounded unified diff (`forkCommit..headCommit`), enforcing `repo:read`. */
export async function readSwarmItemWithDiff(
  env: Env,
  auth: AuthContext,
  swarmId: string,
  index: number,
  opts: { includeDiff?: boolean; diffMaxBytes?: number; surface: "rest" | "mcp" },
): Promise<SwarmItemRecord> {
  const isMcp = opts.surface === "mcp";
  const canReadRepo = hasScope(auth, "repo:read");
  if (opts.includeDiff === true && !canReadRepo) {
    throw apiError("forbidden", "Reading swarm item diffs requires the repo:read scope");
  }
  const stub = await swarmStubFor(env, auth.tenantId, swarmId);
  const item = await callSwarmRpc("getSwarmItem", () => stub.getSwarmItem(auth.tenantId, index));
  const wantsDiff = opts.includeDiff !== undefined ? opts.includeDiff : (isMcp && canReadRepo);
  if (!wantsDiff || !canReadRepo || !item.repoId || !item.forkCommit || !item.headCommit) {
    return item;
  }
  const tenant = getTenantStub(env, auth.tenantId);
  const repo = await tenant.getRepo(item.repoId).catch((err: unknown) => {
    if (extractApiError(err)?.status === 404) return null;
    throw err;
  });
  if (!repo) return item;
  const maxBytes = opts.diffMaxBytes !== undefined
    ? Math.min(isMcp ? 32_768 : 524_288, Math.max(0, Math.floor(opts.diffMaxBytes)))
    : (isMcp ? 16_384 : 65_536);
  const diff = await computeRepoDiff(new CamelFsClient(env, auth.tenantId), repo.lineage, {
    from: item.forkCommit,
    to: item.headCommit,
    defaultRef: item.branch ?? repo.defaultRef,
    maxBytes,
    excludeNoise: !item.skipped?.length,
  });
  return { ...item, diff };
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
