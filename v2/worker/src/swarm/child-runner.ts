/**
 * Shared child-agent execution engine for swarms, workflows (`wf.run`), and leader agent tools (`builtins: ["swarm"]`).
 *
 * Key invariants:
 * - Ephemeral workers get deterministic keys (`wfw_<hash>` or `swm_<swarmId>_i<idx>`) and deterministic run
 *   idempotency keys so retries / restarts reattach to an in-flight run instead of starting a second one.
 * - Workers sharing a repository get their own branch (`refs/heads/sw-<id>`) by default (or a forked repo when
 *   `fork`/`forkRepo` is true), preventing `409 ref_leased` collisions between parallel siblings. Pure-LLM
 *   workers with no repository provision zero VMs and zero lineages.
 * - Over-limit concurrency backpressure: `startSwarmChildRun` pre-acquires a tenant slot with jittered exponential
 *   backoff on `429 concurrency_limit_exceeded` / `rate_limited`, preventing failed run rows and 429 drops.
 *   Structured as a single isolated helper so switching to `swarm-queue`'s durable admission queue is a small change.
 * - Spend limits (AGENTS.md): budget is never reserved up front; real spend is checked as it arrives, new launches
 *   stop once `spentUsd >= totalBudgetUsd`, and in-flight children are aborted at `SWARM_RUNAWAY_SPEND_FACTOR` (2x).
 */
import { getAgentStub } from "../agent/shared.ts";
import { startAgentDeletion } from "../agent-deletion.ts";
import { releasePreacquiredSlot } from "../agent-run-start.ts";
import { CamelFsClient } from "../camelfs.ts";
import { mintAgentToken, randomId, sealSecret, sha256Hex, vaultKeys } from "../crypto.ts";
import { apiError } from "../lib/error-codes.ts";
import { DeadlineError, logEvent, sleep, withTimeout } from "../lib/reliable.ts";
import { combineWebTools } from "../lib/web-tool-policy.ts";
import { hasWorkspacePolicy } from "../lib/workspace-access.ts";
import { concreteModelId } from "../model-ids.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import {
  emptyUsage,
  extractApiError,
  type AgentConfig,
  type BuiltinSuite,
  type Env,
  type RunRecord,
  type StartRunHints,
  type StartRunInput,
} from "../types.ts";
import {
  isTerminalRunStatus,
  normalizeItemTimeoutSeconds,
  normalizeSwarmTarget,
  SWARM_BACKPRESSURE_BASE_MS,
  SWARM_BACKPRESSURE_MAX_MS,
  SWARM_RUNAWAY_SPEND_FACTOR,
  type NormalizedSwarmTarget,
  type SwarmBranchMode,
  type SwarmChildResult,
  type SwarmRunOptions,
  type SwarmTarget,
  type SwarmWorkerConfig,
} from "./types.ts";

/** Optional parent context when launched from an agent's workflow or leader tool. */
export interface SwarmParentContext {
  parentAgentId: string;
  parentKey: string;
  parentConfig: AgentConfig;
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
  parentContext?: SwarmParentContext;
  /** Optional cached concrete default model for the tenant (avoids N calls to `tenant.getMe()`). */
  cachedDefaultModel?: string;
  budget?: SwarmBudgetController;
  signal?: AbortSignal;
  /** Called as soon as the child agent/run is resolved or started, for durable checkpointing and cancel. */
  onChildStarted?: (info: {
    agentId: string;
    agentKey: string;
    runId: string;
    ephemeral: boolean;
    branch: string | null;
  }) => void;
}

const RECURSIVE_SUITES = new Set<string>(["delegate", "swarm"]);
const RECURSIVE_TOOL_NAMES = new Set(["delegate", "spawn_agent", "send_message", "wait_agent", "map_agents", "run_agents", "get_swarm_result"]);

function normalizeBranchRef(branch: string): string {
  const trimmed = branch.trim();
  if (trimmed.startsWith("refs/")) return trimmed;
  return `refs/heads/${trimmed.replace(/^\/+/, "")}`;
}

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

