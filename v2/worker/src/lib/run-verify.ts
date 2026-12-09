/**
 * A run's `verify` step: a command run in the agent's own sandbox after the agent's turns end (the same VM image,
 * layout, environment and workspace state the agent left), whose result is recorded on the run (`verification`) and
 * sent as a `run_verification` event before the run's terminal event. It is the platform's command, not the agent's:
 * it is no tool call, does not enter the conversation, and its result never changes the run's own outcome (a failing
 * verifier leaves a completed run completed). Its sandbox time is billed with the run, like any command.
 *
 * It goes through the same exec path as the agent's bash tool (pi/camelfs-env.ts), with its own timeout up to that
 * path's per-command limit (MAX_VERIFY_TIMEOUT_S), in a subshell so the agent's shell keeps its own directory and
 * variables (verifyScript).
 */
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { ApiError, extractApiError } from "../types.ts";
import { DeadlineError, withTimeout } from "./reliable.ts";
import { validEnvName } from "./sandbox-env.ts";
import {
  createVerifyScrubber,
  scrubRunVerification,
  scrubVerifyOutput,
  VERIFY_SCRUB_MIN_LENGTH,
  verifyEnvScrubNeedles,
} from "./verify-scrub.ts";

export { createVerifyScrubber, scrubRunVerification, scrubVerifyOutput, VERIFY_SCRUB_MIN_LENGTH, verifyEnvScrubNeedles };

/** The per-command limit of the sandbox's exec path (camelfs-env.ts MAX_VM_EXEC_TIMEOUT_S). */
export const MAX_VERIFY_TIMEOUT_S = 1170;
export const DEFAULT_VERIFY_TIMEOUT_S = 600;
export const MAX_VERIFY_COMMAND_BYTES = 64 * 1024;
export const MAX_VERIFY_ENV_VARS = 50;
/** Maximum total attempts for a run's verify step across DO restarts (1 initial + up to 2 automatic retries). */
export const MAX_VERIFY_ATTEMPTS = 3;
/** Kept of each output stream on the run: the head and the tail. */
export const VERIFY_OUTPUT_HEAD_BYTES = 8 * 1024;
export const VERIFY_OUTPUT_TAIL_BYTES = 24 * 1024;

export interface RunVerifySpec {
  command: string;
  /** Seconds, 1 to 1170 (default 600). */
  timeoutSeconds?: number;
  /** Environment variables for the command; values are redacted to `"***"` on API reads. */
  env?: Record<string, string>;
  /** Absolute; default: the sandbox layout's workdir, else /workspace. */
  cwd?: string;
}

export interface RunVerification {
  /**
   * `passed` (exit 0), `failed` (another exit code), `timed_out`, or `error` (the command could not run: the sandbox,
   * credits; `error` says why). `running` while it runs.
   */
  status: "running" | "passed" | "failed" | "timed_out" | "error";
  command: string;
  startedAt: number;
  durationMs?: number;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  /** The full sizes the Worker received; `*Truncated` when the middle of a stream was cut from the record. */
  stdoutBytes?: number;
  stderrBytes?: number;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  /** Number of execution attempts (1 normally; >1 when resumed/retried after an agent restart). */
  attempts?: number;
  error?: { code: string; message: string };
}

/** Deterministic idempotent exec id for a run's verify step (`CamelfsLineageDO` receipt + in-flight dedupe key). */
export function verifyStepId(runId: string): string {
  return `verify:${runId}`;
}

function invalid(message: string): ApiError {
  return new ApiError(400, "invalid_verify", message);
}

