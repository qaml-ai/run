import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { recordCriticalSignal } from "./critical-signal.ts";
import { randomId, sha256Hex } from "./crypto.ts";
import { disposableEmailDomains } from "./data/disposable-email-domains.ts";
import { localDisposableEmailDomains } from "./data/disposable-email-domains.local.ts";
import { BadRequestError, ForbiddenError, RateLimitError, ServiceUnavailableError, toApiError, type DomainError } from "./effect/errors.ts";
import type { Env } from "./types.ts";

export type SignupMode = "open" | "oauth_only" | "invite";

export function signupMode(env: Pick<Env, "SIGNUP_MODE">): SignupMode {
  if (env.SIGNUP_MODE === "oauth_only" || env.SIGNUP_MODE === "invite") return env.SIGNUP_MODE;
  return "open";
}

function positive(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

const disposable = new Set([...disposableEmailDomains, ...localDisposableEmailDomains]);
export function assertSignupEmailAllowed(env: Pick<Env, "DISPOSABLE_DOMAINS_EXTRA" | "DISPOSABLE_EMAIL_BLOCK_ENABLED">, email: string): void {
  if (env.DISPOSABLE_EMAIL_BLOCK_ENABLED === "false") return;
  const extra = new Set((env.DISPOSABLE_DOMAINS_EXTRA ?? "").toLowerCase().split(/[\s,]+/).filter(Boolean));
  let domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase().replace(/\.$/, "");
  while (domain.includes(".")) {
    if (disposable.has(domain) || extra.has(domain)) {
      throw toApiError(new BadRequestError({
        code: "disposable_email",
        message: "Disposable email addresses cannot be used to sign up. Use a permanent email address.",
      }));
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

type TurnstileEnv = Pick<Env, "TURNSTILE_SITE_KEY" | "TURNSTILE_SECRET">;
type TurnstileInput = { token: unknown; ip: string; hostname: string; action: "signup" | "signin" };
const SiteverifyResponse = Schema.Struct({
  success: Schema.Boolean,
  hostname: Schema.optionalKey(Schema.Unknown),
  action: Schema.optionalKey(Schema.Unknown),
  "error-codes": Schema.optionalKey(Schema.Unknown),
});
const serviceErrors = new Set(["missing-input-secret", "invalid-input-secret", "bad-request", "internal-error"]);

const verifyTurnstileEffect = Effect.fn("SignupGuard.verifyTurnstile")(function*(env: TurnstileEnv, input: TurnstileInput) {
  warnAbuseConfiguration(env);
  const secret = env.TURNSTILE_SECRET;
  if (!env.TURNSTILE_SITE_KEY || !secret) return;
  if (typeof input.token !== "string" || !input.token || input.token.length > 2048 || !input.hostname) {
    return yield* new ForbiddenError({ code: "turnstile_required", message: "Complete the security check and try again." });
  }
  const token = input.token;
  const result = yield* Effect.tryPromise({
    try: async () => {
      const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        body: new URLSearchParams({ secret, response: token, ...(input.ip !== "unknown" ? { remoteip: input.ip } : {}) }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error("Siteverify unavailable");
      return response.json();
    },
    catch: () => new ServiceUnavailableError({ code: "turnstile_unavailable", message: "Siteverify unavailable" }),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(SiteverifyResponse)),
    Effect.catch(() => Effect.sync(() => {
      console.warn({ message: "Turnstile validation unavailable; request allowed", code: "turnstile_fail_open" });
      return undefined;
    })),
  );
  if (!result) return;
  // Siteverify reports a bad secret as HTTP 200 with success:false. These
  // backend configuration failures cannot be repaired by another user challenge.
  const errors = Array.isArray(result["error-codes"])
    ? result["error-codes"].filter((code): code is string => typeof code === "string" && serviceErrors.has(code))
    : [];
  if (result.success === false && errors.length) {
    console.error({ message: "Turnstile server configuration or service failure; request allowed", code: "turnstile_configuration_error", errors });
    return;
  }
  if (result.success !== true || result.hostname !== input.hostname || result.action !== input.action) {
    return yield* new ForbiddenError({
      code: "turnstile_failed",
      message: "The security check failed or expired. Complete it again and retry.",
    });
  }
});

export function verifyTurnstile(env: TurnstileEnv, input: TurnstileInput): Promise<void> {
  return runSignup(verifyTurnstileEffect(env, input));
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

type RateLimitInput = { kind: "signup" | "signin"; ip: string; asn?: number; account?: string; failed?: boolean };
const enforceAuthRateLimitEffect = Effect.fn("SignupGuard.enforceAuthRateLimit")(function*(env: Env, input: RateLimitInput) {
  if (env.AUTH_RATE_LIMIT_ENABLED === "false") return;
  const windowMs = input.kind === "signup" ? 3_600_000 : positive(env.SIGNIN_WINDOW_SECONDS, 900) * 1000;
  const dimensions: Array<[string, string, number]> = [];
  if (!input.failed) dimensions.push(["ip", authRateLimitIp(input.ip), positive(input.kind === "signup" ? env.SIGNUP_IP_LIMIT : env.SIGNIN_IP_LIMIT, input.kind === "signup" ? 3 : 30)]);
  if (input.kind === "signup" && Number.isSafeInteger(input.asn) && input.asn! > 0) dimensions.push(["asn", String(input.asn), positive(env.SIGNUP_ASN_LIMIT, 200)]);
  // Successful sign-ins never consume or consult an account's failed-attempt bucket.
  if (input.kind === "signin" && input.failed && input.account) dimensions.push(["account", input.account.trim().toLowerCase(), positive(env.SIGNIN_ACCOUNT_LIMIT, 10)]);
  for (const [dimension, value, limit] of dimensions) {
    const result = yield* Effect.tryPromise({
      try: async () => {
        if (!env.SIGNUP_GUARD_DO) throw new Error("Missing limiter binding");
        const hash = await sha256Hex(`${input.kind}:${dimension}:${value}`);
        return env.SIGNUP_GUARD_DO.getByName(`rate:${hash}`).take(limit, windowMs);
      },
      catch: () => new ServiceUnavailableError({ code: "auth_limiter_unavailable", message: "Authentication limiter storage unavailable" }),
    }).pipe(Effect.option);
    if (Option.isNone(result)) {
      console.error({ message: "Authentication limiter storage unavailable; request allowed", code: "auth_limiter_fail_open", kind: input.kind, dimension });
      recordCriticalSignal(env.ANALYTICS, "auth_limiter_fail_open", { detail: `${input.kind} ${dimension}` });
      continue;
    }
    if (!result.value.allowed) {
      return yield* new RateLimitError({
        code: "auth_rate_limited",
        message: `Too many ${input.kind === "signup" ? "signup" : "sign-in"} attempts. Try again in ${result.value.retryAfter} seconds.`,
      });
    }
  }
});

export function enforceAuthRateLimit(env: Env, input: RateLimitInput): Promise<void> {
  return runSignup(enforceAuthRateLimitEffect(env, input));
}

const inviteDirectory = Effect.fn("SignupGuard.inviteDirectory")(function*(env: Env) {
  if (!env.SIGNUP_GUARD_DO) {
    return yield* new ServiceUnavailableError({
      code: "invite_unavailable",
      message: "Invite signup is temporarily unavailable. Please try again later.",
    });
  }
  return env.SIGNUP_GUARD_DO.getByName("invites");
});

type InviteInput = { expiresInHours?: number; uses?: number; note?: string };
const mintSignupInviteEffect = Effect.fn("SignupGuard.mintInvite")(function*(env: Env, input: InviteInput, actor: string) {
  const hours = input.expiresInHours ?? 168;
  const uses = input.uses ?? 1;
  const clock = yield* Clock.Clock;
  const expiresAt = () => Math.ceil(clock.currentTimeMillisUnsafe() + hours * 3_600_000);
  if (!Number.isFinite(hours) || hours <= 0 || !Number.isSafeInteger(uses) || uses <= 0 || !Number.isSafeInteger(expiresAt())) {
    return yield* new BadRequestError({ code: "invalid_invite", message: "Invite lifetime and use count must be positive numbers." });
  }
  const code = randomId("invite", 24);
  const directory = yield* inviteDirectory(env);
  const id = randomId("inv", 12);
  const codeHash = yield* Effect.promise(() => sha256Hex(code));
  const row = yield* Effect.promise(() => directory.mint({ id, codeHash, expiresAt: expiresAt(), uses, note: input.note ?? null, actor }));
  return { ...row, code };
});

export function mintSignupInvite(env: Env, input: InviteInput, actor: string): Promise<SignupInvite & { code: string }> {
  return runSignup(mintSignupInviteEffect(env, input, actor));
}

const revokeSignupInviteEffect = Effect.fn("SignupGuard.revokeInvite")(function*(env: Env, codeOrId: string, actor: string) {
  const directory = yield* inviteDirectory(env);
  const idOrHash = codeOrId.startsWith("inv_") ? codeOrId : yield* Effect.promise(() => sha256Hex(codeOrId));
  const revoked = yield* Effect.promise(() => directory.revoke(idOrHash, actor));
  return { revoked };
});

export function revokeSignupInvite(env: Env, codeOrId: string, actor: string): Promise<{ revoked: boolean }> {
  return runSignup(revokeSignupInviteEffect(env, codeOrId, actor));
}

export function listSignupInvites(env: Env): Promise<SignupInvite[]> {
  const directory = Effect.runSync(inviteDirectory(env).pipe(Effect.mapError(toApiError)));
  return directory.list();
}

const inviteRequired = () => new ForbiddenError({
  code: "invite_required",
  message: "A valid, unused operator invite code is required to create an account.",
});
const consumeSignupInviteEffect = Effect.fn("SignupGuard.consumeInvite")(function*(env: Env, code: unknown, claimId: string) {
  if (typeof code !== "string" || !code) return yield* inviteRequired();
  const directory = yield* inviteDirectory(env);
  const codeHash = yield* Effect.promise(() => sha256Hex(code.trim()));
  const claimHash = yield* Effect.promise(() => sha256Hex(claimId));
  if (!(yield* Effect.promise(() => directory.consume(codeHash, claimHash)))) return yield* inviteRequired();
});

export function consumeSignupInvite(env: Env, code: unknown, claimId: string): Promise<void> {
  return runSignup(consumeSignupInviteEffect(env, code, claimId));
}

export type SignupReservationIdentity =
  | { kind: "password"; email: string }
  | { kind: "oauth"; email: string; provider: "github" | "google"; externalId: string };

/** Reserve all signup identities atomically before creating a tenant. Structured
 * keys separate password and OAuth email scopes even when an email contains ':'.
 * The fresh directory intentionally does not adopt ambiguous legacy reservations;
 * existing accounts resolve through the console account directory first. */
export async function claimSignupTenant(env: Env, identity: SignupReservationIdentity, proposedTenantId: string): Promise<string> {
  return runSignup(claimSignupTenantEffect(env, identity, proposedTenantId));
}

const claimSignupTenantEffect = Effect.fn("SignupGuard.claimTenant")(function*(env: Env, identity: SignupReservationIdentity, proposedTenantId: string) {
  const namespace = env.SIGNUP_GUARD_DO;
  if (!namespace) {
    return yield* new ServiceUnavailableError({
      code: "signup_unavailable",
      message: "Account creation is temporarily unavailable. Please try again later.",
    });
  }
  const keys = [yield* Effect.promise(() => sha256Hex(JSON.stringify([identity.kind, "email", identity.email.trim().toLowerCase()])))];
  if (identity.kind === "oauth") {
    keys.push(yield* Effect.promise(() => sha256Hex(JSON.stringify(["oauth", "provider", identity.provider, identity.externalId]))));
  }
  return yield* Effect.promise(() => namespace.getByName("signup-reservations-v2").claimTenantIdentities(keys, proposedTenantId));
});

function runSignup<A, E extends DomainError>(effect: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.mapError(toApiError)));
}
