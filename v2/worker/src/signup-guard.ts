import { randomId, sha256Hex } from "./crypto.ts";
import { apiError } from "./lib/error-codes.ts";
import { ApiError, type Env } from "./types.ts";
import { recordCriticalSignal } from "./critical-signal.ts";

export { normalizeConsoleEmail } from "../../shared/console-email.ts";

export type SignupMode = "open" | "oauth_only" | "invite";

export function signupMode(env: Pick<Env, "SIGNUP_MODE">): SignupMode {
  if (env.SIGNUP_MODE === "oauth_only" || env.SIGNUP_MODE === "invite") return env.SIGNUP_MODE;
  return "open";
}

function positive(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

/**
 * The disposable-domain list (about 170 KiB, built into a Set) loads on the first signup check, not when an isolate
 * starts: every cold Worker and Durable Object isolate used to parse and build it.
 */
let disposableDomains: Promise<Set<string>> | null = null;
function loadDisposableDomains(): Promise<Set<string>> {
  disposableDomains ??= Promise.all([import("./data/disposable-email-domains.ts"), import("./data/disposable-email-domains.local.ts")])
    .then(([a, b]) => new Set([...a.disposableEmailDomains, ...b.localDisposableEmailDomains]));
  return disposableDomains;
}

export async function assertSignupEmailAllowed(env: Pick<Env, "DISPOSABLE_DOMAINS_EXTRA" | "DISPOSABLE_EMAIL_BLOCK_ENABLED">, email: string): Promise<void> {
  if (env.DISPOSABLE_EMAIL_BLOCK_ENABLED === "false") return;
  const disposable = await loadDisposableDomains();
  const extra = new Set((env.DISPOSABLE_DOMAINS_EXTRA ?? "").toLowerCase().split(/[\s,]+/).filter(Boolean));
  let domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase().replace(/\.$/, "");
  while (domain.includes(".")) {
    if (disposable.has(domain) || extra.has(domain)) {
      throw new ApiError(400, "disposable_email", "Disposable email addresses cannot be used to sign up. Use a permanent email address.");
    }
    domain = domain.slice(domain.indexOf(".") + 1);
  }
}

let warnedMissingTurnstile = false;
export function warnAbuseConfiguration(env: Pick<Env, "TURNSTILE_SITE_KEY" | "TURNSTILE_SECRET">): void {
  if ((!env.TURNSTILE_SITE_KEY || !env.TURNSTILE_SECRET) && !warnedMissingTurnstile) {
    warnedMissingTurnstile = true;
    console.warn({ message: "Turnstile disabled: set both TURNSTILE_SITE_KEY and TURNSTILE_SECRET. Authentication remains available.", code: "turnstile_unconfigured" });
  }
}

export async function verifyTurnstile(
  env: Pick<Env, "TURNSTILE_SITE_KEY" | "TURNSTILE_SECRET">,
  input: { token: unknown; ip: string; hostname: string; action: "signup" | "signin" | "verify_resend" | "password_reset" | "preview_activate" | "preview_claim" },
): Promise<void> {
  // Only preview step-up is mandatory during outages. Preserve the account flows' availability policy.
  const strict = input.action === "preview_activate" || input.action === "preview_claim";
  const unavailable = () => apiError("binding_missing", "Preview verification is temporarily unavailable.");
  if (strict && (!env.TURNSTILE_SITE_KEY?.trim() || !env.TURNSTILE_SECRET?.trim())) throw unavailable();
  warnAbuseConfiguration(env);
  if (!env.TURNSTILE_SITE_KEY || !env.TURNSTILE_SECRET) return;
  if (typeof input.token !== "string" || !input.token || input.token.length > 2048 || !input.hostname) {
    throw new ApiError(403, "turnstile_required", "Complete the security check and try again.");
  }
  let result: { success?: boolean; hostname?: string; action?: string; "error-codes"?: unknown };
  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: input.token, ...(input.ip !== "unknown" ? { remoteip: input.ip } : {}) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("Siteverify unavailable");
    result = await response.json() as typeof result;
    if (!result || typeof result.success !== "boolean") throw new Error("Invalid Siteverify response");
  } catch {
    if (strict) throw unavailable();
    console.warn({ message: "Turnstile validation unavailable; request allowed", code: "turnstile_fail_open" });
    return;
  }
  // Siteverify reports a bad secret as HTTP 200 with success:false. These
  // backend configuration failures cannot be repaired by another user challenge.
  const serviceErrors = new Set(["missing-input-secret", "invalid-input-secret", "bad-request", "internal-error"]);
  const errors = Array.isArray(result["error-codes"])
    ? result["error-codes"].filter((code): code is string => typeof code === "string" && serviceErrors.has(code))
    : [];
  if (result.success === false && errors.length) {
    if (strict) throw unavailable();
    console.error({ message: "Turnstile server configuration or service failure; request allowed", code: "turnstile_configuration_error", errors });
    return;
  }
  if (result.success !== true || result.hostname !== input.hostname || result.action !== input.action) {
    throw new ApiError(403, "turnstile_failed", "The security check failed or expired. Complete it again and retry.");
  }
}

