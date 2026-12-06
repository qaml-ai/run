// The receiving side of a Durable Object transfer between Worker scripts (docs/operations/do-script-split-runbook.md):
// from the deploy that commits the transfer (step 3) to the one that binds the classes (step 4), a Lineage or Container
// object that wakes runs a version of its script that cannot bind CAMELFS_LINEAGE_DO or CAMELFS_CONTAINER_DO yet
// (Cloudflare refuses a binding to a class the script does not own). Such an object cannot reach the other class, so a
// VM boot on it would fail as `invalid_vm`, `compute_not_configured` or a 501 `*_unsupported`. Instead it answers
// `503 camelfs_binding_pending` and resets itself (ctx.abort), so the next call wakes on the newest version; the API
// retries a VM boot on that code for about a minute (`retryWhileBindingPending`, camelfs.ts ensureVm).
//
// The signal is an object running without the binding to its own class: every config that runs these classes binds
// both of them, and an object is only reached through such a binding, so outside the transfer window it never happens.
// The local daemon override (CAMELFS_CONTAINER_URL, tests and dev) needs no container binding and is never pending; a
// deployment without containers still binds CAMELFS_LINEAGE_DO, so its Lineage objects report as before.
import { ApiError, extractApiError, type Env } from "../types.ts";
import { logEvent } from "../lib/reliable.ts";

export const BINDING_PENDING_CODE = "camelfs_binding_pending";

type BindingEnv = Pick<Env, "CAMELFS_CONTAINER_URL" | "CAMELFS_LINEAGE_DO" | "CAMELFS_CONTAINER_DO">;

/** A Lineage object (or code it runs) on a version without its own class's binding. */
export function lineageBindingPending(env: BindingEnv): boolean {
  return !env.CAMELFS_CONTAINER_URL && !env.CAMELFS_LINEAGE_DO;
}

/** A Container object on a version without its own class's binding (in the window it lacks both). */
export function containerBindingPending(env: BindingEnv): boolean {
  return !env.CAMELFS_CONTAINER_URL && !env.CAMELFS_CONTAINER_DO;
}

export function bindingPendingError(kind: "lineage" | "container"): ApiError {
  return new ApiError(
    503,
    "camelfs_binding_pending",
    `This camelFS ${kind} object runs a Worker version without its Durable Object bindings (a script transfer in progress); retry in a few seconds`,
  );
}

export function isBindingPending(err: unknown): boolean {
  if (extractApiError(err)?.code === BINDING_PENDING_CODE) return true;
  // ctx.abort() surfaces to other in-flight RPCs as a plain Error whose message is the abort reason
  // (no .status / .code), so the API would otherwise stop retrying.
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return message.includes(`${BINDING_PENDING_CODE}:`);
}

/** Delay before the reset, so the 503 reaches the caller first (an abort fails the calls in flight on the object). */
export const ABORT_DELAY_MS = 50;

/**
 * Throws `503 camelfs_binding_pending` and resets the object shortly after, so its next call wakes on the newest
 * version of its script. Only in the binding-pending case: the reset fails the object's other calls in flight once.
 * One reset per object instance.
 */
export function refuseBindingPending(
  ctx: Pick<DurableObjectState, "abort" | "waitUntil">,
  kind: "lineage" | "container",
  state: { abortScheduled?: boolean },
  where: string,
  schedule: (fn: () => void, ms: number) => unknown = setTimeout,
): never {
  if (!state.abortScheduled) {
    state.abortScheduled = true;
    logEvent("camelfs_binding_pending", { kind, where }, { level: "warn" });
    // waitUntil keeps the timer alive after this RPC's IoContext would otherwise end (the 503
    // is thrown synchronously below). Without it, workerd can cancel the timer and the object
    // stays on the step-2 isolate until the retry budget expires.
    ctx.waitUntil(
      new Promise<void>((resolve) => {
        schedule(() => {
          try {
            ctx.abort(`camelfs_binding_pending: ${kind} object reset to pick up the newest Worker version`);
          } catch {
            // abort() throws to unwind its caller; here nothing is left to unwind.
          } finally {
            resolve();
          }
        }, ABORT_DELAY_MS);
      }),
    );
  }
  throw bindingPendingError(kind);
}

/** How long the API keeps retrying a VM boot that answers camelfs_binding_pending (the rehearsal's window was ~21 s). */
export const BINDING_PENDING_RETRY_BUDGET_MS = 60_000;
/** Waits between attempts: 0.5, 1, 2, 4, then 8 s each, while the budget lasts (about 10 attempts in a minute). */
export function bindingPendingDelayMs(attempt: number): number {
  return Math.min(8_000, 500 * 2 ** Math.max(0, attempt - 1));
}

/**
 * Runs `work` (a VM boot: idempotent, a refused attempt leaves no VM, lease or admission behind) and retries it while it
 * answers camelfs_binding_pending, with backoff, for at most `budgetMs`. Any other error, or success, ends it at once.
 * Past the budget it throws `503 camelfs_binding_pending` saying how long it tried.
 */
export async function retryWhileBindingPending<T>(
  work: () => Promise<T>,
  opts: {
    budgetMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    label?: string;
  } = {},
): Promise<T> {
  const budgetMs = opts.budgetMs ?? BINDING_PENDING_RETRY_BUDGET_MS;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const startedAt = now();
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await work();
      if (attempt > 1) logEvent("camelfs_binding_pending_recovered", { label: opts.label, attempts: attempt, waitedMs: now() - startedAt });
      return result;
    } catch (err) {
      if (!isBindingPending(err)) throw err;
      const delay = bindingPendingDelayMs(attempt);
      const elapsed = now() - startedAt;
      if (elapsed + delay > budgetMs) {
        logEvent("camelfs_binding_pending_gave_up", { label: opts.label, attempts: attempt, waitedMs: elapsed }, { level: "error" });
        throw new ApiError(
          503,
          "camelfs_binding_pending",
          `camelFS was still switching Worker versions after ${attempt} attempts over ${Math.round(elapsed / 1000)} s (its Durable Object bindings are missing); retry the request`,
        );
      }
      logEvent("camelfs_binding_pending_retry", { label: opts.label, attempt, delayMs: delay }, { level: "warn" });
      await sleep(delay);
    }
  }
}