/** Validates `verify` (a run's, or an agent's default). `null` turns it off; a string is the command. */
export function normalizeRunVerify(raw: unknown, field = "verify"): RunVerifySpec | null {
  if (raw === null || raw === undefined) return null;
  const r = typeof raw === "string" ? { command: raw } : raw;
  if (!r || typeof r !== "object" || Array.isArray(r)) throw invalid(`\`${field}\` must be { command, timeoutSeconds?, env?, cwd? }, a command string, or null`);
  const { command, timeoutSeconds, env, cwd, ...rest } = r as Record<string, unknown>;
  if (Object.keys(rest).length) throw invalid(`\`${field}.${Object.keys(rest)[0]}\` is not a verify field (command, timeoutSeconds, env, cwd)`);
  if (typeof command !== "string" || !command.trim() || command.includes("\0") || new TextEncoder().encode(command).length > MAX_VERIFY_COMMAND_BYTES) {
    throw invalid(`\`${field}.command\` must be a non-empty command of at most ${MAX_VERIFY_COMMAND_BYTES} bytes`);
  }
  const out: RunVerifySpec = { command };
  if (timeoutSeconds !== undefined && timeoutSeconds !== null) {
    if (typeof timeoutSeconds !== "number" || !Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > MAX_VERIFY_TIMEOUT_S) {
      throw invalid(`\`${field}.timeoutSeconds\` must be an integer from 1 to ${MAX_VERIFY_TIMEOUT_S}`);
    }
    out.timeoutSeconds = timeoutSeconds;
  }
  if (env !== undefined && env !== null) {
    if (typeof env !== "object" || Array.isArray(env)) throw invalid(`\`${field}.env\` must be an object of variables`);
    const entries = Object.entries(env as Record<string, unknown>);
    if (entries.length > MAX_VERIFY_ENV_VARS) throw invalid(`\`${field}.env\` holds at most ${MAX_VERIFY_ENV_VARS} variables`);
    const vars: Record<string, string> = {};
    for (const [k, v] of entries) {
      if (!validEnvName(k)) throw invalid(`\`${field}.env.${k.slice(0, 100)}\`: not an allowed variable name`);
      if (typeof v !== "string" || v.includes("\0") || v.length > 32 * 1024) throw invalid(`\`${field}.env.${k}\` must be a string of at most 32 KiB`);
      vars[k] = v;
    }
    if (entries.length) out.env = vars;
  }
  if (cwd !== undefined && cwd !== null) {
    if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.includes("\0") || cwd.length > 1024) throw invalid(`\`${field}.cwd\` must be an absolute path`);
    out.cwd = cwd;
  }
  return out;
}

export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The directory the exec path enters before the script (the daemon maps /workspace to the VM's workspace, wherever it
 * is mounted). "/workspace" itself means "stay where the shell is" to the exec path, so it is named "/workspace/.".
 */
export function verifyCwd(spec: RunVerifySpec, defaultCwd: string): string {
  const cwd = spec.cwd ?? defaultCwd;
  return cwd === "/workspace" ? "/workspace/." : cwd;
}

/**
 * The script the sandbox runs after entering verifyCwd: the command in a subshell with its variables, then the agent's
 * shell goes back to the directory it was in (the exec path's `cd` left it in OLDPWD), so the agent's next command
 * starts where it left off, with its own variables. The script's status is the command's.
 *
 * Resets `errexit`/`nounset` in the wrapper and `errexit`/`nounset`/`errtrace`/`pipefail` inside the subshell so shell
 * options left behind by an agent's earlier bash commands cannot abort the verifier or kill the persistent shell before
 * the daemon captures its exit code and sentinel.
 */
export function verifyScript(spec: RunVerifySpec): string {
  const exports = Object.entries(spec.env ?? {}).map(([k, v]) => `export ${k}=${shQuote(v)}\n`).join("");
  return `set +e +u\n__camelrun_verify_back=\${OLDPWD-}\n(\nset +e +u +E +o pipefail\n${exports}${spec.command}\n)\n__camelrun_verify_rc=$?\n` +
    `if [ -n "$__camelrun_verify_back" ]; then cd -- "$__camelrun_verify_back" 2>/dev/null || true; fi\nunset __camelrun_verify_back\n(exit $__camelrun_verify_rc)`;
}

/** A stream as the run keeps it: head and tail, the middle replaced by a marker. */
export function boundOutput(text: string): { text: string; bytes: number; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= VERIFY_OUTPUT_HEAD_BYTES + VERIFY_OUTPUT_TAIL_BYTES) return { text, bytes: bytes.length, truncated: false };
  const dec = new TextDecoder();
  const head = dec.decode(bytes.subarray(0, VERIFY_OUTPUT_HEAD_BYTES));
  const tail = dec.decode(bytes.subarray(bytes.length - VERIFY_OUTPUT_TAIL_BYTES));
  const omitted = bytes.length - VERIFY_OUTPUT_HEAD_BYTES - VERIFY_OUTPUT_TAIL_BYTES;
  return { text: `${head}\n[verify: output truncated, ${omitted} bytes omitted]\n${tail}`, bytes: bytes.length, truncated: true };
}

