/**
 * Transient apt/mirror network failure classification and bounded exponential backoff for sandbox environment builds
 * (CamelfsContainerDO.buildEnvironment).
 *
 * Production 2026-12-08 (react-lead-form): apt-get update hit an OpenSSL connection reset from deb.debian.org while
 * fetching trixie InRelease, leaving a truncated partial file that failed OpenPGP splitting ("Splitting up ... into
 * data and signature failed" / "E: The repository ... is not signed."). The daemon did not classify it as transient
 * and the holder immediately marked the environment failed, holding a 10-minute failed-env backoff (ENV_RETRY_MIN_MS).
 *
 * Mirroring the daemon's own step-level retry (camelfsd environment_system.go), the holder retries a system-package
 * build stage in a fresh container (with bounded exponential backoff) when the daemon reports a classified-transient
 * apt/mirror failure, before marking the environment failed. Permanent errors (package not found, 404/403, untrusted
 * NO_PUBKEY, dpkg/dependency failures, unsafe packages, tenant setup failures) always fail fast with zero retries.
 */

export const ENV_TRANSIENT_MAX_ATTEMPTS = 3;
export const ENV_TRANSIENT_RETRY_BASE_MS = 2_000;
export const ENV_TRANSIENT_RETRY_MAX_MS = 16_000;

const APT_PERMANENT_RE = /Unable to locate package|has no installation candidate|Version '[^']*' for '[^']*' was not found|Couldn't find any package by|Sub-process \/usr\/bin\/dpkg|held broken packages|unmet dependencies|\b(?:400\s+Bad Request|401\s+Unauthorized|403\s+Forbidden|404\s+Not Found|410\s+Gone)\b|\b(?:NO_PUBKEY|EXPKEYSIG|REVKEYSIG|KEYEXPIRED)\b|does not have a Release file/i;

const APT_TRANSIENT_RE = /connection reset by peer|connection closed prematurely|error reading from server|openssl system call error|gnutls recv error|unexpected end of file|broken pipe|\beconnreset\b|could not handshake|connection timed out|operation timed out|\btimed out\b|could not connect to|network is unreachable|no route to host|connection refused|temporary failure resolving|could not resolve|\b(?:500|502|503|504|429)\s+(?:internal server error|bad gateway|service unavailable|gateway timeout|too many requests|\[)|internal server error|bad gateway|service unavailable|gateway timeout|too many requests|hash sum mismatch|file has unexpected size|size mismatch|mirror sync in progress|writing more data than expected|undetermined error|splitting up .* into data and signature failed|clearsigned file isn't valid/i;

/**
 * Whether a failed system-stage environment build failed due to a transient apt/mirror network error that is safe to
 * retry in a fresh container before marking the environment failed.
 */
export function isTransientEnvBuildError(
  code: string | undefined,
  message: string | undefined,
  logTail?: string | undefined,
): boolean {
  if (code !== "environment_package_install_failed") return false;
  const text = `${message ?? ""}\n${logTail ?? ""}`;
  if (APT_PERMANENT_RE.test(text)) return false;
  return APT_TRANSIENT_RE.test(text);
}

/** Bounded exponential backoff (base, 2*base, 4*base, ..., capped at maxMs) after failed `attempt` (1-indexed). */
export function envBuildRetryDelayMs(
  attempt: number,
  baseMs = ENV_TRANSIENT_RETRY_BASE_MS,
  maxMs = ENV_TRANSIENT_RETRY_MAX_MS,
): number {
  if (baseMs <= 0 || attempt <= 0) return 0;
  return Math.min(maxMs, baseMs * 2 ** Math.min(attempt - 1, 10));
}
