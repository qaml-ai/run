/**
 * Shared child-agent execution engine for swarms, workflows (`wf.run`), and leader agent tools (`builtins: ["swarm"]`).
 *
 * Key invariants:
 * - Ephemeral workers get deterministic keys (`wfw_<hash>` or `swm_<swarmId>_i<idx>`) and deterministic run
 *   idempotency keys so retries / restarts reattach to an in-flight run instead of starting a second one.
 * - Workers sharing a repository get their own branch (`refs/heads/sub/<slug>`) by default (or a forked repo when
 *   `fork`/`forkRepo` is true), preventing `409 ref_leased` collisions between parallel siblings. Pure-LLM
 *   workers with no repository provision zero VMs and zero lineages.
 * - Children queue by default on both concurrency and rate limits. Pass admission: "queue" explicitly
 *   for deferred AgentDO rollouts. The caller starts asynchronously and waits without pre-acquiring a slot.
 * - Spend limits (AGENTS.md): budget is never reserved up front; real spend is checked as it arrives, new launches
 *   stop once `spentUsd >= totalBudgetUsd`, and in-flight children are aborted at `SWARM_RUNAWAY_SPEND_FACTOR` (2x).
 */
import { getAgentStub } from "../agent/shared.ts";
import { startAgentDeletion } from "../agent-deletion.ts";
import { CamelFsClient } from "../camelfs.ts";
import { childPolicy, normalizeApprovalRequired, resolveAgentPolicy, splitSandboxInput } from "../lib/agent-policy.ts";
import { provisionChildWorkspace } from "../lib/child-branch.ts";
import { mintAgentToken, randomId, sealSecret, sha256Hex, vaultKeys } from "../crypto.ts";
import { apiError } from "../lib/error-codes.ts";
import { DeadlineError, logEvent, withTimeout } from "../lib/reliable.ts";
import { normalizeRunVerify } from "../lib/run-verify.ts";
import { normalizeSandboxEnvironment, sandboxBuildSpec } from "../lib/sandbox-env.ts";
import { effectiveVmSize, normalizeInstanceType } from "../lib/vm-size.ts";
import { normalizeVmIdleTimeout } from "../lib/vm-idle.ts";
import { normalizeVmPrewarm } from "../lib/vm-prewarm.ts";
import { assertSafeWebhookUrl } from "../lib/webhook-url.ts";
import { hasWorkspacePolicy, isRestricted } from "../lib/workspace-access.ts";
import { retirementOf, storedModelId } from "../model-ids.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { callTenantRpcOrPending, getTenantStub, isMissingRpcMethod } from "../tenant-rpc.ts";
import { childEgressSecrets } from "../credentials/native.ts";
import {
  emptyUsage,
  extractApiError,
  normalizeWebProviders,
  type AgentConfig,
  type BuiltinSuite,
  type Env,
  type RunRecord,
  type StartRunInput,
} from "../types.ts";
import {
  isTerminalRunStatus,
  normalizeItemTimeoutSeconds,
  normalizeSwarmTarget,
  SWARM_RUNAWAY_SPEND_FACTOR,
  type NormalizedSwarmTarget,
  type SwarmChildResult,
  type SwarmRunOptions,
  type SwarmTarget,
  type SwarmWorkerConfig,
} from "./types.ts";

/**
 * Minimal projected subset of a parent agent's config needed by child workers.
 * Excludes sensitive or unrelated parent fields (such as `verify.env`, `instructions`, `tools`, `mcpServers`).
 */
export type SwarmProjectedParentConfig = Pick<
  AgentConfig,
  | "id"
  | "key"
  | "model"
  | "keyScope"
  | "network"
  | "workspace"
  | "builtinTools"
  | "webTools"
  | "webProviders"
  | "browser"
  | "search"
  | "language"
  | "instanceType"
  | "vmIdleTimeoutS"
  | "vmPrewarm"
  | "history"
  | "repoId"
  | "lineage"
  | "branch"
  | "approvalRequired"
  | "egressSecrets"
  | "githubRepos"
>;

export function projectParentConfig(cfg: AgentConfig | SwarmProjectedParentConfig): SwarmProjectedParentConfig {
  return {
    id: cfg.id,
    key: cfg.key,
    model: cfg.model,
    keyScope: cfg.keyScope,
    ...(cfg.network !== undefined ? { network: cfg.network } : {}),
    ...(cfg.workspace !== undefined ? { workspace: cfg.workspace } : {}),
    ...(cfg.builtinTools !== undefined ? { builtinTools: cfg.builtinTools } : {}),
    ...(cfg.webProviders !== undefined ? { webProviders: cfg.webProviders } : {}),
    ...(cfg.webTools !== undefined ? { webTools: cfg.webTools } : {}),
    ...(cfg.browser !== undefined ? { browser: cfg.browser } : {}),
    ...(cfg.search !== undefined ? { search: cfg.search } : {}),
    ...(cfg.language !== undefined ? { language: cfg.language } : {}),
    ...(cfg.instanceType !== undefined ? { instanceType: cfg.instanceType } : {}),
    ...(cfg.vmIdleTimeoutS !== undefined ? { vmIdleTimeoutS: cfg.vmIdleTimeoutS } : {}),
    ...(cfg.vmPrewarm !== undefined ? { vmPrewarm: cfg.vmPrewarm } : {}),
    ...(cfg.history !== undefined ? { history: cfg.history } : {}),
    repoId: cfg.repoId,
    lineage: cfg.lineage,
    branch: cfg.branch,
    ...(cfg.approvalRequired?.length ? { approvalRequired: [...cfg.approvalRequired] } : {}),
    // Names, placeholders and record ids only (no secret): an inline worker inherits them (credentials/native.ts).
    ...(cfg.egressSecrets?.length ? { egressSecrets: cfg.egressSecrets.map((b) => ({ ...b })) } : {}),
    // Which of those bindings are the parent's own repos (never a definition worker's: credentials/native.ts).
    ...(cfg.githubRepos?.length ? { githubRepos: cfg.githubRepos.map((r) => ({ ...r })) } : {}),
  };
}

