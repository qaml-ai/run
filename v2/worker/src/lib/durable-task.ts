/**
 * Durable multi-step work that must finish even if the request that asked for it does not: agent deletion today, and
 * the other flows that move onto it (automations, abuse stops, ops rollups).
 *
 * Each deployment selects one engine with the var `DURABLE_TASK_ENGINE` (docs/operations/self-host.md#durable-tasks):
 * - `cloudflare_workflows`: Cloudflare Workflows, through the Worker's `workflows` bindings (`DURABLE_TASKS`).
 *   camelRun's own deploys and the Cloudflare examples.
 * - `durable_object`: camelRun's own engine (`lib/durable-task-do.ts`), one `DurableTaskDO` per instance, driven by
 *   its alarm. The self-host configs (plain workerd, `wrangler dev`, celld), where there are no Workflows.
 *
 * Both run the same classes (`lib/durable-workflow.ts`: a `DurableWorkflow` is a `WorkflowEntrypoint`) with the same
 * step semantics. Nothing is chosen silently: an unset or unknown engine, an engine whose binding is missing, or a
 * config that binds the other engine's pieces too is refused with a named 503 (never run inline in the request), and
 * `/v2/health/deep` reports each task's engine or that error under `durableTasks`.
 *
 * Rules every task follows:
 * - The instance id is deterministic (`durableTaskId`), so one occurrence starts exactly once: a second `start` with
 *   the same id joins the first (`created: false`) instead of running it again.
 * - Durable Objects update lazily (`code_update_strategy: deferred`, up to a day), so a task on new code can reach
 *   an object still on old code. Each step asks the object for its capability first and refuses (retryably) when it
 *   is missing, as `lib/sandbox-policy.ts` does.
 * - Params and step results hold only concrete ids and versioned payloads (`v`), never stubs or whole configs.
 */
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { sha256Hex } from "../crypto.ts";
import { BadRequestError, ServiceUnavailableError, toApiError } from "../effect/errors.ts";
import type { DurableTaskDO } from "./durable-task-do.ts";
import type { ApiError } from "../types.ts";

/** The tasks, by the Worker binding that runs each on Cloudflare Workflows. */
export const DURABLE_TASKS = {
  agent_deletion: "AGENT_DELETION_WORKFLOW",
  ops_rollup: "OPS_ROLLUP_WORKFLOW",
  openai_automation: "OPENAI_AUTOMATION_WORKFLOW",
  abuse_stop: "ABUSE_STOP_WORKFLOW",
  abuse_unsuspend: "ABUSE_UNSUSPEND_WORKFLOW",
} as const;
export type DurableTaskName = keyof typeof DURABLE_TASKS;

export const DURABLE_TASK_ENGINES = ["cloudflare_workflows", "durable_object"] as const;
export type DurableTaskEngine = (typeof DURABLE_TASK_ENGINES)[number];

export const isDurableTaskEngine = Schema.is(Schema.Literals(DURABLE_TASK_ENGINES));

/** The `durable_object` engine's namespace binding (class `DurableTaskDO`). */
export const DURABLE_TASK_DO_BINDING = "DURABLE_TASK_DO";

/**
 * What `/v2/health/deep` reports per task: the engine that runs it, or why none does (each the code of the 503 a
 * start would answer, without its `durable_task_` prefix where it has one).
 */
export type DurableTaskEngineReport =
  | DurableTaskEngine
  | "engine_not_selected"
  | "engine_unknown"
  | "engine_mismatch"
  | "not_configured"
  | "class_not_registered";

/** Cloudflare Workflows' instance states, plus `unknown` for one this code does not know. */
export type DurableTaskState =
  | "queued" | "running" | "paused" | "errored" | "terminated" | "complete" | "waiting" | "waitingForPause" | "unknown";

export interface DurableTaskStatus {
  id: string;
  state: DurableTaskState;
  /** The last error of an errored instance (or of a step being retried, when the engine reports one). */
  error: { name: string; message: string } | null;
  output: unknown;
}

