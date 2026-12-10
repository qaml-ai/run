/**
 * Remote isolated codemode extension for CamelRun v2 (`camelrun-v2-prod`).
 *
 * INVARIANT: This module MUST ONLY import `RemoteCodemodeSandbox` from
 * `@earendil-works/pi-codemode/portable`. It MUST NEVER import
 * `@earendil-works/pi-codemode/cloudflare` or `quickjs-wasi`, ensuring that
 * `quickjs.wasm` (623 KiB) stays exclusively inside the dedicated
 * `camelrun-v2-codemode-sandbox` Worker.
 */
import { withAbortSignal, type Context } from "@earendil-works/chord/context";
import {
  RemoteCodemodeSandbox,
  type CodemodeRemote,
  type CodemodeRun,
  type CodemodeRunOptions,
  type CodemodeSandboxBase,
} from "@earendil-works/pi-codemode/portable";
import {
  CODEMODE_TOOL_NAME,
  createCodemodeExtension,
  createCodemodeTool,
  type CodemodeGlobal,
  type CodemodeToolInput,
  type CodemodeToolOptions,
} from "@earendil-works/pi-durable/codemode";
import {
  defineDoc,
  LiveDoc,
  type DocumentWatch,
  type Extension,
  type JsonObject,
  type LiveState,
  type PromptInput,
  type PromptSection,
  type TaskId,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  isClassAParkedCall,
  type CodemodeParkBarrierPredicate,
} from "../lib/codemode-park-policy.ts";
import { logEvent } from "../lib/reliable.ts";
import type { Env } from "../types.ts";

export const DEFAULT_CODEMODE_INTERRUPT_BUDGET = 500_000;
export const DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;

export interface CamelRunCodemodeOptions {
  /** Worker env carrying the `CODEMODE_SANDBOX` cross-worker Durable Object binding. */
  env?: Pick<Env, "CODEMODE_SANDBOX">;
  /** Durable Object instance name (e.g. `${agentId}:${conversationId}`), or factory returning it. */
  instanceName?: string | (() => string);
  /**
   * Optional remote stub factory (e.g. for Miniflare multi-worker or in-process tests).
   * When omitted, resolves `env.CODEMODE_SANDBOX.getByName(instanceName)`.
   */
  remote?: () => CodemodeRemote;
  /** Interrupt polls budget per script execution (default 500,000). */
  interruptBudget?: number;
  /** Maximum QuickJS heap memory in bytes (default 32 MiB). */
  memoryLimitBytes?: number;
  /** Estimated token budget for inline tool declarations in the `codemode` prompt section. */
  inlineBudget?: number;
  /** Whether to expose `models.*` inside codemode scripts (default `false`). */
  models?: boolean;
  /** Optional host globals exposed to scripts. */
  globals?: readonly CodemodeGlobal[];
  /**
   * Barrier predicate deciding when an outstanding nested call allows the outer `codemode` tool
   * to park and tear down its sandbox (default: Class A `isClassAParkedCall`).
   */
  shouldParkNestedCall?: CodemodeParkBarrierPredicate;
  /** Optional active-execution budget in ms, excluding parked wait time. */
  maxActiveMs?: number;
}

type CodemodeParkCheckpoint = { activeMs: number };

const CodemodeRunReadDoc = defineDoc<{ result?: JsonObject }>({
  kind: "pi.codemode.run",
  version: 1,
  scope: "task",
  initial: () => ({}),
  checkpointWhen: () => false,
});

export function createCamelRunCodemodeSandbox(
  options: CamelRunCodemodeOptions,
): RemoteCodemodeSandbox {
  const resolveRemote = (): CodemodeRemote => {
    if (options.remote) {
      return options.remote();
    }
    const binding = options.env?.CODEMODE_SANDBOX;
    if (!binding) {
      throw new Error(
        "CODEMODE_SANDBOX Durable Object binding is not configured on this Worker",
      );
    }
    const name =
      typeof options.instanceName === "function"
        ? options.instanceName()
        : options.instanceName || "default";
    return binding.getByName(name) as unknown as CodemodeRemote;
  };

  return new RemoteCodemodeSandbox({
    remote: resolveRemote,
    interruptBudget: options.interruptBudget ?? DEFAULT_CODEMODE_INTERRUPT_BUDGET,
    memoryLimitBytes: options.memoryLimitBytes ?? DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES,
  });
}

