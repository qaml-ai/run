/**
 * Customer health: did each real customer's agents work? (`GET /v2/admin/ops/customer-health`, ops MCP
 * `customer_health`, the ops console's Customers tab, and the hourly `ops.customer_attention` alert.)
 *
 * Everything here is structure, never content: run counts by status, failed runs by error code, tool calls and failed
 * tool calls per tool name, runs whose last tool call failed, spend, active days, first and last run times, and
 * workspace VM boot times. Run figures come from each agent's stored run rows (`AgentDO.getOpsHealthStats`); boot
 * times from Analytics Engine (`vm_boot`). Reading what an agent said or ran stays the audited transcript tool's job
 * (`ops-transcripts.ts`). Nothing is written to analytics here.
 *
 * Runs counted are agent runs. Stateless `/v2/runs` calls and decisions have no agent and show in usage only.
 */
import type { Hono } from "hono";
import type {
  AdminAttentionReason,
  AdminCustomerHealth,
  AdminCustomerHealthReport,
} from "../../../shared/ops-types.ts";
import { getAgentStub, type OpsHealthRun } from "./agent-do.ts";
import { verifyAdminHeader } from "./auth.ts";
import { ANALYTICS_DATASET, DEFAULT_ACCOUNT_ID, OPS_ALERT_NOT_CONFIGURED, opsAlertDestination, sendOpsAlert } from "./canary.ts";
import { isConfiguredFirstPartyTenant } from "./funding-guard.ts";
import { getStaffDomains, isStaffAccount } from "./ops-metadata.ts";
import { getTenantStub, type OpsRegisteredTenant } from "./tenant-do.ts";
import { ApiError, type Env } from "./types.ts";
import { loadRollupCustomerHealth, opsReportSource } from "./ops-rollup.ts";
import { readSilentFailureRate } from "./run-followup-ops.ts";

const DAY_MS = 86_400_000;
const CONSOLE_ACCOUNTS_DO_NAME = "__console_accounts__";
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const ID = /^[A-Za-z0-9_.:@-]{1,200}$/;

/** Runs window for one account; signup window for the new-customers list. */
export const HEALTH_DAYS_DEFAULT = 30;
export const NEW_CUSTOMER_DAYS_DEFAULT = 14;
export const HEALTH_DAYS_MAX = 90;
export const NEW_CUSTOMER_LIMIT_DEFAULT = 50;
export const NEW_CUSTOMER_LIMIT_MAX = 100;
/** Agents read for one account, newest run first. */
const ACCOUNT_AGENT_LIMIT = 200;
/** Agents read per account in the list: an even share of `LIST_AGENT_BUDGET` reads, between the floor and the cap. */
const LIST_AGENT_LIMIT = 50;
const LIST_AGENT_FLOOR = 3;
const LIST_AGENT_BUDGET = 600;
const FANOUT = 10;
/** First and newest runs each agent returns; the account keeps the first `FIRST_RUNS` finished runs. */
const SEQUENCE = 10;
export const FIRST_RUNS = 3;
/** No run for this long after an error counts as abandoned. */
export const ABANDONED_AFTER_MS = DAY_MS;

/** The hourly alert watches accounts this new. */
export const ATTENTION_ALERT_DAYS = 14;
/** At most one `ops.customer_attention` per account per this interval. */
export const ATTENTION_ALERT_INTERVAL_MS = DAY_MS;
const ATTENTION_ALERT_ACCOUNTS = 100;

type AgentStats = Awaited<ReturnType<import("./agent-do.ts").AgentDO["getOpsHealthStats"]>>;

/** One account's merged run figures, before naming and scoring. */
export interface AccountRunStats {
  byStatus: Record<string, number>;
  failedByCode: Record<string, number>;
  tools: Record<string, { calls: number; failed: number }>;
  endedAfterToolFailure: { runs: number; failed: number };
  costUsd: number;
  activeDays: Set<string>;
  runsByDay: Record<string, number>;
  models: Record<string, { runs: number; failed: number; costUsd: number }>;
  /** Agents read, and those of them with a completed run ever. */
  agentsRead: number;
  agentsSucceeded: number;
  firstRunAt: number | null;
  lastRunAt: number | null;
  first: OpsHealthRun[];
  recent: OpsHealthRun[];
}

