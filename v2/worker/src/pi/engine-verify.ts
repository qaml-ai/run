// A run's verify step (lib/run-verify.ts): after the agent's turns end and before the run is terminal, the command
// runs in the agent's sandbox through the bash tool's exec path, as the platform's command (no tool call, not in the
// conversation). Its sandbox time is billed with the run. The result is stored on the run row and sent as a
// `run_verification` event; it never changes the run's own outcome.
import type { Engine } from "./engine-context.ts";
import { BG, type ActiveRunTracker } from "./engine-shared.ts";
import { buildExecutionEnv, ENVIRONMENT_COMMAND_WAIT_MS } from "./engine-extensions.ts";
import { extractApiError } from "../types.ts";
import {
  DEFAULT_VERIFY_TIMEOUT_S,
  scrubRunVerification,
  scrubVerifyOutput,
  verificationResult,
  verifyCwd,
  verifyDeadlineMs,
  verifyScript,
  withDeadline,
  type RunVerification,
  type RunVerifySpec,
} from "../lib/run-verify.ts";

export async function runVerification(t: Engine, tracker: ActiveRunTracker): Promise<RunVerification | null> {
  const sql = t.host.ctx.storage.sql;
  const row = sql
    .exec<{ verify_json: string | null; verification_json: string | null }>("SELECT verify_json, verification_json FROM runs WHERE id = ?1", tracker.runId)
    .toArray()[0];
  if (!row?.verify_json) return null;
  const spec = JSON.parse(row.verify_json) as RunVerifySpec;
  const prior = row.verification_json ? JSON.parse(row.verification_json) as RunVerification : null;
  // Settlement can be entered again after an isolate restart: a recorded result stands, and a step that was running
  // when the isolate went is recorded as interrupted, never run a second time (a verifier may have side effects).
  if (prior && prior.status !== "running") return prior;
  let result: RunVerification;
  if (prior) {
    result = scrubRunVerification(
      {
        ...prior,
        status: "error",
        durationMs: Date.now() - prior.startedAt,
        error: { code: "verify_interrupted", message: "The verify step was interrupted (the agent restarted while it ran); it is not run twice" },
      },
      spec.env,
    );
  } else {
    const startedAt = Date.now();
    const running: RunVerification = { status: "running", command: scrubVerifyOutput(spec.command, spec.env), startedAt };
    sql.exec("UPDATE runs SET verification_json = ?1 WHERE id = ?2", JSON.stringify(running), tracker.runId);
    // The start is the run's progress too (the stalled-run watchdog reads the newest event).
    t.host.recordAndBroadcastEvent(tracker.runId, "run_verification", { runId: tracker.runId, ...running });
    result = await withDeadline(execVerify(t, spec, startedAt), verifyDeadlineMs(spec, ENVIRONMENT_COMMAND_WAIT_MS), () =>
      verificationResult(spec, startedAt, {
        stdout: "",
        stderr: "",
        error: {
          code: "verify_deadline_exceeded",
          message: "The verify step got no answer from the sandbox within its timeout plus the environment wait and boot allowance; the run finishes without it",
        },
      }));
  }
  sql.exec("UPDATE runs SET verification_json = ?1 WHERE id = ?2", JSON.stringify(result), tracker.runId);
  t.host.recordAndBroadcastEvent(tracker.runId, "run_verification", { runId: tracker.runId, ...result });
  console.log(JSON.stringify({
    event: "run_verification",
    runId: tracker.runId,
    status: result.status,
    exitCode: result.exitCode ?? null,
    durationMs: result.durationMs ?? null,
  }));
  return result;
}

async function execVerify(t: Engine, spec: RunVerifySpec, startedAt: number): Promise<RunVerification> {
  let stdout = "";
  let stderr = "";
  const pending: Promise<void>[] = [];
  try {
    const cfg = t.host.getConfig();
    // The same credit check, VM, policy and billing as a bash call; with the run still active, its time is the run's.
    const { isByok, model } = await t.assertVmComputeCredits(cfg);
    const execEnv = buildExecutionEnv(t, {
      standaloneByok: isByok,
      standaloneModel: model,
      onStandaloneSettlement: (p) => pending.push(p),
    });
    const defaultCwd = cfg.sandbox?.layout?.workdir ?? "/workspace";
    const res = await execEnv.exec(
      verifyScript(spec),
      {
        cwd: verifyCwd(spec, defaultCwd),
        timeout: spec.timeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_S,
        onOutput: (chunk, _ctx, meta) => {
          if (meta?.stream === "stderr") stderr += chunk;
          else stdout += chunk;
        },
      },
      BG,
    );
    if (!res.ok) {
      if (res.error.code === "timeout") return verificationResult(spec, startedAt, { stdout, stderr, timedOut: true });
      return verificationResult(spec, startedAt, { stdout, stderr, error: { code: "verify_exec_failed", message: res.error.message || "The command could not run" } });
    }
    return verificationResult(spec, startedAt, { exitCode: res.value.exitCode, stdout, stderr });
  } catch (err) {
    const apiErr = extractApiError(err);
    const rawMessage = apiErr?.message ?? (err instanceof Error ? err.message : String(err));
    return verificationResult(spec, startedAt, {
      stdout,
      stderr,
      error: { code: apiErr?.code ?? "verify_exec_failed", message: scrubVerifyOutput(rawMessage, spec.env).slice(0, 2000) },
    });
  } finally {
    if (pending.length) await Promise.all(pending).catch(() => {});
  }
}

