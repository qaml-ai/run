import {
  RemoteCodemodeSandbox,
  type CodemodeRemote,
  type CodemodeTool,
} from "@earendil-works/pi-codemode/portable";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { sha256Hex } from "./crypto.ts";
import { InternalDefectError } from "./effect/errors.ts";
import type { Env } from "./types.ts";

export interface WorkflowHostCallbacks {
  getCachedStep(scope: string, stepKey: string): unknown | undefined;
  putCachedStep(scope: string, stepKey: string, value: unknown): void;
  runAgentStep(prompt: string, opts?: Record<string, unknown>): Promise<unknown>;
  runBashStep(command: string, opts?: Record<string, unknown>): Promise<unknown>;
  runCommitStep(message: string): Promise<unknown>;
  runToolStep(toolName: string, args: Record<string, unknown>): Promise<unknown>;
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
}

export interface WorkflowSandboxConfig {
  env?: Pick<Env, "CODEMODE_SANDBOX">;
  instanceName?: string;
  remote?: () => CodemodeRemote;
  timeoutMs?: number;
  interruptBudget?: number;
  memoryLimitBytes?: number;
}

/** The longest one `wf.sleep` call waits. */
export const WF_SLEEP_MAX_MS = 10_000;

const WF_STEP_ENVELOPE_KEY = "__camelrun_wf_step_v1__";

interface WorkflowStepEnvelope {
  [WF_STEP_ENVELOPE_KEY]: true;
  value: unknown;
  /** Legacy pre-R7 field; no longer written or applied since scopes have independent counters. */
  endSeq?: number;
}

function isWorkflowStepEnvelope(value: unknown): value is WorkflowStepEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>)[WF_STEP_ENVELOPE_KEY] === true
  );
}

export async function executeAgentWorkflow(
  workflowId: string,
  scope: string,
  code: string,
  callbacks: WorkflowHostCallbacks,
  sandboxConfig: WorkflowSandboxConfig = {},
): Promise<WorkflowExecutionSummary> {
  return Effect.runPromise(executeAgentWorkflowEffect(workflowId, scope, code, callbacks, sandboxConfig));
}

