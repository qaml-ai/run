// A run's verify step (lib/run-verify.ts): after the agent's turns end and before the run is terminal, the command
// runs in the agent's sandbox through the bash tool's exec path, as the platform's command (no tool call, not in the
// conversation). Its sandbox time is billed with the run. The result is stored on the run row and sent as a
// `run_verification` event; it never changes the run's own outcome.
//
// Deploy/restart resilience: verify steps are read-only checks against the workspace. Before running, the step
// persists a durable attempt counter in `runs.verification_json` and arms `VERIFY_ACTIVE_JOB` so an isolate restart
// mid-verify wakes and resumes/retries the step up to `MAX_VERIFY_ATTEMPTS` times using a deterministic `execId`
// (`verify:<runId>`). `CamelfsLineageDO` coalesces in-flight calls and returns the saved receipt for that `execId`,
// and the terminal verification record, VM billing, and `run_verification` event commit atomically in one SQLite
// transaction so a step never double-runs on a live lineage, never double-reports, and never double-bills.
import type { Engine } from "./engine-context.ts";
import { BG, type ActiveRunTracker } from "./engine-shared.ts";
import { buildExecutionEnv, ENVIRONMENT_COMMAND_WAIT_MS } from "./engine-extensions.ts";
import { pinLegacyModel } from "./engine-models.ts";
import { accrueAgentTime, calculateVmCostUsd } from "./models.ts";
import { nextBoundary } from "../lib/alarm-jobs.ts";
import { vmSizeKey, type VmSize } from "../lib/vm-size.ts";
import { extractApiError } from "../types.ts";
import {
  formatVerifyExecErrorMessage,
  MAX_VERIFY_ATTEMPTS,
  runVerifyCommand,
  scrubRunVerification,
  scrubVerifyOutput,
  verificationResult,
  verifyDeadlineMs,
  verifyStepId,
  withDeadline,
  type RunVerification,
  type RunVerifySpec,
} from "../lib/run-verify.ts";

/**
 * Durable recovery alarm job for an in-flight verify step. Aligned on 30 s boundaries like `PI_ACTIVE_INTERVAL_MS`
 * and `WORKFLOW_ACTIVE_INTERVAL_MS`: written once when verify starts, cancelled when it finishes, and wakes a fresh
 * isolate automatically if a deploy/eviction kills AgentDO mid-verify (after pi has already gone idle).
 */
export const VERIFY_ACTIVE_JOB = "camelrun:verify_active";
export const VERIFY_ACTIVE_FN = "camelrun_verify_active";
export const VERIFY_ACTIVE_INTERVAL_MS = 30_000;

interface CapturedVmBill {
  billableMs: number;
  size: VmSize;
}

/** True when any open unbatched run has a verify step currently in `"running"` state. */
export function hasRunningVerification(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        `SELECT 1 FROM runs
           WHERE status = 'running' AND batched_into IS NULL
             AND verification_json IS NOT NULL
             AND json_extract(verification_json, '$.status') = 'running'
           LIMIT 1`,
      )
      .toArray().length > 0
  );
}

function ensureVerifyActiveJobSync(t: Engine, now: number): void {
  if (t.host.isDestroying() || t.host.alarmJobs.get(VERIFY_ACTIVE_JOB)) return;
  t.host.alarmJobs.pushSync({
    id: VERIFY_ACTIVE_JOB,
    fn: VERIFY_ACTIVE_FN,
    time: nextBoundary(now, VERIFY_ACTIVE_INTERVAL_MS),
    intervalMs: VERIFY_ACTIVE_INTERVAL_MS,
    retry: "retry",
  });
}

async function cancelVerifyActiveJobIfIdle(t: Engine): Promise<void> {
  if (t.host.isDestroying() || hasRunningVerification(t.host.ctx.storage.sql)) return;
  if (t.host.alarmJobs.cancelSync(VERIFY_ACTIVE_JOB)) {
    await t.host.alarmJobs.rearm().catch((err: unknown) => {
      console.error("verify recovery alarm cancel rearm failed", err instanceof Error ? err.message : String(err));
    });
  }
}

/**
 * Atomically records a terminal verification result, its captured VM billing (if any), and the single terminal
 * `run_verification` event. Returns `{ committed: false, result: existing }` if another path already recorded a
 * terminal result or the run is no longer `running`, preventing duplicate reports and double-billing.
 */
