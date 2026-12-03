import { AutoTopUp, AUTO_TOP_UP_JOB, type AutoTopUpAction, type AutoTopUpAuth } from "../auto-top-up.ts";
import { addCreditsSync } from "./ledger.ts";
import { recordOpsAuditSync } from "./ops.ts";
import { requireProfile } from "./profile.ts";
import type { TenantState } from "./runtime.ts";

export function makeAutoTopUp(runtime: TenantState, canEnableCharges: (auth: AutoTopUpAuth) => boolean): AutoTopUp {
  return new AutoTopUp(runtime.env, runtime.ctx.storage, () => requireProfile(runtime),
    () => runtime.rpc.getMonthSpendUsd(), async (time) => {
      // An existing attempt already owns its job. Restore a lost lookup without pulling a retry forward.
      const due = runtime.alarmJobs.dueAt(AUTO_TOP_UP_JOB);
      if (due === undefined || time !== undefined && (time < due || runtime.runningJobs.has(AUTO_TOP_UP_JOB))) {
        await runtime.alarmJobs.push({
          id: AUTO_TOP_UP_JOB, fn: AUTO_TOP_UP_JOB, time: Math.min(time ?? runtime.now(), due ?? Infinity), retry: "retry",
        });
      }
    }, (input) => addCreditsSync(runtime, input), canEnableCharges);
}

export async function changeAutoTopUp(runtime: TenantState, auth: AutoTopUpAuth, action: AutoTopUpAction, body: unknown, requestUrl: string) {
  return runtime.autoTopUp.change(auth, action, body, requestUrl);
}

export async function disputeAutoTopUp(runtime: TenantState) {
  return runtime.autoTopUp.dispute();
}

export async function unlockAutoTopUp(runtime: TenantState, actor: string, reason: string, attemptId: string | undefined, revision: number) {
  if (runtime.env.STRIPE_AUTO_TOP_UP !== "on") return null;
  requireProfile(runtime);
  const cleared = runtime.transactionSync(() => {
    const { locked, clearedAttempt } = runtime.autoTopUp.unlock(revision, attemptId);
    const action = "auto_top_up_unlock";
    recordOpsAuditSync(runtime, [{ action, field: "locked", oldValue: locked, newValue: 0 },
      ...(clearedAttempt ? [{ action, field: "unknown_attempt", oldValue: clearedAttempt, newValue: null }] : [])], actor, reason);
    return clearedAttempt;
  });
  if (cleared) await runtime.alarmJobs.cancel(AUTO_TOP_UP_JOB);
  return runtime.autoTopUp.summary();
}

export function autoTopUpAlarm(runtime: TenantState): Promise<number | null> {
  return runtime.autoTopUp.run();
}
