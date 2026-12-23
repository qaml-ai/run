/**
 * Workflow execution controller and `wf.run(...)` / `wf.phase(...)` bridge.
 *
 * Kept separate from `agent/workflows.ts` so `agent/workflows.ts` needs only minimal wiring,
 * minimizing merge conflicts with sibling branches (e.g. `#1744` `swarm-resume`).
 *
 * Implements the native camelRun workflow fan-out primitives that also back the Claude Managed
 * Agents `multiagent.workflows` compatibility adapter:
 * - Declared `name`, `description`, `phases` + dynamic `wf.phase(nameOrId, fn)` events
 * - Durable `workflow_events` persistence (never truncated by the 200-row `events` ring buffer)
 * - Live `workflow_runs` persistence (`costUsd`, `phases`, `state_json`) + bounded `step_cache`
 * - Automatic child retry on failure (default 1 retry on a fresh ephemeral child; catchable in JS)
 * - Strict `workflowRoster` allow-list (predefined definitions + inline agents; strips `key`/`model`/non-inline `instructions`)
 * - Real-spend budget enforcement: pause (`status: "idle"`) + resume when budget raised, uncatchable 2× runaway abort
 * - Background execution (`wait: false`) from inside an active run with completion wake turn
 * - Cancellation (`abortWorkflowController`, `stopAllWorkflows`) and listing (`listWorkflows`)
 */
import { builtinAllowed } from "../lib/agent-policy.ts";
import { runCodemodeDecision } from "../decisions.ts";
import type { Agent } from "../agent/context.ts";
import { broadcastEphemeralEvent } from "../agent/events.ts";
import { randomId, sha256Hex } from "../crypto.ts";
import { rosterChildKey } from "../lib/delegate-roster.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { normalizeTaskNotify } from "../lib/task-notify.ts";
import { inTransaction, queueWorkflowOutbox } from "../lib/workflow-notify.ts";
import { armDeliveryAlarmAndDrain } from "../agent/delivery.ts";
import { ApiError, type AgentConfig, type AuthContext, type RunRecord } from "../types.ts";
import {
  assertCollectBranch, collectChildFiles, deleteCollectedChildBranch, normalizeCollectOptions, sanitizeCollectChildSlug,
} from "../lib/child-collect.ts";
import { apiError } from "../lib/error-codes.ts";
import { assertWorkflowModelAvailable, createWorkflowModelLookup } from "../lib/workflow-models.ts";
import { concreteModelId, parsePiModelRef } from "../model-ids.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { assertMayRunDefinitionWorkers } from "./definition-access.ts";
import {
  WF_MAX_WALL_MS,
  WorkflowCallParkedSignal,
  type WorkflowExecutionSummary,
  type WorkflowHostCallbacks,
  type WorkflowPerModelUsage,
  type WorkflowPhase,
  type WorkflowPhaseSpec,
  type WorkflowRecord,
  type WorkflowStatus,
  type WorkflowStepMeta,
} from "../workflows.ts";
import {
  cleanupEphemeralAgent,
  createSwarmBudgetController,
  executeSwarmChild,
  projectParentConfig,
  type SwarmBudgetController,
} from "./child-runner.ts";
import {
  normalizeOptionalSpendLimit,
  normalizeSwarmPrompt,
  normalizeSwarmTarget,
  SWARM_RUNAWAY_SPEND_FACTOR,
  type SwarmBranchMode,
  type SwarmRunOptions,
  type SwarmTarget,
  type SwarmWorkerConfig,
} from "./types.ts";

/**
 * Maximum concurrent open (running or idle) workflows per AgentDO.
 *
 * Rationale: each open workflow holds an active RPC to `CODEMODE_SANDBOX` plus wall/script timers
 * in the parent AgentDO's 128 MiB isolate memory. 16 allows parallel multi-stage pipelines without
 * risking OOM (higher than CMA's 10 open runs per session).
 */
export const WF_MAX_OPEN_PER_AGENT = 16;

/**
 * Default and maximum child runs (`wf.run` invocations) started in one workflow invocation.
 *
 * Rationale: Cloudflare Workers Paid plan caps outbound subrequests at 10,000 per invocation
 * (see `docs/reference/limits.md`). With per-workflow `definitionCache` and 2-RPC collapsed
 * ephemeral cleanup (`deleteEphemeralNow` + `cleanupEphemeralAgent`), each ephemeral child uses
 * ~7-9 DO subrequests. Bounding a single workflow invocation to 1,000 children (~7,000-9,000
 * subrequests) keeps it inside the 10,000 paid subrequest cap; larger fan-outs (up to 2,000 items)
 * should use `/v2/swarms`, which chunks 250 items per `AlarmJobs` invocation.
 */
export const WF_DEFAULT_MAX_CHILDREN = 1_000;
export const WF_MAX_CHILDREN_HARD = 1_000;

/**
 * Default automatic retries per `wf.run` child failure (on a fresh ephemeral child).
 *
 * Rationale: transient model or tool errors in one worker out of 100 should not abort the fan-out;
 * 1 automatic retry matches CMA dynamic workflows while capping wasted spend.
 */
export const WF_DEFAULT_CHILD_RETRIES = 1;
export const WF_MAX_CHILD_RETRIES = 3;

/**
 * Hard wall-clock ceiling for a workflow (`timeoutSeconds <= 86_400`, 24 hours).
 *
 * Rationale: default remains `WF_MAX_WALL_MS` (6 h) to avoid pinning AgentDO memory indefinitely,
 * while callers running long pipelines can opt into up to 24 h (matching CMA's 24 h lifetime).
 */
export const WF_MAX_WALL_MS_CAP = 24 * 60 * 60 * 1000;

/**
 * Maximum number of roster-scoped workflow child agents retained for post-hoc thread inspection
 * (matches CMA's 25 child threads per session so `GET /v1/sessions/:id/threads` works without
 * leaking unbounded child DOs on large fan-outs).
 */
export const WF_ROSTER_KEEP_CHILDREN_CAP = 25;

/** Max durable `workflow_events` rows retained per agent (prevents unbounded SQLite growth). */
const WF_MAX_EVENTS_RETAINED = 2_000;
/** Max `step_cache` rows retained across completed workflow scopes per agent. */
const WF_MAX_STEP_CACHE_ROWS = 2_000;

export interface WorkflowStartOptions {
  input?: unknown;
  code: string;
  idempotencyKey?: string;
  wait?: boolean;
  name?: string;
  description?: string | null;
  phases?: WorkflowPhaseSpec[];
  budgetUsd?: number | null;
  spendLimitUsd?: number | null;
  timeoutSeconds?: number;
  maxChildren?: number;
  pauseOnBudget?: boolean;
  notifyOnComplete?: boolean;
  /** `{ webhook }`: a signed `task.*` event when the workflow ends or pauses at its budget (lib/workflow-notify.ts). */
  notify?: { webhook: string } | null;
  /** Set by `runWorkflow`: the hash of `code` and any `input`, so a reused `idempotencyKey` with other code is refused. */
  codeHash?: string;
  /** Set by `runWorkflow`: the SHA-256 of the workflow JS prelude, checked on wake (`workflow_runtime_incompatible`). */
  preludeHash?: string;
  /** Optional caller-supplied actor identity (tenant credential only) enforced on interactive waits. */
  actor?: string;
  /**
   * Set by the REST routes (never taken from a request body): who started the workflow. `wf.run({ definition })`
   * workers wield the definition's stored credentials, so a definition that attaches any needs what
   * `/v2/swarms` needs (swarm/definition-access.ts): a key with a credential scope.
   */
  runnerAuth?: WorkflowRunnerAuth;
}

/** The parts of the caller's AuthContext the definition-credential check & wake auth check read. */
export type WorkflowRunnerAuth = Pick<AuthContext, "kind" | "tenantId" | "scopes"> & {
  memberGrant?: true;
  keyId?: string;
  accountId?: string;
  agentId?: string;
  agentTokenHash?: string;
  oauthGrantId?: string;
};

export function workflowRunnerAuth(auth: AuthContext): WorkflowRunnerAuth {
  return {
    kind: auth.kind,
    tenantId: auth.tenantId,
    scopes: [...(auth.scopes ?? [])],
    ...(auth.memberGrant ? { memberGrant: true as const } : {}),
    ...(auth.kind !== "oauth" && auth.keyId ? { keyId: auth.keyId } : {}),
    ...(auth.accountId ? { accountId: auth.accountId } : {}),
    ...(auth.agentId ? { agentId: auth.agentId } : {}),
    ...(auth.kind === "agent" && auth.agentTokenHash ? { agentTokenHash: auth.agentTokenHash } : {}),
    ...(auth.kind === "oauth" && auth.keyId ? { oauthGrantId: auth.keyId } : {}),
  };
}