/** Max characters kept in a verify error message (including any appended stdout/stderr tail). */
export const VERIFY_ERROR_MESSAGE_MAX_CHARS = 2000;
const VERIFY_ERROR_TAIL_MAX_CHARS = 800;

function tailSnippet(scrubbed: string, maxChars: number): string {
  const trimmed = scrubbed.trim();
  if (!trimmed) return "";
  if (trimmed.length <= maxChars) return trimmed;
  return `...${trimmed.slice(-(maxChars - 3))}`;
}

/**
 * Formats a `verify_exec_failed` error message so callers never see a bare `"EOF"`: expands bare EOF,
 * scrubs `verify.env` values via the existing scrub path before slicing, and appends a bounded tail of
 * captured stderr/stdout when present.
 */
export function formatVerifyExecErrorMessage(
  rawMessage: string | undefined,
  env: Record<string, string> | undefined,
  stdout: string,
  stderr: string,
  exitCode?: number,
): string {
  const scrubber = createVerifyScrubber(env);
  const cleaned = scrubber.scrub((rawMessage ?? "").trim());
  let base: string;
  if (!cleaned) {
    base = "The command could not run";
  } else if (cleaned === "EOF") {
    base = exitCode !== undefined
      ? `The sandbox exec stream closed unexpectedly (EOF, exit code ${exitCode})`
      : "The sandbox exec stream closed unexpectedly (EOF) without reporting an exit code";
  } else {
    base = exitCode !== undefined ? `${cleaned} (exit code ${exitCode})` : cleaned;
  }

  // Scrub full streams BEFORE slicing the tail so a secret spanning the tail cut never leaks.
  const errTail = tailSnippet(scrubber.scrub(stderr), VERIFY_ERROR_TAIL_MAX_CHARS);
  const outTail = tailSnippet(scrubber.scrub(stdout), VERIFY_ERROR_TAIL_MAX_CHARS);
  const parts = [base];
  if (errTail) parts.push(`stderr tail: ${errTail}`);
  if (outTail) parts.push(`stdout tail: ${outTail}`);
  const combined = parts.join("\n");
  if (combined.length <= VERIFY_ERROR_MESSAGE_MAX_CHARS) return combined;
  return `${combined.slice(0, VERIFY_ERROR_MESSAGE_MAX_CHARS - 3)}...`;
}

function extractExitCode(value: unknown): number | undefined {
  if (!value || typeof value !== "object") return undefined;
  const direct = (value as { exitCode?: unknown }).exitCode;
  if (typeof direct === "number" && Number.isInteger(direct) && direct >= 0) return direct;
  const cause = (value as { cause?: unknown }).cause;
  if (cause && typeof cause === "object" && cause !== value) {
    const nested = (cause as { exitCode?: unknown }).exitCode;
    if (typeof nested === "number" && Number.isInteger(nested) && nested >= 0) return nested;
  }
  return undefined;
}

/**
 * Runs a verify spec against `execEnv`, returning a scrubbed, bounded `RunVerification`.
 * If the exec error carries a real process exit code (e.g. an exec stream that closed when the
 * process exited), records that exit code and output as `passed`/`failed` instead of `verify_exec_failed`.
 * Otherwise replaces opaque messages (like bare `"EOF"`) with a descriptive message plus a bounded,
 * scrubbed stdout/stderr tail.
 */
