// Whether a split Durable Object (camelFS Lineage/Container in `camelrun-v2-prod-camelfs`, or TenantDO/SignupGuardDO
// in `camelrun-v2-prod-tenant`) is the first one this Worker isolate constructed: its first call then paid for loading
// the script (a cold isolate), not only for constructing the object. Only those classes claim and report it
// (`isolateFirst`, `objectFirst`) on their activations (and VM boots), to measure the share of calls that hit a cold
// object before and after each script split.
//
// Before a split, an isolate first warmed by another class (for example AgentDO) can make a later object look
// isolate-first even though the script was already loaded. After the split they run in their own Worker, so the claim
// is exact for that script.

let claimed = false;

/** True for the first caller in this isolate, false after. */
export function claimIsolateFirst(): boolean {
  if (claimed) return false;
  claimed = true;
  return true;
}

export function resetIsolateFirstForTest(): void {
  claimed = false;
}

/** What a Durable Object knows about its own activation: set in its constructor. */
export interface Activation {
  /** The object was the first camelFS object constructed in this isolate. */
  isolateFirst: boolean;
  /** Date.now() in the constructor. */
  at: number;
}

export function newActivation(now = Date.now()): Activation {
  return { isolateFirst: claimIsolateFirst(), at: now };
}

/**
 * A call that began within this many ms of its object's construction is taken as the object's first call. A Worker's
 * clock does not advance between the constructor and the first call it delivers (no I/O between them), so in practice
 * the two read the same time; the slack covers a call that arrives while a constructor's storage read is in flight.
 */
export const OBJECT_FIRST_SLACK_MS = 5;

/** Whether a call that began at `calledAt` was this object's first call, and the isolate's. */
export function activationOf(activation: Activation, calledAt: number): { isolateFirst: boolean; objectFirst: boolean } {
  const objectFirst = calledAt - activation.at <= OBJECT_FIRST_SLACK_MS;
  return { isolateFirst: objectFirst && activation.isolateFirst, objectFirst };
}