function commitVerificationResult(
  t: Engine,
  tracker: ActiveRunTracker,
  result: RunVerification,
  vmBill: CapturedVmBill | null,
): { committed: boolean; result: RunVerification } {
  const sql = t.host.ctx.storage.sql;
  let committed = false;
  let finalResult: RunVerification = result;
  let nextUsage = tracker.usage;
  let nextAgentSegStartedAt = tracker.agentSegStartedAt;

  t.host.ctx.storage.transactionSync(() => {
    const currentRow = sql
      .exec<{ status: string; verification_json: string | null }>(
        "SELECT status, verification_json FROM runs WHERE id = ?1",
        tracker.runId,
      )
      .toArray()[0];
    const current = currentRow?.verification_json
      ? (JSON.parse(currentRow.verification_json) as RunVerification)
      : null;
    if (current && current.status !== "running") {
      finalResult = current;
      return;
    }
    if (!currentRow || currentRow.status !== "running") {
      finalResult = current ?? result;
      return;
    }
    if (vmBill && Number.isFinite(vmBill.billableMs) && vmBill.billableMs > 0) {
      const addedCost = calculateVmCostUsd(vmBill.billableMs, vmBill.size);
      const key = vmSizeKey(vmBill.size);
      const usageCopy = {
        ...tracker.usage,
        vmMs: tracker.usage.vmMs + vmBill.billableMs,
        vmUsd: Number(((tracker.usage.vmUsd ?? 0) + addedCost).toFixed(8)),
        vmMsByInstanceType: {
          ...tracker.usage.vmMsByInstanceType,
          [key]: (tracker.usage.vmMsByInstanceType?.[key] ?? 0) + vmBill.billableMs,
        },
        costUsd: Number((tracker.usage.costUsd + addedCost).toFixed(8)),
      };
      const segStartedAt =
        !tracker.settled && !tracker.pausedForInput
          ? accrueAgentTime(usageCopy, tracker.agentSegStartedAt, Date.now())
          : tracker.agentSegStartedAt;
      sql.exec(
        "UPDATE runs SET verification_json = ?1, usage_json = ?2, agent_seg_started_at = ?3 WHERE id = ?4 AND status = 'running'",
        JSON.stringify(result),
        JSON.stringify(usageCopy),
        segStartedAt,
        tracker.runId,
      );
      nextUsage = usageCopy;
      nextAgentSegStartedAt = segStartedAt;
    } else {
      sql.exec(
        "UPDATE runs SET verification_json = ?1 WHERE id = ?2 AND status = 'running'",
        JSON.stringify(result),
        tracker.runId,
      );
    }
    t.host.recordAndBroadcastEvent(tracker.runId, "run_verification", { runId: tracker.runId, ...result });
    committed = true;
    finalResult = result;
  });

  if (committed && vmBill && Number.isFinite(vmBill.billableMs) && vmBill.billableMs > 0) {
    tracker.usage = nextUsage;
    tracker.agentSegStartedAt = nextAgentSegStartedAt;
  }
  return { committed, result: finalResult };
}