export function emptyRunStats(): AccountRunStats {
  return {
    byStatus: {}, failedByCode: {}, tools: {}, endedAfterToolFailure: { runs: 0, failed: 0 }, costUsd: 0,
    activeDays: new Set(), runsByDay: {}, models: {}, agentsRead: 0, agentsSucceeded: 0,
    firstRunAt: null, lastRunAt: null, first: [], recent: [],
  };
}

const byStart = (a: OpsHealthRun, b: OpsHealthRun) => a.startedAt - b.startedAt || a.id.localeCompare(b.id);

/**
 * Adds one agent's figures to the account's. `runsByDay`, `models` and `everCompleted` are optional: an AgentDO still
 * on older code (deferred updates run up to a day behind) answers without them.
 */
export function mergeAgentStats(
  into: AccountRunStats,
  agent: Omit<AgentStats, "tenantId" | "runsByDay" | "models" | "everCompleted"> & Partial<Pick<AgentStats, "runsByDay" | "models" | "everCompleted">>,
): AccountRunStats {
  into.agentsRead++;
  if (agent.everCompleted ?? (agent.byStatus.completed ?? 0) > 0) into.agentsSucceeded++;
  for (const [day, n] of Object.entries(agent.runsByDay ?? {})) into.runsByDay[day] = (into.runsByDay[day] ?? 0) + n;
  for (const [model, m] of Object.entries(agent.models ?? {})) {
    const entry = into.models[model] ?? { runs: 0, failed: 0, costUsd: 0 };
    entry.runs += m.runs;
    entry.failed += m.failed;
    entry.costUsd += m.costUsd;
    into.models[model] = entry;
  }
  for (const [status, n] of Object.entries(agent.byStatus)) into.byStatus[status] = (into.byStatus[status] ?? 0) + n;
  for (const [code, n] of Object.entries(agent.failedByCode)) into.failedByCode[code] = (into.failedByCode[code] ?? 0) + n;
  for (const [name, t] of Object.entries(agent.tools)) {
    const entry = into.tools[name] ?? { calls: 0, failed: 0 };
    entry.calls += t.calls;
    entry.failed += t.failed;
    into.tools[name] = entry;
  }
  into.endedAfterToolFailure.runs += agent.endedAfterToolFailure.runs;
  into.endedAfterToolFailure.failed += agent.endedAfterToolFailure.failed;
  into.costUsd += agent.costUsd;
  for (const day of agent.activeDays) into.activeDays.add(day);
  if (agent.firstRunAt !== null) into.firstRunAt = into.firstRunAt === null ? agent.firstRunAt : Math.min(into.firstRunAt, agent.firstRunAt);
  if (agent.lastRunAt !== null) into.lastRunAt = into.lastRunAt === null ? agent.lastRunAt : Math.max(into.lastRunAt, agent.lastRunAt);
  into.first = [...into.first, ...agent.first].sort(byStart).slice(0, SEQUENCE * 2);
  into.recent = [...into.recent, ...agent.recent].sort(byStart).slice(-SEQUENCE * 2);
  return into;
}

/** The longest run of consecutive failed runs among finished runs, oldest first. */
export function longestFailureStreak(runs: OpsHealthRun[]): number {
  let best = 0;
  let current = 0;
  for (const run of runs) {
    if (!TERMINAL.has(run.status)) continue;
    current = run.status === "failed" ? current + 1 : 0;
    best = Math.max(best, current);
  }
  return best;
}

export function firstFinishedRuns(stats: AccountRunStats, n = FIRST_RUNS): OpsHealthRun[] {
  return stats.first.filter((run) => TERMINAL.has(run.status)).slice(0, n);
}

/** `high_failure_rate`: at least this many finished runs, and at least this share of them failed. */
export const HIGH_FAILURE_MIN_RUNS = 5;
export const HIGH_FAILURE_RATE = 0.5;
/** `activity_dropping`: the 7 days before last had at least this many runs, and the last 7 days under half of them. */
export const DROP_OFF_MIN_RUNS = 5;