export function createCamelRunCodemodeExtension(
  options: CamelRunCodemodeOptions,
): Extension {
  const sandbox = createCamelRunCodemodeSandbox(options);
  const baseToolOptions: Omit<CodemodeToolOptions, "sandbox"> = {
    models: options.models ?? false,
    ...(options.inlineBudget !== undefined ? { inlineBudget: options.inlineBudget } : {}),
    ...(options.globals ? { globals: options.globals } : {}),
  };
  const extension = createCodemodeExtension({ sandbox, ...baseToolOptions });
  const shouldPark = options.shouldParkNestedCall ?? isClassAParkedCall;

  // Replace `extension.tools[0]` directly (never `wrapTool`, whose `composites` check forbids outer parks).
  const tools = extension.tools?.map((tool) =>
    tool.name === CODEMODE_TOOL_NAME
      ? ({
          ...tool,
          execute: (args, api, context) =>
            executeParkableCodemode(args as CodemodeToolInput, api, context, {
              sandbox,
              baseToolOptions,
              shouldPark,
              ...(options.maxActiveMs !== undefined ? { maxActiveMs: options.maxActiveMs } : {}),
            }),
        } as ToolRegistration)
      : tool,
  );
  return {
    ...extension,
    ...(tools ? { tools } : {}),
    sections: extension.sections?.map((s) => (s.key === CODEMODE_TOOL_NAME ? gateCodemodeSection(s) : s)),
  };
}