export interface SignupInvite {
  id: string;
  expiresAt: number;
  remainingUses: number;
  note: string | null;
  revoked: boolean;
  createdAt: number;
  createdBy: string;
}

/** IPv6 privacy addresses from the same /64 share one bucket. URL parsing
 * canonicalizes equivalent compressed and IPv4-mapped IPv6 spellings. */
export function authRateLimitIp(ip: string): string {
  if (!ip.includes(":")) return ip;
  try {
    const host = new URL(`http://[${ip}]`).hostname.slice(1, -1);
    const [left, right] = host.split("::");
    const before = left ? left.split(":") : [];
    const after = right ? right.split(":") : [];
    const groups = right === undefined ? before : [...before, ...Array(8 - before.length - after.length).fill("0"), ...after];
    if (groups.slice(0, 5).every(group => Number.parseInt(group, 16) === 0) && Number.parseInt(groups[5], 16) === 0xffff) {
      return [Number.parseInt(groups[6], 16) >> 8, Number.parseInt(groups[6], 16) & 255, Number.parseInt(groups[7], 16) >> 8, Number.parseInt(groups[7], 16) & 255].join(".");
    }
    return `${groups.slice(0, 4).map(group => Number.parseInt(group, 16).toString(16)).join(":")}::/64`;
  } catch { return ip; }
}

export async function enforceAuthRateLimit(env: Env, input: { kind: "signup" | "signin" | "invite_lookup"; ip: string; asn?: number; account?: string; failed?: boolean }): Promise<void> {
  if (env.AUTH_RATE_LIMIT_ENABLED === "false") return;
  const windowMs = input.kind === "invite_lookup" ? 600_000 : input.kind === "signup" ? 3_600_000 : positive(env.SIGNIN_WINDOW_SECONDS, 900) * 1000;
  const dimensions: Array<[string, string, number]> = [];
  if (!input.failed) dimensions.push(["ip", authRateLimitIp(input.ip), input.kind === "invite_lookup" ? 60 : positive(input.kind === "signup" ? env.SIGNUP_IP_LIMIT : env.SIGNIN_IP_LIMIT, input.kind === "signup" ? 3 : 30)]);
  if (input.kind === "signup" && Number.isSafeInteger(input.asn) && input.asn! > 0) dimensions.push(["asn", String(input.asn), positive(env.SIGNUP_ASN_LIMIT, 200)]);
  // Successful sign-ins never consume or consult an account's failed-attempt bucket.
  if (input.kind === "signin" && input.failed && input.account) dimensions.push(["account", input.account.trim().toLowerCase(), positive(env.SIGNIN_ACCOUNT_LIMIT, 10)]);
  const retryAfterSeconds = await takeAuthBuckets(env, input.kind, dimensions.map(([dimension, value, limit]) => ({ dimension, value, limit, windowMs })));
  if (retryAfterSeconds !== null) throw apiError("auth_rate_limited", `Too many ${input.kind === "invite_lookup" ? "invite lookup" : input.kind === "signup" ? "signup" : "sign-in"} attempts. Try again in ${retryAfterSeconds} seconds.`, { retryAfterSeconds });
}