/** Runs in the last 7 UTC days (today included) and in the 7 before; null when the window is under 14 days. */
export function activityTrend(runsByDay: Record<string, number>, windowDays: number, now: number): AdminCustomerHealth["activity"] {
  if (windowDays < 14) return null;
  const today = Date.parse(new Date(now).toISOString().slice(0, 10));
  let last = 0;
  let previous = 0;
  for (const [day, n] of Object.entries(runsByDay)) {
    const ago = Math.round((today - Date.parse(day)) / DAY_MS);
    if (ago >= 0 && ago < 7) last += n;
    else if (ago >= 7 && ago < 14) previous += n;
  }
  return { last_7_days: last, previous_7_days: previous };
}

const WEIGHTS: Record<AdminAttentionReason, number> = {
  first_runs_failed: 8,
  consecutive_failures: 6,
  abandoned_after_error: 6,
  no_successful_run: 6,
  high_failure_rate: 5,
  activity_dropping: 5,
  failed_runs: 0, // plus one per failed run, up to 10
  tool_failures: 0, // plus one per two failed tool calls, up to 5
  no_second_session: 4,
  no_runs: 3,
};

/**
 * How much an account needs a look, and why: failures in its first runs, failures in a row, an error (or a failed
 * last tool call) followed by a day of nothing, no agent that ever completed a run, a high failure rate, activity
 * falling off, failed runs and tool calls, and an account that never came back for a second day or never ran at all.
 * Higher is worse; 0 is nothing to see.
 */
export function attentionOf(
  h: Pick<AdminCustomerHealth, "runs" | "tool_failures" | "consecutive_failures" | "first_runs" | "active_days" | "activity"> & {
    signedUpAt: number | null;
    lastRunAt: number | null;
    newest: OpsHealthRun | null;
    /** Agents with any run, ever. */
    agentsWithRuns: number;
    /** Agents read, and those of them with a completed run ever (absent: not known). */
    agentsRead?: number;
    agentsSucceeded?: number;
  },
  now: number,
): AdminCustomerHealth["attention"] {
  const reasons: AdminAttentionReason[] = [];
  let score = 0;
  const add = (reason: AdminAttentionReason, extra = 0) => {
    reasons.push(reason);
    score += WEIGHTS[reason] + extra;
  };
  if (h.first_runs.some((run) => run.status === "failed")) add("first_runs_failed");
  if (h.consecutive_failures >= 2) add("consecutive_failures");
  const newest = h.newest;
  if (newest && TERMINAL.has(newest.status) && (newest.status === "failed" || newest.lastToolFailed) &&
      h.lastRunAt !== null && now - h.lastRunAt >= ABANDONED_AFTER_MS) {
    add("abandoned_after_error");
  }
  // Every agent with a run was read, a run has finished, and none of them ever completed one.
  if (h.agentsSucceeded === 0 && h.agentsRead !== undefined && h.agentsRead >= h.agentsWithRuns && h.agentsWithRuns > 0 &&
      h.first_runs.length > 0) {
    add("no_successful_run");
  }
  const finished = h.runs.completed + h.runs.failed + h.runs.cancelled;
  if (finished >= HIGH_FAILURE_MIN_RUNS && h.runs.failed / finished >= HIGH_FAILURE_RATE) add("high_failure_rate");
  if (h.activity && h.activity.previous_7_days >= DROP_OFF_MIN_RUNS && h.activity.last_7_days * 2 < h.activity.previous_7_days) {
    add("activity_dropping");
  }
  if (h.runs.failed > 0) add("failed_runs", Math.min(h.runs.failed, 10));
  if (h.tool_failures > 0) add("tool_failures", Math.min(Math.ceil(h.tool_failures / 2), 5));
  const since = h.signedUpAt ?? h.lastRunAt;
  const settled = since !== null && now - since >= DAY_MS;
  if (h.runs.total === 0) {
    // Never ran: no agent has a run at all (runs outside the window are not "never").
    if (settled && h.agentsWithRuns === 0) add("no_runs");
  } else if (h.active_days <= 1 && h.lastRunAt !== null && now - h.lastRunAt >= DAY_MS) {
    add("no_second_session");
  }
  return { score, reasons };
}