export async function runVerification(t: Engine, tracker: ActiveRunTracker): Promise<RunVerification | null> {
  const sql = t.host.ctx.storage.sql;
  const row = sql
    .exec<{ status: string; verify_json: string | null; verification_json: string | null }>(
      "SELECT status, verify_json, verification_json FROM runs WHERE id = ?1",
      tracker.runId,
    )
    .toArray()[0];
  if (!row?.verify_json) return null;
  const spec = JSON.parse(row.verify_json) as RunVerifySpec;
  const prior = row.verification_json ? (JSON.parse(row.verification_json) as RunVerification) : null;
  // A recorded terminal result always stands: never re-run, never double-report, never double-bill.
  if (prior && prior.status !== "running") {
    await cancelVerifyActiveJobIfIdle(t);
    return prior;
  }
  if (row.status !== "running") {
    await cancelVerifyActiveJobIfIdle(t);
    return prior;
  }

  // Legacy running rows from before the `attempts` field count as 1 prior attempt so they resume across the upgrade.
  const priorAttempts = prior
    ? (typeof prior.attempts === "number" && Number.isFinite(prior.attempts) && prior.attempts >= 1
        ? Math.trunc(prior.attempts)
        : 1)
    : 0;

  // Bounded retries: if the agent kept restarting across all allowed attempts, fail cleanly without looping forever.
  if (prior && priorAttempts >= MAX_VERIFY_ATTEMPTS) {
    const interrupted: RunVerification = scrubRunVerification(
      {
        ...prior,
        status: "error" as const,
        attempts: priorAttempts,
        durationMs: Math.max(0, Date.now() - prior.startedAt),
        error: {
          code: "verify_interrupted",
          message: `The verify step was interrupted across ${priorAttempts} attempts (the agent restarted while it ran)`,
        },
      },
      spec.env,
    );
    const { committed, result } = commitVerificationResult(t, tracker, interrupted, null);
    await cancelVerifyActiveJobIfIdle(t);
    if (committed) {
      console.log(JSON.stringify({
        event: "run_verification",
        runId: tracker.runId,
        status: result.status,
        exitCode: result.exitCode ?? null,
        durationMs: result.durationMs ?? null,
        attempts: result.attempts ?? priorAttempts,
      }));
    }
    return result;
  }

  const attempt = priorAttempts + 1;
  const startedAt = prior?.startedAt ?? Date.now();
  const stepId = verifyStepId(tracker.runId);
  const running: RunVerification = {
    status: "running",
    command: scrubVerifyOutput(spec.command, spec.env),
    startedAt,
    attempts: attempt,
  };

  let alreadyTerminal: RunVerification | null | undefined;
  try {
    t.host.ctx.storage.transactionSync(() => {
      const currentRow = sql
        .exec<{ status: string; verification_json: string | null }>(
          "SELECT status, verification_json FROM runs WHERE id = ?1",
          tracker.runId,
        )
        .toArray()[0];
      const current = currentRow?.verification_json
        ? (JSON.parse(currentRow.verification_json) as RunVerification)
        : null;
      if (current && current.status !== "running") {
        alreadyTerminal = current;
        return;
      }
      if (!currentRow || currentRow.status !== "running") {
        alreadyTerminal = current;
        return;
      }
      sql.exec("UPDATE runs SET verification_json = ?1 WHERE id = ?2", JSON.stringify(running), tracker.runId);
      if (!prior) {
        // Emit the start event once (also marks progress for the stalled-run watchdog).
        t.host.recordAndBroadcastEvent(tracker.runId, "run_verification", { runId: tracker.runId, ...running });
      } else {
        // Refresh in-memory progress timestamp on resume without emitting a duplicate `run_verification` start event.
        t.host.noteRunActivity?.(tracker.runId);
      }
      ensureVerifyActiveJobSync(t, Date.now());
    });
  } catch (err) {
    t.host.alarmJobs.forget();
    throw err;
  }

  if (alreadyTerminal !== undefined) {
    await cancelVerifyActiveJobIfIdle(t);
    return alreadyTerminal;
  }

  // Arm the durable recovery alarm before invoking the sandbox so a deploy/restart mid-verify always wakes this DO.
  if (!t.host.isDestroying()) {
    await t.host.alarmJobs.rearm().catch((err: unknown) => {
      console.error("verify recovery alarm rearm failed", err instanceof Error ? err.message : String(err));
    });
  }

  if (attempt > 1) {
    console.log(JSON.stringify({
      event: "run_verification_resumed",
      runId: tracker.runId,
      attempt,
      maxAttempts: MAX_VERIFY_ATTEMPTS,
      stepId,
    }));
  }

  try {
    const outcome = await withDeadline(
      execVerify(t, spec, startedAt, stepId, attempt),
      verifyDeadlineMs(spec, ENVIRONMENT_COMMAND_WAIT_MS),
      () => ({
        result: verificationResult(spec, startedAt, {
          stdout: "",
          stderr: "",
          attempts: attempt,
          error: {
            code: "verify_deadline_exceeded",
            message: "The verify step got no answer from the sandbox within its timeout plus the environment wait and boot allowance; the run finishes without it",
          },
        }),
        vmBill: null,
      }),
    );

    if (outcome.vmBill && outcome.vmBill.billableMs > 0 && tracker.needsLegacyDefault) {
      const cfg = t.host.readConfigOrNull();
      if (cfg) await pinLegacyModel(t, tracker, cfg);
    }

    const { committed, result } = commitVerificationResult(t, tracker, outcome.result, outcome.vmBill);
    if (committed) {
      console.log(JSON.stringify({
        event: "run_verification",
        runId: tracker.runId,
        status: result.status,
        exitCode: result.exitCode ?? null,
        durationMs: result.durationMs ?? null,
        attempts: result.attempts ?? attempt,
      }));
    }
    return result;
  } finally {
    await cancelVerifyActiveJobIfIdle(t);
  }
}

async function execVerify(
  t: Engine,
  spec: RunVerifySpec,
  startedAt: number,
  stepId: string,
  attempt: number,
): Promise<{ result: RunVerification; vmBill: CapturedVmBill | null }> {
  let vmBill: CapturedVmBill | null = null;
  const pending: Promise<void>[] = [];
  try {
    const cfg = t.host.getConfig();
    // The same credit check, VM, policy and billing as a bash call; VM billable time is captured here and committed
    // atomically with the terminal verification result so a restart between exec and commit can never double-bill.
    const { isByok, model } = await t.assertVmComputeCredits(cfg);
    const execEnv = buildExecutionEnv(t, {
      standaloneByok: isByok,
      standaloneModel: model,
      onStandaloneSettlement: (p) => pending.push(p),
      execId: stepId,
      onCaptureVmBillableMs: (billableMs, size) => {
        if (Number.isFinite(billableMs) && billableMs > 0) {
          vmBill = { billableMs, size };
        }
      },
    });
    const defaultCwd = cfg.sandbox?.layout?.workdir ?? "/workspace";
    const result = await runVerifyCommand(execEnv, spec, defaultCwd, startedAt, BG, attempt);
    return { result, vmBill };
  } catch (err) {
    const apiErr = extractApiError(err);
    const rawMessage = apiErr?.message ?? (err instanceof Error ? err.message : String(err));
    return {
      result: verificationResult(spec, startedAt, {
        stdout: "",
        stderr: "",
        attempts: attempt,
        error: {
          code: apiErr?.code ?? "verify_exec_failed",
          message: formatVerifyExecErrorMessage(rawMessage, spec.env, "", ""),
        },
      }),
      vmBill,
    };
  } finally {
    if (pending.length) await Promise.all(pending).catch(() => {});
  }
}