export interface DurableTask<P> {
  readonly name: DurableTaskName;
  readonly engine: DurableTaskEngine;
  /** Starts instance `id` once. `created: false`: an instance with this id already exists (in any state). */
  start(id: string, params: P): Promise<{ id: string; created: boolean }>;
  /** The instance's state, or null when there is none with this id. */
  status(id: string): Promise<DurableTaskStatus | null>;
  /** Runs an instance again from its start, with the same params; its earlier step results are discarded. */
  restart(id: string): Promise<void>;
}

/** Workflow instance ids: `^[a-zA-Z0-9_][a-zA-Z0-9-_]*$`, at most 100 characters. Both engines keep this rule. */
export const DURABLE_TASK_ID_MAX = 100;
const ID_SAFE = /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/;

/**
 * The instance id of one occurrence: `prefix` and `parts` joined with `-`, characters outside `[A-Za-z0-9_-]` as `_`.
 * An id longer than Workflows allows keeps its first 75 characters and a hash of the whole, so it stays unique.
 */
export async function durableTaskId(prefix: string, ...parts: Array<string | number>): Promise<string> {
  const raw = [prefix, ...parts.map(String)].join("-");
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^-/, "_");
  if (safe.length <= DURABLE_TASK_ID_MAX && ID_SAFE.test(safe)) return safe;
  const hex = (await sha256Hex(raw)).slice(0, 24);
  return `${safe.slice(0, DURABLE_TASK_ID_MAX - hex.length - 1)}-${hex}`;
}

export function isValidDurableTaskId(id: string): boolean {
  return id.length > 0 && id.length <= DURABLE_TASK_ID_MAX && ID_SAFE.test(id);
}

// ---- The classes, for the durable_object engine ------------------------------------------------------------------

/** What the `durable_object` engine constructs: a `DurableWorkflow` subclass (`lib/durable-workflow.ts`). */
export interface DurableWorkflowClass {
  new (ctx: ExecutionContext, env: never): { run(event: WorkflowEvent<unknown>, step: WorkflowStep): Promise<unknown> };
}

const CLASSES = new Map<string, DurableWorkflowClass>();

/**
 * Registers the class that runs task `name` on the `durable_object` engine (Workflows find theirs by the binding's
 * `class_name`). `index.ts` registers every task's class at module load; a test fixture re-registers its own.
 */
export function registerDurableWorkflow(name: string, cls: DurableWorkflowClass): void {
  CLASSES.set(name, cls);
}

export function registerDurableWorkflows(classes: Partial<Record<DurableTaskName, DurableWorkflowClass>>): void {
  for (const [name, cls] of Object.entries(classes)) if (cls) registerDurableWorkflow(name, cls);
}

/** The registered class of task `name`, or undefined. */
export function durableWorkflowClass(name: string): DurableWorkflowClass | undefined {
  return CLASSES.get(name);
}

// ---- Engine selection --------------------------------------------------------------------------------------------

type EnvRecord = Record<string, unknown>;

function workflowBinding<P>(env: object, name: DurableTaskName): Workflow<P> | undefined {
  return (env as EnvRecord)[DURABLE_TASKS[name]] as Workflow<P> | undefined;
}

function taskNamespace(env: object): DurableObjectNamespace<DurableTaskDO> | undefined {
  return (env as EnvRecord)[DURABLE_TASK_DO_BINDING] as DurableObjectNamespace<DurableTaskDO> | undefined;
}

const engineError = (code: string, message: string) => new ServiceUnavailableError({ code, message });