export interface WorkflowPersistedState {
  input?: unknown;
  /** Scope at creation. An explicit null selects tenant-wide keys even if the host has a scope. */
  decisionKeyScope?: string | null;
  budgetUsd?: number | null;
  totalCostUsd?: number;
  perModel?: Record<string, WorkflowPerModelUsage>;
  childrenStarted?: number;
  keptChildrenCount?: number;
  pauseOnBudget?: boolean;
  notifyOnComplete?: boolean;
  notifyWebhook?: string | null;
  runnerAuth?: WorkflowRunnerAuth | null;
  actor?: string | null;
  allowInteractivePark?: boolean;
  maxChildren?: number;
  maxWallMs?: number;
  insideActiveRun?: boolean;
  name?: string | null;
  description?: string | null;
  phases?: WorkflowPhase[];
  completedPhaseScopes?: string[];
}

export function parseWorkflowPersistedState(raw: string | null | undefined): WorkflowPersistedState | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as WorkflowPersistedState)
      : null;
  } catch {
    return null;
  }
}

export interface WorkflowRunStepRequest {
  scope: string;
  stepKey: string;
  idempotencyKey?: string;
  target: unknown;
  prompt: unknown;
  opts?: Record<string, unknown>;
  meta?: WorkflowStepMeta;
}

interface ActiveWorkflowEntry {
  workflowId: string;
  abortController: AbortController;
  getBudgetUsd: () => number | undefined;
  setBudgetUsd: (next: number | undefined) => void;
  getTotalCostUsd: () => number;
  isIdle: () => boolean;
  wakeIfResumable: () => boolean;
}

const activeControllers = new WeakMap<Agent, Map<string, ActiveWorkflowEntry>>();

function getControllerMap(t: Agent): Map<string, ActiveWorkflowEntry> {
  let map = activeControllers.get(t);
  if (!map) {
    map = new Map();
    activeControllers.set(t, map);
  }
  return map;
}

function normalizeWorkflowName(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new ApiError(400, "invalid_request", "`name` must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 128) {
    throw new ApiError(400, "invalid_request", "`name` must be at most 128 characters");
  }
  return trimmed;
}

function normalizeWorkflowDescription(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string") {
    throw new ApiError(400, "invalid_request", "`description` must be a string or null");
  }
  const trimmed = raw.trim();
  if (trimmed.length > 512) {
    throw new ApiError(400, "invalid_request", "`description` must be at most 512 characters");
  }
  return trimmed || null;
}

function normalizeWorkflowPhases(raw: unknown): WorkflowPhase[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", "`phases` must be an array");
  }
  if (raw.length > 64) {
    throw new ApiError(400, "invalid_request", "`phases` may contain at most 64 phases");
  }
  const seenIds = new Set<string>();
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ApiError(400, "invalid_request", `phases[${idx}] must be an object with a \`name\``);
    }
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    if (!name || name.length > 128) {
      throw new ApiError(400, "invalid_request", `phases[${idx}].name must be a non-empty string (<= 128 chars)`);
    }
    const rawId = typeof obj.id === "string" ? obj.id.trim() : "";
    const id = rawId || randomId("wrph", 8);
    if (seenIds.has(id)) {
      throw new ApiError(400, "invalid_request", `Duplicate phase id '${id}'`);
    }
    seenIds.add(id);
    const desc =
      obj.description === undefined || obj.description === null
        ? null
        : typeof obj.description === "string"
          ? obj.description.trim().slice(0, 512) || null
          : null;
    return { id, name, description: desc };
  });
}

function normalizeTimeoutMs(raw: unknown): number {
  if (raw === undefined || raw === null) return WF_MAX_WALL_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new ApiError(400, "invalid_request", "`timeoutSeconds` must be a positive number");
  }
  return Math.min(Math.round(n * 1000), WF_MAX_WALL_MS_CAP);
}

function normalizeMaxChildren(raw: unknown): number {
  if (raw === undefined || raw === null) return WF_DEFAULT_MAX_CHILDREN;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > WF_MAX_CHILDREN_HARD) {
    throw new ApiError(400, "invalid_request", `\`maxChildren\` must be an integer between 1 and ${WF_MAX_CHILDREN_HARD}`);
  }
  return n;
}

function parseWorkflowRunOptions(raw: Record<string, unknown> | undefined): SwarmRunOptions & {
  retries?: number;
  throwOnFailure?: boolean;
  name?: string;
} {
  if (!raw || typeof raw !== "object") return {};
  const spendLimitUsd = normalizeOptionalSpendLimit(raw.spendLimitUsd, "spendLimitUsd");
  let retries: number | undefined;
  if (raw.retries !== undefined && raw.retries !== null) {
    const n = Number(raw.retries);
    if (!Number.isInteger(n) || n < 0 || n > WF_MAX_CHILD_RETRIES) {
      throw new ApiError(400, "invalid_request", `wf.run retries must be an integer between 0 and ${WF_MAX_CHILD_RETRIES}`);
    }
    retries = n;
  }
  return {
    ...(raw.outputSchema && typeof raw.outputSchema === "object" && !Array.isArray(raw.outputSchema)
      ? { outputSchema: raw.outputSchema as Record<string, unknown> }
      : {}),
    ...(spendLimitUsd !== undefined ? { spendLimitUsd } : {}),
    ...(raw.timeoutSeconds !== undefined ? { timeoutSeconds: Number(raw.timeoutSeconds) } : {}),
    ...(typeof raw.branch === "string" && raw.branch.trim() ? { branch: raw.branch.trim() as SwarmBranchMode } : {}),
    ...normalizeCollectOptions(raw.collect, raw.collectTo),
    ...(raw.fork === true ? { fork: true } : {}),
    ...(raw.forkRepo === true ? { forkRepo: true } : {}),
    ...(typeof raw.keepAgent === "boolean" ? { keepAgent: raw.keepAgent } : {}),
    ...(typeof raw.keep === "boolean" ? { keep: raw.keep } : {}),
    ...(typeof raw.key === "string" && raw.key.trim() ? { key: raw.key.trim() } : {}),
    ...(typeof raw.maxSteps === "number" && Number.isFinite(raw.maxSteps) ? { maxSteps: raw.maxSteps } : {}),
    ...(typeof raw.model === "string" && raw.model.trim() ? { model: raw.model.trim() } : {}),
    ...(typeof raw.instructions === "string" ? { instructions: raw.instructions } : {}),
    ...(retries !== undefined ? { retries } : {}),
    ...(typeof raw.throwOnFailure === "boolean" ? { throwOnFailure: raw.throwOnFailure } : {}),
    ...(typeof raw.name === "string" && raw.name.trim() ? { name: raw.name.trim() } : {}),
  };
}

function resolveWorkflowTarget(
  cfg: AgentConfig,
  rawTarget: unknown,
  opts: SwarmRunOptions & { name?: string },
): { target: SwarmTarget; definitionSlug?: string; instructions?: string; sanitizedOpts: SwarmRunOptions & { retries?: number; throwOnFailure?: boolean; name?: string } } {
  const roster = cfg.workflowRoster;
  if (!roster) {
    // The slug as executeSwarmChild will read it (normalizeSwarmTarget trims it), so the definition-credential check
    // and the worker see the same definition: `{ definition: " x " }` is definition `x` for both.
    const norm = normalizeSwarmTarget(rawTarget);
    return {
      target: norm.kind === "definition" ? ({ ...(rawTarget as object), definition: norm.definition } as SwarmTarget) : (rawTarget as SwarmTarget),
      ...(norm.kind === "definition" ? { definitionSlug: norm.definition } : {}),
      ...(opts.instructions !== undefined ? { instructions: opts.instructions } : {}),
      sanitizedOpts: opts,
    };
  }

  // Roster enforced (e.g. CMA `multiagent.workflows` or native `workflowRoster`):
  // Refuse `key` and `model` overrides, refuse `instructions` on predefined non-inline definitions,
  // and strip any extra target config overrides so a rostered workflow cannot escape its roster.
  if (opts.key) {
    throw new ApiError(403, "workflow_target_forbidden", "'key' is not allowed when workflowRoster is configured");
  }
  if (opts.model) {
    throw new ApiError(403, "workflow_target_forbidden", "'model' override is not allowed when workflowRoster is configured");
  }

  let requestedDef: string | undefined;
  let inlineInstructions: string | undefined = opts.instructions;
  if (typeof rawTarget === "string" && rawTarget.trim()) {
    requestedDef = rawTarget.trim();
  } else if (rawTarget && typeof rawTarget === "object" && !Array.isArray(rawTarget)) {
    const obj = rawTarget as Record<string, unknown>;
    if (obj.model !== undefined) {
      throw new ApiError(403, "workflow_target_forbidden", "'model' override is not allowed when workflowRoster is configured");
    }
    if (typeof obj.definition === "string" && obj.definition.trim()) {
      requestedDef = obj.definition.trim();
    }
    if (typeof obj.instructions === "string") {
      inlineInstructions = obj.instructions;
    } else if (typeof obj.system === "string") {
      inlineInstructions = obj.system;
    }
  }

  const sanitizedOpts = { ...opts };
  delete sanitizedOpts.key;
  delete sanitizedOpts.model;
  delete sanitizedOpts.instructions;

  if (requestedDef) {
    if (!roster.definitions.includes(requestedDef) && roster.inline !== requestedDef) {
      throw new ApiError(
        403,
        "workflow_target_forbidden",
        `Workflow agent '${requestedDef}' is not in this agent's workflowRoster`,
      );
    }
    const isInlineDef = Boolean(roster.inline && requestedDef === roster.inline);
    if (isInlineDef) {
      if (!inlineInstructions?.trim()) {
        throw new ApiError(
          400,
          "invalid_request",
          `Inline workflow definition '${requestedDef}' requires \`instructions\``,
        );
      }
      return {
        target: { definition: requestedDef },
        definitionSlug: requestedDef,
        instructions: inlineInstructions,
        sanitizedOpts,
      };
    }
    if (inlineInstructions !== undefined && inlineInstructions.trim()) {
      throw new ApiError(
        403,
        "workflow_target_forbidden",
        `Predefined workflow agent '${requestedDef}' runs with its own system prompt; 'instructions' override is not allowed`,
      );
    }
    return {
      target: { definition: requestedDef },
      definitionSlug: requestedDef,
      sanitizedOpts,
    };
  }

  if (roster.inline && inlineInstructions?.trim()) {
    return {
      target: { definition: roster.inline },
      definitionSlug: roster.inline,
      instructions: inlineInstructions,
      sanitizedOpts,
    };
  }

  throw new ApiError(
    403,
    "workflow_target_forbidden",
    roster.inline
      ? "Workflow target must be a definition in workflowRoster or an inline config with `instructions`"
      : "Workflow target must be a definition in workflowRoster (inline agents are disabled)",
  );
}

