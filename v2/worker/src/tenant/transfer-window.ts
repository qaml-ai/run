// The receiving side of a Durable Object transfer for TenantDO between Worker scripts
// (docs/operations/tenant-do-split-runbook.md): from the deploy that commits the transfer (step 3) to the one that
// binds TenantDO locally (step 4), a TenantDO object that wakes on the receiving script runs a version without
// `env.TENANT_DO` (Cloudflare refuses a binding to a class the script does not own yet, code 100406).
//
// Any TenantDO method that needs `env.TENANT_DO` (routed channel registry, scan login id check, facade timers) answers
// a retryable `503 tenant_binding_pending` and resets the object once via `ctx.abort` (50 ms later, held with
// `ctx.waitUntil`) so its next call wakes on the newest version. Callers reaching TenantDO through `getTenantStub`
// retry `tenant_binding_pending` (and the matching `ctx.abort` error on any in-flight call caught in the reset,
// including auth) with a fresh stub and exponential backoff for up to 30 s.
import { ApiError, extractApiError, type Env } from "../types.ts";
import { logEvent } from "../lib/reliable.ts";

export const TENANT_BINDING_PENDING_CODE = "tenant_binding_pending";

/** A TenantDO object (or code it runs) on a Worker version without its own TENANT_DO binding. */
export function tenantBindingPending(env: Pick<Env, "TENANT_DO">): boolean {
  return !env.TENANT_DO;
}

export function tenantBindingPendingError(): ApiError {
  return new ApiError(
    503,
    TENANT_BINDING_PENDING_CODE,
    "This TenantDO object runs a Worker version without its TENANT_DO binding (a script transfer in progress); retry in a few seconds",
  );
}

export function isTenantBindingPending(err: unknown): boolean {
  if (extractApiError(err)?.code === TENANT_BINDING_PENDING_CODE) return true;
  // ctx.abort() surfaces to other in-flight RPCs (such as auth) as a plain Error whose message is the abort reason
  // (no .status / .code), so callers would otherwise stop retrying.
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return message.includes(`${TENANT_BINDING_PENDING_CODE}:`);
}

/** Delay before the reset, so the 503 reaches the caller first (an abort fails the calls in flight on the object). */
export const TENANT_ABORT_DELAY_MS = 50;

/**
 * Throws `503 tenant_binding_pending` and resets the object shortly after, so its next call wakes on the newest
 * version of its script. Only in the binding-pending case: the reset fails the object's other calls in flight once
 * (which `getTenantStub` retries). One reset per object instance.
 */
export function refuseTenantBindingPending(
  ctx: Pick<DurableObjectState, "abort" | "waitUntil">,
  state: { abortScheduled?: boolean },
  where: string,
  schedule: (fn: () => void, ms: number) => unknown = setTimeout,
): never {
  if (!state.abortScheduled) {
    state.abortScheduled = true;
    logEvent("tenant_binding_pending", { where }, { level: "warn" });
    // waitUntil keeps the timer alive after this RPC's IoContext would otherwise end (the 503 is thrown synchronously
    // below). Without it, workerd can cancel the timer and the object stays on the step-2 isolate.
    ctx.waitUntil(
      new Promise<void>((resolve) => {
        schedule(() => {
          try {
            ctx.abort(`${TENANT_BINDING_PENDING_CODE}: tenant object reset to pick up the newest Worker version`);
          } catch {
            // abort() throws to unwind its caller; here nothing is left to unwind.
          } finally {
            resolve();
          }
        }, TENANT_ABORT_DELAY_MS);
      }),
    );
  }
  throw tenantBindingPendingError();
}

/** How long a caller keeps retrying a TenantDO RPC that answers tenant_binding_pending. */
export const TENANT_BINDING_PENDING_RETRY_BUDGET_MS = 30_000;

/** Waits between attempts: 0.25, 0.5, 1, 2, then 4 s each, while the budget lasts. */
export function tenantBindingPendingDelayMs(attempt: number): number {
  return Math.min(4_000, 250 * 2 ** Math.max(0, attempt - 1));
}

/**
 * Runs `work(attempt)` and retries it while it answers `tenant_binding_pending` (or a matching `ctx.abort` error),
 * with backoff, for at most `budgetMs`. Any other error, or success, ends it at once.
 * Past the budget it throws `503 tenant_binding_pending` saying how long it tried.
 */
export async function retryWhileTenantBindingPending<T>(
  work: (attempt: number) => Promise<T>,
  opts: {
    budgetMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    label?: string;
  } = {},
): Promise<T> {
  const budgetMs = opts.budgetMs ?? TENANT_BINDING_PENDING_RETRY_BUDGET_MS;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const startedAt = now();
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await work(attempt);
      if (attempt > 1) {
        logEvent("tenant_binding_pending_recovered", { label: opts.label, attempts: attempt, waitedMs: now() - startedAt });
      }
      return result;
    } catch (err) {
      if (!isTenantBindingPending(err)) throw err;
      const delay = tenantBindingPendingDelayMs(attempt);
      const elapsed = now() - startedAt;
      if (elapsed + delay > budgetMs) {
        logEvent("tenant_binding_pending_gave_up", { label: opts.label, attempts: attempt, waitedMs: elapsed }, { level: "error" });
        throw new ApiError(
          503,
          TENANT_BINDING_PENDING_CODE,
          `TenantDO was still switching Worker versions after ${attempt} attempts over ${Math.round(elapsed / 1000)} s (its Durable Object bindings are missing); retry the request`,
        );
      }
      logEvent("tenant_binding_pending_retry", { label: opts.label, attempt, delayMs: delay }, { level: "warn" });
      await sleep(delay);
    }
  }
}