function parseVmCallId(key: string | undefined): number | undefined {
  if (!key || !key.startsWith("c")) return undefined;
  const id = Number(key.slice(1));
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

function logIfResumeIncompatible(result: ToolExecutionResult | ToolPark, api: ToolExecutionApi): void {
  if (result.kind !== undefined || result.isError !== true) return;
  const first = result.output?.[0];
  if (first?.type === "text" && first.text.startsWith("The script cannot resume:")) {
    logEvent("codemode_resume_incompatible", { taskId: api.taskId, callId: api.callId });
  }
}

async function executeParkableCodemode(
  args: CodemodeToolInput,
  api: ToolExecutionApi,
  context: Context,
  opts: {
    sandbox: RemoteCodemodeSandbox;
    baseToolOptions: Omit<CodemodeToolOptions, "sandbox">;
    shouldPark: CodemodeParkBarrierPredicate;
    maxActiveMs?: number;
  },
): Promise<ToolExecutionResult | ToolPark> {
  const checkpointActiveMs = (api.checkpoint as CodemodeParkCheckpoint | undefined)?.activeMs;
  const priorActiveMs =
    typeof checkpointActiveMs === "number" && Number.isFinite(checkpointActiveMs) && checkpointActiveMs >= 0
      ? checkpointActiveMs
      : 0;
  const attemptStartedAt = api.now();
  if (opts.maxActiveMs !== undefined && priorActiveMs >= opts.maxActiveMs) {
    const existing = await api.snapshot(CodemodeRunReadDoc, api.taskId, context);
    if (existing?.result !== undefined) {
      const existingResult = existing.result as unknown as ToolExecutionResult;
      logIfResumeIncompatible(existingResult, api);
      return existingResult;
    }
    return {
      output: [{ type: "text", text: `Script exceeded active execution time limit (${opts.maxActiveMs}ms).` }],
      isError: true,
    };
  }

  const innerController = new AbortController();
  const innerContext = withAbortSignal(innerController.signal, context);
  const watchController = new AbortController();
  const watchContext = withAbortSignal(watchController.signal, context);

  const unansweredCalls = new Set<number>();
  const activeNested = new Map<number, { taskId: TaskId; toolName: string; startedAt: number }>();
  const pendingCommits = new Set<Promise<unknown>>();
  let vmIssued = 0;
  let deliveredSeq = 0;
  let lastIdleSeq = -1;
  let lastIdleIssued = -1;
  let pendingAdmissions = 0;
  let inFlightCommits = 0;
  let stateVersion = 0;
  let finished = false;
  let parked = false;
  let parkedTaskIds: TaskId[] = [];
  let barrierInFlight: Promise<void> | undefined;
  let recheckNeeded = false;
  let liveWatch: DocumentWatch<Readonly<LiveState>> | undefined;
  let liveWatchAttached = false;
  let liveWatchPromise: Promise<void> | undefined;

  const isBarrierReadySync = (): boolean =>
    !finished &&
    !parked &&
    !innerController.signal.aborted &&
    !context.abortSignal?.aborted &&
    inFlightCommits === 0 &&
    pendingAdmissions === 0 &&
    lastIdleSeq === deliveredSeq &&
    lastIdleIssued === vmIssued &&
    unansweredCalls.size > 0 &&
    unansweredCalls.size === activeNested.size &&
    [...unansweredCalls].every((id) => activeNested.has(id));

  const runBarrierCheck = async (): Promise<void> => {
    while (isBarrierReadySync()) {
      recheckNeeded = false;
      const epoch = stateVersion;
      const entries = [...activeNested.values()];
      let records: Awaited<ReturnType<ToolExecutionApi["getTask"]>>[];
      try {
        records = await Promise.all(entries.map((entry) => api.getTask(entry.taskId, watchContext)));
      } catch {
        return;
      }
      if (epoch !== stateVersion || !isBarrierReadySync()) {
        if (recheckNeeded || isBarrierReadySync()) continue;
        return;
      }
      const now = api.now();
      const allParked = entries.every((entry, i) =>
        opts.shouldPark({
          taskId: entry.taskId,
          toolName: entry.toolName,
          status: records[i]?.state.status,
          abortRequested: records[i]?.abortRequested === true,
          startedAt: entry.startedAt,
          now,
        }),
      );
      if (allParked) {
        parkedTaskIds = entries.map((entry) => entry.taskId);
        parked = true;
        innerController.abort(new Error("codemode_park"));
        return;
      }
      if (!recheckNeeded) break;
    }
  };

  const scheduleBarrierCheck = (): void => {
    if (finished || parked) return;
    if (barrierInFlight) {
      recheckNeeded = true;
      return;
    }
    if (!isBarrierReadySync()) return;
    barrierInFlight = runBarrierCheck().finally(() => {
      barrierInFlight = undefined;
      if (recheckNeeded && !finished && !parked) {
        recheckNeeded = false;
        scheduleBarrierCheck();
      }
    });
  };

  const attachLiveWatch = (): void => {
    if (liveWatchAttached || liveWatchPromise || finished || parked) return;
    liveWatchPromise = api
      .watchDoc(LiveDoc, api.conversationId, watchContext)
      .then(async (watch) => {
        if (!watch) return;
        if (finished || parked || watchController.signal.aborted) {
          await watch.stop().catch(() => {});
          return;
        }
        liveWatch = watch;
        liveWatchAttached = true;
        watch.start(async (call) => {
          if (call.kind !== "value" || activeNested.size === 0 || finished || parked) return;
          const slots = call.value.nestedTools;
          if (!slots?.length) return;
          const tracked = new Set([...activeNested.values()].map((entry) => entry.taskId));
          if (slots.some((slot) => tracked.has(slot.taskId) && (slot.status === "sleeping" || slot.status === "waiting"))) {
            scheduleBarrierCheck();
          }
        });
        scheduleBarrierCheck();
      })
      .catch(() => {})
      .finally(() => {
        liveWatchPromise = undefined;
      });
  };

  const instrumentedSandbox = {
    start(code: string, runOptions: CodemodeRunOptions): CodemodeRun {
      const innerRun = opts.sandbox.start(code, {
        ...runOptions,
        onCall(call) {
          unansweredCalls.add(call.id);
          vmIssued = Math.max(vmIssued, call.id);
          stateVersion++;
          runOptions.onCall(call);
        },
        onIdle(seq, issued) {
          lastIdleSeq = seq;
          lastIdleIssued = issued;
          stateVersion++;
          runOptions.onIdle?.(seq, issued);
          scheduleBarrierCheck();
        },
      });
      return {
        get result() {
          return innerRun.result;
        },
        get finished() {
          return innerRun.finished;
        },
        deliver(seq, now, id, outcome) {
          unansweredCalls.delete(id);
          deliveredSeq = Math.max(deliveredSeq, seq);
          stateVersion++;
          innerRun.deliver(seq, now, id, outcome);
        },
      };
    },
  } as CodemodeSandboxBase;

  const wrappedApi: ToolExecutionApi = {
    ...api,
    commit(change, commitContext, commitOptions) {
      inFlightCommits++;
      stateVersion++;
      const promise = api.commit(change, commitContext, commitOptions);
      pendingCommits.add(promise);
      return promise.finally(() => {
        pendingCommits.delete(promise);
        inFlightCommits--;
        stateVersion++;
        if (inFlightCommits === 0) scheduleBarrierCheck();
      });
    },
    executeTool: ((name, toolArgs, callContext, execOpts) => {
      if (execOpts?.wait === false) {
        return api.executeTool(name, toolArgs, callContext, execOpts);
      }
      return (async () => {
        const vmCallId = parseVmCallId(execOpts?.key);
        pendingAdmissions++;
        stateVersion++;
        let nested;
        try {
          // Admit with the outer context so aborting innerController only cancels our waiter.
          nested = await api.executeTool(name, toolArgs, context, { ...execOpts, wait: false });
        } finally {
          pendingAdmissions--;
          stateVersion++;
        }
        if (!liveWatchAttached) attachLiveWatch();
        if (vmCallId !== undefined) {
          activeNested.set(vmCallId, { taskId: nested.taskId, toolName: name, startedAt: api.now() });
          stateVersion++;
          scheduleBarrierCheck();
        }
        try {
          return await nested.result(callContext);
        } finally {
          if (vmCallId !== undefined) {
            activeNested.delete(vmCallId);
            stateVersion++;
          }
        }
      })();
    }) as ToolExecutionApi["executeTool"],
  };

  attachLiveWatch();
  await liveWatchPromise;

  const baseTool = createCodemodeTool({ sandbox: instrumentedSandbox, ...opts.baseToolOptions });
  try {
    const result = await baseTool.execute(args, wrappedApi, innerContext);
    logIfResumeIncompatible(result, api);
    return result;
  } catch (error) {
    // Test signal.aborted (not error instanceof) because in-flight call rejection can throw first.
    if (!parked || !innerController.signal.aborted || context.abortSignal?.aborted || parkedTaskIds.length === 0) {
      throw error;
    }
    if (pendingCommits.size > 0) {
      await Promise.allSettled(pendingCommits);
    }
    // A divergence or fingerprint mismatch that wrote CodemodeRunDoc.result must return that result, not park.
    const runDoc = await api.snapshot(CodemodeRunReadDoc, api.taskId, context);
    if (runDoc?.result !== undefined) {
      const decidedResult = runDoc.result as unknown as ToolExecutionResult;
      logIfResumeIncompatible(decidedResult, api);
      return decidedResult;
    }
    const activeMs = priorActiveMs + Math.max(0, api.now() - attemptStartedAt);
    return {
      kind: "wait",
      on: parkedTaskIds,
      policy: "any",
      checkpoint: { activeMs },
    };
  } finally {
    finished = true;
    watchController.abort();
    await liveWatchPromise;
    await liveWatch?.stop().catch(() => {});
    await barrierInFlight?.catch(() => {});
  }
}

/**
 * The model is told only about tools it has. pi's `codemode` section renders whenever the extension is selected, and
 * lists every selected extension's namespace "also before it has any tools" (pi-durable `Extension.namespace`). Every
 * camelRun agent selects every installed extension, so an agent without the codemode tool, or with no tools at all,
 * read "Tools scripts can call (`await tools.<name>(args)`)" followed by `## coding` ("run bash commands"), `## repo`,
 * `## browser`, `## delegate` and `## skills`, and models answered with made-up `await tools.coding({cmd: ...})` calls.
 *
 * Gated: the section renders only when the request offers the codemode tool, and then names only the namespaces with
 * at least one tool a script can call (deferred ones included: `searchTools()` finds those).
 */
export function gateCodemodeSection<T extends PromptSection>(section: T): T {
  return {
    ...section,
    render(input: PromptInput, context: Parameters<PromptSection["render"]>[1]) {
      if (!input.agent.tools.some((tool) => tool.name === CODEMODE_TOOL_NAME)) return undefined;
      const callable = new Set(input.agent.callable.map((tool) => tool.name));
      const extensions = input.agent.extensions.map((ext) =>
        ext.namespace !== undefined && !(ext.tools ?? []).some((tool) => callable.has(tool.name))
          ? { ...ext, namespace: undefined }
          : ext,
      );
      return section.render({ ...input, agent: { ...input.agent, extensions } }, context);
    },
  };
}
