/**
 * New-customer alerts: tell ops when a real customer signs up and when it first runs an agent with its own API key.
 * (A new customer's failing first runs or failure streak is `ops.customer_attention`, in `customer-health.ts`.)
 *
 * Every cron tick (15 minutes) the Worker reads the tenant registry, keeps accounts that signed up in the last
 * `NEW_CUSTOMER_ALERT_DAYS` days that are neither staff nor operator accounts (`exclusionOf`), and asks each account's
 * TenantDO which of its once-ever events are due (`claimNewCustomerAlerts`, which claims them as it answers):
 *
 * - `signup`: reported only for a signup in the last `SIGNUP_ALERT_FRESH_MS`, so turning this on does not page about
 *   every account of the last two weeks, and a missed tick is still caught.
 * - `first_api_run`: the account's first run started with its own API key or an agent token: the TenantDO's one record
 *   of it (`tenant_profile.first_api_key_run_at`, `recordFirstApiKeyRun`), the same one `GET /v2/settings` answers
 *   `firstApiKeyRunAt` from. Console and scan-login sign-in keys, a pre-2026-12-02 console `default` key, OAuth and the
 *   admin key don't count.
 *
 * Rate limit: one alert per account per tick (its due events together), at most `NEW_CUSTOMER_ALERTS_PER_TICK` alerts a
 * tick, and the rest in one `ops.new_customer_digest`. Each event is reported once ever. Payloads carry ids, sign-in
 * provider, account kind and times: no names, emails or content.
 *
 * Without an alert destination (`OPS_ABUSE_ALERT_TENANT_ID`) nothing is claimed: the due events are counted in an
 * error line (`ops_alert_undelivered`) every tick, the ops `health` report shows `ops_alerts` as bad, and the events
 * still alert once a destination is set (a signup only while it is recent).
 */
import * as Schema from "effect/Schema";
import { OPS_ALERT_NOT_CONFIGURED, opsAlertDestination, sendOpsAlert } from "./canary.ts";
import { exclusionOf } from "./customer-health.ts";
import { CONSOLE_ACCOUNTS_DO_NAME, getStaffDomains, mapOpsAccounts } from "./ops-metadata.ts";
import { getTenantStub, type FirstApiRun, type OpsRegisteredTenant } from "./tenant-do.ts";
import type { Env } from "./types.ts";

const DAY_MS = 86_400_000;
/** Accounts this new are watched for their first API-key run. */
export const NEW_CUSTOMER_ALERT_DAYS = 14;
/** A signup is reported only this soon after it happened. */
export const SIGNUP_ALERT_FRESH_MS = 6 * 3_600_000;
/** Alerts sent one by one per tick; the rest go into one digest. */
export const NEW_CUSTOMER_ALERTS_PER_TICK = 5;
/** Accounts in one digest's list (the count covers them all). */
export const DIGEST_ACCOUNTS_MAX = 50;
/** Accounts checked per tick, newest signups first. */
const NEW_CUSTOMER_ACCOUNTS = 200;
const FANOUT = 10;

export type NewCustomerEvent = "signup" | "first_api_run";

export interface NewCustomerAlert {
  tenantId: string;
  events: NewCustomerEvent[];
  kind: OpsRegisteredTenant["kind"];
  signIn: OpsRegisteredTenant["signIn"];
  signedUpAt: string;
  firstApiRun: { at: string; credential: FirstApiRun["credential"] } | null;
}

export interface NewCustomerAlertsResult {
  /** `not_configured`: no alert destination, nothing claimed or sent. */
  status: "sent" | "not_configured";
  /** Accounts in the window after exclusions. */
  checked: number;
  /** Sent one by one. */
  alerts: NewCustomerAlert[];
  /** Accounts in the digest (0: no digest). */
  digest: number;
  /** Not configured: accounts with a due event. */
  due?: number;
}

/** The accounts this tick checks: new, not staff or operator, newest first. */
export function newCustomerCandidates(env: Env, registry: OpsRegisteredTenant[], now: number): OpsRegisteredTenant[] {
  const since = now - NEW_CUSTOMER_ALERT_DAYS * DAY_MS;
  const staffDomains = getStaffDomains(env);
  return registry
    .filter((reg) => reg.createdAt >= since && reg.createdAt <= now && !exclusionOf(env, reg, staffDomains))
    .sort((a, b) => b.createdAt - a.createdAt || a.tenantId.localeCompare(b.tenantId))
    .slice(0, NEW_CUSTOMER_ACCOUNTS);
}