const selectEngine = Effect.fn("DurableTask.selectEngine")(function*(env: object) {
  const raw = (env as EnvRecord).DURABLE_TASK_ENGINE;
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) {
    return yield* engineError(
      "durable_task_engine_not_selected",
      `DURABLE_TASK_ENGINE is not set. Set it to ${DURABLE_TASK_ENGINES.join(" or ")} in the Worker's vars: ` +
        "durable tasks are refused rather than run on an engine nobody chose (docs/operations/self-host.md#durable-tasks)",
    );
  }
  if (!isDurableTaskEngine(value)) {
    return yield* engineError(
      "durable_task_engine_unknown",
      `DURABLE_TASK_ENGINE is "${value.slice(0, 40)}", not one of ${DURABLE_TASK_ENGINES.join(", ")} (docs/operations/self-host.md#durable-tasks)`,
    );
  }
  return value;
});

/** The engine `DURABLE_TASK_ENGINE` selects, or the 503 that says why there is none. Never a default. */
export function selectedDurableTaskEngine(env: object): DurableTaskEngine {
  return Effect.runSync(selectEngine(env).pipe(Effect.mapError(toApiError)));
}

const missingWorkflow = (name: DurableTaskName) =>
  engineError(
    "workflows_not_configured",
    `${name} runs on Cloudflare Workflows here (DURABLE_TASK_ENGINE=cloudflare_workflows) and needs the Workflow binding ` +
      `${DURABLE_TASKS[name]} (wrangler "workflows"), which this deployment has none of. It is refused rather than run ` +
      "inline: see docs/operations/self-host.md#durable-tasks",
  );

export function workflowsNotConfigured(name: DurableTaskName): ApiError {
  return toApiError(missingWorkflow(name));
}

/** The engine that runs task `name`, after every check `durableTask` makes; throws the named 503 otherwise. */
const checkedEngine = Effect.fn("DurableTask.checkedEngine")(function*(env: object, name: DurableTaskName) {
  const engine = yield* selectEngine(env);
  if (engine === "cloudflare_workflows") {
    if (!workflowBinding(env, name)) return yield* missingWorkflow(name);
    return engine;
  }
  if (workflowBinding(env, name)) return yield* engineError(
    "durable_task_engine_mismatch",
    `DURABLE_TASK_ENGINE=durable_object, but this deployment also binds the Workflow ${DURABLE_TASKS[name]}: one engine ` +
      "runs each task, so remove the Workflow binding or select cloudflare_workflows (docs/operations/self-host.md#durable-tasks)",
  );
  if (!taskNamespace(env)) return yield* engineError(
    "durable_task_do_not_configured",
    `${name} runs on the durable_object engine here (DURABLE_TASK_ENGINE=durable_object) and needs the Durable Object ` +
      `binding ${DURABLE_TASK_DO_BINDING} (class DurableTaskDO), which this deployment has none of: see docs/operations/self-host.md#durable-tasks`,
  );
  if (!durableWorkflowClass(name)) return yield* engineError(
    "durable_task_class_not_registered",
    `${name} has no class registered for the durable_object engine (registerDurableWorkflow in worker/src/index.ts)`,
  );
  return engine;
});

const REPORTS: Record<string, DurableTaskEngineReport> = {
  durable_task_engine_not_selected: "engine_not_selected",
  durable_task_engine_unknown: "engine_unknown",
  durable_task_engine_mismatch: "engine_mismatch",
  workflows_not_configured: "not_configured",
  durable_task_do_not_configured: "not_configured",
  durable_task_class_not_registered: "class_not_registered",
};

export function durableTaskEngine(env: object, name: DurableTaskName): DurableTaskEngineReport {
  const result = Effect.runSync(Effect.result(checkedEngine(env, name)));
  if (Result.isSuccess(result)) return result.success;
  const report = REPORTS[result.failure.code];
  if (!report) throw toApiError(result.failure);
  return report;
}

/** Every task's engine (or why it has none), for `/v2/health/deep`. */
export function durableTaskEngines(env: object): Record<DurableTaskName, DurableTaskEngineReport> {
  return Object.fromEntries(
    (Object.keys(DURABLE_TASKS) as DurableTaskName[]).map((name) => [name, durableTaskEngine(env, name)]),
  ) as Record<DurableTaskName, DurableTaskEngineReport>;
}

