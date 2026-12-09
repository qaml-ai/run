import {
  RemoteCodemodeSandbox,
  type CodemodeRemote,
  type CodemodeTool,
} from "@earendil-works/pi-codemode/portable";
import { sha256Hex } from "./crypto.ts";
import type { Env } from "./types.ts";

export interface WorkflowStepMeta {
  /** Durable replay scope for this workflow (`wf:<idempotencyKey>` or `wf:<workflowId>`). */
  scope: string;
  /** Deterministic per-scope step cache key (`s0:agent:...`, `p0.b1/s0:tool:...`). */
  stepKey: string;
  /** Deterministic hex digest of `(scope, stepKey)` for downstream idempotency/reattachment. */
  idempotencyKey: string;
}

export interface WorkflowHostCallbacks {
  getCachedStep(scope: string, stepKey: string): unknown | undefined;
  putCachedStep(scope: string, stepKey: string, value: unknown): void;
  deleteCachedStep?(scope: string, stepKey: string): void;
  runAgentStep(prompt: string, opts?: Record<string, unknown>, meta?: WorkflowStepMeta): Promise<unknown>;
  runBashStep(command: string, opts?: Record<string, unknown>, meta?: WorkflowStepMeta): Promise<unknown>;
  runCommitStep(message: string, meta?: WorkflowStepMeta): Promise<unknown>;
  runToolStep(toolName: string, args: Record<string, unknown>, signal?: AbortSignal, meta?: WorkflowStepMeta): Promise<unknown>;
}

export interface WorkflowExecutionSummary {
  workflowId: string;
  scope: string;
  status: "completed" | "failed";
  result: unknown;
  output: unknown;
  logs: string[];
  stepsExecuted: number;
  cachedSteps: number;
  error: { code: string; message: string } | null;
}

/** A workflow as `POST`/`GET /v2/agents/:id/workflows` answer it: `running` until the script ends. */
export interface WorkflowRecord extends Omit<WorkflowExecutionSummary, "status"> {
  status: "running" | "completed" | "failed";
  startedAt: number;
  endedAt: number | null;
  /** How many times the agent automatically resumed this workflow after a restart (0 if it never restarted). */
  resumeCount: number;
  /** Epoch milliseconds of the most recent automatic resume, or null if never resumed. */
  resumedAt: number | null;
}

export interface WorkflowSandboxConfig {
  env?: Pick<Env, "CODEMODE_SANDBOX">;
  instanceName?: string;
  remote?: () => CodemodeRemote;
  /** The script's own time (WF_SCRIPT_MAX_MS by default); tests set less. */
  timeoutMs?: number;
  /** A whole workflow's remaining time (WF_MAX_WALL_MS by default); tests set less. */
  maxWallMs?: number;
  /** Total wall-clock limit reported in timeout errors when `maxWallMs` is the remaining slice after a resume. */
  reportedMaxWallMs?: number;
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

  async step<T>(fn: () => Promise<T>): Promise<T> {
    if (this.inFlight++ === 0) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.usedMs += Date.now() - this.since;
    }
    try {
      return await fn();
    } finally {
      if (--this.inFlight === 0) {
        this.since = Date.now();
        this.arm();
      }
    }
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.inFlight = Number.POSITIVE_INFINITY;
  }
}

const WF_STEP_ENVELOPE_KEY = "__camelrun_wf_step_v1__";
const WF_INFLIGHT_ENVELOPE_KEY = "__camelrun_wf_inflight_v1__";

interface WorkflowStepEnvelope {
  [WF_STEP_ENVELOPE_KEY]: true;
  value: unknown;
  /** Legacy pre-R7 field; no longer written or applied since scopes have independent counters. */
  endSeq?: number;
}

interface WorkflowInflightEnvelope {
  [WF_INFLIGHT_ENVELOPE_KEY]: true;
  kind: "bash";
  startedAt: number;
  workflowId: string;
}

function isWorkflowStepEnvelope(value: unknown): value is WorkflowStepEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>)[WF_STEP_ENVELOPE_KEY] === true
  );
}