export type AuthBucket = { dimension: string; value: string; limit: number; windowMs: number };

export async function takeAuthBuckets(env: Env, kind: string, buckets: AuthBucket[]): Promise<number | null> {
  for (const { dimension, value, limit, windowMs } of buckets) {
    try {
      if (!env.SIGNUP_GUARD_DO) throw new Error("Missing limiter binding");
      const hash = await sha256Hex(`${kind}:${dimension}:${value}`);
      const result = await env.SIGNUP_GUARD_DO.getByName(`rate:${hash}`).take(limit, windowMs);
      if (!result.allowed) return result.retryAfter;
    } catch {
      console.error({ message: "Authentication limiter storage unavailable; request allowed", code: "auth_limiter_fail_open", kind, dimension });
      recordCriticalSignal(env.ANALYTICS, "auth_limiter_fail_open", { detail: `${kind} ${dimension}` });
    }
  }
  return null;
}

function inviteDirectory(env: Env) {
  if (!env.SIGNUP_GUARD_DO) throw new ApiError(503, "invite_unavailable", "Invite signup is temporarily unavailable. Please try again later.");
  return env.SIGNUP_GUARD_DO.getByName("invites");
}

export async function mintSignupInvite(env: Env, input: { expiresInHours?: number; uses?: number; note?: string }, actor: string): Promise<SignupInvite & { code: string }> {
  const hours = input.expiresInHours ?? 168;
  const uses = input.uses ?? 1;
  if (!Number.isFinite(hours) || hours <= 0 || !Number.isSafeInteger(uses) || uses <= 0 || !Number.isSafeInteger(Math.ceil(Date.now() + hours * 3_600_000))) throw new ApiError(400, "invalid_invite", "Invite lifetime and use count must be positive numbers.");
  const code = randomId("invite", 24);
  const row = await inviteDirectory(env).mint({ id: randomId("inv", 12), codeHash: await sha256Hex(code), expiresAt: Math.ceil(Date.now() + hours * 3_600_000), uses, note: input.note ?? null, actor });
  return { ...row, code };
}

export async function revokeSignupInvite(env: Env, codeOrId: string, actor: string): Promise<{ revoked: boolean }> {
  return { revoked: await inviteDirectory(env).revoke(codeOrId.startsWith("inv_") ? codeOrId : await sha256Hex(codeOrId), actor) };
}

export function listSignupInvites(env: Env): Promise<SignupInvite[]> { return inviteDirectory(env).list(); }

export async function consumeSignupInvite(env: Env, code: unknown, claimId: string): Promise<void> {
  if (typeof code !== "string" || !code || !await inviteDirectory(env).consume(await sha256Hex(code.trim()), await sha256Hex(claimId))) throw new ApiError(403, "invite_required", "A valid, unused operator invite code is required to create an account.");
}

export type SignupReservationIdentity =
  | { kind: "password"; email: string }
  | { kind: "oauth"; email: string; provider: "github" | "google"; externalId: string };

/** Reserve all signup identities atomically before creating a tenant. Structured
 * keys separate password and OAuth email scopes even when an email contains ':'.
 * The fresh directory intentionally does not adopt ambiguous legacy reservations;
 * existing accounts resolve through the console account directory first. */
export async function claimSignupTenant(env: Env, identity: SignupReservationIdentity, proposedTenantId: string): Promise<string> {
  if (!env.SIGNUP_GUARD_DO) throw new ApiError(503, "signup_unavailable", "Account creation is temporarily unavailable. Please try again later.");
  const keys = [await sha256Hex(JSON.stringify([identity.kind, "email", identity.email.trim().toLowerCase()]))];
  if (identity.kind === "oauth") keys.push(await sha256Hex(JSON.stringify(["oauth", "provider", identity.provider, identity.externalId])));
  return env.SIGNUP_GUARD_DO.getByName("signup-reservations-v2").claimTenantIdentities(keys, proposedTenantId);
}