export interface AccountIdentity {
  tenantId: string;
  name: string;
  kind: OpsRegisteredTenant["kind"];
  signIn: OpsRegisteredTenant["signIn"];
  staff: boolean;
  signedUpAt: number | null;
}

/** The account's figures as the report shows them. Money in integer USD micros. */
export function toCustomerHealth(
  who: AccountIdentity,
  stats: AccountRunStats,
  agents: Omit<AdminCustomerHealth["agents"], "read" | "ever_succeeded">,
  boot: AdminCustomerHealth["sandbox_boot"],
  windowDays: number,
  now: number,
  firstApiRun: AdminCustomerHealth["first_api_run"] = null,
): AdminCustomerHealth {
  const completed = stats.byStatus.completed ?? 0;
  const failed = stats.byStatus.failed ?? 0;
  const cancelled = stats.byStatus.cancelled ?? 0;
  const total = Object.values(stats.byStatus).reduce((sum, n) => sum + n, 0);
  const finished = completed + failed + cancelled;
  const tools = Object.entries(stats.tools)
    .map(([name, t]) => ({ name, calls: t.calls, failed: t.failed }))
    .sort((a, b) => b.failed - a.failed || b.calls - a.calls || a.name.localeCompare(b.name));
  const firstRuns = firstFinishedRuns(stats).map((run) => ({
    status: run.status, error_code: run.errorCode, at: new Date(run.startedAt).toISOString(),
  }));
  const share = (n: number) => finished > 0 ? Number((n / finished).toFixed(4)) : null;
  const base = {
    runs: {
      total, completed, failed, cancelled, open: total - finished,
      completion_rate: share(completed),
      failure_rate: share(failed),
      cancelled_rate: share(cancelled),
    },
    tool_failures: tools.reduce((sum, t) => sum + t.failed, 0),
    consecutive_failures: longestFailureStreak(stats.recent),
    first_runs: firstRuns,
    active_days: stats.activeDays.size,
    activity: activityTrend(stats.runsByDay, windowDays, now),
  };
  const newest = [...stats.recent].reverse().find((run) => TERMINAL.has(run.status)) ?? null;
  return {
    account: {
      tenant: who.tenantId,
      name: who.name,
      kind: who.kind,
      sign_in: who.signIn,
      signed_up_at: who.signedUpAt ? new Date(who.signedUpAt).toISOString() : null,
      staff: who.staff,
    },
    window_days: windowDays,
    first_run_at: stats.firstRunAt !== null ? new Date(stats.firstRunAt).toISOString() : null,
    last_run_at: stats.lastRunAt !== null ? new Date(stats.lastRunAt).toISOString() : null,
    ...base,
    failed_by_code: Object.entries(stats.failedByCode)
      .map(([code, runs]) => ({ code, runs }))
      .sort((a, b) => b.runs - a.runs || a.code.localeCompare(b.code)),
    tools,
    tool_calls: tools.reduce((sum, t) => sum + t.calls, 0),
    ended_after_tool_failure: { ...stats.endedAfterToolFailure },
    spend: Math.round(stats.costUsd * 1_000_000),
    models: Object.entries(stats.models)
      .map(([model, m]) => ({ model, runs: m.runs, failed: m.failed, spend: Math.round(m.costUsd * 1_000_000) }))
      .sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model)),
    first_api_run: firstApiRun,
    sandbox_boot: boot,
    agents: { ...agents, read: stats.agentsRead, ever_succeeded: stats.agentsSucceeded },
    attention: attentionOf({
      ...base, signedUpAt: who.signedUpAt, lastRunAt: stats.lastRunAt, newest, agentsWithRuns: agents.with_runs,
      agentsRead: stats.agentsRead, agentsSucceeded: stats.agentsSucceeded,
    }, now),
  };
}

/** The alert's decision for a new account: its first finished runs include a failure, or runs failed in a row. */
export function customerAttentionAlert(h: AdminCustomerHealth): { reasons: AdminAttentionReason[]; fingerprint: string } | null {
  const reasons = h.attention.reasons.filter((r) => r === "first_runs_failed" || r === "consecutive_failures");
  if (!reasons.length) return null;
  // A new failure changes the fingerprint; the same evidence never alerts twice.
  return { reasons, fingerprint: `${reasons.join("+")}:${h.runs.failed}:${h.consecutive_failures}` };
}