/** Optional parent context when launched from an agent's workflow or leader tool. */
export interface SwarmParentContext {
  parentAgentId: string;
  parentKey: string;
  parentConfig: SwarmProjectedParentConfig;
  /** If true, targeting `parentAgentId` itself throws `409 workflow_reentrant_agent`. */
  forbidSelfTarget?: boolean;
}

/**
 * Shared real-spend budget coordinator across a swarm or workflow fan-out.
 * Follows AGENTS.md: never reserves budget up front; tracks real spend as it arrives,
 * stops launching new children at 1x budget, and aborts in-flight children at 2x budget.
 */
export interface SwarmBudgetController {
  readonly limitUsd: number;
  getSpentUsd(): number;
  recordSpend(costUsd: number, runId?: string): void;
  isExhausted(): boolean;
  remainingUsd(): number;
  onRunaway?(): void;
}

export function createSwarmBudgetController(
  limitUsd: number,
  options?: {
    initialSpentUsd?: number;
    onSpend?: (totalSpentUsd: number, deltaUsd: number, runId?: string) => void;
    onRunaway?: (totalSpentUsd: number) => void;
  },
): SwarmBudgetController {
  let spentUsd = Number.isFinite(options?.initialSpentUsd) && (options?.initialSpentUsd ?? 0) > 0
    ? Number((options!.initialSpentUsd!).toFixed(8))
    : 0;
  const runCosts = new Map<string, number>();
  let runawayTriggered = false;

  return {
    limitUsd,
    getSpentUsd: () => spentUsd,
    isExhausted: () => spentUsd >= limitUsd,
    remainingUsd: () => Math.max(0, Number((limitUsd - spentUsd).toFixed(8))),
    recordSpend(costUsd: number, runId?: string) {
      if (!Number.isFinite(costUsd) || costUsd <= 0) return;
      const rounded = Number(costUsd.toFixed(8));
      let delta = rounded;
      if (runId) {
        const prev = runCosts.get(runId) ?? 0;
        if (rounded <= prev) return;
        delta = Number((rounded - prev).toFixed(8));
        runCosts.set(runId, rounded);
      }
      spentUsd = Number((spentUsd + delta).toFixed(8));
      options?.onSpend?.(spentUsd, delta, runId);
      if (!runawayTriggered && limitUsd > 0 && spentUsd >= limitUsd * SWARM_RUNAWAY_SPEND_FACTOR) {
        runawayTriggered = true;
        options?.onRunaway?.(spentUsd);
      }
    },
  };
}

export interface SwarmForkSpec {
  swarmId: string;
  itemIndex: number;
  attempt: number;
  baseRepoId?: string;
  baseLineage?: string;
  baseRef?: string;
  baseCommit?: string;
  ownerKind: "swarm" | "agent";
}

export interface ExecuteSwarmChildParams {
  env: Env;
  tenantId: string;
  target: SwarmTarget;
  prompt: string;
  /** Deterministic idempotency key for the child run (ensures reattachment on retry/resume). */
  idempotencyKey: string;
  /** Deterministic key for an ephemeral worker agent (ignored when targeting an existing agent). */
  ephemeralKey?: string;
  options?: SwarmRunOptions;
  swarmFork?: SwarmForkSpec;
  parentContext?: SwarmParentContext;
  /** Optional cached concrete default model for the tenant (avoids N calls to `tenant.getMe()`). */
  cachedDefaultModel?: string;
  /** Optional per-fan-out definition cache (avoids N redundant `tenant.getDefinition()` RPCs). */
  definitionCache?: Map<string, { slug: string; config: Partial<SwarmWorkerConfig> } | null>;
  budget?: SwarmBudgetController;
  signal?: AbortSignal;
  /** Called immediately after an ephemeral worker is created/resolved, before `startRun`, so callers can clean it up on throw/timeout or persist fork provenance. */
  onWorkerProvisioned?: (info: {
    agentId: string;
    agentKey: string;
    ephemeral: boolean;
    branch: string | null;
    repoId?: string | null;
    lineage?: string | null;
    forkCommit?: string | null;
    forkTree?: string | null;
  }) => Promise<void> | void;
  /** Called as soon as the child agent/run is resolved or started, for durable checkpointing and cancel. */
  onChildStarted?: (info: {
    agentId: string;
    agentKey: string;
    runId: string;
    ephemeral: boolean;
    branch: string | null;
  }) => void;
  /** Optional durable waiter used by workflows so long child runs park into `$0` hibernation. */
  waitForChild?: (info: {
    agentId: string;
    agentKey: string;
    runId: string;
    ephemeral: boolean;
    body: StartRunInput;
    deadlineMs: number;
    signal?: AbortSignal;
  }) => Promise<RunRecord>;
}

/**
 * Validates custom tool webhook URLs, MCP server URLs, and sandbox/policy fields on an inline
 * `SwarmWorkerConfig` using the exact same guards as `PUT /v2/agents/:key`.
 */
