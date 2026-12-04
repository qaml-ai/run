import { extractApiError } from "../types.ts";
import { DeadlineError, withTimeout } from "../lib/reliable.ts";

/**
 * A container start the platform stalled, as the lineage sees it across the RPC into the container DO (which keeps an
 * error's message, not always its class): the readiness wait or the whole prestart ran out, or the container DO was
 * reset under the call. Production 2026-12-03/04: five such starts on the benchmark account (port 8080 never ready,
 * readiness exec never returned, the DO's alarm past its wall time); the next start on a new container booted in
 * 1-8 s each time. A failure that says why the container cannot run (a policy, a protocol, a missing snapshot, the
 * abuse admission) is not a stall: a new container would fail the same way.
 */
export function isStalledContainerStart(err: unknown): boolean {
  const api = extractApiError(err);
  if (api && (api.code === "container_port_timeout" || api.code === "container_start_timeout")) return true;
  if (api && api.code !== "internal_error") return false;
  const message = err instanceof Error ? err.message : String(err);
  return /camelfs-cf-containerd (port 8080 )?not ready|did not start within|internal error; reference =|Network connection lost|exceededWallTime/.test(message);
}

/**
 * When a boot whose container is not ready yet starts a second container beside it. Successful starts in production
 * (2026-11-27 to 12-04): the platform ran the first process within 0.4 s at the median, 7 s at p90 and 20 s at p99 from
 * the image (max 36 s), 5 s / 21 s / 100 s from an environment's snapshot; a stalled start waited out the full 120 s
 * readiness deadline. Past this, the first of the two to become ready serves the VM and the other is destroyed.
 */
export const CONTAINER_HEDGE_AFTER_MS = 30_000;

export interface BootAttempt<A, S> {
  vmId: string;
  admitted: PromiseSettledResult<A>;
  started: PromiseSettledResult<S>;
}

export interface InFlightAttempt<A, S> {
  vmId: string;
  done: Promise<BootAttempt<A, S>>;
}

/**
 * Why an attempt is given up: `stalled` (its start failed as a stall; the caller records the failure), or `lost_race`
 * (the other container became ready first, or this one's admission was refused; it may still be starting).
 */
export type DiscardReason = "stalled" | "lost_race";

/**
 * One boot's container start (and its admission), each attempt on a new VM id (a new container DO, so a new container
 * on whatever host the platform picks). At most two attempts:
 * - a start that stalls before `hedgeAfterMs` is started once more;
 * - a start still not ready at `hedgeAfterMs` gets a second one beside it, and the first of the two to be ready wins.
 * A failure that is not a stall is the boot's answer at once. The attempt returned is the caller's to finish (mount it,
 * or report its failure); every other attempt goes to `discard`, which releases it (its admission, its container)
 * without holding the boot.
 */
export async function startHedged<A, S>(
  newVmId: () => string,
  attempt: (vmId: string) => Promise<[PromiseSettledResult<A>, PromiseSettledResult<S>]>,
  discard: (attempt: InFlightAttempt<A, S>, why: DiscardReason) => Promise<void> | void,
  hedgeAfterMs = CONTAINER_HEDGE_AFTER_MS,
): Promise<BootAttempt<A, S> & { retried: boolean; hedged: boolean }> {
  const launch = (vmId: string): InFlightAttempt<A, S> => ({
    vmId,
    done: attempt(vmId).then(([admitted, started]) => ({ vmId, admitted, started })),
  });
  const usable = (d: BootAttempt<A, S>) => d.admitted.status === "fulfilled" && d.started.status === "fulfilled";
  const stalled = (d: BootAttempt<A, S>) =>
    d.admitted.status === "fulfilled" && d.started.status === "rejected" && isStalledContainerStart(d.started.reason);

  const first = launch(newVmId());
  // Not a deadline: past it the first attempt keeps going, beside a second one.
  const early = await withTimeout(first.done, hedgeAfterMs, "container hedge").catch((err) => {
    if (err instanceof DeadlineError) return null;
    throw err;
  });
  if (early && !stalled(early)) return { ...early, retried: false, hedged: false };
  if (early) {
    await discard(first, "stalled");
    return { ...(await launch(newVmId()).done), retried: true, hedged: false };
  }

  const second = launch(newVmId());
  const pending = new Map([[first.vmId, first], [second.vmId, second]]);
  for (;;) {
    const d = await Promise.race([...pending.values()].map((a) => a.done));
    const own = pending.get(d.vmId)!;
    pending.delete(d.vmId);
    // The other one may still answer: a stall waits for it, and so does a refused admission of the second container
    // (the account's VM limit counts the first).
    const waitForOther = pending.size > 0 && !usable(d) && (stalled(d) || (own === second && d.admitted.status === "rejected"));
    if (waitForOther) {
      await discard(own, stalled(d) ? "stalled" : "lost_race");
      continue;
    }
    for (const other of pending.values()) await discard(other, "lost_race");
    return { ...d, retried: own === second, hedged: true };
  }
}
