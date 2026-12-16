import {
  RemoteCodemodeSandbox,
  type CodemodeHostCall,
  type CodemodeOutcome,
  type CodemodeRemote,
  type CodemodeRun,
} from "@earendil-works/pi-codemode/portable";
import { sha256Hex } from "./crypto.ts";
import type { WorkflowMcpTaskSummary } from "./agent/workflow-mcp-tasks.ts";
import {
  shouldParkSleep,
  WF_SLEEP_PARK_MAX_MS,
  type WorkflowWaitKind,
} from "./lib/codemode-park-policy.ts";
import { logEvent } from "./lib/reliable.ts";
import { SWARM_DEFAULT_CONCURRENCY, SWARM_MAX_CONCURRENCY } from "./swarm/types.ts";
import { ApiError, extractApiError, type Env } from "./types.ts";

export interface WorkflowStepMeta {
  /** Durable replay scope for this workflow (`wf:<idempotencyKey>` or `wf:<workflowId>`). */
  scope: string;
  /** Deterministic per-scope step cache key (`s0:agent:...`, `p0.b1/s0:tool:...`). */
  stepKey: string;
  /** Deterministic hex digest of `(scope, stepKey)` for downstream idempotency/reattachment. */
  idempotencyKey: string;
  /** Existing waiting row id in `workflow_waits` when reattaching an in-flight interactive step. */
  existingWaitId?: string;
  /** Kind of an un-waited `WorkflowInflightEnvelope` left in `step_cache` after a crash. */
  inflightKind?: string;
  /** Deterministic VM call id (`1, 2, ...`) under `sandbox.start()`. */
  callId?: number;
  /** True when an in-flight `mcp_task_create` envelope exists with no recorded `waitId` (ambiguous create). */
  ambiguousMcpCreate?: boolean;
  /** Resume envelope when waking a parked step. */
  resumeTool?: WorkflowResumeToolEnvelope;
}

export interface WorkflowPhaseSpec {
  id?: string;
  name: string;
  description?: string | null;
}

export interface WorkflowPhase {
  id: string;
  name: string;
  description: string | null;
}

export type WorkflowStatus = "running" | "parked" | "idle" | "completed" | "stopped" | "failed";

export interface WorkflowWaitSummary {
  waitId: string;
  kind: WorkflowWaitKind;
  stepKey: string;
  toolName?: string;
  prompt?: Record<string, unknown>;
  mcpTask?: WorkflowMcpTaskSummary;
  expiresAt: number;
}

export interface WorkflowPhaseInfo {
  phaseId: string;
  startedEventId: string;
  name: string;
  phaseScope?: string;
}

export interface WorkflowJournalEntry {
  deliverySeq: number;
  callId: number;
  deliveredAt: number;
  stepKey: string;
  isControl: boolean;
  ctrlOp?: string;
  ctrlStepKey?: string;
  ctrlFound?: boolean;
  ctrlPhase?: WorkflowPhaseInfo;
  outcome?: CodemodeOutcome;
  loadOutcome?: () => CodemodeOutcome;
  errorCode?: string;
}

export interface WorkflowDeliveryHandle {
  bufferResult(
    seq: number,
    callId: number,
    deliveredAt: number,
    outcome: CodemodeOutcome,
    errorCode?: string,
  ): void;
  resumeParkedTool(waitId: string, envelope: WorkflowResumeToolEnvelope): void;
}

export type WorkflowSettledWaitStep =
  | { kind: "resume_tool"; envelope: WorkflowResumeToolEnvelope }
  | {
      kind: "outcome";
      outcome: CodemodeOutcome;
      deliverySeq: number | null;
      deliveredAt: number | null;
      errorCode?: string;
    };

/** Control-flow signal thrown by `runToolStep` / `runSleepStep` when a call parks on a durable `workflow_waits` entry. */
export class WorkflowCallParkedSignal extends Error {
  readonly waitId: string;
  constructor(waitId: string) {
    super(`Workflow call parked on wait '${waitId}'`);
    this.name = "WorkflowCallParkedSignal";
    this.waitId = waitId;
  }
}

export interface WorkflowHostCallbacks {
  getCachedStep(scope: string, stepKey: string): unknown | undefined;
  putCachedStep(scope: string, stepKey: string, value: unknown): void;
  deleteCachedStep?(scope: string, stepKey: string): void;
  isEpochCurrent?(): boolean;
  persistDecisionTx?(): void;
  runDecisionStep?(request: unknown, signal: AbortSignal): Promise<unknown>;
  runAgentStep(prompt: string, opts?: Record<string, unknown>, meta?: WorkflowStepMeta): Promise<unknown>;
  runBashStep(command: string, opts?: Record<string, unknown>, meta?: WorkflowStepMeta): Promise<unknown>;
  runCommitStep(message: string, meta?: WorkflowStepMeta): Promise<unknown>;
  runToolStep(
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    meta?: WorkflowStepMeta,
    resumeTool?: WorkflowResumeToolEnvelope,
    opts?: Record<string, unknown>,
  ): Promise<unknown>;
  runSleepStep?(
    requestedMs: number,
    maxMs: number,
    signal: AbortSignal | undefined,
    meta: WorkflowStepMeta,
  ): Promise<unknown>;
  runOtherAgentStep?(req: {
    scope: string;
    stepKey: string;
    idempotencyKey: string;
    target: unknown;
    prompt: unknown;
    opts?: Record<string, unknown>;
    meta?: WorkflowStepMeta;
  }): Promise<unknown>;
  onMapPoolDrained?(callIds: readonly number[]): void;
  afterRunStepCached?(stepKey: string): Promise<void>;
  beginPhase?(nameOrId: string, phaseScope?: string): { phaseId: string; startedEventId: string; name: string };
  endPhase?(phaseId: string, startedEventId: string): void;
  restoreOpenPhase?(phase: WorkflowPhaseInfo): void;
  restoreClosedPhase?(phaseId: string, startedEventId: string): void;
  recordStepDelivery?(params: {
    scope: string;
    stepKey: string;
    callId: number;
    value: unknown;
    isControl: boolean;
    preserveResultJson?: boolean;
    afterCommitTx?: () => void;
  }): { deliverySeq: number; deliveredAt: number };
  onParkBarrierReady?(waitIds: readonly string[]): {
    parked: boolean;
    alreadyResolvedWaitIds: string[];
  };
  readSettledWaitStep?(stepKey: string): WorkflowSettledWaitStep | null;
}

export interface WorkflowPerModelUsage {
  steps: number;
  costUsd: number;
}

export interface WorkflowExecutionSummary {
  workflowId: string;
  scope: string;
  name?: string;
  description?: string | null;
  phases?: WorkflowPhase[];
  status: "completed" | "stopped" | "failed" | "parked" | "idle";
  result: unknown;
  output: unknown;
  logs: string[];
  stepsExecuted: number;
  cachedSteps: number;
  costUsd?: number;
  perModel?: Record<string, WorkflowPerModelUsage>;
  error: { code: string; message: string } | null;
}

/** A workflow as `POST`/`GET /v2/agents/:id/workflows` answer it: `running`, `parked`, or `idle` until the script ends. */
export interface WorkflowRecord extends Omit<WorkflowExecutionSummary, "status"> {
  status: WorkflowStatus;
  startedAt: number;
  endedAt: number | null;
  /** How many times the workflow has parked on durable waits. */
  parkCount?: number;
  /** Open waits while `status === "parked"`. */
  waiting?: WorkflowWaitSummary[];
  /** How many times the agent automatically resumed this workflow after a restart (0 if it never restarted). */
  resumeCount: number;
  /** Epoch milliseconds of the most recent automatic resume, or null if never resumed. */
  resumedAt: number | null;
}

export interface WorkflowSandboxConfig {
  input?: unknown;
  preludeHash?: string | null;
  env?: Pick<Env, "CODEMODE_SANDBOX">;
  instanceName?: string;
  remote?: () => CodemodeRemote;
  /** The script's own time (WF_SCRIPT_MAX_MS by default); tests set less. */
  timeoutMs?: number;
  /** A whole workflow's remaining time (WF_MAX_WALL_MS by default); tests set less. */
  maxWallMs?: number;
  /** Total wall-clock limit reported in timeout errors when `maxWallMs` is the remaining slice after a resume. */
  reportedMaxWallMs?: number;
  /** External abort signal (e.g. `stop_workflow` / cancel endpoint). */
  signal?: AbortSignal;
  /** Park/idle teardown signal: closes the sandbox VM without cancelling host-held signals. */
  parkSignal?: AbortSignal;
  /** Deterministic virtual start timestamp (`startedAt` passed to `sandbox.start()`). */
  startedAt?: number;
  /** Deterministic 32-bit unsigned PRNG seed passed to `sandbox.start()`. */
  seed?: number;
  /** Expected VM fingerprint from initial start; mismatch fails with `workflow_runtime_incompatible`. */
  expectedFingerprint?: string | null;
  onFingerprint?: (fingerprint: string) => void;
  onFingerprintMismatch?: (expected: string, actual: string) => void;
  /** Ordered delivery journal loaded from `step_cache` for deterministic replay. */
  journal?: readonly WorkflowJournalEntry[];
  onDeliveryHandle?: (handle: WorkflowDeliveryHandle) => void;
  interruptBudget?: number;
  memoryLimitBytes?: number;
  /** Tests only: a lower per-call `wf.sleep` maximum than WF_SLEEP_MAX_MS, so the clamp is tested without a 10 s wait. */
  sleepMaxMs?: number;
}

/** The longest one `wf.sleep` call waits. */
export const WF_SLEEP_MAX_MS = 10_000;

/**
 * The script's own time: what it spends computing, sleeping and waiting outside its steps. Time inside `wf.bash`,
 * `wf.agent`, `wf.tool` and `wf.commit` does not count; each step has its own limit (a bash call up to 1,170 s, the
 * container call bound in camelfs/lineage-do.ts MAX_EXEC_TIMEOUT_S). Until 2026-12-08 this was a wall-clock limit on
 * the whole script, so one `wf.bash` past 120 s failed whatever its `timeoutSeconds` said ("Execution timed out after
 * 120000 ms"). `wf.sleep` counts here, so a script that only waits still ends.
 */
export const WF_SCRIPT_MAX_MS = 120_000;

/**
 * A whole workflow's time, steps included. A script that keeps calling steps (a loop) would otherwise run for ever:
 * it keeps its AgentDO awake (the object holds the script's RPC to the codemode sandbox), and a `wait: false` call
 * with its `idempotencyKey` returns that running workflow, so the key could never run again. 6 hours is the longest
 * the platform already waits on orchestrated work (`delegate` gives up on a child run after 6 h,
 * pi/extensions.ts DELEGATE_WAIT_TIMEOUT_MS), and fits 18 bash calls at their 1,170 s maximum.
 */
export const WF_MAX_WALL_MS = 6 * 60 * 60 * 1000;