// ---- The task handle ---------------------------------------------------------------------------------------------

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Workflows' duplicate-id error (`instance.already_exists`) on create. */
export function isAlreadyExists(error: unknown): boolean {
  return /already[_ ]exists/i.test(message(error));
}

function isNotFound(error: unknown): boolean {
  return /not[_ ]found/i.test(message(error));
}

const isKnownState = Schema.is(Schema.Literals([
  "queued", "running", "paused", "errored", "terminated", "complete", "waiting", "waitingForPause",
]));

const call = <A>(run: () => PromiseLike<A>) => Effect.tryPromise({ try: run, catch: (error) => error });

/** The task `name` on the deployment's engine; throws the named 503 when it has none (see `checkedEngine`). */
export function durableTask<P>(env: object, name: DurableTaskName): DurableTask<P> {
  const engine = Effect.runSync(checkedEngine(env, name).pipe(Effect.mapError(toApiError)));
  return engine === "cloudflare_workflows" ? workflowsTask<P>(workflowBinding<P>(env, name)!, name) : durableObjectTask<P>(env, name);
}

function workflowsTask<P>(binding: Workflow<P>, name: DurableTaskName): DurableTask<P> {
  const start = Effect.fn("DurableTask.workflowStart")((id: string, params: P) => call(() => binding.create({ id, params })).pipe(
    Effect.as({ id, created: true }),
    Effect.catchIf(isAlreadyExists, () => Effect.succeed({ id, created: false })),
  ));
  const status = Effect.fn("DurableTask.workflowStatus")(function*(id: string): Effect.fn.Return<DurableTaskStatus | null, unknown> {
    const instance = yield* call(() => binding.get(id)).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed(null)),
    );
    if (!instance) return null;
    const s = yield* call(() => instance.status());
    const state = isKnownState(s.status) ? s.status : "unknown";
    const error = s.error ? { name: String(s.error.name ?? "Error"), message: String(s.error.message ?? "") } : null;
    return { id, state, error, output: s.output ?? null };
  });
  const restart = Effect.fn("DurableTask.workflowRestart")(function*(id: string) {
    const instance = yield* call(() => binding.get(id));
    yield* call(() => instance.restart());
  });
  return {
    name,
    engine: "cloudflare_workflows",
    start: (id, params) => Effect.runPromise(start(id, params)),
    status: (id) => Effect.runPromise(status(id)),
    restart: (id) => Effect.runPromise(restart(id)),
  };
}

/** The object of one instance: task and id together, as Workflows keeps each Workflow's ids apart. */
export function durableTaskStub(env: object, task: string, id: string): DurableObjectStub<DurableTaskDO> {
  const ns = taskNamespace(env);
  if (!ns) throw toApiError(engineError("durable_task_do_not_configured", `${DURABLE_TASK_DO_BINDING} is not bound`));
  return ns.get(ns.idFromName(`${task}/${id}`));
}

function durableObjectTask<P>(env: object, name: DurableTaskName): DurableTask<P> {
  const withStub = async <A>(id: string, run: (stub: DurableObjectStub<DurableTaskDO>) => PromiseLike<A>) =>
    Effect.runPromise(isValidDurableTaskId(id)
      ? call(() => run(durableTaskStub(env, name, id)))
      : Effect.fail(toApiError(new BadRequestError({ code: "invalid_request", message: `durable task id "${id.slice(0, 120)}" is not valid` }))));
  return {
    name,
    engine: "durable_object",
    start: (id, params) => withStub(id, async (stub) => {
      const { created } = await stub.start(name, id, params as unknown);
      return { id, created };
    }),
    status: (id) => withStub(id, async (stub) => (await stub.status()) as DurableTaskStatus | null),
    restart: (id) => withStub(id, async (stub) => { await stub.restart(); }),
  };
}
