import { getMe } from "./me";
import { API, withQuery } from "./paths";
import { request, useRead } from "./request";
import type { Limits, Poll } from "./types";
import type { Billing, BillingQuery } from "./wire";

async function readLimits(_query: undefined, signal?: AbortSignal): Promise<Limits> {
  const params: BillingQuery = { detail: false };
  const [{ busySessions }, billing] = await Promise.all([
    getMe(undefined, signal),
    request<Billing>(withQuery(API.billing, params), signal),
  ]);
  const { tier, rateLimitRpm, busyAgents } = billing;
  // Billing represents an unlimited account as null. Me reports its raw numeric setting.
  const { active: busy, queued, limit } = busySessions;
  return { tier, rateLimitRpm, concurrentSessions: { busy, queued, limit: busyAgents.limit === null ? null : limit } };
}

export const useLimits = (options?: Poll) => useRead(readLimits, undefined, options);