/**
 * Maximum automatic resumes after AgentDO restarts (deploys, evictions, crashes) for one workflow run.
 * Five resumes covers multiple deploys or migrations across a 6-hour workflow, while capping a crash-looping
 * script (e.g. an isolate OOM) to at most 5 retries (~2.5 min at the 30 s recovery alarm interval, bounded
 * DO duration and sandbox cold starts) before settling failed with `workflow_resume_limit`.
 */
export const WF_MAX_RESUME_ATTEMPTS = 5;

/**
 * Counts the script's own time and aborts it past `limitMs`. The count stops while at least one step is in flight
 * (parallel steps overlap) and starts again when the last one returns.
 */
class ScriptClock {
  private usedMs = 0;
  private since: number;
  private inFlight = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly limitMs: number;
  private readonly onExpired: () => void;

  constructor(limitMs: number, onExpired: () => void) {
    this.limitMs = limitMs;
    this.onExpired = onExpired;
    this.since = Date.now();
    this.arm();
  }

  private arm(): void {
    this.timer = setTimeout(() => this.onExpired(), Math.max(0, this.limitMs - this.usedMs));
  }

  enter(): void {
    if (this.inFlight++ === 0) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.usedMs += Date.now() - this.since;
    }
  }

  leave(): void {
    if (this.inFlight > 0 && Number.isFinite(this.inFlight) && --this.inFlight === 0) {
      this.since = Date.now();
      this.arm();
    }
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.inFlight = Number.POSITIVE_INFINITY;
  }
}

export const WF_STEP_ENVELOPE_KEY = "__camelrun_wf_step_v1__";
export const WF_CTRL_ENVELOPE_KEY = "__camelrun_wf_ctrl_v1__";
export const WF_INFLIGHT_ENVELOPE_KEY = "__camelrun_wf_inflight_v1__";
export const WF_ERROR_ENVELOPE_KEY = "__camelrun_wf_error_v1__";
export const WF_RESUME_TOOL_ENVELOPE_KEY = "__camelrun_wf_resume_tool_v1__";
export const WF_COMMITTED_STEP_KEY: unique symbol = Symbol("camelrun.wf.committed");
export const WF_CTRL_KEY_PREFIX = "__ctrl:";

export interface WorkflowCommittedStepResult {
  [WF_COMMITTED_STEP_KEY]: true;
  value: unknown;
  deliverySeq?: number;
  deliveredAt?: number;
  outcome?: CodemodeOutcome;
  errorCode?: string;
}

export function wrapCommittedStepResult(
  value: unknown,
  delivery?: {
    deliverySeq?: number;
    deliveredAt?: number;
    outcome?: CodemodeOutcome;
    errorCode?: string;
  },
): WorkflowCommittedStepResult {
  return {
    [WF_COMMITTED_STEP_KEY]: true,
    value,
    ...(delivery?.deliverySeq !== undefined ? { deliverySeq: delivery.deliverySeq } : {}),
    ...(delivery?.deliveredAt !== undefined ? { deliveredAt: delivery.deliveredAt } : {}),
    ...(delivery?.outcome !== undefined ? { outcome: delivery.outcome } : {}),
    ...(delivery?.errorCode !== undefined ? { errorCode: delivery.errorCode } : {}),
  };
}

export function isCommittedStepResult(value: unknown): value is WorkflowCommittedStepResult {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<PropertyKey, unknown>)[WF_COMMITTED_STEP_KEY] === true
  );
}

export interface WorkflowStepEnvelope {
  [WF_STEP_ENVELOPE_KEY]: true;
  value: unknown;
  stepSave?: true;
}

export interface WorkflowCtrlEnvelope {
  [WF_CTRL_ENVELOPE_KEY]: true;
  op: string;
  stepKey?: string;
  found?: boolean;
  value: unknown;
}

export interface WorkflowInflightEnvelope {
  [WF_INFLIGHT_ENVELOPE_KEY]: true;
  kind: string;
  startedAt?: number;
  waitId?: string;
  workflowId: string;
}

export interface WorkflowErrorEnvelope {
  [WF_ERROR_ENVELOPE_KEY]: true;
  code: string;
  message: string;
  properties?: Record<string, unknown>;
  stepKey?: string;
  isControl?: boolean;
}

export interface WorkflowResumeToolEnvelope {
  [WF_RESUME_TOOL_ENVELOPE_KEY]: true;
  waitId: string;
  source: "approval" | "signed_mcp" | "child_signal";
  approved?: true;
  actor?: string;
  at?: number;
  mcpCheckpoint?: Record<string, unknown>;
  signal?: Record<string, unknown>;
  childSignal?: {
    signalName: string;
    signalKey: string;
    state: { kind: "value"; value: unknown } | { kind: "expired" };
    checkpoint?: unknown;
    memos?: Record<string, unknown>;
  };
}

export function isWorkflowStepEnvelope(value: unknown): value is WorkflowStepEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>)[WF_STEP_ENVELOPE_KEY] === true
  );
}

/**
 * Wrap a completed user/tool/step value in `WorkflowStepEnvelope` so arbitrary result objects
 * containing reserved internal keys (`__camelrun_wf_*`) can never be interpreted as engine
 * state envelopes on `step_cache` replay.
 */
export function wrapWorkflowStepValue(value: unknown): WorkflowStepEnvelope {
  return {
    [WF_STEP_ENVELOPE_KEY]: true,
    value: value ?? null,
  };
}

export function isWorkflowCtrlEnvelope(value: unknown): value is WorkflowCtrlEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>)[WF_CTRL_ENVELOPE_KEY] === true
  );
}

export function isWorkflowInflightEnvelope(value: unknown): value is WorkflowInflightEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>)[WF_INFLIGHT_ENVELOPE_KEY] === true
  );
}

export function isWorkflowErrorEnvelope(value: unknown): value is WorkflowErrorEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>)[WF_ERROR_ENVELOPE_KEY] === true
  );
}

export function isWorkflowResumeToolEnvelope(value: unknown): value is WorkflowResumeToolEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>)[WF_RESUME_TOOL_ENVELOPE_KEY] === true
  );
}