export function validateSwarmWorkerConfig(env: Env, cfg: Partial<SwarmWorkerConfig> | null | undefined): void {
  if (!cfg) return;
  if (cfg.tools) {
    for (const tool of cfg.tools) {
      if (tool?.url) assertSafeWebhookUrl(tool.url, env);
    }
  }
  if (cfg.mcpServers) {
    for (const server of cfg.mcpServers) {
      if (server?.url) assertSafeWebhookUrl(server.url, env);
    }
  }
  if (cfg.sandbox !== undefined && cfg.sandbox !== null) {
    const split = splitSandboxInput(cfg.sandbox);
    const environment = normalizeSandboxEnvironment(split.environment);
    const instanceType = normalizeInstanceType(split.instanceType, env);
    normalizeVmIdleTimeout(split.idleTimeoutSeconds, effectiveVmSize(instanceType, env));
    if (sandboxBuildSpec(environment) && (env.CAMELFS_CONTAINER_URL || !env.CAMELFS_CONTAINER_DO)) {
      throw apiError(
        "environment_unsupported",
        "Sandbox environments (packages, setup) need the Cloudflare Containers backend with snapshots",
      );
    }
  }
  if (cfg.instanceType !== undefined && cfg.instanceType !== null) {
    normalizeInstanceType(cfg.instanceType, env);
  }
  if (cfg.vmIdleTimeoutS !== undefined && cfg.vmIdleTimeoutS !== null) {
    const resolvedSize = cfg.instanceType ? normalizeInstanceType(cfg.instanceType, env) : null;
    normalizeVmIdleTimeout(cfg.vmIdleTimeoutS, effectiveVmSize(resolvedSize, env), "vmIdleTimeoutS");
  }
  if (cfg.vmPrewarm !== undefined && cfg.vmPrewarm !== null) {
    normalizeVmPrewarm(cfg.vmPrewarm, "vmPrewarm");
  }
  if (cfg.approvalRequired !== undefined) {
    normalizeApprovalRequired(cfg.approvalRequired);
  }
  if (cfg.webProviders !== undefined) normalizeWebProviders(cfg.webProviders);
  if (cfg.verify !== undefined && cfg.verify !== null) normalizeRunVerify(cfg.verify);
  resolveAgentPolicy(env, cfg as Partial<import("../types.ts").AgentUpsertInput>);
}

const RECURSIVE_SUITES = new Set<string>(["delegate", "swarm"]);
const RECURSIVE_TOOL_NAMES = new Set(["delegate", "spawn_agent", "send_message", "wait_agent", "map_agents", "run_agents", "get_swarm_result"]);

function resolveChildEffectiveSpendLimit(
  itemLimit: number | undefined,
  budget: SwarmBudgetController | undefined,
): number | undefined {
  if (budget) {
    if (budget.isExhausted()) {
      throw apiError(
        "swarm_budget_exceeded",
        `Swarm spend budget reached ($${budget.getSpentUsd().toFixed(6)} spent of $${budget.limitUsd.toFixed(6)} limit); refusing to launch new child run`,
      );
    }
    // Never shrink a child's limit down to a tiny remaining sliver that fails normal work early:
    // real spend stops launching new children once >= limitUsd, and 2x stops clear runaway spend.
    if (itemLimit !== undefined && Number.isFinite(itemLimit) && itemLimit >= 0) {
      return itemLimit;
    }
    return budget.limitUsd > 0 ? budget.limitUsd * SWARM_RUNAWAY_SPEND_FACTOR : undefined;
  }
  return itemLimit !== undefined && Number.isFinite(itemLimit) && itemLimit >= 0 ? itemLimit : undefined;
}

async function forkShallowWithFallback(
  cfs: CamelFsClient,
  sourceLineage: string,
  opts: {
    targetLineage?: string;
    sourceRef?: string;
    targetRef?: string;
    atCommit?: string;
    internal?: boolean;
  },
): Promise<{ lineage: string; ref: string; commit: string; tree: string; sourceCommit?: string }> {
  try {
    return await cfs.forkLineage(sourceLineage, { ...opts, shallow: true });
  } catch (err) {
    const api = extractApiError(err);
    if (api?.status === 501 && api.code === "shallow_fork_unsupported") {
      return await cfs.forkLineage(sourceLineage, { ...opts, shallow: false });
    }
    throw err;
  }
}