export const executeAgentWorkflowEffect = Effect.fn("AgentWorkflow.execute")(function*(
  workflowId: string,
  scope: string,
  code: string,
  callbacks: WorkflowHostCallbacks,
  sandboxConfig: WorkflowSandboxConfig = {},
): Effect.fn.Return<WorkflowExecutionSummary> {
  const scopeSeqs = new Map<string, number>();
  let stepsExecuted = 0;
  let cachedSteps = 0;
  const runHost = Effect.runPromiseWith(yield* Effect.context<never>());

  const normalizeScopePrefix = (raw: unknown): string => (typeof raw === "string" ? raw : "");

  const nextScopeSeq = (scopePrefix: string): number => {
    const seq = scopeSeqs.get(scopePrefix) ?? 0;
    scopeSeqs.set(scopePrefix, seq + 1);
    return seq;
  };

  const computeStepKey = Effect.fn("AgentWorkflow.computeStepKey")(function*(
    scopePrefix: string,
    kind: string,
    payload: unknown,
  ) {
    const idx = nextScopeSeq(scopePrefix);
    const hash = yield* Effect.tryPromise({
      try: () => sha256Hex(JSON.stringify(payload ?? null)),
      catch: (cause) => cause,
    });
    const digest = hash.slice(0, 16);
    const localKey = `s${idx}:${kind}:${digest}`;
    return {
      stepKey: scopePrefix ? `${scopePrefix}/${localKey}` : localKey,
      stepScope: scopePrefix ? `${scopePrefix}/s${idx}` : `s${idx}`,
    };
  });

  const runCached = Effect.fn("AgentWorkflow.runCached")(function*<T>(
    scopePrefix: string,
    kind: string,
    keyPayload: unknown,
    compute: Effect.Effect<T, unknown>,
  ): Effect.fn.Return<T, unknown> {
    const { stepKey } = yield* computeStepKey(scopePrefix, kind, keyPayload);
    const cached = callbacks.getCachedStep(scope, stepKey);
    if (cached !== undefined) {
      cachedSteps++;
      return cached as T;
    }
    const fresh = yield* compute;
    callbacks.putCachedStep(scope, stepKey, fresh);
    stepsExecuted++;
    return fresh;
  });

  const hostPromise = <T>(run: () => Promise<T>) =>
    Effect.tryPromise({ try: async () => run(), catch: (cause) => cause });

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

  const hostCall = Effect.fn("AgentWorkflow.hostCall")(function*(rawArgs: unknown): Effect.fn.Return<unknown, unknown> {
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
      return yield* runCached(scopePrefix, "agent", { prompt, opts },
        hostPromise(() => callbacks.runAgentStep(prompt, opts)),
      );
    }

    if (op === "wf:bash") {
      const command = String(payload.command ?? "");
      const opts =
        payload.opts && typeof payload.opts === "object"
          ? (payload.opts as Record<string, unknown>)
          : {};
      return yield* runCached(scopePrefix, "bash", { command, opts },
        hostPromise(() => callbacks.runBashStep(command, opts)),
      );
    }

    if (op === "wf:commit") {
      const message = String(payload.message ?? "workflow checkpoint");
      return yield* runCached(scopePrefix, "commit", { message },
        hostPromise(() => callbacks.runCommitStep(message)),
      );
    }

    if (op === "wf:sleep") {
      // One call waits at most WF_SLEEP_MAX_MS; the script's 120-second sandbox budget bounds the total. The result
      // says how long it really waited, and `requestedMs` when that was more than the maximum.
      const requested = Math.max(0, Number(payload.ms ?? 0) || 0);
      const ms = Math.min(WF_SLEEP_MAX_MS, requested);
      return yield* runCached(scopePrefix, "sleep", { ms }, Effect.gen(function*() {
        const started = yield* Clock.currentTimeMillis;
        if (ms > 0) {
          yield* Effect.sleep(ms);
        }
        const sleptMs = (yield* Clock.currentTimeMillis) - started;
        return requested > ms ? { sleptMs, requestedMs: requested } : { sleptMs };
      }));
    }

    if (op === "wf:tool") {
      const name = String(payload.name ?? "");
      const args =
        payload.args && typeof payload.args === "object"
          ? (payload.args as Record<string, unknown>)
          : {};
      return yield* runCached(scopePrefix, `tool:${name}`, { name, args },
        hostPromise(() => callbacks.runToolStep(name, args)),
      );
    }

    if (op === "wf:parallel_begin") {
      const idx = nextScopeSeq(scopePrefix);
      const parallelScope = scopePrefix ? `${scopePrefix}/p${idx}` : `p${idx}`;
      return { parallelScope };
    }

    if (op === "wf:step_check") {
      const name = String(payload.name ?? "step");
      const { stepKey, stepScope } = yield* computeStepKey(scopePrefix, "custom", { name });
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

    return yield* Effect.fail(new Error(`Unknown workflow host op: ${op}`));
  });

  const wfHostGlobal: CodemodeTool = {
    name: "__wfHostCall",
    spread: true,
    execute: (rawArgs: unknown) => runHost(hostCall(rawArgs)),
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

  const executeSandbox = Effect.tryPromise({
    try: async (): Promise<WorkflowExecutionSummary> => {
      const sandbox = new RemoteCodemodeSandbox({
        remote: resolveRemote,
        globals: [wfHostGlobal],
        timeoutMs: sandboxConfig.timeoutMs ?? 120_000,
        interruptBudget: sandboxConfig.interruptBudget ?? 1_000_000,
        memoryLimitBytes: sandboxConfig.memoryLimitBytes ?? 32 * 1024 * 1024,
      });

      const outcome = await sandbox.execute(wrappedCode);
      const logs = outcome.output
        .filter((item): item is { type: "text"; text: string; console?: true } => item.type === "text")
        .map((item) => item.text);

      if (!outcome.ok) {
        return {
          workflowId,
          scope,
          status: "failed",
          result: null,
          output: null,
          logs,
          stepsExecuted,
          cachedSteps,
          error: { code: "workflow_failed", message: outcome.error.message },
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
    },
    catch: (cause) => new InternalDefectError({
      code: "workflow_failed",
      message: cause instanceof Error ? cause.message : String(cause),
      cause,
    }),
  });
  return yield* executeSandbox.pipe(Effect.catch((failure) => Effect.succeed({
    workflowId,
    scope,
    status: "failed",
    result: null,
    output: null,
    logs: [],
    stepsExecuted,
    cachedSteps,
    error: { code: failure.code, message: failure.message },
  } satisfies WorkflowExecutionSummary)));
});
