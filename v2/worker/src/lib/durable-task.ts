/**
 * Durable multi-step work that must finish even if the request that asked for it does not: agent deletion today, and
 * the other flows that move onto it (automations, abuse stops, base snapshots, ops rollups).
 *
 * One engine runs it: Cloudflare Workflows, through the Worker's `workflows` bindings (production, Cloudflare
 * self-host deploys and `wrangler dev`, whose Miniflare runs Workflows locally). A runtime without the binding (plain
 * workerd from `npm run build:self-host:workerd`) has no engine: `durableTask` throws `503 workflows_not_configured`
 * and the work is refused, never run inline in the request. `/v2/health/deep` reports each task's engine.
 *
 * Rules every task follows (docs/operations/self-host.md#durable-tasks):
 * - The instance id is deterministic (`durableTaskId`), so one occurrence starts exactly once: a second `start` with
 *   the same id joins the first (`created: false`) instead of running it again.
 * - Durable Objects update lazily (`code_update_strategy: deferred`, up to a day), so a Workflow on new code can reach
 *   an object still on old code. Each step asks the object for its capability first and refuses (retryably) when it
 *   is missing, as `lib/sandbox-policy.ts` does.
 * - Params and step results hold only concrete ids and versioned payloads (`v`), never stubs or whole configs.
 */
import { ApiError } from "../types.ts";

/** The tasks, by the Worker binding that runs each. */
export const DURABLE_TASKS = {
  agent_deletion: "AGENT_DELETION_WORKFLOW",
  ops_rollup: "OPS_ROLLUP_WORKFLOW",
  /** The base snapshot's build (camelfs/snapshot-workflows.ts; CAMELFS_BASE=snapshot only). */
  camelfs_base: "CAMELFS_BASE_WORKFLOW",
  /** A sandbox environment's build on the base snapshot (CAMELFS_BASE=snapshot only). */
  camelfs_environment: "CAMELFS_ENV_WORKFLOW",
} as const;
export type DurableTaskName = keyof typeof DURABLE_TASKS;

export type DurableTaskEngine = "cloudflare_workflows" | "not_configured";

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
  readonly engine: Exclude<DurableTaskEngine, "not_configured">;
  /** Starts instance `id` once. `created: false`: an instance with this id already exists (in any state). */
  start(id: string, params: P): Promise<{ id: string; created: boolean }>;
  /** The instance's state, or null when there is none with this id. */
  status(id: string): Promise<DurableTaskStatus | null>;
  /** Runs an errored or terminated instance again from its start (finished steps are not replayed by Workflows). */
  restart(id: string): Promise<void>;
}

/** Workflow instance ids: `^[a-zA-Z0-9_][a-zA-Z0-9-_]*$`, at most 100 characters. */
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
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw)));
  const hex = [...digest.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${safe.slice(0, DURABLE_TASK_ID_MAX - hex.length - 1)}-${hex}`;
}

type Binding<P> = Workflow<P>;

function bindingOf<P>(env: object, name: DurableTaskName): Binding<P> | undefined {
  return (env as Record<string, unknown>)[DURABLE_TASKS[name]] as Binding<P> | undefined;
}

export function durableTaskEngine(env: object, name: DurableTaskName): DurableTaskEngine {
  return bindingOf(env, name) ? "cloudflare_workflows" : "not_configured";
}

/** Every task's engine, for `/v2/health/deep`. */
export function durableTaskEngines(env: object): Record<DurableTaskName, DurableTaskEngine> {
  return Object.fromEntries(
    (Object.keys(DURABLE_TASKS) as DurableTaskName[]).map((name) => [name, durableTaskEngine(env, name)]),
  ) as Record<DurableTaskName, DurableTaskEngine>;
}

export function workflowsNotConfigured(name: DurableTaskName): ApiError {
  return new ApiError(
    503,
    "workflows_not_configured",
    `${name} needs the Workflow binding ${DURABLE_TASKS[name]} (wrangler "workflows"), and this deployment has none. ` +
      "It is refused rather than run inline: see docs/operations/self-host.md#durable-tasks",
  );
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Workflows' duplicate-id error (`instance.already_exists`) on create. */
export function isAlreadyExists(error: unknown): boolean {
  return /already[_ ]exists/i.test(message(error));
}

function isNotFound(error: unknown): boolean {
  return /not[_ ]found/i.test(message(error));
}

const STATES = new Set<DurableTaskState>(["queued", "running", "paused", "errored", "terminated", "complete", "waiting", "waitingForPause"]);

/** The task `name`; throws `503 workflows_not_configured` when its binding is absent. */
export function durableTask<P>(env: object, name: DurableTaskName): DurableTask<P> {
  const binding = bindingOf<P>(env, name);
  if (!binding) throw workflowsNotConfigured(name);
  return {
    name,
    engine: "cloudflare_workflows",
    async start(id, params) {
      try {
        await binding.create({ id, params });
        return { id, created: true };
      } catch (error) {
        if (!isAlreadyExists(error)) throw error;
        return { id, created: false };
      }
    },
    async status(id) {
      let instance: WorkflowInstance;
      try {
        instance = await binding.get(id);
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
      const s = await instance.status();
      const state = STATES.has(s.status as DurableTaskState) ? (s.status as DurableTaskState) : "unknown";
      const error = s.error ? { name: String(s.error.name ?? "Error"), message: String(s.error.message ?? "") } : null;
      return { id, state, error, output: s.output ?? null };
    },
    async restart(id) {
      await (await binding.get(id)).restart();
    },
  };
}