/** The alert's payload: ids, counts and error codes. Never names, emails, prompts, answers or tool output. */
export function customerAttentionPayload(h: AdminCustomerHealth, reasons: AdminAttentionReason[]) {
  return {
    tenantId: h.account.tenant,
    signedUpAt: h.account.signed_up_at,
    reasons,
    runs: h.runs,
    firstRuns: h.first_runs.map(({ status, error_code }) => ({ status, errorCode: error_code })),
    consecutiveFailures: h.consecutive_failures,
    failedByCode: Object.fromEntries(h.failed_by_code.map(({ code, runs }) => [code, runs])),
    toolFailures: Object.fromEntries(h.tools.filter((t) => t.failed > 0).map((t) => [t.name, t.failed])),
    endedAfterToolFailure: h.ended_after_tool_failure,
    lastRunAt: h.last_run_at,
  };
}

// ---- Sandbox boot times (Analytics Engine) ----

type BootRow = { tenant?: unknown; boots?: unknown; reused?: unknown; p50?: unknown; p95?: unknown };

/** One query for every account's `vm_boot` points in the window. Ids are validated before they reach the SQL. */
export function bootTimesSql(tenantIds: string[], days: number): string {
  const ids = tenantIds.filter((id) => ID.test(id)).map((id) => `'${id}'`).join(", ");
  return `SELECT index1 AS tenant,
       SUM(_sample_interval) AS boots,
       SUM(IF(blob5 = 'reused', _sample_interval, 0)) AS reused,
       quantileExactWeighted(0.5)(double1, _sample_interval) AS p50,
       quantileExactWeighted(0.95)(double1, _sample_interval) AS p95
FROM ${ANALYTICS_DATASET}
WHERE timestamp >= NOW() - INTERVAL '${Math.max(1, Math.min(HEALTH_DAYS_MAX, Math.floor(days)))}' DAY
  AND blob1 = 'vm_boot'
  AND index1 IN (${ids})
GROUP BY tenant
LIMIT ${Math.max(1, tenantIds.length)}`;
}

export function parseBootRows(rows: BootRow[]): Map<string, NonNullable<AdminCustomerHealth["sandbox_boot"]>> {
  const out = new Map<string, NonNullable<AdminCustomerHealth["sandbox_boot"]>>();
  const ms = (v: unknown) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
  for (const row of rows) {
    if (typeof row.tenant !== "string") continue;
    out.set(row.tenant, { boots: Math.round(Number(row.boots) || 0), reused: Math.round(Number(row.reused) || 0), p50_ms: ms(row.p50), p95_ms: ms(row.p95) });
  }
  return out;
}

export type BootTimes =
  | { available: true; byTenant: Map<string, NonNullable<AdminCustomerHealth["sandbox_boot"]>> }
  | { available: false; reason: string };

/** Boot counts and p50/p95 per account; unavailable (with why) without `CF_ANALYTICS_API_TOKEN` or on a failed query. */
export async function readBootTimes(env: Env, tenantIds: string[], days: number, fetchImpl: typeof fetch = fetch): Promise<BootTimes> {
  const token = env.CF_ANALYTICS_API_TOKEN?.trim();
  if (!token) return { available: false, reason: "CF_ANALYTICS_API_TOKEN is not set" };
  if (!tenantIds.length) return { available: true, byTenant: new Map() };
  const account = env.CF_ANALYTICS_ACCOUNT_ID?.trim() || DEFAULT_ACCOUNT_ID;
  try {
    const res = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: bootTimesSql(tenantIds, days),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return { available: false, reason: `Analytics Engine answered HTTP ${res.status}` };
    const rows = ((await res.json()) as { data?: BootRow[] }).data ?? [];
    return { available: true, byTenant: parseBootRows(rows) };
  } catch {
    return { available: false, reason: "Analytics Engine query failed" };
  }
}

// ---- Collection ----

async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]!);
    }
  }));
  return out;
}

