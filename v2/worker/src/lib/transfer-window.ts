import { logEvent } from "./reliable.ts";
import { ApiError, extractApiError, type Env } from "../types.ts";

export const TRANSFER_ABORT_DELAY_MS = 50;

interface TransferRetryOptions {
  budgetMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  label?: string;
}

interface TransferPendingSpec {
  code: string;
  subject: string;
  defaultBudgetMs: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

function isTransferBindingPending(err: unknown, code: string): boolean {
  if (extractApiError(err)?.code === code) return true;
  // ctx.abort() surfaces to other in-flight RPCs as a plain Error naming `<code>:`.
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return message.includes(`${code}:`);
}

function transferBindingDelayMs(attempt: number, { baseDelayMs, maxDelayMs }: TransferPendingSpec): number {
  return Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
}

export function refuseBindingPending(
  ctx: Pick<DurableObjectState, "abort" | "waitUntil">,
  kind: "tenant" | "lineage" | "container",
  state: { abortScheduled?: boolean },
  where: string,
  schedule: (fn: () => void, ms: number) => unknown = setTimeout,
): never {
  if (!state.abortScheduled) {
    state.abortScheduled = true;
    const code = kind === "tenant" ? TENANT_BINDING_PENDING_CODE : BINDING_PENDING_CODE;
    logEvent(code, kind === "tenant" ? { where } : { kind, where }, { level: "warn" });
    // waitUntil keeps the reset timer alive after this RPC throws 503 synchronously.
    ctx.waitUntil(
      new Promise<void>((resolve) => {
        schedule(() => {
          try {
            ctx.abort(`${code}: ${kind} object reset to pick up the newest Worker version`);
          } catch {
            // abort() throws to unwind its caller; nothing left to unwind here.
          } finally {
            resolve();
          }
        }, TRANSFER_ABORT_DELAY_MS);
      }),
    );
  }
  throw kind === "tenant" ? tenantBindingPendingError() : bindingPendingError(kind);
}

async function retryWhileTransferBindingPending<T>(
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
      const delay = transferBindingDelayMs(attempt, spec);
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

// DO transfer-window guards for TenantDO (docs/operations/tenant-do-split-runbook.md).
export const TENANT_BINDING_PENDING_CODE = "tenant_binding_pending";
const TENANT_SPEC = { code: TENANT_BINDING_PENDING_CODE, subject: "TenantDO", defaultBudgetMs: 30_000, baseDelayMs: 250, maxDelayMs: 4_000 };

export const tenantBindingPending = (env: Pick<Env, "TENANT_DO">): boolean => !env.TENANT_DO;
export const isTenantBindingPending = (err: unknown): boolean => isTransferBindingPending(err, TENANT_BINDING_PENDING_CODE);
export const tenantBindingPendingDelayMs = (attempt: number): number => transferBindingDelayMs(attempt, TENANT_SPEC);

export function tenantBindingPendingError(): ApiError {
  return new ApiError(
    503,
    TENANT_BINDING_PENDING_CODE,
    "This TenantDO object runs a Worker version without its TENANT_DO binding (a script transfer in progress); retry in a few seconds",
  );
}

export const retryWhileTenantBindingPending = <T>(work: (attempt: number) => Promise<T>, opts?: TransferRetryOptions): Promise<T> =>
  retryWhileTransferBindingPending(work, TENANT_SPEC, opts);

// DO transfer-window guards for CamelfsLineageDO and CamelfsContainerDO (docs/operations/do-script-split-runbook.md).
export const BINDING_PENDING_CODE = "camelfs_binding_pending";
const CAMELFS_SPEC = { code: BINDING_PENDING_CODE, subject: "camelFS", defaultBudgetMs: 60_000, baseDelayMs: 500, maxDelayMs: 8_000 };

type BindingEnv = Pick<Env, "CAMELFS_CONTAINER_URL" | "CAMELFS_LINEAGE_DO" | "CAMELFS_CONTAINER_DO">;
export const lineageBindingPending = (env: BindingEnv): boolean => !env.CAMELFS_CONTAINER_URL && !env.CAMELFS_LINEAGE_DO;
export const containerBindingPending = (env: BindingEnv): boolean => !env.CAMELFS_CONTAINER_URL && !env.CAMELFS_CONTAINER_DO;
export const isBindingPending = (err: unknown): boolean => isTransferBindingPending(err, BINDING_PENDING_CODE);

export function bindingPendingError(kind: "lineage" | "container"): ApiError {
  return new ApiError(
    503,
    BINDING_PENDING_CODE,
    `This camelFS ${kind} object runs a Worker version without its Durable Object bindings (a script transfer in progress); retry in a few seconds`,
  );
}

export const retryWhileBindingPending = <T>(work: () => Promise<T>, opts?: TransferRetryOptions): Promise<T> =>
  retryWhileTransferBindingPending(() => work(), CAMELFS_SPEC, opts);
