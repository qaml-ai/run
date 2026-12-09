/**
 * Pure Web-API helpers for scrubbing `verify.env` values out of verification output and commands.
 * Kept import-free so `lib/redact.ts` (reachable from browser/ingress bundles via `lib/reliable.ts`)
 * never pulls in `lib/run-verify.ts` or `node:crypto` via `lib/sandbox-env.ts`.
 */

/**
 * `verify.env` values shorter than this (including empty strings) are not scrubbed from recorded output,
 * so 1-3 character flags (e.g. `"1"`, `"0"`, `"yes"`, `"dev"`) do not mangle output text.
 */
export const VERIFY_SCRUB_MIN_LENGTH = 4;
const VERIFY_SCRUB_REPLACEMENT = "***";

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

export function scrubWithNeedles(text: string, needles: readonly string[]): string {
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

export interface ScrubbableVerification {
  command?: unknown;
  stdout?: unknown;
  stderr?: unknown;
  error?: unknown;
}

/** Scrubs `verify.env` values from a `RunVerification`-shaped record without mutating the input. */
export function scrubRunVerification<T extends ScrubbableVerification>(verification: T, env?: Record<string, string>): T {
  const needles = verifyEnvScrubNeedles(env);
  if (!needles.length) return verification;
  const command = typeof verification.command === "string" ? scrubWithNeedles(verification.command, needles) : verification.command;
  const stdout = typeof verification.stdout === "string" ? scrubWithNeedles(verification.stdout, needles) : verification.stdout;
  const stderr = typeof verification.stderr === "string" ? scrubWithNeedles(verification.stderr, needles) : verification.stderr;
  const errObj =
    verification.error && typeof verification.error === "object" && !Array.isArray(verification.error)
      ? (verification.error as Record<string, unknown>)
      : null;
  const errorMessage = errObj && typeof errObj.message === "string" ? scrubWithNeedles(errObj.message, needles) : errObj?.message;
  const errorChanged = errObj !== null && errorMessage !== errObj.message;
  if (
    command === verification.command &&
    stdout === verification.stdout &&
    stderr === verification.stderr &&
    !errorChanged
  ) {
    return verification;
  }
  return {
    ...verification,
    ...(command !== verification.command ? { command } : {}),
    ...(stdout !== verification.stdout ? { stdout } : {}),
    ...(stderr !== verification.stderr ? { stderr } : {}),
    ...(errorChanged ? { error: { ...errObj, message: errorMessage } } : {}),
  };
}
