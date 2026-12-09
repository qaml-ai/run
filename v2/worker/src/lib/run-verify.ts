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
import { ApiError } from "../types.ts";
import { DeadlineError, withTimeout } from "./reliable.ts";
import { validEnvName } from "./sandbox-env.ts";

/** The per-command limit of the sandbox's exec path (camelfs-env.ts MAX_VM_EXEC_TIMEOUT_S). */
export const MAX_VERIFY_TIMEOUT_S = 1170;
export const DEFAULT_VERIFY_TIMEOUT_S = 600;
export const MAX_VERIFY_COMMAND_BYTES = 64 * 1024;
export const MAX_VERIFY_ENV_VARS = 50;
/** Kept of each output stream on the run: the head and the tail. */
export const VERIFY_OUTPUT_HEAD_BYTES = 8 * 1024;
export const VERIFY_OUTPUT_TAIL_BYTES = 24 * 1024;
/**
 * `verify.env` values shorter than this (including empty strings) are not scrubbed from recorded output,
 * so 1-3 character flags (e.g. `"1"`, `"0"`, `"yes"`, `"dev"`) do not mangle output text.
 */
export const VERIFY_SCRUB_MIN_LENGTH = 4;
const VERIFY_SCRUB_REPLACEMENT = "***";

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
  error?: { code: string; message: string };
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

function toBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/**
 * Collects unique scrubbing needles for every `verify.env` value of length >= VERIFY_SCRUB_MIN_LENGTH,
 * covering exact matches plus shell-escaped (inner `shQuote`), JSON-escaped, URL-encoded, and UTF-8 base64 forms.
 * Sorted longest-first so longer values and encoded forms are replaced before shorter substrings.
 */
export function verifyEnvScrubNeedles(env?: Record<string, string>): string[] {
  if (!env) return [];
  const needles = new Set<string>();
  for (const raw of Object.values(env)) {
    if (typeof raw !== "string" || raw.length < VERIFY_SCRUB_MIN_LENGTH) continue;
    needles.add(raw);
    // Inner form of shQuote(raw): matches both `shQuote(raw)` (`'...'` -> `'***'`) and bash `set -x` (`export 'K=...'`).
    const shEscaped = raw.replace(/'/g, `'\\''`);
    if (shEscaped.length >= VERIFY_SCRUB_MIN_LENGTH) needles.add(shEscaped);
    const jsonEscaped = JSON.stringify(raw).slice(1, -1);
    if (jsonEscaped.length >= VERIFY_SCRUB_MIN_LENGTH) needles.add(jsonEscaped);
    try {
      const urlEncoded = encodeURIComponent(raw);
      if (urlEncoded.length >= VERIFY_SCRUB_MIN_LENGTH) needles.add(urlEncoded);
    } catch {
      // Unpaired UTF-16 surrogates throw URIError; the other forms still apply.
    }
    const b64 = toBase64Utf8(raw);
    if (b64.length >= VERIFY_SCRUB_MIN_LENGTH) needles.add(b64);
  }
  return [...needles].sort((a, b) => b.length - a.length);
}

function scrubWithNeedles(text: string, needles: readonly string[]): string {
  if (!text || !needles.length) return text;
  let out = text;
  for (const needle of needles) {
    if (out.includes(needle)) out = out.replaceAll(needle, VERIFY_SCRUB_REPLACEMENT);
  }
  return out;
}

/** Replaces every known `verify.env` value (length >= VERIFY_SCRUB_MIN_LENGTH) and common encoded forms with `"***"`. */
export function scrubVerifyOutput(text: string, env?: Record<string, string>): string {
  if (!text || !env) return text;
  return scrubWithNeedles(text, verifyEnvScrubNeedles(env));
}

/** Scrubs `verify.env` values from a `RunVerification` record without mutating the input. */
export function scrubRunVerification(verification: RunVerification, env?: Record<string, string>): RunVerification {
  const needles = verifyEnvScrubNeedles(env);
  if (!needles.length) return verification;
  const command = scrubWithNeedles(verification.command, needles);
  const stdout = verification.stdout !== undefined ? scrubWithNeedles(verification.stdout, needles) : undefined;
  const stderr = verification.stderr !== undefined ? scrubWithNeedles(verification.stderr, needles) : undefined;
  const errorMessage = verification.error ? scrubWithNeedles(verification.error.message, needles) : undefined;
  if (
    command === verification.command &&
    stdout === verification.stdout &&
    stderr === verification.stderr &&
    (!verification.error || errorMessage === verification.error.message)
  ) {
    return verification;
  }
  return {
    ...verification,
    command,
    ...(stdout !== undefined ? { stdout } : {}),
    ...(stderr !== undefined ? { stderr } : {}),
    ...(verification.error ? { error: { ...verification.error, message: errorMessage! } } : {}),
  };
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
 */
export function verifyScript(spec: RunVerifySpec): string {
  const exports = Object.entries(spec.env ?? {}).map(([k, v]) => `export ${k}=${shQuote(v)}\n`).join("");
  return `__camelrun_verify_back=$OLDPWD\n(\n${exports}${spec.command}\n)\n__camelrun_verify_rc=$?\n` +
    `cd -- "$__camelrun_verify_back" 2>/dev/null\nunset __camelrun_verify_back\n(exit $__camelrun_verify_rc)`;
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

/** The recorded result of a command that ran (or timed out), with `verify.env` values scrubbed before bounding. */
export function verificationResult(
  spec: RunVerifySpec,
  startedAt: number,
  res: { exitCode?: number; stdout: string; stderr: string; timedOut?: boolean; error?: { code: string; message: string } },
): RunVerification {
  const needles = verifyEnvScrubNeedles(spec.env);
  const so = boundOutput(scrubWithNeedles(res.stdout, needles));
  const se = boundOutput(scrubWithNeedles(res.stderr, needles));
  const error = res.error
    ? { ...res.error, message: scrubWithNeedles(res.error.message, needles) }
    : undefined;
  const status: RunVerification["status"] = error ? "error" : res.timedOut ? "timed_out" : res.exitCode === 0 ? "passed" : "failed";
  return {
    status,
    command: scrubWithNeedles(spec.command, needles),
    startedAt,
    durationMs: Date.now() - startedAt,
    ...(res.exitCode !== undefined && !res.timedOut && !error ? { exitCode: res.exitCode } : {}),
    stdout: so.text,
    stderr: se.text,
    stdoutBytes: so.bytes,
    stderrBytes: se.bytes,
    ...(so.truncated ? { stdoutTruncated: true } : {}),
    ...(se.truncated ? { stderrTruncated: true } : {}),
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