/**
 * Reads one account's agents (those with a run, newest run first, at most `agentLimit`) and merges their figures.
 * An agent whose AgentDO disagrees on the tenant is skipped. Null when the account does not exist.
 */
export async function collectAccountRuns(env: Env, tenantId: string, since: number, agentLimit: number): Promise<{
  stats: AccountRunStats;
  agents: Omit<AdminCustomerHealth["agents"], "read" | "ever_succeeded">;
  profile: { createdAt: number; billingMode: string };
  firstApiRun: AdminCustomerHealth["first_api_run"];
} | null> {
  const tenant = getTenantStub(env, tenantId);
  const profile = await tenant.getProfile();
  if (!profile) return null;
  const [listed, mark] = await Promise.all([
    tenant.listAgents(),
    // A TenantDO still on older code has no getFirstApiRun: not known rather than an error.
    Promise.resolve().then(() => tenant.getFirstApiRun()).catch(() => null),
  ]);
  const ran = listed
    .filter((agent) => agent.latestRun !== null)
    .sort((a, b) => (b.latestRun?.at ?? 0) - (a.latestRun?.at ?? 0));
  const read = ran.slice(0, Math.max(0, agentLimit));
  const stats = emptyRunStats();
  const results = await mapLimited(read, FANOUT, (agent) =>
    getAgentStub(env, agent.id).getOpsHealthStats({ since, sequence: SEQUENCE }).catch(() => null));
  for (const result of results) {
    if (result && result.tenantId === tenantId) mergeAgentStats(stats, result);
  }
  return {
    stats,
    // listAgents answers at most 200 agents.
    agents: { listed: listed.length, with_runs: ran.length, truncated: read.length < ran.length || listed.length >= 200 },
    profile: { createdAt: profile.createdAt, billingMode: profile.billingMode },
    firstApiRun: mark ? { at: new Date(mark.at).toISOString(), credential: mark.credential } : null,
  };
}

function identityOf(tenantId: string, reg: OpsRegisteredTenant | undefined, profileCreatedAt: number, staffDomains: Set<string>): AccountIdentity {
  const created = Math.min(reg?.createdAt || profileCreatedAt, profileCreatedAt);
  return {
    tenantId,
    name: reg?.login || reg?.email || reg?.name || tenantId,
    kind: reg?.kind ?? "operator_made",
    signIn: reg?.signIn ?? null,
    staff: reg ? isStaffAccount(reg, staffDomains) : false,
    signedUpAt: created > 0 ? created : null,
  };
}

/** An account the list and the alert leave out: an operator tenant (by registry, billing or config) or staff. */
export function exclusionOf(env: Env, reg: OpsRegisteredTenant, staffDomains: Set<string>): "operator" | "staff" | null {
  if (reg.kind === "operator" || isConfiguredFirstPartyTenant(env, reg.tenantId)) return "operator";
  if (isStaffAccount(reg, staffDomains)) return "staff";
  return null;
}

export async function buildAccountHealth(env: Env, tenantId: string, days: number, now = Date.now()): Promise<AdminCustomerHealthReport | null> {
  const since = now - days * DAY_MS;
  const [collected, registry, boot, silent] = await Promise.all([
    collectAccountRuns(env, tenantId, since, ACCOUNT_AGENT_LIMIT),
    getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).listOpsTenants().catch(() => [] as OpsRegisteredTenant[]),
    readBootTimes(env, [tenantId], days),
    readSilentFailureRate(env, tenantId, days),
  ]);
  if (!collected) return null;
  const reg = registry.find((r) => r.tenantId === tenantId);
  const who = identityOf(tenantId, reg, collected.profile.createdAt, getStaffDomains(env));
  if (collected.profile.billingMode === "internal" || isConfiguredFirstPartyTenant(env, tenantId)) who.kind = "operator";
  return {
    schema_version: 1,
    generated_at: new Date(now).toISOString(),
    mode: "account",
    window_days: days,
    sandbox_boot: boot.available ? { available: true } : { available: false, reason: boot.reason },
    accounts: [{
      ...toCustomerHealth(who, collected.stats, collected.agents,
        boot.available ? boot.byTenant.get(tenantId) ?? { boots: 0, reused: 0, p50_ms: null, p95_ms: null } : null, days, now,
        collected.firstApiRun),
      // Hidden while RUN_FOLLOWUP_TENANT_IDS is empty (run-followup-ops.ts).
      ...(silent !== undefined ? { silent_failure_rate: silent } : {}),
    }],
  };
}