export async function runVerifyCommand(
  execEnv: Pick<ExecutionEnv, "exec">,
  spec: RunVerifySpec,
  defaultCwd: string,
  startedAt: number,
  context: Context,
  attempts?: number,
): Promise<RunVerification> {
  let stdout = "";
  let stderr = "";
  const attemptField = attempts !== undefined ? { attempts } : {};
  try {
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
      context,
    );
    if (!res.ok) {
      if (res.error.code === "timeout") return verificationResult(spec, startedAt, { stdout, stderr, timedOut: true, ...attemptField });
      const exitCode = extractExitCode(res.error);
      if (exitCode !== undefined) {
        return verificationResult(spec, startedAt, { exitCode, stdout, stderr, ...attemptField });
      }
      return verificationResult(spec, startedAt, {
        stdout,
        stderr,
        ...attemptField,
        error: {
          code: "verify_exec_failed",
          message: formatVerifyExecErrorMessage(res.error.message, spec.env, stdout, stderr),
        },
      });
    }
    return verificationResult(spec, startedAt, { exitCode: res.value.exitCode, stdout, stderr, ...attemptField });
  } catch (err) {
    const exitCode = extractExitCode(err);
    if (exitCode !== undefined) {
      return verificationResult(spec, startedAt, { exitCode, stdout, stderr, ...attemptField });
    }
    const apiErr = extractApiError(err);
    const rawMessage = apiErr?.message ?? (err instanceof Error ? err.message : String(err));
    return verificationResult(spec, startedAt, {
      stdout,
      stderr,
      ...attemptField,
      error: {
        code: apiErr?.code ?? "verify_exec_failed",
        message: formatVerifyExecErrorMessage(rawMessage, spec.env, stdout, stderr),
      },
    });
  }
}

/** The recorded result of a command that ran (or timed out), with `verify.env` values scrubbed before bounding. */
export function verificationResult(
  spec: RunVerifySpec,
  startedAt: number,
  res: { exitCode?: number; stdout: string; stderr: string; timedOut?: boolean; attempts?: number; error?: { code: string; message: string } },
): RunVerification {
  const scrubber = createVerifyScrubber(spec.env);
  const so = boundOutput(scrubber.scrub(res.stdout));
  const se = boundOutput(scrubber.scrub(res.stderr));
  const error = res.error
    ? { ...res.error, message: scrubber.scrub(res.error.message) }
    : undefined;
  const status: RunVerification["status"] = error ? "error" : res.timedOut ? "timed_out" : res.exitCode === 0 ? "passed" : "failed";
  return {
    status,
    command: scrubber.scrub(spec.command),
    startedAt,
    durationMs: Date.now() - startedAt,
    ...(res.exitCode !== undefined && !res.timedOut && !error ? { exitCode: res.exitCode } : {}),
    stdout: so.text,
    stderr: se.text,
    stdoutBytes: so.bytes,
    stderrBytes: se.bytes,
    ...(so.truncated ? { stdoutTruncated: true } : {}),
    ...(se.truncated ? { stderrTruncated: true } : {}),
    ...(res.attempts !== undefined ? { attempts: res.attempts } : {}),
    ...(error ? { error } : {}),
  };
}

/**
 * How long a run waits for its verify step at most: the command's timeout, an environment still building
 * (`environmentWaitMs`, the exec path's own wait), and a boot.
 */
export function verifyDeadlineMs(spec: RunVerifySpec, environmentWaitMs: number): number {
  return Math.min(VERIFY_DEADLINE_CAP_MS, (spec.timeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_S) * 1000 + environmentWaitMs + VERIFY_BOOT_GRACE_MS);
}
export const VERIFY_BOOT_GRACE_MS = 5 * 60_000;
/**
 * Below the stalled-run watchdog (agent/runs.ts STALLED_RUN_FAIL_AFTER_MS, 25 minutes without progress; the step's
 * start event is its last progress): the step ends as `verify_deadline_exceeded`, never the run as `run_stalled`.
 */
export const VERIFY_DEADLINE_CAP_MS = 24 * 60_000;

/**
 * The exec path bounds each of its steps itself; this is the run's own bound on top, so a sandbox that never answers
 * (gone mid-call) cannot hold the run open: past `ms`, the result is `onTimeout()`'s and the call is left to end alone.
 */
export async function withDeadline<T>(work: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  try {
    return await withTimeout(work, ms, "verify step");
  } catch (err) {
    if (err instanceof DeadlineError) return onTimeout();
    throw err;
  }
}