/** One account's alert, or null when nothing is due. */
export function newCustomerAlertOf(
  reg: OpsRegisteredTenant,
  due: { signup: boolean; firstApiRun: FirstApiRun | null },
): NewCustomerAlert | null {
  const events: NewCustomerEvent[] = [];
  if (due.signup) events.push("signup");
  if (due.firstApiRun) events.push("first_api_run");
  if (!events.length) return null;
  return {
    tenantId: reg.tenantId,
    events,
    kind: reg.kind,
    signIn: reg.signIn,
    signedUpAt: new Date(reg.createdAt).toISOString(),
    firstApiRun: due.firstApiRun ? { at: new Date(due.firstApiRun.at).toISOString(), credential: due.firstApiRun.credential } : null,
  };
}

/** The first `perTick` alerts go one by one (oldest event first); the rest go into one digest. */
export function splitForRateLimit(alerts: NewCustomerAlert[], perTick = NEW_CUSTOMER_ALERTS_PER_TICK): {
  individual: NewCustomerAlert[];
  digest: NewCustomerAlert[];
} {
  const at = (a: NewCustomerAlert) => Date.parse(a.firstApiRun?.at ?? a.signedUpAt);
  const sorted = [...alerts].sort((a, b) => at(a) - at(b) || a.tenantId.localeCompare(b.tenantId));
  return { individual: sorted.slice(0, perTick), digest: sorted.slice(perTick) };
}

const decodeAlertClaim = Schema.decodeUnknownResult(Schema.Struct({
  signup: Schema.Boolean,
  firstApiRun: Schema.NullOr(Schema.Struct({
    at: Schema.Finite,
    credential: Schema.NullOr(Schema.Literals(["api_key", "agent_token"])),
  })),
}));

async function checkCandidate(env: Env, reg: OpsRegisteredTenant, now: number, configured: boolean) {
  try {
    const answer = await getTenantStub(env, reg.tenantId).claimNewCustomerAlerts({
      signup: reg.createdAt >= now - SIGNUP_ALERT_FRESH_MS, now, dryRun: !configured,
    });
    const due = decodeAlertClaim(answer);
    if (due._tag === "Failure") throw new Error("Invalid new-customer alert claim");
    return newCustomerAlertOf(reg, due.success);
  } catch (error) {
    console.error(JSON.stringify({ event: "new_customer_alert_check_failed", tenantId: reg.tenantId, error: error instanceof Error ? error.message : String(error) }));
    return null;
  }
}

/** The cron tick's check (`scheduled` in index.ts). */
export async function runNewCustomerAlerts(
  env: Env, now = Date.now(), send: typeof sendOpsAlert = sendOpsAlert,
): Promise<NewCustomerAlertsResult> {
  if (!env.TENANT_DO) return { status: "sent", checked: 0, alerts: [], digest: 0 };
  const registry = await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).listOpsTenants();
  const candidates = newCustomerCandidates(env, registry, now);
  const configured = opsAlertDestination(env) !== null;
  const answers = await mapOpsAccounts(candidates, FANOUT, (reg) => checkCandidate(env, reg, now, configured));
  const due = answers.filter((a): a is NewCustomerAlert => a !== null);
  if (!configured) {
    if (due.length) {
      console.error(JSON.stringify({ event: "ops_alert_undelivered", eventType: "ops.new_customer", due: due.length, reason: OPS_ALERT_NOT_CONFIGURED }));
    }
    return { status: "not_configured", checked: candidates.length, alerts: [], digest: 0, due: due.length };
  }
  const { individual, digest } = splitForRateLimit(due);
  for (const alert of individual) {
    await send(env, "ops.new_customer", `new_customer:${alert.tenantId}:${alert.events.join("+")}`, { ...alert });
  }
  if (digest.length) {
    const tick = new Date(now).toISOString().slice(0, 16);
    await send(env, "ops.new_customer_digest", `new_customer_digest:${tick}`, {
      tick,
      count: digest.length,
      signups: digest.filter((a) => a.events.includes("signup")).length,
      firstApiRuns: digest.filter((a) => a.events.includes("first_api_run")).length,
      accounts: digest.slice(0, DIGEST_ACCOUNTS_MAX).map(({ tenantId, events }) => ({ tenantId, events })),
    });
  }
  return { status: "sent", checked: candidates.length, alerts: individual, digest: digest.length };
}