function isNonRetryableChildError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  return (
    err.code === "collect_cross_lineage_unsupported" ||
    err.code === "collect_no_host_repo" ||
    err.code === "collect_path_conflict" ||
    err.code === "workspace_read_only" ||
    err.code === "workflow_target_forbidden" ||
    err.code === "workflow_child_limit_exceeded" ||
    err.code === "workflow_budget_exceeded" ||
    err.code === "workflow_stopped" ||
    err.code === "workflow_timeout" ||
    err.code === "workflow_reentrant_agent" ||
    err.code === "agent_exists" ||
    err.code === "insufficient_credits" ||
    err.code === "invalid_request" ||
    err.code === "unknown_model" ||
    err.code === "model_unavailable" ||
    err.code === "model_retired" ||
    err.code === "mock_model_disabled" ||
    err.code === "model_provider_required"
  );
}

function isNonRetryableRunErrorCode(code: string | undefined): boolean {
  if (!code) return false;
  return (
    code === "insufficient_credits" ||
    code === "spend_limit_exceeded" ||
    code === "run_spend_limit_exceeded" ||
    code === "monthly_spend_limit_exceeded" ||
    code === "cancelled" ||
    code === "superseded"
  );
}

/**
 * Reads the remaining session budget (USD) when a workflow is started from inside a budgeted session
 * run (such as a Claude Managed Agents session with `budget.max_list_cost`).
 */
function readRemainingSessionBudgetUsd(t: Agent, activeRunId: string | null): number | undefined {
  if (!activeRunId) return undefined;
  const runRow = t.ctx.storage.sql
    .exec<{ session_budget_usd: number | null }>(
      `SELECT session_budget_usd FROM runs WHERE id = ?1 LIMIT 1`,
      activeRunId,
    )
    .toArray()[0];
  const sessionBudget = runRow?.session_budget_usd;
  if (typeof sessionBudget !== "number" || !Number.isFinite(sessionBudget) || sessionBudget < 0) {
    return undefined;
  }
  const spentRow = t.ctx.storage.sql
    .exec<{ total: number | null }>(
      `SELECT SUM(COALESCE(CAST(json_extract(usage_json, '$.costUsd') AS REAL), 0)) AS total FROM runs`,
    )
    .toArray()[0];
  const spent = typeof spentRow?.total === "number" && Number.isFinite(spentRow.total) ? spentRow.total : 0;
  return Math.max(0, Number((sessionBudget - spent).toFixed(8)));
}

function persistWorkflowEvent(
  t: Agent,
  workflowId: string | null,
  type: string,
  data: Record<string, unknown>,
  createdAt: number,
): void {
  if (t.destroying) return;
  t.ctx.storage.sql.exec(
    `INSERT INTO workflow_events (workflow_id, type, data_json, created_at) VALUES (?1, ?2, ?3, ?4)`,
    workflowId,
    type,
    JSON.stringify(data),
    createdAt,
  );
  // Keep `workflow_events` bounded per agent so long-lived agents don't grow unbounded.
  t.ctx.storage.sql.exec(
    `DELETE FROM workflow_events WHERE seq <= (SELECT COALESCE(MAX(seq), 0) - ?1 FROM workflow_events)`,
    WF_MAX_EVENTS_RETAINED,
  );
}

function pruneCompletedStepCache(t: Agent): void {
  if (t.destroying) return;
  try {
    t.ctx.storage.sql.exec(
      `DELETE FROM step_cache
        WHERE rowid IN (
          SELECT sc.rowid FROM step_cache sc
           WHERE sc.scope NOT IN (SELECT scope FROM workflow_runs WHERE status IN ('running', 'idle', 'parked'))
           ORDER BY sc.created_at DESC
           LIMIT -1 OFFSET ?1
        )`,
      WF_MAX_STEP_CACHE_ROWS,
    );
  } catch {
    // Best-effort pruning.
  }
}

export class WorkflowIdlePausedError extends Error {
  constructor() {
    super("Workflow paused at budget");
    this.name = "WorkflowIdlePausedError";
  }
}

export interface WorkflowExecutionController {
  readonly input?: unknown;
  readonly name: string | undefined;
  readonly description: string | null | undefined;
  readonly phases: WorkflowPhase[];
  readonly maxWallMs: number;
  readonly actor: string | null;
  readonly allowInteractivePark: boolean;
  readonly runnerAuth: WorkflowRunnerAuth | null;
  readonly signal: AbortSignal;
  readonly callbacks: Pick<
    WorkflowHostCallbacks,
    "runDecisionStep" | "persistDecisionTx" | "runOtherAgentStep" | "afterRunStepCached" | "beginPhase" | "endPhase" | "restoreOpenPhase" | "restoreClosedPhase"
  >;
  emitStarted(): void;
  getTotalCostUsd(): number;
  getPerModel(): Record<string, WorkflowPerModelUsage>;
  enrichSummary(summary: WorkflowExecutionSummary): WorkflowExecutionSummary;
  flushPendingCleanups(): Promise<void>;
  persistStateJsonTx(): void;
  emitDurableEvent(type: string, data: Record<string, unknown>): void;
  detachController(): void;
  /**
   * Executes `wf.agent(prompt, opts)`: runs on the host agent when `opts.model` is omitted or matches the host's
   * model, or on an ephemeral worker configured from the host agent with `opts.model` when overriding per step.
   */
  runAgentStep(
    prompt: string,
    opts: Record<string, unknown> | undefined,
    meta: WorkflowStepMeta | undefined,
    runOnHost: (gate: { spendLimitUsd?: number }) => Promise<RunRecord>,
  ): Promise<{ id: string; status: string; text: string; output: unknown; model: string }>;
  onSettled(record: WorkflowRecord): void;
  onFailed(err: unknown, record: WorkflowRecord): void;
}

