import { logEvent } from "./reliable.ts";
import { ApiError, extractApiError } from "../types.ts";

export const TRANSFER_ABORT_DELAY_MS = 50;

export interface TransferRetryOptions {
  budgetMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  label?: string;
}

export interface TransferPendingSpec {
  code: string;
  subject: string;
  defaultBudgetMs: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export function isTransferBindingPending(err: unknown, code: string): boolean {
  if (extractApiError(err)?.code === code) return true;
  // ctx.abort() surfaces to other in-flight RPCs as a plain Error naming `<code>:`.
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return message.includes(`${code}:`);
}

export function transferBindingDelayMs(attempt: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
}

export function refuseTransferBindingPending(
  ctx: Pick<DurableObjectState, "abort" | "waitUntil">,
  state: { abortScheduled?: boolean },
  spec: { event: string; fields: Record<string, unknown>; abortReason: string; error: () => ApiError },
  schedule: (fn: () => void, ms: number) => unknown = setTimeout,
): never {
  if (!state.abortScheduled) {
    state.abortScheduled = true;
    logEvent(spec.event, spec.fields, { level: "warn" });
    // waitUntil keeps the reset timer alive after this RPC throws 503 synchronously.
    ctx.waitUntil(
      new Promise<void>((resolve) => {
        schedule(() => {
          try {
            ctx.abort(spec.abortReason);
          } catch {
            // abort() throws to unwind its caller; nothing left to unwind here.
          } finally {
            resolve();
          }
        }, TRANSFER_ABORT_DELAY_MS);
      }),
    );
  }
  throw spec.error();
}

export async function retryWhileTransferBindingPending<T>(
  work: (attempt: number) => Promise<T>,
  spec: TransferPendingSpec,
  opts: TransferRetryOptions = {},
): Promise<T> {
  const budgetMs = opts.budgetMs ?? spec.defaultBudgetMs;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const startedAt = now();
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await work(attempt);
      if (attempt > 1) logEvent(`${spec.code}_recovered`, { label: opts.label, attempts: attempt, waitedMs: now() - startedAt });
      return result;
    } catch (err) {
      if (!isTransferBindingPending(err, spec.code)) throw err;
      const delay = transferBindingDelayMs(attempt, spec.baseDelayMs, spec.maxDelayMs);
      const elapsed = now() - startedAt;
      if (elapsed + delay > budgetMs) {
        logEvent(`${spec.code}_gave_up`, { label: opts.label, attempts: attempt, waitedMs: elapsed }, { level: "error" });
        throw new ApiError(
          503,
          spec.code,
          `${spec.subject} was still switching Worker versions after ${attempt} attempts over ${Math.round(elapsed / 1000)} s (its Durable Object bindings are missing); retry the request`,
        );
      }
      logEvent(`${spec.code}_retry`, { label: opts.label, attempt, delayMs: delay }, { level: "warn" });
      await sleep(delay);
    }
  }
}
