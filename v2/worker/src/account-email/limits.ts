import { apiError } from "../lib/error-codes.ts";
import { logEvent } from "../lib/reliable.ts";
import { authRateLimitIp, takeAuthBuckets, type AuthBucket } from "../signup-guard.ts";
import type { Env } from "../types.ts";
import type { EmailPurpose } from "./tokens.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

async function enforce(env: Env, kind: string, buckets: AuthBucket[]) {
  if (env.AUTH_RATE_LIMIT_ENABLED === "false") return;
  const retryAfterSeconds = await takeAuthBuckets(env, kind, buckets);
  if (retryAfterSeconds !== null) throw apiError("auth_rate_limited", "auth_rate_limited", { retryAfterSeconds });
}

export function limitEmailRequestIp(env: Env, ip: string) {
  return enforce(env, "account_email", [{ dimension: "request_ip", value: authRateLimitIp(ip), limit: 20, windowMs: hour }]);
}

export function limitEmailRequest(env: Env, purpose: EmailPurpose, address: string) {
  const value = address.trim().toLowerCase();
  return enforce(env, "account_email", [
    { dimension: purpose + "_minute", value, limit: 1, windowMs: minute },
    { dimension: purpose + "_hour", value, limit: 5, windowMs: hour },
    { dimension: purpose + "_day", value, limit: 10, windowMs: day },
  ]);
}

export function limitEmailRedemption(env: Env, ip: string) {
  return enforce(env, "account_email", [{ dimension: "redeem_ip", value: authRateLimitIp(ip), limit: 60, windowMs: 15 * minute }]);
}

export const WELCOME_EMAIL_DAILY_LIMIT = 500;

export async function takeEmailCapacity(env: Env) {
  const refused = await takeAuthBuckets(env, "account_email", [{ dimension: "global", value: "all", limit: 1000, windowMs: day }]);
  if (refused !== null) logEvent("account_email_cap_reached", {});
  return refused === null;
}

export async function takeWelcomeEmailCapacity(env: Env) {
  const refused = await takeAuthBuckets(env, "welcome_email", [{ dimension: "global", value: "all", limit: WELCOME_EMAIL_DAILY_LIMIT, windowMs: day }]);
  if (refused !== null) logEvent("welcome_email_cap_reached", {});
  return refused === null;
}