async function resolveOrCreateWorkerAgent(
  params: ExecuteSwarmChildParams,
  normalized: NormalizedSwarmTarget,
): Promise<{
  agentId: string;
  agentKey: string;
  ephemeral: boolean;
  repoId: string | null;
  lineage: string | null;
  branch: string;
  forkCommit: string | null;
  forkTree: string | null;
  model: string;
}> {
  const { env, tenantId, options, parentContext } = params;
  const tenantStub = getTenantStub(env, tenantId);
  const parentCfg = parentContext?.parentConfig;
  const resolveLineage = async (repoId: string | null | undefined) => {
    if (!repoId) return null;
    if (parentCfg?.repoId === repoId && parentCfg.lineage) return parentCfg.lineage;
    return (await tenantStub.getRepo(repoId)).lineage;
  };
  const concreteModelFor = async (rawModel: string | undefined | null): Promise<string> =>
    requestsDefaultModel(rawModel)
      ? storedModelId(params.cachedDefaultModel ?? (await tenantStub.getMe()).defaultModel, env)
      : storedModelId(rawModel ?? undefined, env);

  if (normalized.kind === "agent") {
    const entry = await tenantStub.resolveAgent(normalized.agentIdOrKey);
    if (!entry) {
      throw apiError("agent_not_found", `Target agent '${normalized.agentIdOrKey}' not found`);
    }
    if (parentContext?.forbidSelfTarget && entry.id === parentContext.parentAgentId) {
      throw apiError(
        "workflow_reentrant_agent",
        "wf.run() cannot target the same agent from inside an active run on that agent (would deadlock). Target another agent or an ephemeral { definition } / { config } worker instead.",
      );
    }
    return {
      agentId: entry.id,
      agentKey: entry.key,
      ephemeral: false,
      repoId: entry.repoId ?? null,
      lineage: await resolveLineage(entry.repoId),
      branch: entry.branch ?? "refs/heads/main",
      forkCommit: null,
      forkTree: null,
      model: await concreteModelFor(entry.model),
    };
  }

  // Worker from `{ definition }` or `{ config }`:
  // Only engine-generated deterministic keys (`wfw_*` / `swm_*`) are ephemeral and auto-deleted.
  // Caller-supplied `options.key` is NEVER ephemeral and NEVER allowed to hijack an existing agent.
  const callerKey = options?.key?.trim() || "";
  const isCallerKey = callerKey.length > 0;
  const workerKey =
    callerKey ||
    params.ephemeralKey ||
    `swm_${(await sha256Hex(`${tenantId}:${params.idempotencyKey}`)).slice(0, 20)}`;

  const existing = await tenantStub.resolveAgent(workerKey);
  if (existing) {
    if (parentContext?.forbidSelfTarget && existing.id === parentContext.parentAgentId) {
      throw apiError(
        "workflow_reentrant_agent",
        "wf.run() cannot target the same agent from inside an active run on that agent (would deadlock). Target another agent or an ephemeral { definition } / { config } worker instead.",
      );
    }
    if (isCallerKey) {
      throw apiError(
        "agent_exists",
        `Agent key '${workerKey}' already exists; pass '${workerKey}' directly as the target to run on an existing agent instead of options.key`,
      );
    }
    return {
      agentId: existing.id,
      agentKey: existing.key,
      ephemeral: true,
      repoId: existing.repoId ?? null,
      lineage: await resolveLineage(existing.repoId),
      branch: existing.branch ?? "refs/heads/main",
      forkCommit: null,
      forkTree: null,
      model: await concreteModelFor(existing.model),
    };
  }

  let defCfg: Partial<SwarmWorkerConfig> | null = null;
  let definitionSlug: string | null = null;
  if (normalized.kind === "definition") {
    let cachedDef = params.definitionCache?.get(normalized.definition);
    if (cachedDef === undefined) {
      const defEntry = await tenantStub.getDefinition(normalized.definition);
      cachedDef = defEntry
        ? { slug: defEntry.slug, config: defEntry.config as Partial<SwarmWorkerConfig> }
        : null;
      params.definitionCache?.set(normalized.definition, cachedDef);
    }
    if (!cachedDef) {
      throw apiError("definition_not_found", `Agent definition '${normalized.definition}' not found`);
    }
    definitionSlug = cachedDef.slug;
    defCfg = cachedDef.config;
  }

  const overrides: Partial<SwarmWorkerConfig> =
    normalized.kind === "definition" ? normalized.overrides : normalized.config;

  // Validate overrides and definition policies through the exact same SSRF/policy/instanceType guards as PUT /v2/agents/:key.
  validateSwarmWorkerConfig(env, overrides);
  const resolvedDefPolicy = resolveAgentPolicy(env, defCfg as Partial<import("../types.ts").AgentUpsertInput> | null);
  const resolvedOverridePolicy = resolveAgentPolicy(env, overrides as Partial<import("../types.ts").AgentUpsertInput>);

  // Never allow per-call overrides to weaken a restricted definition's network or workspace policy.
  if (resolvedDefPolicy.network && overrides.network !== undefined) {
    const defJson = JSON.stringify(resolvedDefPolicy.network);
    const ovJson = JSON.stringify(resolvedOverridePolicy.network ?? null);
    if (defJson !== ovJson) {
      throw apiError(
        "invalid_request",
        `Cannot override or clear restricted network policy on definition '${definitionSlug ?? ""}'`,
      );
    }
  }
  if (isRestricted(resolvedDefPolicy.workspace ?? undefined) && overrides.workspace !== undefined) {
    const defJson = JSON.stringify(resolvedDefPolicy.workspace);
    const ovJson = JSON.stringify(resolvedOverridePolicy.workspace ?? null);
    if (defJson !== ovJson) {
      throw apiError(
        "invalid_request",
        `Cannot override or clear restricted workspace policy on definition '${definitionSlug ?? ""}'`,
      );
    }
  }

  const mergedModelRaw =
    options?.model ?? overrides.model ?? defCfg?.model ?? parentCfg?.model ?? "camelrun/default";
  const followsDefault = requestsDefaultModel(mergedModelRaw);
  const concreteModel = followsDefault
    ? storedModelId(params.cachedDefaultModel ?? (await tenantStub.getMe()).defaultModel, env)
    : retirementOf(mergedModelRaw)?.replacement ?? mergedModelRaw;

  const mergedInstructions =
    options?.instructions ?? overrides.instructions ?? defCfg?.instructions ?? "";
  const policy = childPolicy(parentCfg,
    { ...defCfg, ...resolvedDefPolicy }, { ...overrides, ...resolvedOverridePolicy });
  const mergedKeyScope = policy.keyScope;

  // Builtins: ephemeral/inline workers receive ONLY what their definition or inline config explicitly
  // specifies, with minimal default `[]` (no inherited `delegate`, `swarm`, `workflows`, `bash`,
  // `files`, or `codemode` from the parent). Inheriting the leader's builtins/instructions caused an
  // 11.5-16x cost blowup in production load tests (workers ran unnecessary tools and loaded huge
  // tool catalogs). Recursive orchestration suites are also stripped from overrides/definitions.
  const rawBuiltins = overrides.builtins !== undefined ? overrides.builtins : defCfg?.builtins;
  const mergedBuiltins: BuiltinSuite[] = rawBuiltins
    ? rawBuiltins.filter((b) => !RECURSIVE_SUITES.has(b))
    : [];

  const mergedBuiltinTools = policy.builtinTools?.filter(t => !RECURSIVE_TOOL_NAMES.has(t));

  // Preserve `approvalRequired` from definition (and allow overrides to add, never strip, approvals).
  const mergedApprovalRequired = [
    ...new Set([
      ...(resolvedDefPolicy.approvalRequired ?? []),
      ...(resolvedOverridePolicy.approvalRequired ?? []),
    ]),
  ];

  // Inherit parent security/sandbox restrictions (same invariant as `delegate`), then definition, then overrides.
  const mergedNetwork = parentCfg?.network ?? resolvedDefPolicy.network ?? resolvedOverridePolicy.network ?? null;
  const mergedWorkspace = hasWorkspacePolicy(parentCfg?.workspace)
    ? parentCfg!.workspace!
    : hasWorkspacePolicy(resolvedDefPolicy.workspace ?? undefined)
      ? resolvedDefPolicy.workspace!
      : hasWorkspacePolicy(resolvedOverridePolicy.workspace ?? undefined)
        ? resolvedOverridePolicy.workspace!
        : null;
  const mergedSandbox =
    overrides.sandbox !== undefined
      ? (resolvedOverridePolicy.sandbox ?? null)
      : defCfg?.sandbox !== undefined
        ? (resolvedDefPolicy.sandbox ?? null)
        : undefined;
  const mergedInstanceType =
    resolvedOverridePolicy.instanceType !== undefined
      ? resolvedOverridePolicy.instanceType
      : overrides.instanceType !== undefined
        ? (overrides.instanceType ? normalizeInstanceType(overrides.instanceType, env) : null)
        : resolvedDefPolicy.instanceType !== undefined
          ? resolvedDefPolicy.instanceType
          : defCfg?.instanceType !== undefined
            ? (defCfg.instanceType ? normalizeInstanceType(defCfg.instanceType, env) : null)
            : parentCfg?.instanceType;
  const mergedVmIdleTimeoutS =
    resolvedOverridePolicy.vmIdleTimeoutS !== undefined
      ? resolvedOverridePolicy.vmIdleTimeoutS
      : overrides.vmIdleTimeoutS !== undefined
        ? (overrides.vmIdleTimeoutS !== null
            ? normalizeVmIdleTimeout(overrides.vmIdleTimeoutS, effectiveVmSize(mergedInstanceType ?? null, env), "vmIdleTimeoutS")
            : null)
        : resolvedDefPolicy.vmIdleTimeoutS !== undefined
          ? resolvedDefPolicy.vmIdleTimeoutS
          : defCfg?.vmIdleTimeoutS !== undefined
            ? (defCfg.vmIdleTimeoutS !== null
                ? normalizeVmIdleTimeout(defCfg.vmIdleTimeoutS, effectiveVmSize(mergedInstanceType ?? null, env), "vmIdleTimeoutS")
                : null)
            : parentCfg?.vmIdleTimeoutS;
  // Swarm / ephemeral workflow workers skip speculative upsert/run prewarm in `"auto"` mode (via `parentAgentId`)
  // unless their own config or definition explicitly opts into `sandbox.prewarm: "always"`.
  const mergedVmPrewarm =
    resolvedOverridePolicy.vmPrewarm !== undefined
      ? resolvedOverridePolicy.vmPrewarm
      : overrides.vmPrewarm !== undefined
        ? normalizeVmPrewarm(overrides.vmPrewarm, "vmPrewarm")
        : resolvedDefPolicy.vmPrewarm !== undefined
          ? resolvedDefPolicy.vmPrewarm
          : defCfg?.vmPrewarm !== undefined
            ? normalizeVmPrewarm(defCfg.vmPrewarm, "vmPrewarm")
            : parentCfg?.vmPrewarm === "never"
              ? "never"
              : null;

  const agentId = randomId("agt", 8);
  const swarmFork = params.swarmFork;
  const wantsFork = Boolean(options?.fork || options?.forkRepo || swarmFork);
  const requestedBranch = (options?.branch ?? overrides.branch ?? defCfg?.branch)?.trim();
  // Explicit null clears a definition's repository or opts out of parent inheritance.
  const explicitTargetRepoId = overrides.repoId !== undefined ? overrides.repoId : defCfg?.repoId;
  if (requestedBranch === "none") {
    if (wantsFork) throw apiError("invalid_request", 'Cannot combine `branch: "none"` with `fork` / `forkRepo`');
    if (explicitTargetRepoId) {
      throw apiError("invalid_request", "Cannot combine `branch: \"none\"` with an explicit `repoId` (pass `repoId: null` to clear a definition's repository)");
    }
  }
  const sourceRepoId = requestedBranch === "none" ? null
    : swarmFork?.baseRepoId || (explicitTargetRepoId !== undefined ? explicitTargetRepoId : parentCfg?.repoId ?? null);
  let sourceLineage: string | null = swarmFork?.baseLineage ?? null;
  let sourceBranch = swarmFork?.baseRef || "refs/heads/main";
  const sourceAtCommit = swarmFork?.baseCommit || undefined;

  if (sourceRepoId && !sourceLineage) {
    if (parentCfg && sourceRepoId === parentCfg.repoId && parentCfg.lineage) {
      sourceLineage = parentCfg.lineage;
      sourceBranch = parentCfg.branch || "refs/heads/main";
    } else {
      const repoRec = await tenantStub.getRepo(sourceRepoId);
      sourceLineage = repoRec.lineage;
      sourceBranch = (parentCfg?.repoId === sourceRepoId && parentCfg.branch) || repoRec.defaultRef || "refs/heads/main";
    }
  }

  let childRepoId: string | null = sourceRepoId;
  let childLineage: string | null = sourceLineage;
  let childBranch = sourceBranch;
  let forkCommit: string | null = null;
  let forkTree: string | null = null;

  if (sourceRepoId && sourceLineage) {
    if (wantsFork) {
      const cfs = new CamelFsClient(env, tenantId);
      const keepAgent = Boolean(options?.keepAgent || options?.keep);
      const swarmOwned = swarmFork?.ownerKind === "swarm" && !keepAgent;
      const targetLineage = swarmFork
        ? `swm-${swarmFork.swarmId}-i${swarmFork.itemIndex}-a${swarmFork.attempt}`
        : undefined;
      const targetRef = swarmFork
        ? `refs/heads/swarm/${swarmFork.swarmId}/item-${swarmFork.itemIndex}`
        : sourceBranch;
      const repoName = targetLineage ?? `${workerKey}-fork`;
      const forkOpts = {
        sourceRef: sourceBranch,
        ...(sourceAtCommit ? { atCommit: sourceAtCommit } : {}),
        ...(targetLineage ? { targetLineage } : {}),
        targetRef,
        internal: true,
      };
      let forked: Awaited<ReturnType<typeof forkShallowWithFallback>>;
      let repoRec: Awaited<ReturnType<typeof tenantStub.createRepo>>;

      if (swarmOwned && swarmFork) {
        // M2 + M7: register swarm-owned repo row BEFORE forking (fail 503 do_update_pending on old TenantDO, never createRepo).
        repoRec = await callTenantRpcOrPending("createSwarmOwnedRepo", () =>
          tenantStub.createSwarmOwnedRepo({
            name: repoName,
            existingLineage: targetLineage!,
            defaultRef: targetRef,
            commit: sourceAtCommit ?? "",
            internal: true,
            ownerSwarmId: swarmFork.swarmId,
          }),
          "Tenant service",
        );
        try {
          forked = await forkShallowWithFallback(cfs, sourceLineage, forkOpts);
          await tenantStub.updateRepoCommit(repoRec.repoId, forked.commit).catch(() => {});
        } catch (err) {
          await tenantStub.deleteSwarmOwnedRepo(swarmFork.swarmId, repoRec.repoId).catch(() => {});
          throw err;
        }
      } else {
        // M3: workflow forks (`workflow-step.ts`) and `keepAgent` forks stay owned by the child agent (`forAgent`).
        forked = await forkShallowWithFallback(cfs, sourceLineage, forkOpts);
        try {
          repoRec = await tenantStub.createRepo({
            name: repoName,
            existingLineage: forked.lineage,
            defaultRef: forked.ref,
            commit: forked.commit,
            forAgent: { agentId, branch: forked.ref },
          });
        } catch (err) {
          await cfs.deleteLineage(forked.lineage).catch(() => {});
          throw err;
        }
      }
      childRepoId = repoRec.repoId;
      childLineage = forked.lineage;
      childBranch = forked.ref;
      forkCommit = forked.commit;
      forkTree = forked.tree;
    } else {
      const shortTag = (await sha256Hex(`${workerKey}:${agentId}`)).slice(0, 12);
      const provisioned = await provisionChildWorkspace({
        env,
        tenantId,
        tenantStub,
        parent: {
          agentId: parentCfg?.id,
          repoId: sourceRepoId,
          lineage: sourceLineage,
          branch: sourceBranch,
          workspace: mergedWorkspace ?? undefined,
          defaultBranch: "new",
        },
        childKey: workerKey,
        handleId: shortTag,
        forkRepo: false,
        branch: requestedBranch === "inherit" ? "shared" : requestedBranch,
      });
      childRepoId = provisioned.repoId;
      childLineage = provisioned.lineage ?? sourceLineage;
      childBranch = provisioned.branch;
    }
  }

  const { token, tokenHash } = await mintAgentToken(tenantId, agentId);
  const sealedToken = await sealSecret(token, vaultKeys(env));

  await tenantStub.upsertAgentIndex({
    system: true,
    id: agentId,
    key: workerKey,
    tokenHash,
    sealedToken,
    model: followsDefault ? "camelrun/default" : concreteModel,
    keyScope: mergedKeyScope,
    repoId: childRepoId,
    branch: childBranch,
    definitionSlug,
  });

  const childSpendLimit = options?.spendLimitUsd ?? overrides.spendLimitUsd ?? defCfg?.spendLimitUsd;
  const childVerify = normalizeRunVerify(overrides.verify !== undefined ? overrides.verify : (defCfg?.verify ?? null));

  await getAgentStub(env, agentId).initAgent({
    id: agentId,
    tenantId,
    key: workerKey,
    model: concreteModel,
    followsDefault,
    defaultModel: followsDefault ? concreteModel : undefined,
    keyScope: mergedKeyScope,
    instructions: mergedInstructions,
    ...(definitionSlug ? { definition: definitionSlug } : {}),
    ...(overrides.language !== undefined
      ? { language: overrides.language }
      : defCfg?.language !== undefined
        ? { language: defCfg.language }
        : parentCfg?.language !== undefined
          ? { language: parentCfg.language }
          : {}),
    ...(overrides.thinkingLevel !== undefined
      ? { thinkingLevel: overrides.thinkingLevel }
      : defCfg?.thinkingLevel !== undefined
        ? { thinkingLevel: defCfg.thinkingLevel }
        : {}),
    builtins: mergedBuiltins,
    ...(mergedBuiltinTools ? { builtinTools: mergedBuiltinTools } : {}),
    ...(mergedApprovalRequired.length > 0 ? { approvalRequired: mergedApprovalRequired } : {}),
    skills: overrides.skills ?? defCfg?.skills ?? [],
    tools: overrides.tools ?? defCfg?.tools ?? [],
    mcpServers: overrides.mcpServers ?? defCfg?.mcpServers ?? [],
    network: mergedNetwork,
    webTools: policy.webTools,
    webProviders: policy.webProviders,
    workspace: mergedWorkspace,
    ...((overrides.browser ?? defCfg?.browser ?? parentCfg?.browser)
      ? { browser: (overrides.browser ?? defCfg?.browser ?? parentCfg?.browser)! }
      : {}),
    ...((overrides.search ?? defCfg?.search ?? parentCfg?.search)
      ? { search: (overrides.search ?? defCfg?.search ?? parentCfg?.search)! }
      : {}),
    ...(mergedSandbox !== undefined ? { sandbox: mergedSandbox } : {}),
    ...(mergedInstanceType !== undefined ? { instanceType: mergedInstanceType } : {}),
    ...(mergedVmIdleTimeoutS !== undefined ? { vmIdleTimeoutS: mergedVmIdleTimeoutS } : {}),
    vmPrewarm: mergedVmPrewarm,
    // Inline workers inherit the parent's credentials, definition workers use their definition's; own placeholders.
    egressSecrets: await childEgressSecrets({ env, tenantId, tenant: tenantStub }, parentCfg?.egressSecrets, definitionSlug ? ((defCfg as { credentials?: unknown } | null) ?? {}) : null, mergedNetwork, mergedSandbox?.env ?? null, (parentCfg?.githubRepos ?? []).map((r) => r.id)),
    egressSecretsRebind: true,
    parentAgentId: parentContext?.parentAgentId ?? `swarm:${tenantId}`,
    ...((overrides.history ?? defCfg?.history ?? parentCfg?.history)?.enabled === false
      ? { history: { enabled: false as const } }
      : {}),
    ...(childSpendLimit !== undefined ? { spendLimitUsd: childSpendLimit } : {}),
    ...(childVerify ? { verify: childVerify } : {}),
    repoId: childRepoId,
    lineage: childLineage,
    branch: childBranch,
  });

  return {
    agentId,
    agentKey: workerKey,
    ephemeral: !isCallerKey,
    repoId: childRepoId,
    lineage: childLineage,
    branch: childBranch,
    forkCommit,
    forkTree,
    model: concreteModel,
  };
}