/**
 * Accounts that signed up in the last `days` days, without staff and operator accounts, each with its figures since
 * signup, most in need of a look first.
 */
export async function buildNewCustomers(
  env: Env,
  days: number,
  limit: number,
  now = Date.now(),
  opts: { withBootTimes?: boolean } = {},
): Promise<AdminCustomerHealthReport> {
  const since = now - days * DAY_MS;
  const staffDomains = getStaffDomains(env);
  const registry = await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).listOpsTenants();
  const excluded = { staff: 0, operator: 0, unreadable: 0, over_limit: 0 };
  const candidates: OpsRegisteredTenant[] = [];
  for (const reg of registry) {
    // A registry row can be newer than its account (backfills); the profile's createdAt settles it below.
    if (!(reg.createdAt >= since)) continue;
    const why = exclusionOf(env, reg, staffDomains);
    if (why) { excluded[why]++; continue; }
    candidates.push(reg);
  }
  candidates.sort((a, b) => b.createdAt - a.createdAt);
  excluded.over_limit = Math.max(0, candidates.length - limit);
  const chosen = candidates.slice(0, limit);
  const share = Math.max(LIST_AGENT_FLOOR, Math.min(LIST_AGENT_LIMIT, Math.floor(LIST_AGENT_BUDGET / Math.max(1, chosen.length))));
  const collected = await mapLimited(chosen, 4, async (reg) => {
    try {
      return { reg, result: await collectAccountRuns(env, reg.tenantId, since, share) };
    } catch {
      return { reg, result: null };
    }
  });
  const boot = opts.withBootTimes === false
    ? { available: false as const, reason: "not requested" }
    : await readBootTimes(env, chosen.map((r) => r.tenantId), days);
  const accounts: AdminCustomerHealth[] = [];
  for (const { reg, result } of collected) {
    if (!result) { excluded.unreadable++; continue; }
    if (result.profile.billingMode === "internal") { excluded.operator++; continue; }
    const who = identityOf(reg.tenantId, reg, result.profile.createdAt, staffDomains);
    if (who.signedUpAt !== null && who.signedUpAt < since) continue;
    accounts.push(toCustomerHealth(who, result.stats, result.agents,
      boot.available ? boot.byTenant.get(reg.tenantId) ?? { boots: 0, reused: 0, p50_ms: null, p95_ms: null } : null, days, now,
      result.firstApiRun));
  }
  accounts.sort((a, b) => b.attention.score - a.attention.score ||
    (b.account.signed_up_at ?? "").localeCompare(a.account.signed_up_at ?? ""));
  return {
    schema_version: 1,
    generated_at: new Date(now).toISOString(),
    mode: "new_customers",
    window_days: days,
    sandbox_boot: boot.available ? { available: true } : { available: false, reason: boot.reason },
    accounts,
    excluded,
  };
}

// ---- Alerts ----

/**
 * The hourly check: each new (last `ATTENTION_ALERT_DAYS` days) non-staff, non-operator account whose first finished
 * runs include a failure or whose runs failed twice in a row sends `ops.customer_attention`, at most once per account
 * per day and never twice for the same evidence (deduplicated in the account's TenantDO).
 */