function isWorkflowInflightEnvelope(value: unknown): value is WorkflowInflightEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>)[WF_INFLIGHT_ENVELOPE_KEY] === true
  );
}

export async function executeAgentWorkflow(
  workflowId: string,
  scope: string,
  code: string,
  callbacks: WorkflowHostCallbacks,
  sandboxConfig: WorkflowSandboxConfig = {},
): Promise<WorkflowExecutionSummary> {
  const scopeSeqs = new Map<string, number>();
  let stepsExecuted = 0;
  let cachedSteps = 0;
  let structuredHostError: { code: string; message: string } | null = null;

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
  ): Promise<{ stepKey: string; stepScope: string; idempotencyKey: string }> => {
    const idx = nextScopeSeq(scopePrefix);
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

  const runCached = async <T>(
    scopePrefix: string,
    kind: string,
    keyPayload: unknown,
    compute: (meta: WorkflowStepMeta) => Promise<T>,
  ): Promise<T> => {
    const { stepKey, idempotencyKey } = await computeStepKey(scopePrefix, kind, keyPayload);
    const cached = callbacks.getCachedStep(scope, stepKey);
    if (cached !== undefined && !isWorkflowInflightEnvelope(cached)) {
      cachedSteps++;
      return cached as T;
    }
    const fresh = await compute({ scope, stepKey, idempotencyKey });
    callbacks.putCachedStep(scope, stepKey, fresh);
    stepsExecuted++;
    return fresh;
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

  const wfHostGlobal: CodemodeTool = {
    name: "__wfHostCall",
    spread: true,
    async execute(rawArgs: unknown): Promise<unknown> {
      const tuple = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
      const op = String(tuple[0] ?? "");
      const payload =
        tuple[1] && typeof tuple[1] === "object" && !Array.isArray(tuple[1])
          ? (tuple[1] as Record<string, unknown>)
          : {};
      const scopePrefix = normalizeScopePrefix(payload.scopePrefix);

      if (op === "wf:agent") {
        const prompt = String(payload.prompt ?? "");
        const opts =
          payload.opts && typeof payload.opts === "object"
            ? (payload.opts as Record<string, unknown>)
            : {};
        return runCached(scopePrefix, "agent", { prompt, opts }, (meta) =>
          clock.step(() => callbacks.runAgentStep(prompt, opts, meta)),
        );
      }

      if (op === "wf:bash") {
        const command = String(payload.command ?? "");
        const opts =
          payload.opts && typeof payload.opts === "object"
            ? (payload.opts as Record<string, unknown>)
            : {};
        const retryOnResume = opts.retryOnResume === true;
        const { retryOnResume: _ignored, ...keyOpts } = opts;
        const { stepKey, idempotencyKey } = await computeStepKey(scopePrefix, "bash", { command, opts: keyOpts });
        const cached = callbacks.getCachedStep(scope, stepKey);
        if (cached !== undefined) {
          if (isWorkflowInflightEnvelope(cached)) {
            if (!retryOnResume) {
              const message =
                "wf.bash step was in flight when the agent restarted and may have partially executed; pass { retryOnResume: true } if the command is idempotent and safe to re-run";
              structuredHostError = { code: "workflow_step_interrupted", message };
              throw new Error(message);
            }
          } else {
            cachedSteps++;
            return cached;
          }
        }
        // Mark in-flight in `step_cache` before running the command so a mid-flight DO restart
        // detects that this bash step already started (at-most-once by default).
        const inflight: WorkflowInflightEnvelope = {
          [WF_INFLIGHT_ENVELOPE_KEY]: true,
          kind: "bash",
          startedAt: Date.now(),
          workflowId,
        };
        callbacks.putCachedStep(scope, stepKey, inflight);
        try {
          const fresh = await clock.step(() =>
            callbacks.runBashStep(command, opts, { scope, stepKey, idempotencyKey }),
          );
          callbacks.putCachedStep(scope, stepKey, fresh);
          stepsExecuted++;
          return fresh;
        } catch (err) {
          // Only leave the in-flight sentinel behind if the DO died mid-command; an in-process
          // error clears it so a later manual retry or caught handler does not misreport a crash.
          callbacks.deleteCachedStep?.(scope, stepKey);
          throw err;
        }
      }

      if (op === "wf:commit") {
        const message = String(payload.message ?? "workflow checkpoint");
        return runCached(scopePrefix, "commit", { message }, (meta) =>
          clock.step(() => callbacks.runCommitStep(message, meta)),
        );
      }

      if (op === "wf:sleep") {
        // One call waits at most WF_SLEEP_MAX_MS; the script's own time (WF_SCRIPT_MAX_MS) bounds the total. The result
        // says how long it really waited, and `requestedMs` when that was more than the maximum.
        const requested = Math.max(0, Number(payload.ms ?? 0) || 0);
        const ms = Math.min(sandboxConfig.sleepMaxMs ?? WF_SLEEP_MAX_MS, requested);
        return runCached(scopePrefix, "sleep", { ms }, async () => {
          const started = Date.now();
          if (ms > 0) {
            await new Promise((r) => setTimeout(r, ms));
          }
          const sleptMs = Date.now() - started;
          return requested > ms ? { sleptMs, requestedMs: requested } : { sleptMs };
        });
      }

      if (op === "wf:tool") {
        const name = String(payload.name ?? "");
        const args =
          payload.args && typeof payload.args === "object"
            ? (payload.args as Record<string, unknown>)
            : {};
        return runCached(scopePrefix, `tool:${name}`, { name, args }, (meta) =>
          clock.step(() => callbacks.runToolStep(name, args, deadline.signal, meta)),
        );
      }

      if (op === "wf:parallel_begin") {
        const idx = nextScopeSeq(scopePrefix);
        const parallelScope = scopePrefix ? `${scopePrefix}/p${idx}` : `p${idx}`;
        return { parallelScope };
      }

      if (op === "wf:step_check") {
        const name = String(payload.name ?? "step");
        const { stepKey, stepScope } = await computeStepKey(scopePrefix, "custom", { name });
        const existing = callbacks.getCachedStep(scope, stepKey);
        if (existing !== undefined) {
          cachedSteps++;
          return {
            found: true,
            stepKey,
            stepScope,
            value: isWorkflowStepEnvelope(existing) ? existing.value : existing,
          };
        }
        return { found: false, stepKey, stepScope };
      }

      if (op === "wf:step_save") {
        const stepKey = String(payload.key ?? "");
        const envelope: WorkflowStepEnvelope = {
          [WF_STEP_ENVELOPE_KEY]: true,
          value: payload.value ?? null,
        };
        callbacks.putCachedStep(scope, stepKey, envelope);
        stepsExecuted++;
        return { saved: true };
      }

      throw new Error(`Unknown workflow host op: ${op}`);
    },
  };

  const wrappedCode = `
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

const __resolveScope = (boundScope) => {
  if (boundScope !== null) return boundScope;
  if (__syncScope !== null) return __syncScope;
  if (__parallelScopeStack.length === 0) {
    return __stepScopeStack.length > 0 ? __stepScopeStack[__stepScopeStack.length - 1] : "";
  }
  const deepestStep = __singleDeepestParallelStep();
  if (deepestStep !== null) return deepestStep;
  return __parallelScopeStack[__parallelScopeStack.length - 1];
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

const __makeWf = (boundScope) => ({
  agent: (prompt, opts = {}) =>
    __wfHostCall("wf:agent", { scopePrefix: __resolveScope(boundScope), prompt: String(prompt), opts }),
  bash: (command, opts = {}) =>
    __wfHostCall("wf:bash", { scopePrefix: __resolveScope(boundScope), command: String(command), opts }),
  commit: (message = "workflow checkpoint") =>
    __wfHostCall("wf:commit", { scopePrefix: __resolveScope(boundScope), message: String(message) }),
  sleep: (ms = 0) =>
    __wfHostCall("wf:sleep", { scopePrefix: __resolveScope(boundScope), ms: Number(ms) || 0 }),
  tool: (name, args = {}) =>
    __wfHostCall("wf:tool", { scopePrefix: __resolveScope(boundScope), name: String(name), args }),
  step: async (name, fn) => {
    const ownerScope = __resolveScope(boundScope);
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
  parallel: async (tasks) => {
    if (!Array.isArray(tasks)) throw new Error("wf.parallel expects an array");
    const ownerScope = __resolveScope(boundScope);
    const began = await __wfHostCall("wf:parallel_begin", { scopePrefix: ownerScope });
    const parallelScope = began.parallelScope;
    __parallelScopeStack.push(parallelScope);
    try {
      const promises = tasks.map((item, idx) => {
        const branchScope = parallelScope + ".b" + idx;
        const branchWf = __makeWf(branchScope);
        if (typeof item === "function") {
          return Promise.resolve().then(() => __withSyncScope(branchScope, () => item(idx, branchWf)));
        }
        if (typeof item === "string") {
          return branchWf.agent(item);
        }
        if (item && typeof item === "object" && "prompt" in item) {
          return branchWf.agent(item.prompt, item);
        }
        return Promise.resolve(item);
      });
      return await Promise.all(promises);
    } finally {
      __parallelScopeStack.pop();
    }
  },
});

const wf = __makeWf(null);
return await (async () => {
${code}
})();
`;

  const scriptMaxMs = sandboxConfig.timeoutMs ?? WF_SCRIPT_MAX_MS;
  const maxWallMs = sandboxConfig.maxWallMs ?? WF_MAX_WALL_MS;
  const reportedMaxWallMs = sandboxConfig.reportedMaxWallMs ?? maxWallMs;
  const deadline = new AbortController();
  const clock = new ScriptClock(scriptMaxMs, () =>
    deadline.abort(
      new Error(
        `Workflow script time limit: the script ran ${scriptMaxMs / 1000} s outside its steps (time inside wf.bash, wf.agent, wf.tool and wf.commit does not count)`,
      ),
    ),
  );
  const wallTimer = setTimeout(
    () => deadline.abort(new Error(`Workflow time limit: the workflow ran ${reportedMaxWallMs / 1000} s, steps included`)),
    maxWallMs,
  );
  try {
    const sandbox = new RemoteCodemodeSandbox({
      remote: resolveRemote,
      globals: [wfHostGlobal],
      // No pi-codemode timeout: its timeout is wall clock, steps included. `deadline` carries both limits.
      timeoutMs: Number.POSITIVE_INFINITY,
      interruptBudget: sandboxConfig.interruptBudget ?? 1_000_000,
      memoryLimitBytes: sandboxConfig.memoryLimitBytes ?? 32 * 1024 * 1024,
    });

    const outcome = await sandbox.execute(wrappedCode, { signal: deadline.signal });
    const logs = outcome.output
      .filter((item): item is { type: "text"; text: string; console?: true } => item.type === "text")
      .map((item) => item.text);

    if (!outcome.ok) {
      const hostError = structuredHostError as { code: string; message: string } | null;
      const error =
        hostError && outcome.error.message.includes(hostError.message)
          ? hostError
          : { code: "workflow_failed", message: outcome.error.message };
      return {
        workflowId,
        scope,
        status: "failed",
        result: null,
        output: null,
        logs,
        stepsExecuted,
        cachedSteps,
        error,
      };
    }

    return {
      workflowId,
      scope,
      status: "completed",
      result: outcome.value ?? null,
      output: outcome.value ?? null,
      logs,
      stepsExecuted,
      cachedSteps,
      error: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      workflowId,
      scope,
      status: "failed",
      result: null,
      output: null,
      logs: [],
      stepsExecuted,
      cachedSteps,
      error: { code: "workflow_failed", message },
    };
  } finally {
    clock.stop();
    clearTimeout(wallTimer);
  }
}