export function extractJsonErrorProperties(err: unknown): Record<string, unknown> | undefined {
  if (!err || typeof err !== "object") return undefined;
  const out: Record<string, unknown> = {};
  if (err instanceof ApiError) {
    out.code = err.code;
    out.status = err.status;
  }
  for (const key of Object.keys(err)) {
    if (key === "name" || key === "message" || key === "stack") continue;
    const raw = (err as Record<string, unknown>)[key];
    if (raw === undefined || typeof raw === "function" || typeof raw === "symbol") continue;
    try {
      out[key] = JSON.parse(JSON.stringify(raw)) as unknown;
    } catch {
      // Skip non-JSON-serializable properties.
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function errorToCodemodeOutcome(
  err: unknown,
  fallbackCode = "workflow_failed",
): { outcome: CodemodeOutcome; code: string; message: string; properties: Record<string, unknown> } {
  const api = extractApiError(err);
  const extractedProps = extractJsonErrorProperties(err);
  const code =
    api?.code ??
    (typeof extractedProps?.code === "string" && extractedProps.code ? extractedProps.code : fallbackCode);
  const message = err instanceof Error ? err.message : String(err);
  const properties: Record<string, unknown> = {
    ...(extractedProps ?? {}),
    code,
    ...(api ? { status: api.status } : {}),
  };
  return {
    outcome: { ok: false, message, properties },
    code,
    message,
    properties,
  };
}

/** The methods of `wf` (the script's API); anything else on `wf` throws with a hint (see WF_METHOD_HINTS). */
export const WF_METHODS = [
  "run", "map", "parallel", "phase", "step", "agent", "decide", "bash", "commit", "tool", "sleep",
] as const;

/**
 * What to use instead of a `wf.*` name that does not exist, for the names a model reaches for. Used by the script's
 * `wf` Proxy at run time and by `POST /v2/workflows/validate` before anything runs.
 */
export const WF_METHOD_HINTS: Readonly<Record<string, string>> = {
  askHuman: "a workflow cannot wait for a person yet; end the workflow with what needs an answer, then start another with the answer",
  ask: "a workflow cannot wait for a person yet; end the workflow with the question, then start another with the answer",
  input: "a workflow cannot wait for a person yet; end the workflow with the question, then start another with the answer",
  approve: "a workflow cannot wait for an approval yet; end the workflow before the step that needs it",
  wait: "use wf.sleep(ms) for a short pause (at most 10 s per call); a workflow cannot wait for a person or an event yet",
  delay: "use wf.sleep(ms)",
  sleepMs: "use wf.sleep(ms)",
  exec: "use wf.bash(command, { timeoutSeconds })",
  shell: "use wf.bash(command, { timeoutSeconds })",
  sh: "use wf.bash(command, { timeoutSeconds })",
  runCommand: "use wf.bash(command, { timeoutSeconds })",
  spawn: "use wf.run(target, prompt, opts) for another agent or an ephemeral worker",
  delegate: "use wf.run(target, prompt, opts) for another agent or an ephemeral worker",
  subagent: "use wf.run(target, prompt, opts) for another agent or an ephemeral worker",
  call: "use wf.run(target, prompt, opts) for an agent or wf.tool(name, args) for a tool",
  llm: "use wf.run({ config: { model } }, prompt) or wf.agent(prompt)",
  prompt: "use wf.run(target, prompt) or wf.agent(prompt)",
  all: "use wf.parallel(tasks) or wf.map(items, fn)",
  fanOut: "use wf.map(items, (item, i, itemWf) => itemWf.run(...))",
  forEach: "use wf.map(items, (item, i, itemWf) => ...)",
  checkpoint: "use wf.commit(message) for a git checkpoint or wf.step(name, fn) to cache a value",
  cache: "use wf.step(name, fn)",
  log: "use console.log(...)",
  stage: "use wf.phase(name, fn)",
};

/** An explicit `stepKey`: 1-128 characters of letters, digits and `._:-`. */
const EXPLICIT_STEP_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function normalizeExplicitStepKey(raw: unknown): string {
  const key = typeof raw === "number" && Number.isInteger(raw) ? String(raw) : raw;
  if (typeof key !== "string" || !EXPLICIT_STEP_KEY_RE.test(key)) {
    throw new Error(`stepKey must be 1-128 characters of letters, digits, '.', '_', ':' or '-' (got ${JSON.stringify(raw)?.slice(0, 80)})`);
  }
  return key;
}

// Retain the exact pre-decisions script for workflows already parked at rollout.
const DECIDE_METHOD = `  decide: (request, opts = {}) => {
    const [stepKey] = __splitStepKey(opts);
    return __wfHostCall("wf:decide", { scopePrefix: __resolveScope(boundScope, "decide"), request, stepKey });
  },
`;
const workflowPreludePrefix = (decisions: boolean) => `
let __syncScope = null;
const __stepScopeStack = [];
const __parallelScopeStack = [];
const __activeParallelSteps = new Set();

const __singleDeepestParallelStep = () => {
  if (__activeParallelSteps.size === 0) return null;
  let deepest = "";
  for (const s of __activeParallelSteps) {
    if (s.length > deepest.length) deepest = s;
  }
  for (const s of __activeParallelSteps) {
    if (s !== deepest && !deepest.startsWith(s + "/")) return null;
  }
  return deepest;
};

// How many items of each open wf.map / wf.parallel scope may run at once (its pool width),
// and how many items are actively executing right now (M3 tightening).
const __parallelWidths = new Map();
const __parallelActiveItems = new Map();
const __trackParallelItem = (scope, fn) => {
  __parallelActiveItems.set(scope, (__parallelActiveItems.get(scope) || 0) + 1);
  const finish = () => {
    const next = (__parallelActiveItems.get(scope) || 1) - 1;
    if (next <= 0) __parallelActiveItems.delete(scope);
    else __parallelActiveItems.set(scope, next);
  };
  try {
    const res = fn();
    if (res && typeof res.then === "function") {
      return Promise.resolve(res).finally(finish);
    }
    finish();
    return res;
  } catch (err) {
    finish();
    throw err;
  }
};
// Parallel scopes end in any order (sibling items' inner maps finish when they finish): remove by value.
const __removeParallelScope = (scope) => {
  const i = __parallelScopeStack.lastIndexOf(scope);
  if (i >= 0) __parallelScopeStack.splice(i, 1);
  __parallelWidths.delete(scope);
  __parallelActiveItems.delete(scope);
};

const __resolveScope = (boundScope, method) => {
  if (boundScope !== null) return boundScope;
  if (__syncScope !== null) return __syncScope;
  if (__parallelScopeStack.length === 0) {
    return __stepScopeStack.length > 0 ? __stepScopeStack[__stepScopeStack.length - 1] : "";
  }
  let maxActiveItems = 0;
  for (const open of __parallelScopeStack) {
    maxActiveItems = Math.max(maxActiveItems, __parallelActiveItems.get(open) || 0);
  }
  // M3: only allow resolving to an enclosing parallel wf.step/wf.phase when at most one branch item is active.
  const deepestStep = maxActiveItems <= 1 ? __singleDeepestParallelStep() : null;
  if (deepestStep !== null) return deepestStep;
  const top = __parallelScopeStack[__parallelScopeStack.length - 1];
  // The outer wf, called after an await inside a wf.map / wf.parallel callback while more than one item can run (in any
  // open map or parallel, not only the newest: an item of a wide outer map may be inside a narrow inner one): which
  // item called is unknowable here, so the step would be keyed by completion order and a replay would miss or mix up
  // cached steps. Before the first await (the synchronous prefix) the item is known, and that keeps working.
  let widest = 0;
  for (const open of __parallelScopeStack) widest = Math.max(widest, __parallelWidths.get(open) || 0);
  if (widest > 1) {
    throw new Error(
      "wf." + (method || "call") + "() on the outer wf after an await inside wf.map/wf.parallel is ambiguous (" +
        widest + " items can run at once, so replay could not tell them apart): use the third argument itemWf after await, " +
        "as in wf.map(items, async (item, i, itemWf) => { const a = await itemWf.run(...); return itemWf.run(...); }) " +
        "(wf.parallel passes it second: (i, branchWf) => ...)",
    );
  }
  return top;
};

const __withSyncScope = (scope, fn) => {
  const prev = __syncScope;
  __syncScope = scope;
  try {
    return fn();
  } finally {
    __syncScope = prev;
  }
};

const __WF_DEFAULT_CONCURRENCY = ${SWARM_DEFAULT_CONCURRENCY};
const __WF_MAX_CONCURRENCY = ${SWARM_MAX_CONCURRENCY};

const __normalizeConcurrency = (raw, fallback) => {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > __WF_MAX_CONCURRENCY) {
    throw new Error("concurrency must be an integer between 1 and " + __WF_MAX_CONCURRENCY);
  }
  return n;
};

const __runPool = async (count, concurrency, runAt, settle) => {
  const results = new Array(count);
  if (count === 0) return results;
  const width = Math.max(1, Math.min(concurrency, count));
  let nextIdx = 0;
  let firstError = null;
  let hasError = false;
  const worker = async () => {
    while (true) {
      if (!settle && hasError) return;
      const idx = nextIdx++;
      if (idx >= count) return;
      try {
        const val = await runAt(idx);
        results[idx] = settle ? { ok: true, value: val } : val;
      } catch (err) {
        if (settle) {
          results[idx] = { ok: false, error: { message: err instanceof Error ? err.message : String(err) } };
        } else if (!hasError) {
          hasError = true;
          firstError = err;
          return;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: width }, () => worker()));
  if (hasError) throw firstError;
  return results;
};

const __makeWfRaw = (boundScope) => ({
${decisions ? DECIDE_METHOD : ""}  agent: (prompt, opts = {}) => {
    const [stepKey, rest] = __splitStepKey(opts);
    return __wfHostCall("wf:agent", { scopePrefix: __resolveScope(boundScope, "agent"), prompt: String(prompt), opts: rest, stepKey });
  },
  run: (target, input, opts = {}) => {
    const [stepKey, rest] = __splitStepKey(opts);
    return __wfHostCall("wf:run", { scopePrefix: __resolveScope(boundScope, "run"), target, prompt: input, opts: rest, stepKey });
  },
  bash: (command, opts = {}) => {
    const [stepKey, rest] = __splitStepKey(opts);
    return __wfHostCall("wf:bash", { scopePrefix: __resolveScope(boundScope, "bash"), command: String(command), opts: rest, stepKey });
  },
  commit: (message = "workflow checkpoint", opts = {}) => {
    const [stepKey] = __splitStepKey(opts);
    return __wfHostCall("wf:commit", { scopePrefix: __resolveScope(boundScope, "commit"), message: String(message), stepKey });
  },
  sleep: (ms = 0, opts = {}) => {
    const [stepKey] = __splitStepKey(opts);
    return __wfHostCall("wf:sleep", { scopePrefix: __resolveScope(boundScope, "sleep"), ms: Number(ms) || 0, stepKey });
  },
  tool: (name, args = {}, opts = {}) => {
    const [stepKey, rest] = __splitStepKey(opts);
    return __wfHostCall("wf:tool", { scopePrefix: __resolveScope(boundScope, "tool"), name: String(name), args, opts: rest, stepKey });
  },
  step: async (name, fn) => {
    const ownerScope = __resolveScope(boundScope, "step");
    const hit = await __wfHostCall("wf:step_check", { scopePrefix: ownerScope, name: String(name) });
    if (hit && hit.found) return hit.value;
    const childScope = hit.stepScope;
    const childWf = __makeWf(childScope);
    const inParallel = __parallelScopeStack.length > 0;
    if (inParallel) {
      __activeParallelSteps.add(childScope);
    } else {
      __stepScopeStack.push(childScope);
    }
    try {
      const val = await __withSyncScope(childScope, () => fn(childWf));
      await __wfHostCall("wf:step_save", { key: hit.stepKey, value: val });
      return val;
    } finally {
      if (inParallel) {
        __activeParallelSteps.delete(childScope);
      } else {
        __stepScopeStack.pop();
      }
    }
  },
  phase: async (nameOrId, fn) => {
    if (typeof fn !== "function") throw new Error("wf.phase expects (nameOrId, fn)");
    const ownerScope = __resolveScope(boundScope, "phase");
    const began = await __wfHostCall("wf:phase_begin", { scopePrefix: ownerScope, name: String(nameOrId) });
    const phaseScope = began.phaseScope;
    const phaseWf = __makeWf(phaseScope);
    const inParallel = __parallelScopeStack.length > 0;
    if (inParallel) {
      __activeParallelSteps.add(phaseScope);
    } else {
      __stepScopeStack.push(phaseScope);
    }
    try {
      return await __withSyncScope(phaseScope, () => fn(phaseWf));
    } finally {
      if (inParallel) {
        __activeParallelSteps.delete(phaseScope);
      } else {
        __stepScopeStack.pop();
      }
      await __wfHostCall("wf:phase_end", { phaseId: began.phaseId, startedEventId: began.startedEventId }).catch(() => {});
    }
  },
  map: async (items, fn, opts = {}) => {
    if (!Array.isArray(items)) throw new Error("wf.map expects an array as its first argument");
    if (typeof fn !== "function") throw new Error("wf.map expects a mapper function (item, index, wf) => ...");
    const concurrency = __normalizeConcurrency(opts && opts.concurrency, __WF_DEFAULT_CONCURRENCY);
    const settle = Boolean(opts && opts.settle === true);
    const ownerScope = __resolveScope(boundScope, "map");
    const began = await __wfHostCall("wf:map_begin", { scopePrefix: ownerScope });
    const mapScope = began.mapScope;
    __parallelScopeStack.push(mapScope);
    __parallelWidths.set(mapScope, Math.min(concurrency, items.length));
    try {
      return await __runPool(items.length, concurrency, (idx) => {
        const itemScope = mapScope + ".i" + idx;
        const itemWf = __makeWf(itemScope);
        return __trackParallelItem(mapScope, () => __withSyncScope(itemScope, () => fn(items[idx], idx, itemWf)));
      }, settle);
    } finally {
      __removeParallelScope(mapScope);
    }
  },
  parallel: async (tasks, opts = {}) => {
    if (!Array.isArray(tasks)) throw new Error("wf.parallel expects an array");
    const ownerScope = __resolveScope(boundScope, "parallel");
    const began = await __wfHostCall("wf:parallel_begin", { scopePrefix: ownerScope });
    const parallelScope = began.parallelScope;
    __parallelScopeStack.push(parallelScope);
    try {
      const runTask = (idx) =>
        __trackParallelItem(parallelScope, () => {
          const item = tasks[idx];
          const branchScope = parallelScope + ".b" + idx;
          const branchWf = __makeWf(branchScope);
          if (typeof item === "function") {
            return __withSyncScope(branchScope, () => item(idx, branchWf));
          }
          if (typeof item === "string") {
            return branchWf.agent(item);
          }
          if (item && typeof item === "object" && "prompt" in item) {
            return branchWf.agent(item.prompt, item);
          }
          return item;
        });
      const requested = opts && opts.concurrency !== undefined ? __normalizeConcurrency(opts.concurrency, __WF_DEFAULT_CONCURRENCY) : null;
      const limit = requested !== null ? requested : (tasks.length > __WF_MAX_CONCURRENCY ? __WF_MAX_CONCURRENCY : tasks.length);
      __parallelWidths.set(parallelScope, Math.min(limit, tasks.length));
      if (limit < tasks.length) {
        return await __runPool(tasks.length, limit, runTask, Boolean(opts && opts.settle === true));
      }
      const promises = tasks.map((_, idx) => runTask(idx));
      return await Promise.all(promises);
    } finally {
      __removeParallelScope(parallelScope);
    }
  },
});

const __WF_METHODS = ${JSON.stringify(decisions ? WF_METHODS : WF_METHODS.filter((name) => name !== "decide"))};
const __WF_HINTS = ${JSON.stringify(WF_METHOD_HINTS)};
const __splitStepKey = (opts) => {
  if (!opts || typeof opts !== "object" || !("stepKey" in opts)) return [undefined, opts];
  const { stepKey, ...rest } = opts;
  return [stepKey, rest];
};
// wf is a Proxy so a method that does not exist fails with what to use instead, not "not a function".
const __makeWf = (boundScope) =>
  new Proxy(__makeWfRaw(boundScope), {
    get(target, prop, receiver) {
      if (typeof prop !== "string" || prop in target || prop === "then" || prop === "toJSON" || prop in Object.prototype) {
        return Reflect.get(target, prop, receiver);
      }
      const hint = __WF_HINTS[prop];
      throw new TypeError(
        "wf/camelrun." + prop + " is not a workflow method" + (hint ? ": " + hint : "") + ". Methods: " + __WF_METHODS.map((m) => "wf." + m).join(", ") + " (camelrun.* is also accepted)",
      );
    },
  });

const wf = __makeWf(null);
const camelrun = wf;
return await (async () => {
`;

const WORKFLOW_PRELUDE_SUFFIX = `
})();
`;

const WORKFLOW_PRELUDE_PREFIX = workflowPreludePrefix(true);
let cachedPreludeHashPromise: Promise<string> | null = null;
let previousPreludeHash: Promise<string> | undefined;

export function getPreDecisionPreludeHash(): Promise<string> {
  return previousPreludeHash ??= sha256Hex(`${workflowPreludePrefix(false)}\0${WORKFLOW_PRELUDE_SUFFIX}`);
}

/** Build-stable SHA-256 digest of the generated workflow sandbox prelude. */
export function getWorkflowPreludeHash(): Promise<string> {
  if (!cachedPreludeHashPromise) {
    cachedPreludeHashPromise = sha256Hex(`${WORKFLOW_PRELUDE_PREFIX}\0${WORKFLOW_PRELUDE_SUFFIX}`);
  }
  return cachedPreludeHashPromise;
}

export function buildWorkflowPrelude(code: string): string {
  return `${WORKFLOW_PRELUDE_PREFIX}${code}${WORKFLOW_PRELUDE_SUFFIX}`;
}

const CONTROL_OPS = new Set([
  "wf:map_begin",
  "wf:parallel_begin",
  "wf:phase_begin",
  "wf:phase_end",
  "wf:step_check",
]);

const SEQ_ADVANCING_OPS = new Set([
  "wf:map_begin",
  "wf:parallel_begin",
  "wf:phase_begin",
  "wf:step_check",
]);

interface PreparedStep {
  call: CodemodeHostCall;
  op: string;
  payload: Record<string, unknown>;
  scopePrefix: string;
  isControl: boolean;
  stepKey: string;
  targetStepKey?: string;
  stepScope?: string;
  idempotencyKey: string;
  reservedIdx?: number;
  retryOnResume?: boolean;
  sleepMs?: number;
  sleepMaxMs?: number;
  sleepRequestedMs?: number;
  sleepPark?: boolean;
  prepError?: { outcome: CodemodeOutcome; code: string; message: string };
}

interface HeldReplayCall {
  call: CodemodeHostCall;
  op: string;
  payload: Record<string, unknown>;
  scopePrefix: string;
  reservedIdx?: number;
}

interface ReadyDelivery {
  callId: number;
  now: number;
  outcome: CodemodeOutcome;
  errorCode?: string;
}

export async function executeAgentWorkflow(
  workflowId: string,
  scope: string,
  code: string,
  callbacks: WorkflowHostCallbacks,
  sandboxConfig: WorkflowSandboxConfig = {},
): Promise<WorkflowExecutionSummary> {
  let stepsExecuted = 0;
  let cachedSteps = 0;
  const makeSummary = (
    status: WorkflowExecutionSummary["status"],
    error: WorkflowExecutionSummary["error"],
    extra?: { result?: unknown; logs?: string[] },
  ): WorkflowExecutionSummary => ({
    workflowId,
    scope,
    status,
    result: extra?.result ?? null,
    output: extra?.result ?? null,
    logs: extra?.logs ?? [],
    stepsExecuted,
    cachedSteps,
    error,
  });

  const journal = sandboxConfig.journal ?? [];
  const journalByCallId = new Map<number, WorkflowJournalEntry>();
  for (let i = 0; i < journal.length; i++) {
    const entry = journal[i]!;
    if (entry.deliverySeq !== i + 1 || journalByCallId.has(entry.callId)) {
      return makeSummary("failed", {
        code: "workflow_replay_divergence",
        message: `Workflow journal is invalid at index ${i} (deliverySeq=${entry.deliverySeq}, callId=${entry.callId})`,
      });
    }
    journalByCallId.set(entry.callId, entry);
  }

  const startedAt =
    typeof sandboxConfig.startedAt === "number" &&
    Number.isFinite(sandboxConfig.startedAt) &&
    sandboxConfig.startedAt >= 0
      ? sandboxConfig.startedAt
      : Date.now();
  const seed =
    typeof sandboxConfig.seed === "number" &&
    Number.isInteger(sandboxConfig.seed) &&
    sandboxConfig.seed >= 0 &&
    sandboxConfig.seed <= 0xffffffff
      ? sandboxConfig.seed
      : crypto.getRandomValues(new Uint32Array(1))[0]!;

  const scopeSeqs = new Map<string, number>();
  const explicitKeysUsed = new Set<string>();
  let localSeq = journal.length;
  let vmIssued = 0;
  let nextDeliverSeq = 1;
  let deliveredSeq = 0;
  let lastIdleSeq = -1;
  let lastIdleIssued = -1;
  let pendingPreps = 0;
  let pendingHostFinalizations = 0;
  let replaying = journal.length > 0;
  let stopped = false;
  let parkedByBarrier = false;

  const heldCalls: HeldReplayCall[] = [];
  const ready = new Map<number, ReadyDelivery>();
  const bufferedCallIds = new Set<number>();
  const deliveredCallIds = new Set<number>();
  /** Journaled call IDs whose script call arrived and matched (or awaits async validation) during replay. */
  const matchedReplayCallIds = new Set<number>();
  const vmPendingCalls = new Set<number>();
  const parkedCalls = new Map<number, { waitId: string; prepared: PreparedStep }>();
  const parkedByWaitId = new Map<string, number>();
  const hostErrorByMessage = new Map<string, { code: string; message: string }>();
  const MAP_ITEM_SCOPE_RE = /^(.*?)\.i(\d+)(?:\/|$)/;
  const mapItemCalls = new Map<string, Map<number, Set<number>>>();
  const mapCallMeta = new Map<number, { mapScope: string; itemIdx: number }>();
  const mapPeakItems = new Map<string, number>();

  const normalizeScopePrefix = (raw: unknown): string => (typeof raw === "string" ? raw : "");

  const nextScopeSeq = (scopePrefix: string): number => {
    const seq = scopeSeqs.get(scopePrefix) ?? 0;
    scopeSeqs.set(scopePrefix, seq + 1);
    return seq;
  };

  const computeStepKey = async (
    scopePrefix: string,
    kind: string,
    payload: unknown,
    explicitKey: unknown,
    reservedIdx: number | undefined,
  ): Promise<{ stepKey: string; stepScope: string; idempotencyKey: string }> => {
    if (explicitKey !== undefined && explicitKey !== null) {
      // An explicit key names the step on its own: it takes no position in the scope and no hash of the arguments.
      const key = normalizeExplicitStepKey(explicitKey);
      const scoped = `${scopePrefix}\u0000${key}`;
      if (explicitKeysUsed.has(scoped)) {
        const message = `Duplicate stepKey "${key}"${scopePrefix ? ` in scope ${scopePrefix}` : ""}: each stepKey must be unique within its scope (inside wf.map / wf.parallel, call the item's own itemWf so each item has its own scope, or make the key include the item)`;
        throw Object.assign(new Error(message), { code: "workflow_duplicate_step_key" });
      }
      explicitKeysUsed.add(scoped);
      const localKey = `k:${key}:${kind}`;
      const stepKey = scopePrefix ? `${scopePrefix}/${localKey}` : localKey;
      return {
        stepKey,
        stepScope: scopePrefix ? `${scopePrefix}/k:${key}` : `k:${key}`,
        idempotencyKey: await sha256Hex(`${scope}:${stepKey}`),
      };
    }
    const idx = reservedIdx ?? nextScopeSeq(scopePrefix);
    const digest = (await sha256Hex(JSON.stringify(payload ?? null))).slice(0, 16);
    const localKey = `s${idx}:${kind}:${digest}`;
    const stepKey = scopePrefix ? `${scopePrefix}/${localKey}` : localKey;
    const idempotencyKey = await sha256Hex(`${scope}:${stepKey}`);
    return {
      stepKey,
      stepScope: scopePrefix ? `${scopePrefix}/s${idx}` : `s${idx}`,
      idempotencyKey,
    };
  };

  const checkEpoch = () => {
    if (callbacks.isEpochCurrent && !callbacks.isEpochCurrent()) {
      throw new Error("workflow_stale_epoch");
    }
  };

  const obj = (raw: unknown): Record<string, unknown> =>
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};

  const prepareCall = async (
    call: CodemodeHostCall,
    op: string,
    payload: Record<string, unknown>,
    scopePrefix: string,
    reservedIdx: number | undefined,
  ): Promise<PreparedStep> => {
    const ctrlKey = `${WF_CTRL_KEY_PREFIX}c${call.id}`;
    const base = { call, op, payload, scopePrefix };
    try {
      switch (op) {
        case "wf:map_begin":
        case "wf:parallel_begin":
        case "wf:phase_begin": {
          const pfx = op === "wf:map_begin" ? "m" : op === "wf:parallel_begin" ? "p" : "ph";
          const idx = reservedIdx ?? nextScopeSeq(scopePrefix);
          return {
            ...base,
            isControl: true,
            stepKey: ctrlKey,
            stepScope: scopePrefix ? `${scopePrefix}/${pfx}${idx}` : `${pfx}${idx}`,
            idempotencyKey: "",
            reservedIdx: idx,
          };
        }
        case "wf:phase_end":
          return { ...base, isControl: true, stepKey: ctrlKey, idempotencyKey: "" };
        case "wf:step_check": {
          const computed = await computeStepKey(
            scopePrefix,
            "custom",
            { name: String(payload.name ?? "step") },
            undefined,
            reservedIdx,
          );
          return {
            ...base,
            isControl: true,
            stepKey: ctrlKey,
            targetStepKey: computed.stepKey,
            stepScope: computed.stepScope,
            idempotencyKey: computed.idempotencyKey,
          };
        }
        case "wf:step_save":
          return { ...base, isControl: false, stepKey: String(payload.key ?? ""), idempotencyKey: "" };
        case "wf:decide": {
          const computed = await computeStepKey(scopePrefix, "decide", obj(payload.request), payload.stepKey, reservedIdx);
          return { ...base, isControl: false, ...computed };
        }
        case "wf:agent": {
          const computed = await computeStepKey(
            scopePrefix,
            "agent",
            { prompt: String(payload.prompt ?? ""), opts: obj(payload.opts) },
            payload.stepKey,
            reservedIdx,
          );
          return { ...base, isControl: false, ...computed };
        }
        case "wf:run": {
          const computed = await computeStepKey(
            scopePrefix,
            "run",
            { target: payload.target ?? null, prompt: payload.prompt ?? null, opts: obj(payload.opts) },
            payload.stepKey,
            reservedIdx,
          );
          return { ...base, isControl: false, ...computed };
        }
        case "wf:bash": {
          const opts = obj(payload.opts);
          const { retryOnResume: rawRetry, ...keyOpts } = opts;
          const computed = await computeStepKey(
            scopePrefix,
            "bash",
            { command: String(payload.command ?? ""), opts: keyOpts },
            payload.stepKey,
            reservedIdx,
          );
          return { ...base, isControl: false, retryOnResume: rawRetry === true, ...computed };
        }
        case "wf:commit": {
          const computed = await computeStepKey(
            scopePrefix,
            "commit",
            { message: String(payload.message ?? "workflow checkpoint") },
            payload.stepKey,
            reservedIdx,
          );
          return { ...base, isControl: false, ...computed };
        }
        case "wf:sleep": {
          const requested = Math.max(0, Number(payload.ms ?? 0) || 0);
          const parkMaxMs = sandboxConfig.sleepMaxMs ?? WF_SLEEP_PARK_MAX_MS;
          const sleepPark = Boolean(callbacks.runSleepStep) && shouldParkSleep(Math.min(parkMaxMs, requested));
          const maxMs = sleepPark ? parkMaxMs : (sandboxConfig.sleepMaxMs ?? WF_SLEEP_MAX_MS);
          const ms = Math.min(maxMs, requested);
          const computed = await computeStepKey(scopePrefix, "sleep", { ms }, payload.stepKey, reservedIdx);
          return {
            ...base,
            isControl: false,
            sleepMs: ms,
            sleepMaxMs: maxMs,
            sleepRequestedMs: requested,
            sleepPark,
            ...computed,
          };
        }
        case "wf:tool": {
          const name = String(payload.name ?? "");
          const computed = await computeStepKey(
            scopePrefix,
            `tool:${name}`,
            { name, args: obj(payload.args) },
            payload.stepKey,
            reservedIdx,
          );
          return { ...base, isControl: false, ...computed };
        }
        default:
          throw new Error(`Unknown workflow host op: ${op}`);
      }
    } catch (err) {
      const mapped = errorToCodemodeOutcome(err);
      return {
        ...base,
        isControl: true,
        stepKey: ctrlKey,
        idempotencyKey: "",
        prepError: { outcome: mapped.outcome, code: mapped.code, message: mapped.message },
      };
    }
  };

  const resolveRemote = (): CodemodeRemote => {
    if (sandboxConfig.remote) {
      return sandboxConfig.remote();
    }
    const binding = sandboxConfig.env?.CODEMODE_SANDBOX;
    if (!binding) {
      throw new Error(
        "CODEMODE_SANDBOX Durable Object binding is not configured on this Worker",
      );
    }
    return binding.getByName(
      sandboxConfig.instanceName || `workflow:${workflowId}`,
    ) as unknown as CodemodeRemote;
  };

  // Bind outside the script body so existing scripts can still declare their own input.
  // Quote the JSON text as a JS string and parse it as data (including keys like "__proto__").
  const binding = sandboxConfig.input === undefined
    ? "const input = undefined;"
    : `const input = JSON.parse(${JSON.stringify(JSON.stringify(sandboxConfig.input))});`;
  const wrappedCode = sandboxConfig.preludeHash && sandboxConfig.preludeHash === await getPreDecisionPreludeHash()
    ? workflowPreludePrefix(false) + code + WORKFLOW_PRELUDE_SUFFIX
    : buildWorkflowPrelude(code);
  const scriptMaxMs = sandboxConfig.timeoutMs ?? WF_SCRIPT_MAX_MS;
  const maxWallMs = sandboxConfig.maxWallMs ?? WF_MAX_WALL_MS;
  const reportedMaxWallMs = sandboxConfig.reportedMaxWallMs ?? maxWallMs;
  const deadline = new AbortController();
  const sandboxAbort = new AbortController();
  let abortReasonCode: string | null = null;
  let abortReasonMessage = "Workflow was stopped";

  const onExternalAbort = () => {
    const reason = sandboxConfig.signal?.reason;
    const reasonCode =
      reason && typeof reason === "object" && "code" in reason && typeof (reason as { code?: unknown }).code === "string"
        ? (reason as { code: string }).code
        : null;
    const reasonMsg = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "Workflow was stopped";
    if (reasonCode === "workflow_budget_exceeded" || reasonMsg.includes("workflow_budget_exceeded")) {
      abortReasonCode = "workflow_budget_exceeded";
      abortReasonMessage = reasonMsg;
      deadline.abort(new Error(reasonMsg));
    } else {
      abortReasonCode = "workflow_stopped";
      abortReasonMessage = reasonMsg;
      deadline.abort(new Error(reasonMsg));
    }
  };
  const onDeadlineAbort = () => {
    if (!sandboxAbort.signal.aborted) sandboxAbort.abort(deadline.signal.reason);
  };
  const onParkAbort = () => {
    if (!sandboxAbort.signal.aborted) {
      sandboxAbort.abort(sandboxConfig.parkSignal?.reason ?? new Error("Workflow parked"));
    }
  };
  if (sandboxConfig.signal?.aborted) {
    onExternalAbort();
  } else {
    sandboxConfig.signal?.addEventListener("abort", onExternalAbort, { once: true });
  }
  const clock = new ScriptClock(scriptMaxMs, () => {
    abortReasonCode = "workflow_timeout";
    abortReasonMessage = `Workflow script time limit: the script ran ${scriptMaxMs / 1000} s outside its steps (time inside wf.bash, wf.agent, wf.tool and wf.commit does not count)`;
    deadline.abort(new Error(abortReasonMessage));
  });
  const wallTimer = setTimeout(() => {
    abortReasonCode = "workflow_timeout";
    abortReasonMessage = `Workflow time limit: the workflow ran ${reportedMaxWallMs / 1000} s, steps included`;
    deadline.abort(new Error(abortReasonMessage));
  }, maxWallMs);
  if (deadline.signal.aborted) {
    onDeadlineAbort();
  } else {
    deadline.signal.addEventListener("abort", onDeadlineAbort, { once: true });
  }
  if (sandboxConfig.parkSignal?.aborted) {
    onParkAbort();
  } else {
    sandboxConfig.parkSignal?.addEventListener("abort", onParkAbort, { once: true });
  }

  let run: CodemodeRun | undefined;
  let replayProgressCheck: (() => void) | undefined;
  let parkBarrierCheck: (() => void) | undefined;

  const failAttempt = (reasonCode: string, message: string) => {
    if (stopped) return;
    stopped = true;
    abortReasonCode = reasonCode;
    abortReasonMessage = message;
    if (!sandboxAbort.signal.aborted) {
      sandboxAbort.abort(new Error(message));
    }
  };

  const isStaleEpochError = (err: unknown): boolean =>
    (callbacks.isEpochCurrent !== undefined && !callbacks.isEpochCurrent()) ||
    (err instanceof Error && err.message === "workflow_stale_epoch");

  const stopStaleEpoch = () => {
    if (stopped) return;
    stopped = true;
    if (!parkedByBarrier && !sandboxConfig.parkSignal?.aborted && !abortReasonCode) {
      abortReasonCode = "workflow_stopped";
      abortReasonMessage = "Workflow attempt superseded by newer epoch";
    }
    if (!sandboxAbort.signal.aborted) {
      sandboxAbort.abort(new Error("workflow_stale_epoch"));
    }
  };

  const handleCommitFailure = (err: unknown) => {
    if (stopped || run?.finished) return;
    if (isStaleEpochError(err)) {
      stopStaleEpoch();
      return;
    }
    failAttempt("workflow_failed", err instanceof Error ? err.message : String(err));
  };

  const drainReady = () => {
    while (!stopped && run && !run.finished) {
      const next = ready.get(nextDeliverSeq);
      if (!next || !vmPendingCalls.has(next.callId)) return;
      ready.delete(nextDeliverSeq);
      bufferedCallIds.delete(next.callId);
      deliveredCallIds.add(next.callId);
      vmPendingCalls.delete(next.callId);
      const mapMeta = mapCallMeta.get(next.callId);
      if (mapMeta) {
        mapCallMeta.delete(next.callId);
        const itemMap = mapItemCalls.get(mapMeta.mapScope);
        const callSet = itemMap?.get(mapMeta.itemIdx);
        if (callSet) {
          callSet.delete(next.callId);
          if (callSet.size === 0) itemMap!.delete(mapMeta.itemIdx);
        }
      }
      if (!next.outcome.ok && next.errorCode) {
        hostErrorByMessage.set(next.outcome.message, { code: next.errorCode, message: next.outcome.message });
      }
      const seq = nextDeliverSeq++;
      deliveredSeq = seq;
      const now = Number.isFinite(next.now) ? next.now : Date.now();
      try {
        run.deliver(seq, now, next.callId, next.outcome);
      } catch (err) {
        failAttempt("workflow_replay_divergence", err instanceof Error ? err.message : String(err));
        return;
      }
    }
  };

  const bufferResult = (
    seq: number,
    callId: number,
    deliveredAt: number,
    outcome: CodemodeOutcome,
    errorCode?: string,
  ) => {
    if (stopped || run?.finished) return;
    if (seq < nextDeliverSeq || ready.has(seq)) return;
    const parked = parkedCalls.get(callId);
    if (parked) {
      parkedCalls.delete(callId);
      parkedByWaitId.delete(parked.waitId);
    }
    ready.set(seq, { callId, now: deliveredAt, outcome, ...(errorCode ? { errorCode } : {}) });
    bufferedCallIds.add(callId);
    drainReady();
  };

  const commitAndBuffer = async (params: {
    prepared: PreparedStep;
    storedValue: unknown;
    outcome: CodemodeOutcome;
    isControl: boolean;
    preserveResultJson?: boolean;
    errorCode?: string;
    countStep?: boolean;
    afterStepCached?: boolean;
  }): Promise<void> => {
    const {
      prepared,
      storedValue,
      outcome,
      isControl,
      preserveResultJson,
      errorCode,
      countStep,
      afterStepCached,
    } = params;
    let seq: number;
    let at: number;
    try {
      checkEpoch();
      if (callbacks.recordStepDelivery) {
        const recorded = callbacks.recordStepDelivery({
          scope,
          stepKey: prepared.stepKey,
          callId: prepared.call.id,
          value: storedValue,
          isControl,
          preserveResultJson,
          ...(prepared.op === "wf:decide" ? { afterCommitTx: callbacks.persistDecisionTx } : {}),
        });
        seq = recorded.deliverySeq;
        at = recorded.deliveredAt;
      } else {
        if (!isControl && !preserveResultJson) {
          callbacks.putCachedStep(scope, prepared.stepKey, storedValue);
        }
        seq = ++localSeq;
        at = Date.now();
      }
    } catch (err) {
      handleCommitFailure(err);
      return;
    }
    if (countStep) stepsExecuted++;
    if (afterStepCached && callbacks.afterRunStepCached) {
      pendingHostFinalizations++;
      try {
        await callbacks.afterRunStepCached(prepared.stepKey);
      } catch (err) {
        logEvent("workflow_after_step_cached_error", {
          workflowId,
          stepKey: prepared.stepKey,
          callId: prepared.call.id,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        pendingHostFinalizations--;
      }
    }
    bufferResult(seq, prepared.call.id, at, outcome, errorCode);
  };

  const fireCommit = (params: Parameters<typeof commitAndBuffer>[0]): void => {
    void commitAndBuffer(params).catch(handleCommitFailure);
  };

  const commitCtrl = (
    prepared: PreparedStep,
    op: string,
    value: unknown,
    extra?: { stepKey?: string; found?: boolean },
  ) => {
    const ctrl: WorkflowCtrlEnvelope = {
      [WF_CTRL_ENVELOPE_KEY]: true,
      op,
      ...(extra?.stepKey !== undefined ? { stepKey: extra.stepKey } : {}),
      ...(extra?.found !== undefined ? { found: extra.found } : {}),
      value,
    };
    fireCommit({ prepared, storedValue: ctrl, outcome: { ok: true, value }, isControl: true });
  };

  const executeLivePrepared = async (
    prepared: PreparedStep,
    overrideResumeTool?: WorkflowResumeToolEnvelope,
  ): Promise<void> => {
    if (stopped || run?.finished) return;
    if (prepared.prepError) {
      fireCommit({
        prepared,
        storedValue: {
          [WF_ERROR_ENVELOPE_KEY]: true,
          code: prepared.prepError.code,
          message: prepared.prepError.message,
          properties: { code: prepared.prepError.code },
          stepKey: prepared.stepKey,
          isControl: true,
        } satisfies WorkflowErrorEnvelope,
        outcome: prepared.prepError.outcome,
        isControl: true,
        errorCode: prepared.prepError.code,
      });
      return;
    }

    const { call, op, payload, stepKey, idempotencyKey } = prepared;
    try {
      checkEpoch();

      if (op === "wf:map_begin") {
        commitCtrl(prepared, op, { mapScope: prepared.stepScope! });
        return;
      }
      if (op === "wf:parallel_begin") {
        commitCtrl(prepared, op, { parallelScope: prepared.stepScope! });
        return;
      }
      if (op === "wf:phase_begin") {
        const idx = prepared.reservedIdx ?? 0;
        const nameOrId = String(payload.name ?? `phase-${idx}`);
        const phaseScope = prepared.stepScope!;
        const started = callbacks.beginPhase
          ? callbacks.beginPhase(nameOrId, phaseScope)
          : { phaseId: `wrph_${idx}`, startedEventId: `ph_${idx}`, name: nameOrId };
        commitCtrl(prepared, op, { ...started, phaseScope });
        return;
      }
      if (op === "wf:phase_end") {
        callbacks.endPhase?.(String(payload.phaseId ?? ""), String(payload.startedEventId ?? ""));
        commitCtrl(prepared, op, { ended: true });
        return;
      }
      if (op === "wf:step_check") {
        const targetKey = prepared.targetStepKey!;
        const existing = callbacks.getCachedStep(scope, targetKey);
        const found = existing !== undefined;
        if (found) cachedSteps++;
        const value = found
          ? {
              found: true,
              stepKey: targetKey,
              stepScope: prepared.stepScope!,
              value: isWorkflowStepEnvelope(existing) ? existing.value : existing,
            }
          : {
              found: false,
              stepKey: targetKey,
              stepScope: prepared.stepScope!,
            };
        commitCtrl(prepared, op, value, { stepKey: targetKey, found });
        return;
      }
      if (op === "wf:step_save") {
        const envelope: WorkflowStepEnvelope = {
          [WF_STEP_ENVELOPE_KEY]: true,
          value: payload.value ?? null,
          stepSave: true,
        };
        fireCommit({
          prepared,
          storedValue: envelope,
          outcome: { ok: true, value: { saved: true } },
          isControl: false,
          countStep: true,
        });
        return;
      }

      const cached = callbacks.getCachedStep(scope, stepKey);
      const serveCachedHit = (hit: unknown, unwrappedValue = false) => {
        cachedSteps++;
        if (!unwrappedValue && isWorkflowErrorEnvelope(hit)) {
          const props = { ...(hit.properties ?? {}), code: hit.code };
          fireCommit({
            prepared,
            storedValue: hit,
            outcome: { ok: false, message: hit.message, properties: props },
            isControl: false,
            preserveResultJson: true,
            errorCode: hit.code,
          });
          return;
        }
        fireCommit({
          prepared,
          storedValue: unwrappedValue ? wrapWorkflowStepValue(hit) : hit,
          outcome: { ok: true, value: hit },
          isControl: false,
          preserveResultJson: true,
        });
      };

      const tryServeCached = (hit: unknown): boolean => {
        if (hit === undefined) return false;
        if (isWorkflowStepEnvelope(hit)) {
          serveCachedHit(hit.value, true);
          return true;
        }
        if (isWorkflowInflightEnvelope(hit) || isWorkflowResumeToolEnvelope(hit)) {
          return false;
        }
        serveCachedHit(hit);
        return true;
      };

      const runWithClock = async <T>(fn: () => Promise<T>): Promise<T> => {
        clock.enter();
        try {
          return await fn();
        } finally {
          clock.leave();
        }
      };

      const finalizeCommittedOrFresh = async (fresh: unknown, runAfterStepCached = false): Promise<void> => {
        if (bufferedCallIds.has(call.id) || deliveredCallIds.has(call.id)) {
          return;
        }
        const runAfterHook = async () => {
          if (!runAfterStepCached || !callbacks.afterRunStepCached) return;
          pendingHostFinalizations++;
          try {
            await callbacks.afterRunStepCached(prepared.stepKey);
          } catch (err) {
            logEvent("workflow_after_step_cached_error", {
              workflowId,
              stepKey: prepared.stepKey,
              callId: prepared.call.id,
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            pendingHostFinalizations--;
          }
        };
        if (isCommittedStepResult(fresh)) {
          if (fresh.deliverySeq !== undefined && fresh.deliveredAt !== undefined) {
            if (!fresh.outcome || fresh.outcome.ok) stepsExecuted++;
            await runAfterHook();
            bufferResult(
              fresh.deliverySeq,
              call.id,
              fresh.deliveredAt,
              fresh.outcome ?? { ok: true, value: fresh.value },
              fresh.errorCode,
            );
            return;
          }
          if (fresh.outcome && !fresh.outcome.ok) {
            await commitAndBuffer({
              prepared,
              storedValue: null,
              outcome: fresh.outcome,
              isControl: false,
              preserveResultJson: true,
              errorCode: fresh.errorCode,
              afterStepCached: runAfterStepCached,
            });
            return;
          }
          const commitParams = {
            prepared,
            storedValue: wrapWorkflowStepValue(fresh.value),
            outcome: { ok: true as const, value: fresh.value },
            isControl: false,
            preserveResultJson: true,
            countStep: true,
            afterStepCached: runAfterStepCached,
          };
          if (runAfterStepCached) {
            await commitAndBuffer(commitParams);
          } else {
            fireCommit(commitParams);
          }
          return;
        }
        const commitParams = {
          prepared,
          storedValue: wrapWorkflowStepValue(fresh),
          outcome: { ok: true as const, value: fresh },
          isControl: false,
          countStep: true,
          ...(runAfterStepCached ? { afterStepCached: true } : {}),
        };
        if (runAfterStepCached) {
          await commitAndBuffer(commitParams);
        } else {
          fireCommit(commitParams);
        }
      };

      const recordParkedCall = (err: WorkflowCallParkedSignal): void => {
        if (bufferedCallIds.has(call.id) || deliveredCallIds.has(call.id)) {
          return;
        }
        parkedCalls.set(call.id, { waitId: err.waitId, prepared });
        parkedByWaitId.set(err.waitId, call.id);
        parkBarrierCheck?.();
      };

      const existingWaitId =
        isWorkflowInflightEnvelope(cached) && typeof cached.waitId === "string" && cached.waitId
          ? cached.waitId
          : undefined;

      if (op === "wf:decide") {
        if (tryServeCached(cached)) return;
        const decide = callbacks.runDecisionStep;
        if (!decide) throw new Error("wf.decide() is not configured on this workflow host");
        await finalizeCommittedOrFresh(await runWithClock(() => decide(payload.request, deadline.signal)));
        return;
      }

      if (op === "wf:agent") {
        const resumeTool =
          overrideResumeTool ?? (isWorkflowResumeToolEnvelope(cached) ? cached : undefined);
        if (!resumeTool && tryServeCached(cached)) return;
        let fresh: unknown;
        try {
          fresh = await runWithClock(() =>
            callbacks.runAgentStep(String(payload.prompt ?? ""), obj(payload.opts), {
              scope,
              stepKey,
              idempotencyKey,
              callId: call.id,
              ...(existingWaitId ? { existingWaitId } : {}),
              ...(resumeTool ? { resumeTool } : {}),
            }),
          );
        } catch (err) {
          if (err instanceof WorkflowCallParkedSignal) {
            recordParkedCall(err);
            return;
          }
          throw err;
        }
        await finalizeCommittedOrFresh(fresh, true);
        return;
      }

      if (op === "wf:run") {
        if (!callbacks.runOtherAgentStep) {
          throw new Error("wf.run() is not configured on this workflow host");
        }
        const resumeTool =
          overrideResumeTool ?? (isWorkflowResumeToolEnvelope(cached) ? cached : undefined);
        if (!resumeTool && tryServeCached(cached)) return;
        let fresh: unknown;
        try {
          fresh = await runWithClock(() =>
            callbacks.runOtherAgentStep!({
              scope,
              stepKey,
              idempotencyKey,
              target: payload.target,
              prompt: payload.prompt,
              opts: obj(payload.opts),
              meta: {
                scope,
                stepKey,
                idempotencyKey,
                callId: call.id,
                ...(existingWaitId ? { existingWaitId } : {}),
                ...(resumeTool ? { resumeTool } : {}),
              },
            }),
          );
        } catch (err) {
          if (err instanceof WorkflowCallParkedSignal) {
            recordParkedCall(err);
            return;
          }
          throw err;
        }
        await finalizeCommittedOrFresh(fresh, true);
        return;
      }

      if (op === "wf:bash") {
        const command = String(payload.command ?? "");
        const opts = obj(payload.opts);
        if (tryServeCached(cached)) return;
        if (isWorkflowInflightEnvelope(cached) && !prepared.retryOnResume && !existingWaitId) {
          const message =
            "wf.bash step was in flight when the agent restarted and may have partially executed; pass { retryOnResume: true } if the command is idempotent and safe to re-run";
          throw Object.assign(new Error(message), {
            code: "workflow_step_interrupted",
            outcomeKnown: false,
            stepKey,
          });
        }
        const inflight: WorkflowInflightEnvelope = {
          [WF_INFLIGHT_ENVELOPE_KEY]: true,
          kind: "bash",
          startedAt: Date.now(),
          workflowId,
        };
        checkEpoch();
        if (!isWorkflowInflightEnvelope(cached)) {
          callbacks.putCachedStep(scope, stepKey, inflight);
        }
        let fresh: unknown;
        try {
          fresh = await runWithClock(() =>
            callbacks.runBashStep(command, opts, {
              scope,
              stepKey,
              idempotencyKey,
              callId: call.id,
              ...(existingWaitId ? { existingWaitId } : {}),
            }),
          );
        } catch (err) {
          if (err instanceof WorkflowCallParkedSignal) {
            recordParkedCall(err);
            return;
          }
          // Only clear the in-flight sentinel on an in-process error (so DO kill leaves it for recovery).
          if (!callbacks.isEpochCurrent || callbacks.isEpochCurrent()) {
            callbacks.deleteCachedStep?.(scope, stepKey);
          }
          throw err;
        }
        await finalizeCommittedOrFresh(fresh);
        return;
      }

      if (op === "wf:commit") {
        if (tryServeCached(cached)) return;
        let fresh: unknown;
        try {
          fresh = await runWithClock(() =>
            callbacks.runCommitStep(String(payload.message ?? "workflow checkpoint"), {
              scope,
              stepKey,
              idempotencyKey,
              callId: call.id,
              ...(existingWaitId ? { existingWaitId } : {}),
            }),
          );
        } catch (err) {
          if (err instanceof WorkflowCallParkedSignal) {
            recordParkedCall(err);
            return;
          }
          throw err;
        }
        await finalizeCommittedOrFresh(fresh);
        return;
      }

      if (op === "wf:sleep") {
        if (tryServeCached(cached)) return;
        const requested = prepared.sleepRequestedMs ?? (prepared.sleepMs ?? 0);
        if (prepared.sleepPark && callbacks.runSleepStep) {
          const existingSleepWaitId =
            isWorkflowInflightEnvelope(cached) && typeof cached.waitId === "string" && cached.waitId
              ? cached.waitId
              : undefined;
          let fresh: unknown;
          try {
            fresh = await runWithClock(() =>
              callbacks.runSleepStep!(
                requested,
                prepared.sleepMaxMs ?? WF_SLEEP_PARK_MAX_MS,
                deadline.signal,
                {
                  scope,
                  stepKey,
                  idempotencyKey,
                  callId: call.id,
                  ...(existingSleepWaitId ? { existingWaitId: existingSleepWaitId } : {}),
                },
              ),
            );
          } catch (err) {
            if (err instanceof WorkflowCallParkedSignal) {
              recordParkedCall(err);
              return;
            }
            throw err;
          }
          await finalizeCommittedOrFresh(fresh);
          return;
        }
        // Short sleeps (<= 2 s, or when durable sleep parking is unavailable) wait inline and count against ScriptClock.
        const ms = prepared.sleepMs ?? 0;
        const sleepStarted = Date.now();
        if (ms > 0) {
          await new Promise((r) => setTimeout(r, ms));
        }
        const sleptMs = Date.now() - sleepStarted;
        const fresh = requested > ms ? { sleptMs, requestedMs: requested } : { sleptMs };
        fireCommit({ prepared, storedValue: wrapWorkflowStepValue(fresh), outcome: { ok: true, value: fresh }, isControl: false, countStep: true });
        return;
      }

      if (op === "wf:tool") {
        const name = String(payload.name ?? "");
        const args = obj(payload.args);
        const opts =
          payload.opts && typeof payload.opts === "object" && !Array.isArray(payload.opts)
            ? (payload.opts as Record<string, unknown>)
            : undefined;
        let resumeTool: WorkflowResumeToolEnvelope | undefined = overrideResumeTool;
        let existingToolWaitId: string | undefined;
        let inflightKind: string | undefined;
        let ambiguousMcpCreate = false;
        if (!resumeTool) {
          if (tryServeCached(cached)) return;
          if (isWorkflowResumeToolEnvelope(cached)) {
            resumeTool = cached;
          } else if (isWorkflowInflightEnvelope(cached)) {
            if (typeof cached.waitId === "string" && cached.waitId) {
              existingToolWaitId = cached.waitId;
            } else if (cached.kind === "mcp_task_create") {
              ambiguousMcpCreate = true;
            }
            if (typeof cached.kind === "string" && cached.kind) {
              inflightKind = cached.kind;
            }
          }
        }
        let fresh: unknown;
        try {
          fresh = await runWithClock(() =>
            callbacks.runToolStep(
              name,
              args,
              deadline.signal,
              {
                scope,
                stepKey,
                idempotencyKey,
                callId: call.id,
                ...(existingToolWaitId ? { existingWaitId: existingToolWaitId } : {}),
                ...(inflightKind ? { inflightKind } : {}),
                ...(ambiguousMcpCreate ? { ambiguousMcpCreate: true } : {}),
              },
              resumeTool,
              opts,
            ),
          );
        } catch (err) {
          if (err instanceof WorkflowCallParkedSignal) {
            recordParkedCall(err);
            return;
          }
          throw err;
        }
        await finalizeCommittedOrFresh(fresh);
        return;
      }
    } catch (err) {
      if (
        stopped ||
        run?.finished ||
        deadline.signal.aborted ||
        sandboxConfig.parkSignal?.aborted ||
        bufferedCallIds.has(call.id) ||
        deliveredCallIds.has(call.id) ||
        isStaleEpochError(err)
      ) {
        if (isStaleEpochError(err)) stopStaleEpoch();
        return;
      }
      const mapped = errorToCodemodeOutcome(err);
      const errEnvelope: WorkflowErrorEnvelope = {
        [WF_ERROR_ENVELOPE_KEY]: true,
        code: mapped.code,
        message: mapped.message,
        properties: mapped.properties,
        stepKey: prepared.stepKey,
        isControl: prepared.isControl,
      };
      const ctrlStep: PreparedStep = {
        ...prepared,
        stepKey: `${WF_CTRL_KEY_PREFIX}c${call.id}`,
      };
      fireCommit({
        prepared: ctrlStep,
        storedValue: errEnvelope,
        outcome: mapped.outcome,
        isControl: true,
        errorCode: mapped.code,
      });
    }
  };

  parkBarrierCheck = () => {
    if (
      stopped ||
      !run ||
      run.finished ||
      replaying ||
      pendingPreps > 0 ||
      pendingHostFinalizations > 0 ||
      heldCalls.length > 0 ||
      ready.size > 0 ||
      lastIdleSeq !== deliveredSeq ||
      lastIdleIssued !== vmIssued ||
      vmPendingCalls.size === 0 ||
      parkedCalls.size !== vmPendingCalls.size
    ) {
      return;
    }
    for (const id of vmPendingCalls) {
      if (!parkedCalls.has(id)) return;
    }
    if (callbacks.isEpochCurrent && !callbacks.isEpochCurrent()) return;
    if (!callbacks.onParkBarrierReady) return;

    const waitIds = [...vmPendingCalls].map((id) => parkedCalls.get(id)!.waitId);
    let res: { parked: boolean; alreadyResolvedWaitIds: string[] };
    try {
      res = callbacks.onParkBarrierReady(waitIds);
    } catch (err) {
      const mapped = errorToCodemodeOutcome(err, "workflow_park_limit_exceeded");
      failAttempt(mapped.code, mapped.message);
      return;
    }
    if (res.parked) {
      parkedByBarrier = true;
      stopped = true;
      if (!sandboxAbort.signal.aborted) {
        sandboxAbort.abort(new Error("Workflow parked"));
      }
      return;
    }
    if (res.alreadyResolvedWaitIds.length > 0 && callbacks.readSettledWaitStep) {
      for (const waitId of res.alreadyResolvedWaitIds) {
        const callId = parkedByWaitId.get(waitId);
        if (callId === undefined) continue;
        const entry = parkedCalls.get(callId);
        parkedByWaitId.delete(waitId);
        parkedCalls.delete(callId);
        if (!entry || bufferedCallIds.has(callId) || deliveredCallIds.has(callId)) continue;
        const settled = callbacks.readSettledWaitStep(entry.prepared.stepKey);
        if (!settled) continue;
        if (settled.kind === "resume_tool") {
          void executeLivePrepared(entry.prepared, settled.envelope);
        } else {
          let seq = settled.deliverySeq;
          let at = settled.deliveredAt;
          if ((seq === null || at === null) && callbacks.recordStepDelivery) {
            let rec: { deliverySeq: number; deliveredAt: number };
            try {
              rec = callbacks.recordStepDelivery({
                scope,
                stepKey: entry.prepared.stepKey,
                callId,
                value: null,
                isControl: false,
                preserveResultJson: true,
              });
            } catch (err) {
              handleCommitFailure(err);
              return;
            }
            seq = rec.deliverySeq;
            at = rec.deliveredAt;
          }
          if (seq !== null && at !== null) {
            bufferResult(seq, callId, at, settled.outcome, settled.errorCode);
          }
        }
      }
    }
  };

  replayProgressCheck = () => {
    if (!replaying || stopped || run?.finished || pendingPreps > 0) return;
    if (lastIdleSeq !== deliveredSeq) return;
    const nextEntry = journal[deliveredSeq];
    if (nextEntry) {
      if (nextEntry.callId > lastIdleIssued) {
        failAttempt(
          "workflow_replay_divergence",
          `Workflow diverged on replay: halted after ${deliveredSeq} deliveries without making call #${nextEntry.callId}`,
        );
      }
      return;
    }
    // Every journaled entry has been delivered and acknowledged by onIdle: switch to live execution.
    replaying = false;
    const released = heldCalls.splice(0);
    for (const item of released) {
      if (stopped || run?.finished) return;
      if (bufferedCallIds.has(item.call.id) || deliveredCallIds.has(item.call.id)) {
        if (!CONTROL_OPS.has(item.op)) cachedSteps++;
        continue;
      }
      pendingPreps++;
      void prepareCall(item.call, item.op, item.payload, item.scopePrefix, item.reservedIdx)
        .then((prepared) => {
          pendingPreps--;
          if (stopped || run?.finished) return;
          if (bufferedCallIds.has(item.call.id) || deliveredCallIds.has(item.call.id)) {
            if (!CONTROL_OPS.has(item.op)) cachedSteps++;
            drainReady();
            return;
          }
          return executeLivePrepared(prepared);
        })
        .catch((err) => {
          pendingPreps--;
          failAttempt("workflow_failed", err instanceof Error ? err.message : String(err));
        });
    }
    drainReady();
    parkBarrierCheck?.();
  };

  try {
    const sandbox = new RemoteCodemodeSandbox({
      remote: resolveRemote,
      interruptBudget: sandboxConfig.interruptBudget ?? 1_000_000,
      memoryLimitBytes: sandboxConfig.memoryLimitBytes ?? 32 * 1024 * 1024,
    });

    run = sandbox.start(binding + wrappedCode, {
      startedAt,
      seed,
      tools: [],
      globals: [{ name: "__wfHostCall", spread: true }],
      signal: sandboxAbort.signal,
      onStarted: (fingerprint) => {
        if (stopped) return;
        const expected = sandboxConfig.expectedFingerprint;
        if (expected && fingerprint !== expected) {
          sandboxConfig.onFingerprintMismatch?.(expected, fingerprint);
          failAttempt(
            "workflow_runtime_incompatible",
            `Workflow cannot resume: codemode sandbox runtime changed (${expected} -> ${fingerprint})`,
          );
          return;
        }
        sandboxConfig.onFingerprint?.(fingerprint);
      },
      onCall: (call) => {
        if (stopped || run?.finished) return;
        if (callbacks.isEpochCurrent && !callbacks.isEpochCurrent()) {
          stopStaleEpoch();
          return;
        }
        if (call.target !== "global" || call.name !== "__wfHostCall") {
          failAttempt("workflow_replay_divergence", `Unexpected sandbox call: ${call.target}.${call.name}`);
          return;
        }
        vmIssued = Math.max(vmIssued, call.id);
        vmPendingCalls.add(call.id);

        const tuple = Array.isArray(call.args) ? call.args : [call.args];
        const op = String(tuple[0] ?? "");
        const payload = obj(tuple[1]);
        const scopePrefix = normalizeScopePrefix(payload.scopePrefix);
        if (!CONTROL_OPS.has(op)) {
          const mapMatch = MAP_ITEM_SCOPE_RE.exec(scopePrefix);
          if (mapMatch) {
            const mapScope = mapMatch[1]!;
            const itemIdx = Number(mapMatch[2]!);
            let itemMap = mapItemCalls.get(mapScope);
            if (!itemMap) {
              itemMap = new Map();
              mapItemCalls.set(mapScope, itemMap);
            }
            let callSet = itemMap.get(itemIdx);
            if (!callSet) {
              callSet = new Set();
              itemMap.set(itemIdx, callSet);
            }
            callSet.add(call.id);
            mapCallMeta.set(call.id, { mapScope, itemIdx });
            const prevPeak = mapPeakItems.get(mapScope) ?? 0;
            if (itemMap.size > prevPeak) mapPeakItems.set(mapScope, itemMap.size);
          }
        }
        const needsSeq =
          SEQ_ADVANCING_OPS.has(op) ||
          (op !== "wf:phase_end" && op !== "wf:step_save" && (payload.stepKey === undefined || payload.stepKey === null));
        const reservedIdx = needsSeq ? nextScopeSeq(scopePrefix) : undefined;

        if (bufferedCallIds.has(call.id) || deliveredCallIds.has(call.id)) {
          if (!CONTROL_OPS.has(op)) cachedSteps++;
          drainReady();
          return;
        }

        if (replaying) {
          const entry = journalByCallId.get(call.id);
          if (!entry) {
            heldCalls.push({ call, op, payload, scopePrefix, reservedIdx });
            return;
          }
          matchedReplayCallIds.add(call.id);
          pendingPreps++;
          void prepareCall(call, op, payload, scopePrefix, reservedIdx)
            .then((prepared) => {
              pendingPreps--;
              if (stopped || run?.finished) return;
              if (prepared.prepError) {
                if (entry.errorCode && entry.errorCode === prepared.prepError.code) {
                  const outcome = entry.outcome ?? entry.loadOutcome!();
                  bufferResult(entry.deliverySeq, call.id, entry.deliveredAt, outcome, entry.errorCode);
                  replayProgressCheck?.();
                  return;
                }
                matchedReplayCallIds.delete(call.id);
                failAttempt("workflow_replay_divergence", prepared.prepError.message);
                return;
              }
              if (entry.isControl !== prepared.isControl) {
                matchedReplayCallIds.delete(call.id);
                failAttempt(
                  "workflow_replay_divergence",
                  `Workflow diverged on replay at call #${call.id} (${op}): control flag mismatch`,
                );
                return;
              }
              if (!entry.isControl && prepared.stepKey !== entry.stepKey) {
                matchedReplayCallIds.delete(call.id);
                failAttempt(
                  "workflow_replay_divergence",
                  `Workflow diverged on replay at call #${call.id}: expected ${entry.stepKey}, got ${prepared.stepKey}`,
                );
                return;
              }
              if (entry.isControl) {
                if (entry.ctrlOp && entry.ctrlOp !== op) {
                  matchedReplayCallIds.delete(call.id);
                  failAttempt(
                    "workflow_replay_divergence",
                    `Workflow diverged on replay at call #${call.id}: expected ${entry.ctrlOp}, got ${op}`,
                  );
                  return;
                }
                if (op === "wf:step_check" && entry.ctrlStepKey && entry.ctrlStepKey !== prepared.targetStepKey) {
                  matchedReplayCallIds.delete(call.id);
                  failAttempt(
                    "workflow_replay_divergence",
                    `Workflow diverged on replay at step check #${call.id}: expected ${entry.ctrlStepKey}, got ${prepared.targetStepKey}`,
                  );
                  return;
                }
              }
              if (!entry.isControl || (op === "wf:step_check" && entry.ctrlFound)) {
                cachedSteps++;
              }
              if (op === "wf:phase_begin" && entry.ctrlPhase) {
                callbacks.restoreOpenPhase?.(entry.ctrlPhase);
              } else if (op === "wf:phase_end") {
                callbacks.restoreClosedPhase?.(String(payload.phaseId ?? ""), String(payload.startedEventId ?? ""));
              }
              const outcome = entry.outcome ?? entry.loadOutcome!();
              bufferResult(entry.deliverySeq, call.id, entry.deliveredAt, outcome, entry.errorCode);
              replayProgressCheck?.();
            })
            .catch((err) => {
              pendingPreps--;
              failAttempt("workflow_replay_divergence", err instanceof Error ? err.message : String(err));
            });
          return;
        }

        pendingPreps++;
        void prepareCall(call, op, payload, scopePrefix, reservedIdx)
          .then((prepared) => {
            pendingPreps--;
            if (stopped || run?.finished) return;
            return executeLivePrepared(prepared);
          })
          .catch((err) => {
            pendingPreps--;
            failAttempt("workflow_failed", err instanceof Error ? err.message : String(err));
          });
      },
      onIdle: (seq, issued) => {
        if (stopped || run?.finished) return;
        lastIdleSeq = seq;
        lastIdleIssued = issued;
        if (replaying) {
          replayProgressCheck?.();
        } else {
          if (
            pendingPreps === 0 &&
            pendingHostFinalizations === 0 &&
            heldCalls.length === 0 &&
            ready.size === 0 &&
            lastIdleSeq === deliveredSeq &&
            lastIdleIssued === vmIssued &&
            callbacks.onMapPoolDrained
          ) {
            const drainedCallIds: number[] = [];
            for (const [mapScope, itemMap] of mapItemCalls) {
              const peak = mapPeakItems.get(mapScope) ?? 0;
              if (peak >= 2 && itemMap.size > 0 && itemMap.size < peak) {
                for (const callSet of itemMap.values()) {
                  for (const id of callSet) drainedCallIds.push(id);
                }
              }
            }
            if (drainedCallIds.length > 0) {
              callbacks.onMapPoolDrained(drainedCallIds);
            }
          }
          parkBarrierCheck?.();
        }
      },
    });

    sandboxConfig.onDeliveryHandle?.({
      bufferResult,
      resumeParkedTool(waitId, envelope) {
        if (stopped || run?.finished) return;
        const callId = parkedByWaitId.get(waitId);
        if (callId === undefined) return;
        const entry = parkedCalls.get(callId);
        parkedByWaitId.delete(waitId);
        parkedCalls.delete(callId);
        if (!entry) return;
        void executeLivePrepared(entry.prepared, envelope);
      },
    });

    const outcome = await run.result;
    const logs = outcome.output
      .filter((item): item is { type: "text"; text: string; console?: true } => item.type === "text")
      .map((item) => item.text);

    if (
      abortReasonCode === "workflow_budget_exceeded" ||
      abortReasonCode === "workflow_runtime_incompatible" ||
      abortReasonCode === "workflow_replay_divergence" ||
      abortReasonCode === "workflow_park_limit_exceeded" ||
      abortReasonCode === "mcp_task_limit_exceeded" ||
      abortReasonCode === "workflow_failed"
    ) {
      return makeSummary("failed", { code: abortReasonCode, message: abortReasonMessage }, { logs });
    }
    if (abortReasonCode === "workflow_stopped") {
      return makeSummary("stopped", null, { logs });
    }
    if (parkedByBarrier || (sandboxConfig.parkSignal?.aborted && abortReasonCode !== "workflow_timeout")) {
      return makeSummary("parked", null, { logs });
    }

    const completedSeq = outcome.during?.seq ?? deliveredSeq;
    // Concurrent combinators (wf.parallel / Promise.all / Promise.race) can end the script
    // inside `run.deliver(completedSeq)` while sibling journaled calls are already issued.
    const skippedOnlyIssuedInFlight =
      outcome.during?.seq !== undefined &&
      completedSeq > 0 &&
      journal.slice(completedSeq).every((entry) => matchedReplayCallIds.has(entry.callId));
    if (journal.length > 0 && completedSeq < journal.length && !skippedOnlyIssuedInFlight) {
      return makeSummary("failed", {
        code: "workflow_replay_divergence",
        message: `Workflow script diverged on replay: ended after ${completedSeq} of ${journal.length} journaled deliveries`,
      }, { logs });
    }

    if (!outcome.ok) {
      const msg = outcome.error.message;
      let hostError: { code: string; message: string } | undefined;
      for (const [errMsg, info] of hostErrorByMessage) {
        if (errMsg ? msg.includes(errMsg) : msg === "") {
          hostError = info;
          break;
        }
      }
      const error =
        hostError ?? {
          code:
            abortReasonCode === "workflow_timeout"
              ? "workflow_timeout"
              : msg.includes("workflow_child_limit_exceeded")
                ? "workflow_child_limit_exceeded"
                : msg.includes("workflow_budget_exceeded")
                  ? "workflow_budget_exceeded"
                  : "workflow_failed",
          message: msg,
        };
      return makeSummary("failed", error, { logs });
    }

    return makeSummary("completed", null, { result: outcome.value ?? null, logs });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (abortReasonCode === "workflow_stopped") {
      return makeSummary("stopped", null);
    }
    if (
      abortReasonCode === "workflow_budget_exceeded" ||
      abortReasonCode === "workflow_runtime_incompatible" ||
      abortReasonCode === "workflow_replay_divergence" ||
      abortReasonCode === "workflow_park_limit_exceeded" ||
      abortReasonCode === "mcp_task_limit_exceeded" ||
      abortReasonCode === "workflow_failed"
    ) {
      return makeSummary("failed", { code: abortReasonCode, message: abortReasonMessage });
    }
    if (parkedByBarrier || (sandboxConfig.parkSignal?.aborted && abortReasonCode !== "workflow_timeout")) {
      return makeSummary("parked", null);
    }
    return makeSummary("failed", {
      code: abortReasonCode === "workflow_timeout" ? "workflow_timeout" : "workflow_failed",
      message,
    });
  } finally {
    sandboxConfig.signal?.removeEventListener("abort", onExternalAbort);
    deadline.signal.removeEventListener("abort", onDeadlineAbort);
    sandboxConfig.parkSignal?.removeEventListener("abort", onParkAbort);
    clock.stop();
    clearTimeout(wallTimer);
  }
}
