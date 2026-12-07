import { apiError } from "../lib/error-codes.ts";
import { logEvent } from "../lib/reliable.ts";
import { authRateLimitIp, takeAuthBuckets, type AuthBucket } from "../signup-guard.ts";
import type { Env } from "../types.ts";
import type { EmailPurpose } from "./tokens.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

async function enforce(env: Env, kind: string, buckets: AuthBucket[]) {
  const retryAfterSeconds = await takeAuthBuckets(env, kind, buckets);
  if (retryAfterSeconds !== null) throw apiError("auth_rate_limited", "auth_rate_limited", { retryAfterSeconds });
}

export function limitEmailRequest(env: Env, purpose: EmailPurpose, address: string, ip?: string) {
  const value = address.trim().toLowerCase();
  const buckets = [
    { dimension: purpose + "_minute", value, limit: 1, windowMs: minute },
    { dimension: purpose + "_hour", value, limit: 5, windowMs: hour },
    { dimension: purpose + "_day", value, limit: 10, windowMs: day },
  ];
  if (ip !== undefined) buckets.unshift({ dimension: "request_ip", value: authRateLimitIp(ip), limit: 20, windowMs: hour });
  return enforce(env, "account_email", buckets);
}

export function limitEmailRedemption(env: Env, ip: string) {
  return enforce(env, "account_email", [{ dimension: "redeem_ip", value: authRateLimitIp(ip), limit: 60, windowMs: 15 * minute }]);
}

export async function takeEmailCapacity(env: Env) {
  const refused = await takeAuthBuckets(env, "account_email", [{ dimension: "global", value: "all", limit: 1000, windowMs: day }]);
  if (refused !== null) logEvent("account_email_cap_reached", {});
  return refused === null;
}