/**
 * Ensures an isolated branch ref exists on `lineage` pointing at `sourceBranch`'s current head commit.
 * If the lineage has no refs yet or camelFS is unavailable in a pure-LLM test fixture, returns `newBranch`
 * gracefully without failing the launch.
 */
async function createChildBranchOnLineage(
  env: Env,
  tenantId: string,
  lineage: string,
  sourceBranch: string,
  newBranch: string,
): Promise<void> {
  try {
    const cfs = new CamelFsClient(env, tenantId);
    const { refs } = await cfs.listRefs(lineage);
    const already = refs.find((r) => r.name === newBranch);
    if (already) return;
    const source = refs.find((r) => r.name === sourceBranch) ?? refs[0];
    if (!source?.commit) return;
    await cfs.updateRef(lineage, { ref: newBranch, commit: source.commit });
  } catch (err) {
    // Log and continue: if the lineage has not been materialized or camelFS is unconfigured,
    // pure-LLM workers should not fail; bash/file calls will surface any real camelFS error.
    logEvent(
      "swarm_branch_create_skipped",
      { tenantId, lineage, sourceBranch, newBranch, error: err },
      { level: "warn" },
    );
  }
}

async function resolveOrCreateWorkerAgent(
  params: ExecuteSwarmChildParams,
  normalized: NormalizedSwarmTarget,
): Promise<{ agentId: string; agentKey: string; ephemeral: boolean; repoId: string | null; branch: string }> {
  const { env, tenantId, options, parentContext } = params;
  const tenantStub = getTenantStub(env, tenantId);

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
      branch: entry.branch ?? "refs/heads/main",
    };
  }

  // Ephemeral worker from `{ definition }` or `{ config }`: deterministic key for idempotent reattachment.
  const workerKey =
    options?.key?.trim() ||
    params.ephemeralKey ||
    `swm_${(await sha256Hex(`${tenantId}:${params.idempotencyKey}`)).slice(0, 20)}`;

  const existing = await tenantStub.resolveAgent(workerKey);
  if (existing) {
    return {
      agentId: existing.id,
      agentKey: existing.key,
      ephemeral: true,
      repoId: existing.repoId ?? null,
      branch: existing.branch ?? "refs/heads/main",
    };
  }

  let defCfg: Partial<SwarmWorkerConfig> | null = null;
  let definitionSlug: string | null = null;
  if (normalized.kind === "definition") {
    const defEntry = await tenantStub.getDefinition(normalized.definition);
    if (!defEntry) {
      throw apiError("definition_not_found", `Agent definition '${normalized.definition}' not found`);
    }
    definitionSlug = defEntry.slug;
    defCfg = defEntry.config as Partial<SwarmWorkerConfig>;
  }

  const overrides: Partial<SwarmWorkerConfig> =
    normalized.kind === "definition" ? normalized.overrides : normalized.config;
  const parentCfg = parentContext?.parentConfig;

  const mergedModelRaw =
    options?.model ?? overrides.model ?? defCfg?.model ?? parentCfg?.model ?? "camelrun/default";
  const followsDefault = requestsDefaultModel(mergedModelRaw);
  const concreteModel = followsDefault
    ? concreteModelId(params.cachedDefaultModel ?? (await tenantStub.getMe()).defaultModel, env)
    : mergedModelRaw;

  const mergedInstructions =
    options?.instructions ?? overrides.instructions ?? defCfg?.instructions ?? "";
  const mergedKeyScope =
    overrides.keyScope !== undefined
      ? overrides.keyScope
      : defCfg?.keyScope !== undefined
        ? defCfg.keyScope
        : (parentCfg?.keyScope ?? null);

  // Builtins: ephemeral/inline workers receive ONLY what their definition or inline config explicitly
  // specifies, with minimal default `[]` (no inherited `delegate`, `swarm`, `workflows`, `bash`,
  // `files`, or `codemode` from the parent). Inheriting the leader's builtins/instructions caused an
  // 11.5-16x cost blowup in production load tests (workers ran unnecessary tools and loaded huge
  // tool catalogs). Recursive orchestration suites are also stripped from overrides/definitions.
  const rawBuiltins = overrides.builtins !== undefined ? overrides.builtins : defCfg?.builtins;
  const mergedBuiltins: BuiltinSuite[] = rawBuiltins
    ? rawBuiltins.filter((b) => !RECURSIVE_SUITES.has(b))
    : [];

  const rawBuiltinTools =
    overrides.builtinTools !== undefined
      ? overrides.builtinTools
      : defCfg?.builtinTools;
  const mergedBuiltinTools = rawBuiltinTools
    ? rawBuiltinTools.filter((t) => !RECURSIVE_TOOL_NAMES.has(t))
    : undefined;

  // Inherit parent security/sandbox restrictions (same invariant as `delegate`).
  const mergedNetwork = parentCfg?.network ?? overrides.network ?? defCfg?.network ?? null;
  const mergedWorkspace = hasWorkspacePolicy(parentCfg?.workspace)
    ? parentCfg!.workspace!
    : hasWorkspacePolicy(overrides.workspace ?? undefined)
      ? overrides.workspace!
      : hasWorkspacePolicy(defCfg?.workspace ?? undefined)
        ? defCfg!.workspace!
        : null;
  const mergedWebTools =
    combineWebTools(parentCfg?.webTools, overrides.webTools ?? defCfg?.webTools ?? undefined) ?? null;

  const agentId = randomId("agt", 8);
  const wantsFork = Boolean(options?.fork || options?.forkRepo);
  const requestedBranch: SwarmBranchMode | undefined = options?.branch ?? overrides.branch ?? defCfg?.branch;

  // Resolve workspace repository & branch isolation.
  // If a shared repo is configured (explicitly on target/definition, or inherited from parent when fork/branch:"new" requested),
  // default to creating a dedicated branch `refs/heads/sw-<short>` so parallel siblings never hit `409 ref_leased`.
  // Pure-LLM workers with no repo stay repoId:null (0 lineages, 0 VMs).
  let sourceRepoId: string | null =
    overrides.repoId !== undefined
      ? overrides.repoId
      : defCfg?.repoId !== undefined
        ? defCfg.repoId
        : (wantsFork || options?.branch === "new") && parentCfg?.repoId
          ? parentCfg.repoId
          : null;
  let sourceLineage: string | null = null;
  let sourceBranch = "refs/heads/main";

  if (sourceRepoId) {
    if (parentCfg && sourceRepoId === parentCfg.repoId && parentCfg.lineage) {
      sourceLineage = parentCfg.lineage;
      sourceBranch = parentCfg.branch || "refs/heads/main";
    } else {
      const repoRec = await tenantStub.getRepo(sourceRepoId);
      sourceLineage = repoRec.lineage;
      sourceBranch = repoRec.defaultRef || "refs/heads/main";
    }
  }

  let childRepoId: string | null = sourceRepoId;
  let childLineage: string | null = sourceLineage;
  let childBranch = sourceBranch;

  if (sourceRepoId && sourceLineage) {
    if (wantsFork) {
      const cfs = new CamelFsClient(env, tenantId);
      const forked = await cfs.forkLineage(sourceLineage, { sourceRef: sourceBranch });
      const repoRec = await tenantStub.createRepo({
        name: `${workerKey}-fork`,
        existingLineage: forked.lineage,
        defaultRef: forked.ref,
        commit: forked.commit,
        forAgent: { agentId, branch: forked.ref },
      });
      childRepoId = repoRec.repoId;
      childLineage = repoRec.lineage;
      childBranch = repoRec.defaultRef;
    } else if (requestedBranch !== "inherit") {
      const shortTag = (await sha256Hex(`${workerKey}:${agentId}`)).slice(0, 12);
      childBranch =
        requestedBranch && requestedBranch !== "new"
          ? normalizeBranchRef(requestedBranch)
          : `refs/heads/sw-${shortTag}`;
      if (childBranch !== sourceBranch) {
        await createChildBranchOnLineage(env, tenantId, sourceLineage, sourceBranch, childBranch);
      }
    }
  }

  const { token, tokenHash } = await mintAgentToken(tenantId, agentId);
  const sealedToken = await sealSecret(token, vaultKeys(env));

  await tenantStub.upsertAgentIndex({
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
    skills: overrides.skills ?? defCfg?.skills ?? [],
    tools: overrides.tools ?? defCfg?.tools ?? [],
    mcpServers: overrides.mcpServers ?? defCfg?.mcpServers ?? [],
    network: mergedNetwork,
    webTools: mergedWebTools,
    workspace: mergedWorkspace,
    ...((overrides.browser ?? defCfg?.browser ?? parentCfg?.browser)
      ? { browser: (overrides.browser ?? defCfg?.browser ?? parentCfg?.browser)! }
      : {}),
    ...((overrides.search ?? defCfg?.search ?? parentCfg?.search)
      ? { search: (overrides.search ?? defCfg?.search ?? parentCfg?.search)! }
      : {}),
    ...(overrides.sandbox !== undefined
      ? { sandbox: overrides.sandbox }
      : defCfg?.sandbox !== undefined
        ? { sandbox: defCfg.sandbox }
        : {}),
    ...(overrides.instanceType !== undefined
      ? { instanceType: overrides.instanceType }
      : defCfg?.instanceType !== undefined
        ? { instanceType: defCfg.instanceType }
        : parentCfg?.instanceType !== undefined
          ? { instanceType: parentCfg.instanceType }
          : {}),
    ...(overrides.vmIdleTimeoutS !== undefined
      ? { vmIdleTimeoutS: overrides.vmIdleTimeoutS }
      : defCfg?.vmIdleTimeoutS !== undefined
        ? { vmIdleTimeoutS: defCfg.vmIdleTimeoutS }
        : parentCfg?.vmIdleTimeoutS !== undefined
          ? { vmIdleTimeoutS: parentCfg.vmIdleTimeoutS }
          : {}),
    ...((overrides.history ?? defCfg?.history ?? parentCfg?.history)?.enabled === false
      ? { history: { enabled: false as const } }
      : {}),
    ...(childSpendLimit !== undefined ? { spendLimitUsd: childSpendLimit } : {}),
    repoId: childRepoId,
    lineage: childLineage,
    branch: childBranch,
  });

  return { agentId, agentKey: workerKey, ephemeral: true, repoId: childRepoId, branch: childBranch };
}