export function createWorkflowExecutionController(
  t: Agent,
  cfg: AgentConfig,
  workflowId: string,
  scope: string,
  body: WorkflowStartOptions,
  insideActiveRun: boolean,
  writeRecord: (record: WorkflowRecord) => void,
  getBaseRecord: () => WorkflowRecord,
  restore?: {
    isResume?: boolean;
    restoredState?: WorkflowPersistedState | null;
    resumeCount?: number;
    onIdleTeardown?: (persistTx: () => boolean, emitIdle: () => void) => Promise<void>;
    waitForChild?: (
      child: Parameters<NonNullable<Parameters<typeof executeSwarmChild>[0]["waitForChild"]>>[0],
      meta: WorkflowStepMeta | undefined,
    ) => Promise<RunRecord>;
  },
): WorkflowExecutionController {
  const controllers = getControllerMap(t);
  const restored = restore?.restoredState ?? null;
  const input = restored ? restored.input : body.input;
  const parentRunId = insideActiveRun ? t.activeRunId : null;

  if (!restore?.isResume) {
    const dbOpenCount = Number(
      t.ctx.storage.sql
        .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM workflow_runs WHERE status IN ('running', 'idle') AND id != ?1`, workflowId)
        .one()?.cnt ?? 0,
    );
    if (Math.max(controllers.size, dbOpenCount) >= WF_MAX_OPEN_PER_AGENT) {
      const message = `Agent already has ${WF_MAX_OPEN_PER_AGENT} open workflow runs`;
      const now = Date.now();
      const payload = { workflowId: null, code: "workflow_limit_exceeded", message };
      persistWorkflowEvent(t, null, "workflow_error", payload, now);
      t.recordAndBroadcastEvent(parentRunId, "workflow_error", payload);
      throw new ApiError(429, "workflow_limit_exceeded", message);
    }
  }

  const name =
    body.name !== undefined
      ? normalizeWorkflowName(body.name)
      : typeof restored?.name === "string"
        ? normalizeWorkflowName(restored.name)
        : undefined;
  const description =
    body.description !== undefined
      ? normalizeWorkflowDescription(body.description)
      : restored?.description !== undefined
        ? normalizeWorkflowDescription(restored.description)
        : undefined;
  const phases =
    body.phases !== undefined
      ? normalizeWorkflowPhases(body.phases)
      : Array.isArray(restored?.phases)
        ? normalizeWorkflowPhases(restored.phases)
        : [];
  const maxWallMs =
    body.timeoutSeconds !== undefined
      ? normalizeTimeoutMs(body.timeoutSeconds)
      : typeof restored?.maxWallMs === "number" && Number.isFinite(restored.maxWallMs) && restored.maxWallMs > 0
        ? Math.min(WF_MAX_WALL_MS_CAP, Math.round(restored.maxWallMs))
        : WF_MAX_WALL_MS;
  const maxChildren =
    body.maxChildren !== undefined
      ? normalizeMaxChildren(body.maxChildren)
      : typeof restored?.maxChildren === "number" && Number.isInteger(restored.maxChildren) && restored.maxChildren >= 1
        ? Math.min(WF_MAX_CHILDREN_HARD, restored.maxChildren)
        : WF_DEFAULT_MAX_CHILDREN;
  const explicitRawBudget =
    body.budgetUsd !== undefined
      ? body.budgetUsd
      : body.spendLimitUsd !== undefined
        ? body.spendLimitUsd
        : restored && "budgetUsd" in restored
          ? restored.budgetUsd
          : undefined;
  const inheritedSessionBudget =
    explicitRawBudget === undefined ? readRemainingSessionBudgetUsd(t, parentRunId) : undefined;
  let budgetUsd =
    explicitRawBudget !== undefined
      ? normalizeOptionalSpendLimit(explicitRawBudget, "budgetUsd")
      : inheritedSessionBudget;
  // Session-budgeted CMA runs pause (idle) on budget even when started synchronously via run_workflow.
  const pauseOnBudget =
    body.pauseOnBudget ??
    restored?.pauseOnBudget ??
    (body.wait === false || inheritedSessionBudget !== undefined);
  const notifyOnComplete =
    body.notifyOnComplete ??
    restored?.notifyOnComplete ??
    (insideActiveRun && body.wait === false);
  // SSRF-checked again here (the route checked it too) and again at send time (webhooks.ts).
  const notifyWebhook =
    body.notify !== undefined
      ? normalizeTaskNotify(t.env, body.notify)?.webhook ?? null
      : typeof restored?.notifyWebhook === "string"
        ? restored.notifyWebhook
        : null;

  const runnerAuth: WorkflowRunnerAuth | null = body.runnerAuth ?? restored?.runnerAuth ?? null;
  const parent = parentRunId && !restore?.isResume
    ? t.ctx.storage.sql.exec<{ actor: string | null; billing_key_scope: string | null }>(
        `SELECT actor, billing_key_scope FROM runs WHERE id = ?1 LIMIT 1`, parentRunId,
      ).toArray()[0]
    : undefined;
  const decisionKeyScope = restored?.decisionKeyScope !== undefined
    ? restored.decisionKeyScope
    : parent ? parent.billing_key_scope : cfg.keyScope ?? null;
  const actor: string | null =
    typeof body.actor === "string" && body.actor.trim()
      ? body.actor.trim()
      : typeof restored?.actor === "string" && restored.actor.trim()
        ? restored.actor.trim()
        : parent?.actor ?? null;
  const allowInteractivePark = restored?.allowInteractivePark ?? (body.wait === false);
  const checkedDefinitions = new Set<string>();

  const abortController = new AbortController();
  let totalCostUsd =
    typeof restored?.totalCostUsd === "number" && Number.isFinite(restored.totalCostUsd) && restored.totalCostUsd >= 0
      ? restored.totalCostUsd
      : 0;
  let childrenStarted =
    typeof restored?.childrenStarted === "number" && Number.isInteger(restored.childrenStarted) && restored.childrenStarted >= 0
      ? restored.childrenStarted
      : 0;
  let keptChildrenCount =
    typeof restored?.keptChildrenCount === "number" && Number.isInteger(restored.keptChildrenCount) && restored.keptChildrenCount >= 0
      ? restored.keptChildrenCount
      : 0;
  let idle = false;
  let runawayExceeded = false;
  let idleWaiters: Array<() => void> = [];
  const openPhases: Array<{ phaseId: string; name: string; startedEventId: string; phaseScope?: string }> = [];
  const completedPhaseScopes = new Set<string>(
    Array.isArray(restored?.completedPhaseScopes)
      ? restored.completedPhaseScopes.filter((s): s is string => typeof s === "string")
      : [],
  );
  const definitionCache = new Map<string, { slug: string; config: Partial<SwarmWorkerConfig> } | null>();
  const currentProjectedParent = () => {
    const live = t.readConfigOrNull?.() ?? cfg;
    return projectParentConfig({ ...live, keyScope: decisionKeyScope ?? live.keyScope });
  };
  const perModel: Record<string, WorkflowPerModelUsage> = {};
  if (restored?.perModel && typeof restored.perModel === "object" && !Array.isArray(restored.perModel)) {
    for (const [m, u] of Object.entries(restored.perModel)) {
      if (m && u && typeof u === "object" && Number.isFinite(u.steps) && Number.isFinite(u.costUsd)) {
        perModel[m] = { steps: Math.max(0, Math.trunc(u.steps)), costUsd: Math.max(0, Number(u.costUsd.toFixed(8))) };
      }
    }
  }
  const snapshotPerModel = (): Record<string, WorkflowPerModelUsage> => {
    const out: Record<string, WorkflowPerModelUsage> = {};
    for (const [m, u] of Object.entries(perModel)) out[m] = { steps: u.steps, costUsd: u.costUsd };
    return out;
  };
  const recordModelSpend = (model: string, costUsd: number) => {
    const prev = perModel[model] ?? { steps: 0, costUsd: 0 };
    const add = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
    perModel[model] = {
      steps: prev.steps + 1,
      costUsd: Number((prev.costUsd + add).toFixed(8)),
    };
  };

  const serializePersistedState = (): string =>
    JSON.stringify({
      budgetUsd: budgetUsd ?? null,
      totalCostUsd,
      perModel: snapshotPerModel(),
      childrenStarted,
      keptChildrenCount,
      pauseOnBudget,
      notifyOnComplete,
      notifyWebhook,
      input,
      runnerAuth,
      actor,
      decisionKeyScope,
      allowInteractivePark,
      maxChildren,
      maxWallMs,
      insideActiveRun,
      name: name ?? null,
      description: description ?? null,
      phases,
      completedPhaseScopes: [...completedPhaseScopes],
    } satisfies WorkflowPersistedState);

  const persistStateJsonTx = () => {
    if (t.destroying) return;
    t.ctx.storage.sql.exec(
      `UPDATE workflow_runs SET state_json = ?1 WHERE id = ?2`,
      serializePersistedState(),
      workflowId,
    );
  };

  const persistDurableState = (statusOverride?: WorkflowStatus, strict = false) => {
    if (t.destroying) return;
    const base = getBaseRecord();
    const status = statusOverride ?? (idle ? "idle" : "running");
    const modelSummary = snapshotPerModel();
    const updated: WorkflowRecord = {
      ...base,
      status,
      ...(name !== undefined ? { name } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(phases.length > 0 ? { phases: [...phases] } : {}),
      costUsd: totalCostUsd,
      perModel: modelSummary,
    };
    writeRecord(updated);
    if (strict) return persistStateJsonTx();
    try {
      persistStateJsonTx();
    } catch {
      // Best-effort state_json update.
    }
  };

  const emitDurable = (type: string, data: Record<string, unknown>) => {
    if (t.destroying) return;
    const payload = { workflowId, ...data };
    const ev = t.recordAndBroadcastEvent(parentRunId, type, payload);
    persistWorkflowEvent(t, workflowId, type, payload, ev.createdAt);
  };

  const emitEphemeral = (type: string, data: Record<string, unknown>) => {
    if (t.destroying) return;
    broadcastEphemeralEvent(t, parentRunId, type, { workflowId, ...data });
  };

  const wakeWaiters = () => {
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const triggerRunawayAbort = (spent: number, limit: number) => {
    if (runawayExceeded) return;
    runawayExceeded = true;
    const msg = `workflow_budget_exceeded: runaway spend stopped ($${spent.toFixed(6)} >= ${SWARM_RUNAWAY_SPEND_FACTOR}x budget $${limit.toFixed(6)})`;
    abortController.abort(new ApiError(402, "workflow_budget_exceeded", msg));
  };

  // Mutable budget controller adapter passed into `executeSwarmChild` so children get a 2x cap,
  // new launches stop when budget is hit, and 2x runaway immediately aborts all parallel siblings.
  let innerBudget: SwarmBudgetController | undefined =
    budgetUsd !== undefined && budgetUsd > 0
      ? createSwarmBudgetController(budgetUsd, {
          initialSpentUsd: totalCostUsd,
          onRunaway: (spent) => triggerRunawayAbort(spent, budgetUsd!),
        })
      : undefined;

  const rebuildBudgetController = () => {
    innerBudget =
      budgetUsd !== undefined && budgetUsd > 0
        ? createSwarmBudgetController(budgetUsd, {
            initialSpentUsd: totalCostUsd,
            onRunaway: (spent) => triggerRunawayAbort(spent, budgetUsd!),
          })
        : undefined;
  };

  const entry: ActiveWorkflowEntry = {
    workflowId,
    abortController,
    getBudgetUsd: () => budgetUsd,
    setBudgetUsd: (next) => {
      budgetUsd = next;
      rebuildBudgetController();
      persistDurableState();
    },
    getTotalCostUsd: () => totalCostUsd,
    isIdle: () => idle,
    wakeIfResumable: () => {
      if (!idle) return false;
      if (budgetUsd !== undefined && totalCostUsd >= budgetUsd) return false;
      idle = false;
      if (!t.destroying) {
        persistDurableState("running");
        emitDurable("workflow_status_running", { costUsd: totalCostUsd });
      }
      wakeWaiters();
      return true;
    },
  };
  controllers.set(workflowId, entry);

  abortController.signal.addEventListener(
    "abort",
    () => {
      idle = false;
      wakeWaiters();
    },
    { once: true },
  );

  const modelLookup = createWorkflowModelLookup(t.env, cfg.tenantId);

  const pendingCleanups = new Map<string, {
    agentId: string;
    agentKey: string;
    collectedBranch?: Parameters<typeof deleteCollectedChildBranch>[0];
  }>();

  const throwRunaway = (): never => {
    throw new ApiError(
      402,
      "workflow_budget_exceeded",
      `Workflow runaway spend stopped ($${totalCostUsd.toFixed(6)}${budgetUsd ? ` >= ${SWARM_RUNAWAY_SPEND_FACTOR}x budget $${budgetUsd.toFixed(6)}` : ""})`,
    );
  };
  const assertActive = () => {
    if (runawayExceeded) throwRunaway();
    if (abortController.signal.aborted) {
      throw new ApiError(409, "workflow_stopped", "Workflow was stopped");
    }
  };
  const dropEphemeral = async (key: string, agentId: string, agentKey: string) => {
    const branch = pendingCleanups.get(key)?.collectedBranch;
    pendingCleanups.delete(key);
    await cleanupEphemeralAgent(t.env, cfg.tenantId, agentId, agentKey);
    if (branch) await deleteCollectedChildBranch(branch);
  };
  const bumpChildCount = () => {
    if (++childrenStarted > maxChildren) {
      throw new ApiError(429, "workflow_child_limit_exceeded", `Workflow exceeded maximum child runs (${maxChildren})`);
    }
  };
  const launchChild = (
    params: Omit<Parameters<typeof executeSwarmChild>[0], "env" | "tenantId" | "definitionCache" | "budget" | "parentContext" | "signal">,
  ) =>
    executeSwarmChild({
      env: t.env,
      tenantId: cfg.tenantId,
      definitionCache,
      budget: innerBudget,
      parentContext: {
        parentAgentId: cfg.id,
        parentKey: cfg.key,
        parentConfig: currentProjectedParent(),
        forbidSelfTarget: insideActiveRun,
      },
      signal: abortController.signal,
      ...params,
    });

  const waitWhilePausedForBudget = async (): Promise<void> => {
    while (budgetUsd !== undefined && totalCostUsd >= budgetUsd) {
      assertActive();
      if (!pauseOnBudget) {
        throw new ApiError(
          402,
          "workflow_budget_exceeded",
          `Workflow budget reached ($${totalCostUsd.toFixed(6)} >= $${budgetUsd.toFixed(6)})`,
        );
      }
      if (!idle) {
        if (restore?.onIdleTeardown) {
          await restore.onIdleTeardown(
            () => {
              idle = true;
              if (t.destroying) return false;
              persistDurableState("idle");
              return queueWorkflowOutbox(
                t,
                { ...getBaseRecord(), status: "idle", costUsd: totalCostUsd },
                { notify: true, wake: true },
              );
            },
            () => {
              if (!t.destroying) {
                emitDurable("workflow_status_idle", {
                  reason: "budget_reached",
                  costUsd: totalCostUsd,
                  budgetUsd,
                });
              }
            },
          );
          throw new WorkflowIdlePausedError();
        }
        idle = true;
        if (!t.destroying) {
          const queued = inTransaction(t, () => {
            persistDurableState("idle");
            return queueWorkflowOutbox(t, { ...getBaseRecord(), status: "idle", costUsd: totalCostUsd }, { notify: true, wake: true });
          });
          if (queued) await armDeliveryAlarmAndDrain(t);
          emitDurable("workflow_status_idle", {
            reason: "budget_reached",
            costUsd: totalCostUsd,
            budgetUsd,
          });
        }
      }
      await new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
      });
      assertActive();
    }
  };

  const recordWorkflowChildRow = (params: {
    handleId: string;
    childAgentId: string;
    childAgentKey: string;
    status: string;
    result: unknown;
  }) => {
    if (t.destroying) return;
    t.ctx.storage.sql.exec(
      `INSERT INTO children (id, child_agent_id, child_agent_key, parent_run_id, workflow_run_id, status, result_json)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(id) DO UPDATE SET
         child_agent_id = excluded.child_agent_id,
         child_agent_key = excluded.child_agent_key,
         workflow_run_id = excluded.workflow_run_id,
         status = excluded.status,
         result_json = excluded.result_json`,
      params.handleId,
      params.childAgentId,
      params.childAgentKey,
      parentRunId,
      workflowId,
      params.status,
      params.result === undefined ? null : JSON.stringify(params.result),
    );
  };

  const closeOpenPhases = () => {
    while (openPhases.length > 0) {
      const open = openPhases.pop()!;
      emitDurable("workflow_phase_ended", {
        phaseId: open.phaseId,
        name: open.name,
        startedEventId: open.startedEventId,
      });
    }
  };

  const flushPendingCleanups = async (): Promise<void> => {
    if (pendingCleanups.size === 0) return;
    await Promise.allSettled(
      [...pendingCleanups].map(([key, c]) => dropEphemeral(key, c.agentId, c.agentKey)),
    );
  };

  const detachController = () => {
    if (controllers.get(workflowId) === entry) {
      controllers.delete(workflowId);
    }
    idle = false;
    wakeWaiters();
  };

  const finalize = (record: WorkflowRecord, failedErr?: unknown) => {
    detachController();
    closeOpenPhases();
    // Flush any remaining pending cleanups best-effort in background if caller didn't await flushPendingCleanups().
    if (pendingCleanups.size > 0) {
      t.ctx.waitUntil(flushPendingCleanups());
    }
    if (record.status === "failed" && record.error) {
      emitDurable("workflow_error", {
        code: record.error.code,
        message: record.error.message,
      });
    } else if (failedErr && !record.error && record.status !== "stopped") {
      emitDurable("workflow_error", {
        code: failedErr instanceof ApiError ? failedErr.code : "workflow_failed",
        message: failedErr instanceof Error ? failedErr.message : String(failedErr),
      });
    }
    const resultType =
      record.status === "completed" ? "completed" : record.status === "stopped" ? "stopped" : "error";
    emitDurable("workflow_status_ended", {
      status: record.status,
      resultType,
      costUsd: record.costUsd ?? totalCostUsd,
      perModel: record.perModel ?? snapshotPerModel(),
      error: record.error ?? null,
    });
    pruneCompletedStepCache(t);
    // The wake turn (notifyOnComplete) is an outbox row written with the terminal status (agent/workflows.ts).
  };

  const sameStepModel = (a: string, b: string): boolean => {
    if (a.toLowerCase() === b.toLowerCase()) return true;
    try {
      const ra = parsePiModelRef(a, t.env);
      const rb = parsePiModelRef(b, t.env);
      return ra.provider === rb.provider && ra.modelId.toLowerCase() === rb.modelId.toLowerCase();
    } catch {
      return false;
    }
  };

  return {
    name,
    description,
    phases,
    maxWallMs,
    actor,
    allowInteractivePark,
    input,
    runnerAuth,
    signal: abortController.signal,
    emitStarted() {
      persistDurableState("running");
      emitDurable("workflow_created", {
        scope,
        name: name ?? `workflow_${workflowId.replace(/^wf_/, "")}`,
        description: description ?? null,
        phases: [...phases],
      });
      emitDurable("workflow_status_running", { costUsd: 0 });
    },
    getTotalCostUsd() {
      return totalCostUsd;
    },
    getPerModel() {
      return snapshotPerModel();
    },
    enrichSummary(summary: WorkflowExecutionSummary): WorkflowExecutionSummary {
      return {
        ...summary,
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(phases.length > 0 ? { phases: [...phases] } : {}),
        costUsd: totalCostUsd,
        perModel: snapshotPerModel(),
      };
    },
    flushPendingCleanups,
    persistStateJsonTx,
    emitDurableEvent: emitDurable,
    detachController,
    async runAgentStep(prompt, opts, meta, runOnHost) {
      assertActive();
      let requestedModel: string | undefined;
      if (opts?.model !== undefined && opts.model !== null) {
        if (typeof opts.model !== "string" || !opts.model.trim()) {
          throw apiError("invalid_request", "wf.agent `model` must be a non-empty string");
        }
        if (cfg.workflowRoster) {
          throw apiError("workflow_target_forbidden", "'model' override is not allowed when workflowRoster is configured");
        }
        requestedModel = opts.model.trim();
      }
      const cachedDefaultModel = await modelLookup.getDefaultModel();
      const hostConcreteModel = requestsDefaultModel(cfg.model)
        ? concreteModelId(cachedDefaultModel, t.env)
        : concreteModelId(cfg.model, t.env);
      const effectiveModel = requestedModel
        ? await assertWorkflowModelAvailable(requestedModel, modelLookup, cfg.keyScope ?? null)
        : hostConcreteModel;

      await waitWhilePausedForBudget();

      const emitAgentEnded = (info: {
        model: string;
        costUsd: number;
        id?: string;
        agentId?: string;
        agentKey: string;
        status: string;
        error?: { code?: string; message?: string } | null;
        ephemeral: boolean;
      }) =>
        emitDurable("workflow_agent_ended", {
          stepKey: meta?.stepKey ?? null,
          model: info.model,
          ...(info.agentId ? { agentId: info.agentId } : {}),
          agentKey: info.agentKey,
          ...(info.id ? { runId: info.id } : {}),
          status: info.status,
          costUsd: info.costUsd,
          error: info.error ?? null,
          ephemeral: info.ephemeral,
        });

      const settleAgentStep = (info: Parameters<typeof emitAgentEnded>[0]) => {
        if (info.costUsd > 0) {
          totalCostUsd = Number((totalCostUsd + info.costUsd).toFixed(8));
          if (!info.ephemeral) innerBudget?.recordSpend(info.costUsd);
        }
        recordModelSpend(info.model, info.costUsd);
        persistDurableState();
        emitAgentEnded(info);
      };

      const baseKey = meta?.idempotencyKey || (await sha256Hex(`${scope}:${meta?.stepKey ?? prompt}`));
      const ephemeralKey = `wfw_${baseKey.slice(0, 20)}`;
      const useEphemeral = Boolean(requestedModel && !sameStepModel(effectiveModel, hostConcreteModel));
      if (!meta?.resumeTool) {
        emitDurable("workflow_agent_started", {
          stepKey: meta?.stepKey ?? null,
          model: effectiveModel,
          agentKey: useEphemeral ? ephemeralKey : cfg.key,
          ephemeral: useEphemeral,
        });
      }

      if (!useEphemeral) {
        const left =
          budgetUsd !== undefined && budgetUsd > 0
            ? Number((budgetUsd * SWARM_RUNAWAY_SPEND_FACTOR - totalCostUsd).toFixed(8))
            : undefined;
        const run = await runOnHost(left && left > 0 ? { spendLimitUsd: left } : {});
        settleAgentStep({
          model: effectiveModel,
          costUsd: run.usage?.costUsd ?? 0,
          id: run.id,
          agentKey: cfg.key,
          status: run.status,
          error: run.error ?? null,
          ephemeral: false,
        });
        if (budgetUsd !== undefined && budgetUsd > 0 && totalCostUsd >= budgetUsd * SWARM_RUNAWAY_SPEND_FACTOR) {
          triggerRunawayAbort(totalCostUsd, budgetUsd);
          throwRunaway();
        }
        return { id: run.id, status: run.status, text: run.text, output: run.output, model: effectiveModel };
      }

      if (!meta?.resumeTool) bumpChildCount();
      const idempotencyKey = `wfstep:${baseKey.slice(0, 32)}`;
      const cleanupKey = meta?.stepKey ?? idempotencyKey;
      const outputSchema =
        opts?.outputSchema && typeof opts.outputSchema === "object" && !Array.isArray(opts.outputSchema)
          ? (opts.outputSchema as Record<string, unknown>)
          : null;

      const hostSpendCap = Number.isFinite(cfg.spendLimitUsd) && cfg.spendLimitUsd >= 0 ? cfg.spendLimitUsd : undefined;
      const workflowSpendCap =
        budgetUsd !== undefined && budgetUsd > 0
          ? Number(Math.max(0, budgetUsd * SWARM_RUNAWAY_SPEND_FACTOR - totalCostUsd).toFixed(8))
          : undefined;
      const stepSpendLimit =
        hostSpendCap !== undefined && workflowSpendCap !== undefined
          ? Math.min(hostSpendCap, workflowSpendCap)
          : hostSpendCap ?? (workflowSpendCap !== undefined && workflowSpendCap > 0 ? workflowSpendCap : undefined);

      const workerConfig: SwarmWorkerConfig = {
        model: effectiveModel,
        instructions: cfg.instructions,
        keyScope: cfg.keyScope ?? null,
        spendLimitUsd: cfg.spendLimitUsd,
        builtins: cfg.builtins.filter((b) => b !== "delegate" && b !== "swarm" && b !== "workflows"),
        ...(cfg.repoId !== null ? { repoId: cfg.repoId } : {}),
        // A sandbox replaces the whole policy. Copying the stored environment alone would clear
        // the host's size instead of inheriting it when this step switches models.
        ...(cfg.sandbox ? { sandbox: { ...cfg.sandbox, instanceType: cfg.instanceType } } : {}),
      };
      for (const k of [
        "language", "builtinTools", "approvalRequired", "skills", "tools", "mcpServers",
        "thinkingLevel", "browser", "search", "network", "webTools", "webProviders", "workspace", "history",
      ] as const) {
        if (cfg[k] !== undefined) (workerConfig as Record<string, unknown>)[k] = cfg[k];
      }

      let provisionedEphemeral: { agentId: string; agentKey: string } | null = null;
      try {
        const res = await launchChild({
          target: { config: workerConfig },
          prompt,
          idempotencyKey,
          ephemeralKey,
          options: {
            ...(outputSchema ? { outputSchema } : {}),
            ...(stepSpendLimit !== undefined ? { spendLimitUsd: stepSpendLimit } : {}),
            keepAgent: false,
          },
          cachedDefaultModel,
          ...(restore?.waitForChild
            ? { waitForChild: (child: Parameters<NonNullable<typeof restore.waitForChild>>[0]) => restore.waitForChild!(child, meta) }
            : {}),
          onWorkerProvisioned: (info) => {
            if (info.ephemeral) {
              provisionedEphemeral = { agentId: info.agentId, agentKey: info.agentKey };
              pendingCleanups.set(cleanupKey, provisionedEphemeral);
            }
          },
        });
        const actualModel = res.model || effectiveModel;
        settleAgentStep({
          model: actualModel,
          costUsd: res.costUsd ?? 0,
          id: res.runId,
          agentId: res.agentId,
          agentKey: res.agentKey,
          status: res.status,
          error: res.error ?? null,
          ephemeral: true,
        });
        const runaway = Boolean(budgetUsd && totalCostUsd >= budgetUsd * SWARM_RUNAWAY_SPEND_FACTOR);
        if (runaway) triggerRunawayAbort(totalCostUsd, budgetUsd!);
        if ((runaway || res.status !== "completed") && res.ephemeral) {
          await dropEphemeral(cleanupKey, res.agentId, res.agentKey);
        }
        if (runaway) throwRunaway();
        return {
          id: res.runId,
          status: res.status,
          text: res.text,
          output: res.output,
          model: actualModel,
        };
      } catch (err) {
        if (err instanceof WorkflowCallParkedSignal) {
          throw err;
        }
        if (provisionedEphemeral) {
          const ep = provisionedEphemeral as { agentId: string; agentKey: string };
          await dropEphemeral(cleanupKey, ep.agentId, ep.agentKey);
        }
        emitAgentEnded({
          model: effectiveModel,
          agentKey: provisionedEphemeral ? (provisionedEphemeral as { agentKey: string }).agentKey : ephemeralKey,
          status: "failed",
          costUsd: 0,
          error: {
            code: err instanceof ApiError ? err.code : "workflow_failed",
            message: err instanceof Error ? err.message : String(err),
          },
          ephemeral: true,
        });
        throw err;
      }
    },
    onSettled(record: WorkflowRecord) {
      finalize(record);
    },
    onFailed(err: unknown, record: WorkflowRecord) {
      finalize(record, err);
    },
    callbacks: {
      // MONEY: a cached decision skips execution on replay, so its spend must commit with its delivery.
      persistDecisionTx: () => persistDurableState(undefined, true),
      async runDecisionStep(request, signal) {
        assertActive();
        if (cfg.workflowRoster) throw apiError("workflow_target_forbidden", "Decisions are unavailable under a workflow roster");
        await waitWhilePausedForBudget();
        // The agent's allowlist can change while the workflow is running or waiting for budget.
        if (!builtinAllowed(t.requireConfig(), "camelrun.decide")) {
          throw apiError("workflow_target_forbidden", "camelrun.decide is disabled by builtinTools");
        }
        const result = await runCodemodeDecision(t.env, cfg.tenantId, request, decisionKeyScope, actor,
          AbortSignal.any([signal, abortController.signal]), (model, cost) => {
            totalCostUsd = Number((totalCostUsd + cost).toFixed(8));
            innerBudget?.recordSpend(cost);
            recordModelSpend(model, cost);
            if (budgetUsd && totalCostUsd >= budgetUsd * SWARM_RUNAWAY_SPEND_FACTOR) triggerRunawayAbort(totalCostUsd, budgetUsd);
          });
        assertActive();
        return result;
      },
      beginPhase(nameOrId: string, phaseScope?: string) {
        const trimmed = nameOrId.trim() || "phase";
        let phase = phases.find((p) => p.id === trimmed || p.name === trimmed);
        if (!phase) {
          phase = { id: randomId("wrph", 8), name: trimmed, description: null };
          phases.push(phase);
          persistDurableState();
        }
        // On a #1744 resume replay, phases that already completed before the restart do not re-emit duplicate events.
        if (phaseScope && completedPhaseScopes.has(phaseScope)) {
          return { phaseId: phase.id, startedEventId: "", name: phase.name };
        }
        const startedEventId = randomId("wfph", 8);
        openPhases.push({ phaseId: phase.id, name: phase.name, startedEventId, phaseScope });
        emitDurable("workflow_phase_started", {
          phaseId: phase.id,
          name: phase.name,
          startedEventId,
        });
        return { phaseId: phase.id, startedEventId, name: phase.name };
      },

      endPhase(phaseId: string, startedEventId: string) {
        if (!startedEventId) return;
        const idx = openPhases.findIndex((p) => p.startedEventId === startedEventId || p.phaseId === phaseId);
        if (idx === -1) return;
        const [closed] = openPhases.splice(idx, 1);
        emitDurable("workflow_phase_ended", {
          phaseId: closed!.phaseId,
          name: closed!.name,
          startedEventId: closed!.startedEventId,
        });
        if (closed!.phaseScope) {
          completedPhaseScopes.add(closed!.phaseScope);
          persistDurableState();
        }
      },

      restoreOpenPhase(info) {
        if (!openPhases.some((p) => p.startedEventId === info.startedEventId)) {
          openPhases.push(info);
        }
      },

      restoreClosedPhase(phaseId: string, startedEventId: string) {
        if (!startedEventId) return;
        const idx = openPhases.findIndex((p) => p.startedEventId === startedEventId || p.phaseId === phaseId);
        if (idx !== -1) openPhases.splice(idx, 1);
      },

      async runOtherAgentStep(req: WorkflowRunStepRequest): Promise<unknown> {
        assertActive();
        const prompt = normalizeSwarmPrompt(req.prompt);
        const rawOpts = parseWorkflowRunOptions(req.opts);
        const resolved = resolveWorkflowTarget(cfg, req.target, rawOpts);
        const opts = resolved.sanitizedOpts;
        const retries = opts.retries ?? WF_DEFAULT_CHILD_RETRIES;
        const throwOnFailure = opts.throwOnFailure !== false;
        const explicitKeep = opts.keepAgent ?? opts.keep;
        const keepForRoster =
          explicitKeep === undefined && Boolean(cfg.workflowRoster) && keptChildrenCount < WF_ROSTER_KEEP_CHILDREN_CAP;
        const keepAgent = Boolean(explicitKeep ?? keepForRoster);

        const loadDef = async (slug: string) => {
          let cached = definitionCache.get(slug);
          if (cached === undefined) {
            const entry = await getTenantStub(t.env, cfg.tenantId).getDefinition(slug);
            cached = entry ? { slug: entry.slug, config: entry.config as Partial<SwarmWorkerConfig> } : null;
            definitionCache.set(slug, cached);
          }
          return cached;
        };

        if (runnerAuth && resolved.definitionSlug && !checkedDefinitions.has(resolved.definitionSlug)) {
          const def = await loadDef(resolved.definitionSlug);
          if (def) assertMayRunDefinitionWorkers(runnerAuth as AuthContext, resolved.definitionSlug, def.config as { credentials?: unknown });
          checkedDefinitions.add(resolved.definitionSlug);
        }

        const normTarget = normalizeSwarmTarget(resolved.target);
        const targetConfig = normTarget.kind === "config" ? normTarget.config
          : normTarget.kind === "definition" ? normTarget.overrides : undefined;
        const definition = normTarget.kind === "definition" ? (await loadDef(normTarget.definition))?.config : undefined;
        const branch = opts.branch ?? targetConfig?.branch ?? definition?.branch;
        assertCollectBranch(branch?.trim(), Boolean(opts.fork || opts.forkRepo), opts.collect);
        if (opts.collect?.length) {
          const liveHost = t.readConfigOrNull?.() ?? cfg;
          if (!liveHost.repoId) throw apiError("collect_no_host_repo", "Cannot collect files: workflow host agent has no repository");
          const repoId = targetConfig?.repoId !== undefined ? targetConfig.repoId : definition?.repoId;
          if (repoId !== undefined && repoId !== liveHost.repoId) {
            throw apiError("collect_cross_lineage_unsupported", "Cannot collect files from a target outside the workflow host repository");
          }
        }
        const cachedDefaultModel = await modelLookup.getDefaultModel();
        const concreteModelFor = (rawModel: string | undefined | null): string =>
          requestsDefaultModel(rawModel)
            ? concreteModelId(cachedDefaultModel, t.env)
            : concreteModelId(rawModel ?? undefined, t.env);
        let stepModel: string;
        if (normTarget.kind === "config") {
          const explicitModel = opts.model ?? normTarget.config.model;
          const stepScope = normTarget.config.keyScope !== undefined ? normTarget.config.keyScope : (cfg.keyScope ?? null);
          stepModel =
            explicitModel !== undefined
              ? await assertWorkflowModelAvailable(explicitModel, modelLookup, stepScope)
              : concreteModelFor(cfg.model);
        } else if (normTarget.kind === "definition") {
          const cachedDef = await loadDef(normTarget.definition);
          const explicitModel = opts.model ?? normTarget.overrides.model;
          const stepScope =
            normTarget.overrides.keyScope !== undefined
              ? normTarget.overrides.keyScope
              : cachedDef?.config.keyScope !== undefined
                ? cachedDef.config.keyScope
                : (cfg.keyScope ?? null);
          if (!cachedDef) {
            if (explicitModel !== undefined) await assertWorkflowModelAvailable(explicitModel, modelLookup, stepScope);
            throw apiError("definition_not_found", `Agent definition '${normTarget.definition}' not found`);
          }
          stepModel =
            explicitModel !== undefined
              ? await assertWorkflowModelAvailable(explicitModel, modelLookup, stepScope)
              : concreteModelFor(cachedDef.config.model ?? cfg.model);
        } else {
          const entry = await getTenantStub(t.env, cfg.tenantId).resolveAgent(normTarget.agentIdOrKey);
          if (!entry) {
            if (opts.model !== undefined) await assertWorkflowModelAvailable(opts.model, modelLookup, cfg.keyScope ?? null);
            throw apiError("agent_not_found", `Target agent '${normTarget.agentIdOrKey}' not found`);
          }
          const entryModel = concreteModelFor(entry.model);
          if (opts.model !== undefined) {
            const agentScope = entry.keyScope !== undefined ? entry.keyScope : (cfg.keyScope ?? null);
            const validatedOptModel = await assertWorkflowModelAvailable(opts.model, modelLookup, agentScope);
            if (!sameStepModel(validatedOptModel, entryModel)) {
              throw apiError(
                "invalid_request",
                `Cannot override model to '${validatedOptModel}' on existing agent '${entry.key}' ('${entryModel}'); use { config: { model } } or { definition, model }`,
              );
            }
          }
          stepModel = entryModel;
        }

        await waitWhilePausedForBudget();

        const baseKey = req.idempotencyKey || (await sha256Hex(`${req.scope}:${req.stepKey}`));

        let lastResult: Awaited<ReturnType<typeof executeSwarmChild>> | null = null;
        let lastError: unknown = null;

        for (let attempt = 0; attempt <= retries; attempt++) {
          assertActive();
          if (attempt > 0 || !req.meta?.resumeTool) bumpChildCount();

          const attemptSuffix = attempt === 0 ? "" : `_r${attempt}`;
          const idempotencyKey = `wfstep:${baseKey.slice(0, 32)}${attemptSuffix}`;
          const handleHash = (await sha256Hex(`${baseKey}:${attempt}`)).slice(0, 16);
          const childHandleId = `sub_${handleHash}`;
          const ephemeralKey = resolved.definitionSlug && cfg.workflowRoster
            ? rosterChildKey(resolved.definitionSlug, childHandleId)
            : `wfw_${baseKey.slice(0, 20)}${attemptSuffix}`;

          const emitChild = keepAgent ? emitDurable : emitEphemeral;
          if (attempt > 0 || !req.meta?.resumeTool) {
            emitChild("workflow_child_started", {
              childHandleId,
              childAgentKey: ephemeralKey,
              definition: resolved.definitionSlug ?? null,
              agentName: opts.name ?? resolved.definitionSlug ?? null,
              model: stepModel,
              stepKey: req.stepKey,
              attempt,
              retained: keepAgent,
            });
          }

          let provisionedEphemeral: { agentId: string; agentKey: string } | null = null;
          try {
            const res = await launchChild({
              target: resolved.target,
              prompt,
              idempotencyKey,
              ephemeralKey,
              options: {
                ...opts,
                ...(resolved.instructions !== undefined ? { instructions: resolved.instructions } : {}),
                keepAgent,
              },
              cachedDefaultModel,
              ...(restore?.waitForChild
                ? { waitForChild: (child: Parameters<NonNullable<typeof restore.waitForChild>>[0]) => restore.waitForChild!(child, req.meta) }
                : {}),
              onWorkerProvisioned: (info) => {
                if (info.ephemeral && !keepAgent) {
                  provisionedEphemeral = { agentId: info.agentId, agentKey: info.agentKey };
                  pendingCleanups.set(req.stepKey, provisionedEphemeral);
                }
              },
            });

            const actualModel = res.model || stepModel;
            totalCostUsd = Number((totalCostUsd + (res.costUsd ?? 0)).toFixed(8));
            recordModelSpend(actualModel, res.costUsd ?? 0);
            lastResult = res;
            persistDurableState();

            let collectedBranch: Parameters<typeof deleteCollectedChildBranch>[0] | undefined;
            if (res.status === "completed" && opts.collect?.length) {
              const host = t.readConfigOrNull?.() ?? cfg;
              const childBranch = res.branch || host.branch;
              ({ collected: res.collected } = await collectChildFiles({
                env: t.env, tenantId: cfg.tenantId,
                host: { agentId: host.id, repoId: host.repoId, lineage: host.lineage, branch: host.branch, workspace: host.workspace },
                child: { agentId: res.agentId, repoId: res.repoId, lineage: res.lineage ?? null, branch: childBranch, commitPending: res.commitPending },
                patterns: opts.collect, collectTo: opts.collectTo,
                defaultSubdir: sanitizeCollectChildSlug(opts.key || res.agentKey, res.agentKey),
                signal: abortController.signal,
              }));
              collectedBranch = {
                env: t.env, tenantId: cfg.tenantId, lineage: res.lineage ?? host.lineage,
                childBranch, hostBranch: host.branch, childAgentId: res.agentId,
              };
            }
            if (opts.collect !== undefined && res.collected === undefined) res.collected = [];
            const collection = res.collected !== undefined ? { collected: res.collected } : {};
            if (keepAgent) {
              if (attempt === 0) keptChildrenCount++;
              recordWorkflowChildRow({
                handleId: childHandleId,
                childAgentId: res.agentId,
                childAgentKey: res.agentKey,
                status: res.status === "completed" ? "completed" : "failed",
                result: res.status === "completed" ? { text: res.text, output: res.output, branch: res.branch, ...collection } : res.error,
              });
            }

            emitChild("workflow_child_ended", {
              childHandleId,
              childAgentId: res.agentId,
              childAgentKey: res.agentKey,
              runId: res.runId,
              model: actualModel,
              status: res.status,
              costUsd: res.costUsd,
              branch: res.branch ?? null,
              ...collection,
              error: res.error ?? null,
              attempt,
              retained: keepAgent,
            });

            // Hard runaway safety stop (2x budget per AGENTS.md spend-limit rule): abort siblings,
            // clean up ephemeral worker before throwing, and make runaway uncatchable.
            if (budgetUsd !== undefined && budgetUsd > 0 && totalCostUsd >= budgetUsd * SWARM_RUNAWAY_SPEND_FACTOR) {
              triggerRunawayAbort(totalCostUsd, budgetUsd);
              if (res.ephemeral && !keepAgent) await dropEphemeral(req.stepKey, res.agentId, res.agentKey);
              throwRunaway();
            }

            const runOut = {
              id: res.runId,
              runId: res.runId,
              agentId: res.agentId,
              agentKey: res.agentKey,
              model: actualModel,
              status: res.status,
              text: res.text,
              output: res.output,
              usage: res.usage,
              costUsd: res.costUsd,
              branch: res.branch,
              repoId: res.repoId,
              ...collection,
              filesChanged: res.filesChanged,
              error: res.error,
            };

            if (res.status === "completed") {
              if (res.ephemeral && !keepAgent) {
                pendingCleanups.set(req.stepKey, { agentId: res.agentId, agentKey: res.agentKey, collectedBranch });
              }
              return runOut;
            }

            // Failed child run: clean up failed ephemeral immediately and retry if attempts remain.
            if (res.ephemeral && !keepAgent) await dropEphemeral(req.stepKey, res.agentId, res.agentKey);
            if (!abortController.signal.aborted && res.status !== "cancelled" && attempt < retries && !isNonRetryableRunErrorCode(res.error?.code)) {
              continue;
            }

            if (!throwOnFailure) return runOut;
            throw new Error(
              `Child run failed (${res.error?.code ?? res.status}): ${res.error?.message ?? "unknown error"}`,
            );
          } catch (err) {
            if (err instanceof WorkflowCallParkedSignal) {
              throw err;
            }
            if (provisionedEphemeral) {
              const ep = provisionedEphemeral as { agentId: string; agentKey: string };
              await dropEphemeral(req.stepKey, ep.agentId, ep.agentKey);
            }
            lastError = err;
            if (runawayExceeded || abortController.signal.aborted || isNonRetryableChildError(err) || attempt >= retries) {
              throw err;
            }
          }
        }

        if (lastResult && !throwOnFailure) return lastResult;
        throw lastError ?? new Error("Workflow child run failed");
      },

      async afterRunStepCached(stepKey: string): Promise<void> {
        const cleanup = pendingCleanups.get(stepKey);
        if (cleanup) await dropEphemeral(stepKey, cleanup.agentId, cleanup.agentKey);
      },
    },
  };
}

/** Abort the live in-memory controller for `workflowId` without mutating SQLite rows. */
export function abortWorkflowController(
  t: Agent,
  workflowId: string,
  reason = "Workflow stopped by caller",
): boolean {
  const entry = getControllerMap(t).get(workflowId);
  if (!entry) return false;
  entry.abortController.abort(new Error(reason));
  return true;
}

/** Stop every active/idle workflow on this agent (e.g. session archive or agent deletion). */
export function stopAllWorkflows(t: Agent): number {
  const map = getControllerMap(t);
  let count = 0;
  for (const entry of map.values()) {
    entry.abortController.abort(new Error("Workflow stopped"));
    count++;
  }
  return count;
}

/**
 * Resume idle workflows on this agent (e.g. after raising `spendLimitUsd` / session budget).
 * If `newBudgetUsd` is provided (`number | null`), updates each idle workflow's budget first.
 */
export function resumeIdleWorkflows(t: Agent, newBudgetUsd?: number | null): { resumed: number } {
  const map = getControllerMap(t);
  let resumed = 0;
  for (const entry of map.values()) {
    if (!entry.isIdle()) continue;
    if (newBudgetUsd === null) {
      entry.setBudgetUsd(undefined);
    } else if (typeof newBudgetUsd === "number" && Number.isFinite(newBudgetUsd)) {
      const current = entry.getBudgetUsd();
      if (current === undefined || newBudgetUsd > current) {
        entry.setBudgetUsd(newBudgetUsd);
      }
    }
    if (entry.wakeIfResumable()) resumed++;
  }
  return { resumed };
}

/** Resume a single idle workflow, optionally raising or clearing its budget. */
export function resumeWorkflow(
  t: Agent,
  workflowId: string,
  readRecord: (t: Agent, id: string) => WorkflowRecord | null,
  opts?: { budgetUsd?: number | null },
): WorkflowRecord {
  t.ensureSql();
  const record = readRecord(t, workflowId);
  if (!record) {
    throw new ApiError(404, "workflow_not_found", "No workflow with that id on this agent");
  }
  const entry = getControllerMap(t).get(workflowId);
  if (!entry) return record;
  if (opts && opts.budgetUsd !== undefined) {
    const next = opts.budgetUsd === null ? undefined : normalizeOptionalSpendLimit(opts.budgetUsd, "budgetUsd");
    entry.setBudgetUsd(next);
  }
  entry.wakeIfResumable();
  return readRecord(t, workflowId) ?? record;
}

/** List workflow runs stored on this agent, newest first. */
export function listWorkflows(
  t: Agent,
  readRecord: (t: Agent, id: string) => WorkflowRecord | null,
  opts?: { limit?: number; status?: WorkflowStatus; cursor?: string; readOnly?: boolean },
): { workflows: WorkflowRecord[]; nextCursor?: string } {
  t.ensureSql();
  const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 50)));
  const rows = t.ctx.storage.sql
    .exec<{ id: string }>(
      `SELECT id FROM workflow_runs WHERE (?2 IS NULL OR status = ?2)
       AND (?3 IS NULL OR (started_at, id) < (SELECT started_at, id FROM workflow_runs WHERE id = ?3))
       ORDER BY started_at DESC, id DESC LIMIT ?1`,
      opts?.readOnly ? limit + 1 : limit, opts?.status ?? null, opts?.cursor ?? null,
    )
    .toArray();
  const workflows: WorkflowRecord[] = [];
  for (const row of rows) {
    if (workflows.length === limit) return { workflows, nextCursor: workflows[limit - 1]!.workflowId };
    const rec = readRecord(t, row.id);
    if (rec) workflows.push(rec);
  }
  return { workflows };
}