/**
 * Starts (or reattaches to) a child run using the durable per-tenant admission queue (`admission: "queue"`).
 *
 * When the tenant is at its busy-agents limit, the child run enters `TenantDO`'s FIFO admission queue
 * durably (`status: "queued"`) and wakes automatically as running children release slots. No slot is
 * pre-acquired in the caller, so caller-side throws/aborts cannot leak tenant concurrency slots.
 */
async function startSwarmChildRun(params: {
  env: Env;
  tenantId: string;
  agentId: string;
  agentKey: string;
  ephemeral: boolean;
  branch: string;
  body: StartRunInput;
  deadlineMs: number;
  budget?: SwarmBudgetController;
  signal?: AbortSignal;
  onChildStarted?: ExecuteSwarmChildParams["onChildStarted"];
  waitForChild?: ExecuteSwarmChildParams["waitForChild"];
}): Promise<RunRecord> {
  const { env, agentId, agentKey, ephemeral, branch, body, deadlineMs, budget, signal, onChildStarted, waitForChild } = params;
  const childStub = getAgentStub(env, agentId);
  const idempotencyKey = body.idempotencyKey!;

  // 1. Check if this deterministic run already exists (reattach after restart/retry; never start twice).
  let existingRun: RunRecord | null = null;
  try {
    existingRun = await childStub.getRun(idempotencyKey, true);
  } catch (err) {
    const api = extractApiError(err);
    if (!api || api.code !== "run_not_found") throw err;
  }

  if (existingRun) {
    onChildStarted?.({ agentId, agentKey, runId: existingRun.id, ephemeral, branch });
    if (isTerminalRunStatus(existingRun.status)) {
      return existingRun;
    }
    const reattachBody = { ...body, admission: "queue" } satisfies StartRunInput;
    return waitForChild
      ? await waitForChild({ agentId, agentKey, runId: existingRun.id, ephemeral, body: reattachBody, deadlineMs, signal })
      : await waitForChildRun(childStub, reattachBody, deadlineMs, signal);
  }

  // 2. Guard against cancel, timeout, or budget exhaustion before queuing a new child run.
  if (signal?.aborted) {
    throw apiError("swarm_cancelled", "Swarm was cancelled before child run started");
  }
  if (deadlineMs - Date.now() <= 0) {
    throw apiError("swarm_timeout", "Child agent run exceeded timeoutSeconds");
  }
  const effectiveSpendLimit = resolveChildEffectiveSpendLimit(body.spendLimitUsd ?? undefined, budget);
  const startBody: StartRunInput = {
    ...body,
    wait: false,
    admission: "queue",
    ...(effectiveSpendLimit !== undefined ? { spendLimitUsd: effectiveSpendLimit } : {}),
  };

  const started = await childStub.startRun(startBody, { origin: "swarm" });
  onChildStarted?.({ agentId, agentKey, runId: started.id, ephemeral, branch });
  if (isTerminalRunStatus(started.status)) {
    return started;
  }
  return waitForChild
    ? await waitForChild({ agentId, agentKey, runId: started.id, ephemeral, body: startBody, deadlineMs, signal })
    : await waitForChildRun(childStub, startBody, deadlineMs, signal);
}

