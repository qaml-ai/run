/**
 * The base of every durable task's class (`lib/durable-task.ts`): a Cloudflare `WorkflowEntrypoint`, so a Workflows
 * binding runs it as it is, that the `durable_object` engine (`lib/durable-task-do.ts`) can construct too.
 *
 * workerd's `WorkflowEntrypoint` constructor accepts only a real `ExecutionContext`, which a Durable Object does not
 * have. The DO engine therefore constructs the class with its own context (`durableObjectEngineContext`), and this
 * constructor answers it with an instance built without the native constructor: same prototype chain (so `run`, the
 * subclass's field initializers and the self-host wrappers' constructors all apply), `ctx` and `env` set as own
 * properties. On Workflows it is the plain `super(ctx, env)`.
 *
 * A flow writes `class MyWorkflow extends DurableWorkflow<Env, Params>` and its `run(event, step)` exactly as for
 * Workflows; nothing in it knows which engine runs it.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import type { DurableWorkflowClass } from "./durable-task.ts";

const DO_ENGINE = Symbol.for("camelrun.durable-task.do-engine");

/** The context the DO engine passes: what a Workflow's `this.ctx` offers (`waitUntil`), marked as the DO engine's. */
export interface DurableObjectEngineContext {
  readonly [DO_ENGINE]: true;
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
  readonly props: Record<string, never>;
}

export function durableObjectEngineContext(waitUntil: (promise: Promise<unknown>) => void): DurableObjectEngineContext {
  return { [DO_ENGINE]: true, waitUntil, passThroughOnException() {}, props: {} };
}

function isEngineContext(ctx: unknown): ctx is DurableObjectEngineContext {
  return typeof ctx === "object" && ctx !== null && (ctx as { [DO_ENGINE]?: unknown })[DO_ENGINE] === true;
}

export abstract class DurableWorkflow<E = unknown, P = unknown> extends WorkflowEntrypoint<E, P> {
  constructor(ctx: ExecutionContext, env: E) {
    if (isEngineContext(ctx)) {
      // A derived constructor may return its own object instead of calling super(): subclasses' fields then
      // initialize on it.
      const self = Object.create(new.target.prototype) as DurableWorkflow<E, P>;
      Object.defineProperty(self, "ctx", { value: ctx, writable: true, configurable: true, enumerable: false });
      Object.defineProperty(self, "env", { value: env, writable: true, configurable: true, enumerable: false });
      return self;
    }
    super(ctx, env);
  }
}

export const runDurableWorkflow = Effect.fn("DurableWorkflow.run")((
  cls: DurableWorkflowClass, ctx: DurableObjectEngineContext, env: unknown, event: () => WorkflowEvent<unknown>, step: WorkflowStep,
) => Effect.tryPromise({
  try: async () => new cls(ctx as unknown as ExecutionContext, env as never).run(event(), step),
  catch: (error) => error,
}));