export async function runCustomerAttentionMonitor(
  env: Env,
  now = Date.now(),
  send: typeof sendOpsAlert = sendOpsAlert,
): Promise<Array<{ tenantId: string; reasons: AdminAttentionReason[] }>> {
  if (!env.TENANT_DO) return [];
  let cached: AdminCustomerHealthReport | null = null;
  if (env.OPS_DB && (env.OPS_REPORT_SOURCE ?? "").trim().toLowerCase() !== "live") {
    try {
      const candidate = await loadRollupCustomerHealth(env, ATTENTION_ALERT_DAYS, ATTENTION_ALERT_ACCOUNTS);
      const asOf = candidate.snapshot ? Date.parse(candidate.snapshot.as_of) : NaN;
      if (Number.isFinite(asOf) && asOf <= now && now - asOf < 3_600_000) cached = candidate;
    } catch {
      // Best-effort reuse: fall back to live buildNewCustomers when no fresh D1 report is ready.
    }
  }
  if (!cached && !env.AGENT_DO) return [];
  const report = cached ?? await buildNewCustomers(env, ATTENTION_ALERT_DAYS, ATTENTION_ALERT_ACCOUNTS, now, { withBootTimes: false });
  const sent: Array<{ tenantId: string; reasons: AdminAttentionReason[] }> = [];
  if (!opsAlertDestination(env)) {
    // Nothing is claimed, so these alert once a destination is set; until then the loss is an error line.
    const due = report.accounts.filter((h) => customerAttentionAlert(h)).length;
    if (due) console.error(JSON.stringify({ event: "ops_alert_undelivered", eventType: "ops.customer_attention", due, reason: OPS_ALERT_NOT_CONFIGURED }));
    return sent;
  }
  for (const h of report.accounts) {
    const due = customerAttentionAlert(h);
    if (!due) continue;
    try {
      const claimed = await getTenantStub(env, h.account.tenant).claimCustomerAttentionAlert({
        fingerprint: due.fingerprint, now, intervalMs: ATTENTION_ALERT_INTERVAL_MS,
      });
      if (!claimed) continue;
      const day = new Date(now).toISOString().slice(0, 10);
      await send(env, "ops.customer_attention", `customer_attention:${h.account.tenant}:${day}`, customerAttentionPayload(h, due.reasons));
      sent.push({ tenantId: h.account.tenant, reasons: due.reasons });
    } catch (error) {
      console.error(JSON.stringify({ event: "customer_attention_failed", tenantId: h.account.tenant, error: error instanceof Error ? error.message : String(error) }));
    }
  }
  return sent;
}

// ---- Route ----

function intParam(raw: string | undefined, name: string, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ApiError(400, "invalid_request", `\`${name}\` must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function registerCustomerHealthRoutes(app: Hono<{ Bindings: Env }>): void {
  /**
   * With `tenantId`: that account's figures over the last `days` days (default 30). Without: accounts that signed up
   * in the last `days` days (default 14), staff and operator accounts left out, most in need of a look first.
   */
  app.get("/v2/admin/ops/customer-health", async (c) => {
    if (!verifyAdminHeader(c.env, c.req.raw)) throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
    const rawTenant = c.req.query("tenantId");
    if (rawTenant !== undefined && rawTenant !== "") {
      const tenantId = rawTenant.trim();
      if (!ID.test(tenantId)) throw new ApiError(400, "invalid_request", "`tenantId` must be an id");
      const days = intParam(c.req.query("days"), "days", HEALTH_DAYS_DEFAULT, 1, HEALTH_DAYS_MAX);
      const report = await buildAccountHealth(c.env, tenantId, days);
      if (!report) throw new ApiError(404, "account_not_found", "Account not found");
      return c.json(report, 200, { "Cache-Control": "no-store" });
    }
    const days = intParam(c.req.query("days"), "days", NEW_CUSTOMER_DAYS_DEFAULT, 1, HEALTH_DAYS_MAX);
    const limit = intParam(c.req.query("limit"), "limit", NEW_CUSTOMER_LIMIT_DEFAULT, 1, NEW_CUSTOMER_LIMIT_MAX);
    // The list reads the hourly ops rollup (ops-rollup.ts) unless reports read live, or `source=live` asks once.
    const source = c.req.query("source");
    if (source !== undefined && source !== "live" && source !== "d1") throw new ApiError(400, "invalid_request", "`source` must be live or d1");
    if ((source ?? opsReportSource(c.env)) === "d1") {
      const report = await loadRollupCustomerHealth(c.env, days, limit);
      return c.json(report, 200, { "Cache-Control": "no-store", "X-Ops-Report-Source": "d1", "X-Ops-Snapshot-At": report.snapshot!.as_of });
    }
    return c.json(await buildNewCustomers(c.env, days, limit), 200, { "Cache-Control": "no-store", "X-Ops-Report-Source": "live" });
  });
}