async function waitForChildRun(
  childStub: ReturnType<typeof getAgentStub>,
  body: StartRunInput,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<RunRecord> {
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    await childStub.abortRuns().catch(() => {});
    throw apiError("swarm_timeout", "Child agent run exceeded timeoutSeconds");
  }
  const onAbort = () => {
    void childStub.abortRuns().catch(() => {});
  };
  if (signal?.aborted) {
    await childStub.abortRuns().catch(() => {});
    throw apiError("swarm_cancelled", "Swarm was cancelled");
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await withTimeout(
      () => childStub.startRun(
        { ...body, wait: true, admission: body.admission ?? "queue" },
        { origin: "swarm", ...(body.admission !== "reject" ? { waitForQueued: true } : {}) },
      ),
      remainingMs,
      "swarm child run",
      { signal },
    );
  } catch (err) {
    if (err instanceof DeadlineError) {
      await childStub.abortRuns().catch(() => {});
      throw apiError("swarm_timeout", `Child agent run timed out after ${Math.round(remainingMs / 1000)} s`);
    }
    if (signal?.aborted) {
      await childStub.abortRuns().catch(() => {});
      throw apiError("swarm_cancelled", "Swarm was cancelled");
    }
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Executes a single child agent run on an existing agent or ephemeral worker.
 * Does NOT delete ephemeral agents itself — callers MUST persist the result first (e.g. `step_cache` or
 * `swarm_items`) and then call `cleanupEphemeralAgent` unless `keepAgent` is true.
 */
export async function executeSwarmChild(params: ExecuteSwarmChildParams): Promise<SwarmChildResult> {
  if (params.signal?.aborted) {
    throw apiError("swarm_cancelled", "Swarm was cancelled");
  }
  const normalized = normalizeSwarmTarget(params.target);
  const timeoutSeconds = normalizeItemTimeoutSeconds(params.options?.timeoutSeconds);
  const deadlineMs = Date.now() + timeoutSeconds * 1000;

  const worker = await resolveOrCreateWorkerAgent(params, normalized);
  await params.onWorkerProvisioned?.({
    agentId: worker.agentId,
    agentKey: worker.agentKey,
    ephemeral: worker.ephemeral,
    branch: worker.branch,
    repoId: worker.repoId,
    lineage: worker.lineage,
    forkCommit: worker.forkCommit,
    forkTree: worker.forkTree,
  });

  const parentScope = params.parentContext?.parentConfig.keyScope;
  const runBody: StartRunInput = {
    ...(parentScope ? { keyScope: parentScope } : {}),
    prompt: params.prompt,
    idempotencyKey: params.idempotencyKey,
    wait: false,
    ...(params.options?.outputSchema !== undefined ? { outputSchema: params.options.outputSchema } : {}),
    ...(params.options?.spendLimitUsd !== undefined ? { spendLimitUsd: params.options.spendLimitUsd } : {}),
    ...(params.options?.maxSteps !== undefined ? { maxSteps: params.options.maxSteps } : {}),
  };

  const run = await startSwarmChildRun({
    env: params.env,
    tenantId: params.tenantId,
    agentId: worker.agentId,
    agentKey: worker.agentKey,
    ephemeral: worker.ephemeral,
    branch: worker.branch,
    body: runBody,
    deadlineMs,
    budget: params.budget,
    signal: params.signal,
    onChildStarted: params.onChildStarted,
    waitForChild: params.waitForChild,
  });

  const usage = run.usage ?? emptyUsage();
  const costUsd = typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) ? usage.costUsd : 0;
  params.budget?.recordSpend(costUsd, run.id);

  return {
    agentId: worker.agentId,
    agentKey: worker.agentKey,
    runId: run.id,
    model: worker.model,
    status: run.status,
    text: run.text ?? "",
    output: run.output ?? null,
    usage,
    costUsd,
    branch: worker.branch,
    repoId: worker.repoId,
    lineage: worker.lineage,
    forkCommit: worker.forkCommit,
    forkTree: worker.forkTree,
    ...(run.commitPending ? { commitPending: true } : {}),
    ...(run.skippedFiles?.length ? { skippedFiles: run.skippedFiles } : {}),
    filesChanged: run.filesChanged ?? [],
    error: run.error ?? null,
    ephemeral: worker.ephemeral,
  };
}

/**
 * Deletes an ephemeral worker agent after its result has been durably persisted.
 *
 * Fast path (zero VMs, settlements flush cleanly): executes the exact 6-step `AgentDO` deletion sequence
 * inline so 100-worker pure-LLM swarms don't spin up 100 Cloudflare Workflow instances and leave zero
 * dangling agents in `GET /v2/agents`.
 * Fallback (VM stop needed or settlement pending, when `DURABLE_TASK_ENGINE` is configured): hands off to
 * `startAgentDeletion` so retries continue durably across deploys.
 */
export async function cleanupEphemeralAgent(
  env: Env,
  tenantId: string,
  agentId: string,
  agentKey: string,
): Promise<boolean> {
  const stub = getAgentStub(env, agentId);
  const tenantStub = getTenantStub(env, tenantId);
  const instanceId = `ephemeral-${agentId}`;

  try {
    // Collapsed 2-RPC fast path (saves 6 DO subrequests per ephemeral worker):
    // 1. AgentDO.deleteEphemeralNow (falls back to 6 legacy RPCs during 24h deferred DO rollout)
    let handedOff = false;
    try {
      const res = await stub.deleteEphemeralNow({ tenantId, agentId, instanceId, keepRepo: false });
      handedOff = res.handedOff;
    } catch (rpcErr) {
      if (!isMissingRpcMethod(rpcErr, "deleteEphemeralNow")) throw rpcErr;
      await stub.beginDeletion({ v: 1, tenantId, agentId, instanceId, requestedAt: Date.now(), keepRepo: false });
      await stub.deletionCloseSessions();
      await stub.deletionFlushSettlements();
      const { vmIds } = await stub.deletionListVms();
      if (vmIds.length > 0 && env.DURABLE_TASK_ENGINE) {
        handedOff = true;
      } else {
        for (const vmId of vmIds) await stub.deletionStopVm(vmId);
        await stub.deletionWipe();
        await stub.deletionFinish();
      }
    }
    if (handedOff) {
      await startAgentDeletion(env, { tenantId, agentId, agentKey, keepRepo: false });
      return true;
    }
    // 2. TenantDO.cleanupEphemeralAgent (falls back to 2 legacy RPCs during 24h deferred DO rollout)
    try {
      await tenantStub.cleanupEphemeralAgent(agentId);
    } catch (rpcErr) {
      if (!isMissingRpcMethod(rpcErr, "cleanupEphemeralAgent")) throw rpcErr;
      await tenantStub.deleteAgentIndex(agentId);
      await tenantStub.deleteAgentOwnedRepos(agentId);
    }
    return true;
  } catch (err) {
    // If durable deletion engine is available, ensure cleanup finishes durably in the background.
    if (env.DURABLE_TASK_ENGINE) {
      try {
        await startAgentDeletion(env, { tenantId, agentId, agentKey, keepRepo: false });
        return true;
      } catch (fallbackErr) {
        logEvent(
          "swarm_ephemeral_cleanup_failed",
          { tenantId, agentId, agentKey, error: fallbackErr },
          { level: "warn" },
        );
        return false;
      }
    }
    logEvent(
      "swarm_ephemeral_cleanup_failed",
      { tenantId, agentId, agentKey, error: err },
      { level: "warn" },
    );
    return false;
  }
}