function isBackpressureError(err: unknown): boolean {
  const api = extractApiError(err);
  if (!api) return false;
  return api.status === 429 && (api.code === "concurrency_limit_exceeded" || api.code === "rate_limited");
}

/**
 * Starts (or reattaches to) a child run with fan-out-side backpressure on `429 concurrency_limit_exceeded`
 * and `429 rate_limited`.
 *
 * SWARM-QUEUE SWAP POINT:
 * Once `swarm-queue`'s durable per-tenant admission queue (`queue: true` on `startRun`) lands, this function
 * can drop the pre-acquire backoff loop and pass `queue: true` directly to `childStub.startRun`.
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
}): Promise<RunRecord> {
  const { env, tenantId, agentId, agentKey, ephemeral, branch, body, deadlineMs, budget, signal, onChildStarted } = params;
  const childStub = getAgentStub(env, agentId);
  const tenantStub = getTenantStub(env, tenantId);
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
    return await waitForChildRun(childStub, body, deadlineMs, signal);
  }

  // 2. Acquire a tenant busy-agent slot with jittered exponential backoff on 429 concurrency_limit_exceeded.
  let attempt = 0;
  let slot: Awaited<ReturnType<typeof tenantStub.acquireSlot>> | null = null;
  let runId = "";

  while (!slot) {
    if (signal?.aborted) {
      throw apiError("swarm_cancelled", "Swarm was cancelled while waiting for a concurrency slot");
    }
    if (budget?.isExhausted()) {
      throw apiError(
        "swarm_budget_exceeded",
        `Swarm spend budget reached ($${budget.getSpentUsd().toFixed(6)} spent of $${budget.limitUsd.toFixed(6)} limit)`,
      );
    }
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw apiError("swarm_timeout", "Child run timed out waiting for an available tenant concurrency slot");
    }

    runId = randomId("run", 8);
    try {
      slot = await tenantStub.acquireSlot(runId, agentId);
    } catch (err) {
      if (!isBackpressureError(err)) throw err;
      attempt++;
      const expMs = Math.min(
        SWARM_BACKPRESSURE_MAX_MS,
        SWARM_BACKPRESSURE_BASE_MS * Math.pow(2, Math.min(attempt - 1, 6)),
      );
      // ±25% jitter spreads retries when many waiting children wake at once.
      const jitter = 0.75 + Math.random() * 0.5;
      const delayMs = Math.min(Math.round(expMs * jitter), Math.max(10, remainingMs));
      try {
        await sleep(delayMs, signal);
      } catch {
        throw apiError("swarm_cancelled", "Swarm was cancelled while backing off on busy-agent limit");
      }
    }
  }

  // Re-evaluate effective spend limit right before starting, using real spend accrued while waiting.
  const effectiveSpendLimit = resolveChildEffectiveSpendLimit(body.spendLimitUsd, budget);
  const startBody: StartRunInput = {
    ...body,
    wait: false,
    ...(effectiveSpendLimit !== undefined ? { spendLimitUsd: effectiveSpendLimit } : {}),
  };
  const hints: StartRunHints = {
    runId,
    preacquiredSlot: true,
    defaultModel: slot.defaultModel,
    prefetchedBalanceUsd: slot.balanceUsd,
  };

  let started: RunRecord;
  try {
    started = await childStub.startRun(startBody, hints);
  } catch (err) {
    await releasePreacquiredSlot(tenantStub, runId, { tenantId, reason: "swarm_child_start_failed" });
    throw err;
  }

  onChildStarted?.({ agentId, agentKey, runId: started.id, ephemeral, branch });
  if (isTerminalRunStatus(started.status)) {
    return started;
  }
  return await waitForChildRun(childStub, startBody, deadlineMs, signal);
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
    onAbort();
    throw apiError("swarm_cancelled", "Swarm was cancelled");
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await withTimeout(
      () => childStub.startRun({ ...body, wait: true }),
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

  const runBody: StartRunInput = {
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
  });

  const usage = run.usage ?? emptyUsage();
  const costUsd = typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) ? usage.costUsd : 0;
  params.budget?.recordSpend(costUsd, run.id);

  return {
    agentId: worker.agentId,
    agentKey: worker.agentKey,
    runId: run.id,
    status: run.status,
    text: run.text ?? "",
    output: run.output ?? null,
    usage,
    costUsd,
    branch: worker.branch,
    repoId: worker.repoId,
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
    await stub.beginDeletion({
      v: 1,
      tenantId,
      agentId,
      instanceId,
      requestedAt: Date.now(),
      keepRepo: false,
    });
    await stub.deletionCloseSessions();
    await stub.deletionFlushSettlements();
    const { vmIds } = await stub.deletionListVms();
    if (vmIds.length > 0 && env.DURABLE_TASK_ENGINE) {
      // Hand off VM teardown to the durable deletion task when configured.
      await startAgentDeletion(env, { tenantId, agentId, agentKey, keepRepo: false });
      return true;
    }
    for (const vmId of vmIds) {
      await stub.deletionStopVm(vmId);
    }
    await stub.deletionWipe();
    await tenantStub.deleteAgentIndex(agentId);
    await tenantStub.deleteAgentOwnedRepos(agentId);
    await stub.deletionFinish();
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

/**
 * Runs `fn` over `items` with bounded concurrency (`1..SWARM_MAX_CONCURRENCY`), preserving output order.
 */
export async function runBoundedPool<TItem, TOut>(
  items: readonly TItem[],
  concurrency: number,
  fn: (item: TItem, index: number) => Promise<TOut>,
  signal?: AbortSignal,
): Promise<TOut[]> {
  const results = new Array<TOut>(items.length);
  if (items.length === 0) return results;
  const width = Math.max(1, Math.min(concurrency, items.length));
  let nextIdx = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      if (signal?.aborted) return;
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx]!, idx);
    }
  };

  await Promise.all(Array.from({ length: width }, () => worker()));
  return results;
}
