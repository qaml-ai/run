/**
 * Timers of the compatibility facades, kept in the tenant's TenantDO (`compat_timers`) and fired by its alarm.
 *
 * A facade schedules work that is its own, not one agent's: the OpenAI Agents facade's `new_session` automations create
 * a new session on each occurrence, so the timer cannot live on a camelRun agent's schedules (those start a run on that
 * agent). TenantDO stores `(namespace, id, due_at)` and, when one is due, calls the handler the facade registered for
 * its namespace at module load (`worker/src/index.ts`), with the worker's own fetch so the handler goes through the same
 * routes, admission and billing as a request.
 */
import * as Effect from "effect/Effect";
import type { Env } from "../types.ts";

/**
 * Fires one due timer. Returns when it is due next (Unix ms), or null when it is done. The handler records its own
 * outcome; a throw is retried a minute later, so a handler must be idempotent per `dueAt`.
 */
export type CompatTimerHandler = (env: Env, exec: ExecutionContext, tenantId: string, id: string, dueAt: number) => Promise<number | null>;

const handlers = new Map<string, CompatTimerHandler>();
const fireTimer = Effect.fn("CompatTimers.fire")((handler: CompatTimerHandler, args: Parameters<CompatTimerHandler>) =>
  Effect.tryPromise({ try: () => handler(...args), catch: (error) => error }));

export function registerCompatTimer(namespace: string, handler: CompatTimerHandler): void {
  handlers.set(namespace, (...args) => Effect.runPromise(fireTimer(handler, args)));
}

export function compatTimerHandler(namespace: string): CompatTimerHandler | undefined {
  return handlers.get(namespace);
}

/** Timers fired per alarm; the rest wait for the re-armed alarm a second later. */
export const COMPAT_TIMERS_PER_ALARM = 10;
/** A handler that threw, or a namespace with no handler, is tried again this much later. */
export const COMPAT_TIMER_RETRY_MS = 60_000;
