import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { FindMyWay, HttpRouter, HttpServer, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import type { Hono } from "hono";
import { AdminAuthMiddleware } from "./api/middleware.ts";
import { domainFailure, json, legacy, query, readJson, runLegacy, webRequest } from "./api/support.ts";
import { WorkerEnv, workerConfigProvider } from "./effect/config.ts";
import { BadRequestError, DomainError, NotFoundError, UnauthorizedError, domainErrorResponse } from "./effect/errors.ts";
import { ApiErrorEnvelope } from "./effect/http-api.ts";
import { isMockModel } from "./lib/runtime-env.ts";
import { useCloudflareCamelfsBackend } from "./camelfs.ts";
import { deepHealth, type DeepHealthReport } from "./health-deep.ts";
import { capChangeEffect, CAP_WARN_FRACTION, isConfiguredFirstPartyTenant, type FundingHeadroom } from "./funding-guard.ts";
import { browserLimitEffect } from "./browser.ts";
import {
  ADMIN_ACCOUNT_AGENTS,
  ADMIN_COHORT_WEEKS,
  ADMIN_FREE_CREDIT_ROWS,
  ADMIN_PROMPT_CHARS,
  ADMIN_TIME_ZONE,
  ADMIN_TREND_DAYS,
  ADMIN_TREND_MAX_DAYS,
  AdminAccountDetailSchema,
  AdminAcquisitionSchema,
  AdminCustomerHealthReportSchema,
  AdminGrowthSchema,
  AdminHealthSchema,
  AdminMcpSchema,
  AdminRevenueSchema,
  AdminSignalsSchema,
  AdminTrendSchema,
  AdminUsageSchema,
  AdminWindowError,
  DAY_MS,
  MCP_CLIENT_KINDS,
  MCP_CLIENT_LABELS,
  USD_MICROS,
  freeCreditBucket,
  maskSecrets,
  parseAdminWindow,
  startOfUtcDay,
  utcDate,
  windowDates,
  type AdminAccountAgent,
  type AdminAccountDetail,
  type AdminAccountKind,
  type AdminAccountName,
  type AdminAcquisition,
  type AdminCheck,
  type AdminCohort,
  type AdminFreeCreditAccount,
  type AdminFreeCreditBucket,
  type AdminFunnel,
  type AdminGrowth,
  type AdminGrowthDay,
  type AdminHealth,
  type AdminMcp,
  type AdminPayer,
  type AdminRevenue,
  type AdminRevenueDay,
  type AdminRevenueMonth,
  type AdminSource,
  type AdminSourceKind,
  type AdminSignals,
  type AdminSnapshotInfo,
  type AdminSpendAccount,
  type AdminSpendDay,
  type AdminTopAgent,
  type AdminTrend,
  type AdminUsage,
  type AdminUsageAccount,
  type AdminUsageDay,
  type AdminUsageKind,
} from "../../../shared/ops-types.ts";
import { getAgentStub } from "./agent-do.ts";
import { Auth, verifyAdminHeader } from "./auth.ts";
import { autoTopUpRpcError } from "./billing-stripe.ts";
import { OPS_ALERT_NOT_CONFIGURED, opsAlertDestination } from "./canary.ts";
import { listAllOAuthGrants, listTenantOAuthGrants, oauthResourceOriginFor, resolveOAuthAccessToken, type OAuthGrantRecord } from "./oauth.ts";
import {
  getStaffDomains,
  isStaffAccount,
  loadAllSignupSources,
  normalizeSignupSource,
  type SignupSource,
  type StoredSignupSource,
} from "./ops-metadata.ts";
import { getTenantStub, type OpsRegisteredTenant, type TenantOpsSnapshot } from "./tenant-do.ts";
import {
  createV1OpsTenantMatcher,
  findLiveV1OpsTenant,
  loadV1OpsHistory,
  loadV1OpsHistoryEffect,
  mergeV1OAuthGrants,
  mergeV1OpsHistory,
  mergeV1SignupSources,
  type OpsHistoryTenant,
} from "./ops-v1-history.ts";
import { ApiError, type Env } from "./types.ts";
import {
  loadRollupTenantsEffect,
  opsReportSource,
  loadRollupRegistryEffect,
  readLatestRollupSlotEffect,
  readRollupSlotEffect,
  startOpsRollupEffect,
  type OpsRollupParams,
} from "./ops-rollup.ts";
import { durableTask, durableTaskId, isDurableTaskEngine, type DurableTaskStatus } from "./lib/durable-task.ts";
import { isStripePurchase, isStripeRefund, stripeFundingSummary } from "./stripe-ledger.ts";
import { listSignupInvites, mintSignupInvite, revokeSignupInvite } from "./signup-guard.ts";
import { opsAccountAgents, opsAccountTranscript } from "./ops-transcripts.ts";
import { opsCustomerHealth } from "./customer-health.ts";

export const CONSOLE_ACCOUNTS_DO_NAME = "__console_accounts__";

const FANOUT_CONCURRENCY = 20;

export interface HydratedTenant extends OpsHistoryTenant {
  kind: AdminAccountKind;
  staff: boolean;
  counted: boolean;
  name: string;
  createdAt: number;
  signIn: AdminAccountName["sign_in"];
}

function isOperatorReserveTenant(env: Env, tenantId: string): boolean {
  return isConfiguredFirstPartyTenant(env, tenantId);
}

function toMicros(usdAmount: number): number {
  return Math.round(usdAmount * USD_MICROS);
}

function classifyProvider(model: string): string {
  const stripped = model.replace(/^(?:compaction|transcription|image):/, "");
  const slash = stripped.indexOf("/");
  if (slash > 0) return stripped.slice(0, slash).toLowerCase();
  if (stripped.startsWith("claude")) return "anthropic";
  if (stripped.startsWith("gpt-") || stripped.startsWith("o1") || stripped.startsWith("o3") || stripped.startsWith("o4")) return "openai";
  if (stripped.startsWith("gemini")) return "gemini";
  return "other";
}

function classifyUsageKind(model: string): AdminUsageKind {
  const lower = model.toLowerCase();
  if (lower.startsWith("compaction:")) return "compaction";
  if (lower.startsWith("image:")) return "images";
  if (lower.startsWith("computer:")) return "compute";
  if (lower === "runtime/tool_search") return "tool_search";
  if (
    lower.startsWith("voice:") ||
    lower.startsWith("transcription:") ||
    lower.startsWith("speech:") ||
    lower.startsWith("elevenlabs/") ||
    lower.includes("realtime")
  ) {
    return "voice";
  }
  if (
    lower.startsWith("web:") ||
    lower.endsWith("/web_search") ||
    lower === "xai/x_search" ||
    lower === "firecrawl/web_fetch"
  ) return "web";
  return "models";
}

function modelResponses(row: { model: string; runsCount: number }): number {
  return classifyUsageKind(row.model) === "models" ? row.runsCount : 0;
}

const FEATURE_LABELS: Record<string, string> = {
  workspace: "Persistent workspace",
  web_search: "Web search",
  x_search: "X search",
  web_fetch: "Reads web pages",
  codemode: "Code mode",
  files: "Workspace files",
  human: "Human in the loop",
  images: "Makes images",
  generate_image: "Makes images",
  mcp: "MCP servers",
  app_tools: "App tools",
  schedule: "Schedules",
  delegate: "Sub-agents",
  agents: "Sub-agents",
  ask_user: "Asks a person",
};

function featureLabel(key: string): string {
  return FEATURE_LABELS[key] ?? key.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase());
}

function dateInTimeZone(ms: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: ADMIN_TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(ms));
  }
}

function hostOf(url: unknown): string {
  try {
    return typeof url === "string" ? new URL(url).host : "?";
  } catch {
    return "?";
  }
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function weekStartUtc(dateStr: string): string {
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  const dow = (Math.floor(ms / DAY_MS) + 3) % 7; // Monday = 0
  return utcDate(ms - dow * DAY_MS);
}

function accountNameOf(t: HydratedTenant): AdminAccountName {
  return {
    tenant: t.reg.tenantId,
    name: t.name,
    kind: t.kind,
    sign_in: t.signIn,
    signed_up_at: t.createdAt > 0 ? new Date(t.createdAt).toISOString() : null,
  };
}

function effectiveLedgerTotals(snapshot: TenantOpsSnapshot) {
  return stripeFundingSummary(snapshot.ledgerSummary, snapshot.ledger);
}

function payerOf(t: HydratedTenant): AdminPayer {
  if (t.kind === "operator") return "operator";
  if (t.staff) return "staff";
  const ledger = effectiveLedgerTotals(t.snapshot);
  if (ledger.purchasedUsd - ledger.refundedUsd > 0) return "paying";
  if (ledger.grantedUsd > 0 || (t.snapshot.starterCredit?.grantedUsd ?? 0) > 0 || t.snapshot.profile.balanceUsd > 0) return "free";
  return "unbilled";
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await fn(items[idx]!);
      }
    }),
  );
  return results;
}

function hydrateTenant(env: Env, tenant: OpsHistoryTenant, staffDomains = getStaffDomains(env)): HydratedTenant {
  const { reg, snapshot } = tenant;
  const staff = isStaffAccount(reg, staffDomains);
  // Internal billing is one of our own products: never customer revenue, whatever the registry row says.
  const kind: AdminAccountKind =
    reg.kind === "operator" || snapshot.profile.billingMode === "internal" ||
    (reg.kind !== "self_serve" && isOperatorReserveTenant(env, reg.tenantId))
      ? "operator"
      : reg.kind;
  return {
    ...tenant,
    kind,
    staff,
    counted: kind === "self_serve" && !staff,
    createdAt: Math.min(reg.createdAt || snapshot.profile.createdAt, snapshot.profile.createdAt),
    name: reg.login || reg.email || reg.name || snapshot.profile.name || reg.tenantId,
    signIn: reg.signIn,
  };
}

export async function collectTenants(
  env: Env,
  lookbackDays: number,
  snapshotOpts?: { currentFromMs?: number; currentUntilMs?: number; previousFromMs?: number },
): Promise<{ tenants: HydratedTenant[]; registeredCount: number; failedCount: number }> {
  const registry = await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).listOpsTenants();
  const staffDomains = getStaffDomains(env);
  let failedCount = 0;

  const settled = await mapWithConcurrency(registry, FANOUT_CONCURRENCY, async (reg) => {
    try {
      const snapshot = await getTenantStub(env, reg.tenantId).getOpsSnapshot(lookbackDays, snapshotOpts);
      if (!snapshot) return null;
      return hydrateTenant(env, { reg, snapshot }, staffDomains);
    } catch {
      failedCount++;
      return null;
    }
  });

  const live = settled.filter((item): item is HydratedTenant => item !== null);
  return {
    tenants: await runLegacy(withV1HistoryEffect(env, live, lookbackDays, snapshotOpts, staffDomains)),
    registeredCount: registry.length,
    failedCount,
  };
}

const withV1HistoryEffect = Effect.fn("Ops.withV1History")(function* (
  env: Env,
  live: HydratedTenant[],
  lookbackDays: number,
  snapshotOpts: { currentFromMs?: number; currentUntilMs?: number; previousFromMs?: number } | undefined,
  staffDomains: Set<string>,
) {
  const archive = yield* loadV1OpsHistoryEffect(env);
  return !archive?.tenants.length
    ? live
    : mergeV1OpsHistory(live, archive, lookbackDays, snapshotOpts).map((tenant) => hydrateTenant(env, tenant, staffDomains));
});

/**
 * The tenants a cross-tenant report is computed from, and the clock to compute it in (`now`). From the D1 rollup
 * (`ops-rollup.ts`, the default: no TenantDO is woken, `now` is the slot's as_of) or, with OPS_REPORT_SOURCE=live,
 * from every TenantDO now. `windowDays`: the usage report's window (its agent and end-user counts).
 */
export function collectReportTenants(
  env: Env,
  lookbackDays: number,
  windowDays?: number,
  source?: string,
): Promise<{ tenants: HydratedTenant[]; registeredCount: number; failedCount: number; snapshot: AdminSnapshotInfo; now: number }> {
  return runLegacy(collectReportTenantsEffect(env, lookbackDays, windowDays, source));
}

const collectReportTenantsEffect = Effect.fn("Ops.collectReportTenants")(function* (
  env: Env,
  lookbackDays: number,
  windowDays?: number,
  source?: string,
): Effect.fn.Return<{ tenants: HydratedTenant[]; registeredCount: number; failedCount: number; snapshot: AdminSnapshotInfo; now: number }, DomainError> {
  const staffDomains = getStaffDomains(env);
  if (source !== undefined && source !== "live" && source !== "d1") {
    return yield* new BadRequestError({ code: "invalid_request", message: "`source` must be live or d1" });
  }
  // `?source=live` asks for the fan-out once (to compare it with the rollup); the default is the configured source.
  if ((source ?? opsReportSource(env)) === "live") {
    const now = Date.now();
    const win = windowDays !== undefined ? parseAdminWindow(windowDays, now) : undefined;
    const got = yield* legacy(() => collectTenants(env, lookbackDays, win && { currentFromMs: win.from, currentUntilMs: win.until, previousFromMs: win.previousFrom }));
    return {
      ...got,
      now,
      snapshot: {
        source: "live", as_of: new Date(now).toISOString(), slot: null, age_seconds: 0,
        tenants: got.tenants.length, stale_tenants: 0, failed_tenants: got.failedCount,
      },
    };
  }
  const got = yield* loadRollupTenantsEffect(env, lookbackDays, windowDays);
  const win = windowDays !== undefined ? parseAdminWindow(windowDays, got.asOf) : undefined;
  const hydrated = got.tenants.map((tenant) => hydrateTenant(env, tenant, staffDomains));
  const tenants = yield* withV1HistoryEffect(env, hydrated, lookbackDays,
    win && { currentFromMs: win.from, currentUntilMs: win.until, previousFromMs: win.previousFrom }, staffDomains);
  return {
    tenants,
    registeredCount: got.registeredCount,
    failedCount: got.failedCount,
    snapshot: got.snapshot,
    now: got.asOf,
  };
});

function reportJson<T extends object>(report: T, snapshot: AdminSnapshotInfo): T & { snapshot: AdminSnapshotInfo } {
  return { ...report, snapshot };
}

const reportHeaders = (snapshot: AdminSnapshotInfo) => ({
  "Cache-Control": "no-store",
  "X-Ops-Report-Source": snapshot.source,
  "X-Ops-Snapshot-At": snapshot.as_of,
});

function tenantActiveDays(t: HydratedTenant): Set<string> {
  const days = new Set<string>();
  for (const row of t.snapshot.usageDaily) {
    const kind = classifyUsageKind(row.model);
    if (row.runsCount > 0 && (kind === "models" || kind === "voice")) {
      days.add(row.day);
    }
  }
  return days;
}

export function buildGrowth(tenants: HydratedTenant[], rawDays: string, now = Date.now()): AdminGrowth {
  const win = parseAdminWindow(rawDays, now);
  const dates = windowDates(win.from, win.days);
  const dateSet = new Set(dates);
  const prevStartStr = utcDate(win.previousFrom);
  const startStr = utcDate(win.from);
  const endStr = utcDate(win.until - DAY_MS);

  const counted = tenants.filter((t) => t.counted);
  const today = startOfUtcDay(now);
  const thisWeekEnd = today; // last 7 whole UTC days = yesterday back (today - 7d .. today - 1d)
  const thisWeekStartStr = utcDate(thisWeekEnd - 7 * DAY_MS);
  const thisWeekLastStr = utcDate(thisWeekEnd - DAY_MS);
  const prevWeekStartStr = utcDate(thisWeekEnd - 14 * DAY_MS);
  const prevWeekLastStr = utcDate(thisWeekEnd - 8 * DAY_MS);

  const dailyMap = new Map<string, AdminGrowthDay>();
  for (const date of dates) {
    dailyMap.set(date, {
      date,
      signups: 0,
      github: 0,
      google: 0,
      email: 0,
      active_new: 0,
      active_returning: 0,
      accounts: 0,
    });
  }

  let signupsCurrent = 0;
  let signupsPrevious = 0;
  let activatedCurrent = 0;
  let activatedPrevious = 0;
  let weeklyActiveCurrent = 0;
  let weeklyActivePrevious = 0;
  let weeklyReturningCurrent = 0;
  let weeklyReturningPrevious = 0;
  const signInTotals = { github: 0, google: 0, email: 0 };

  const funnel: AdminFunnel = { signed_up: 0, made_agent: 0, ran_model: 0, came_back: 0 };
  const previousFunnel: AdminFunnel = { signed_up: 0, made_agent: 0, ran_model: 0, came_back: 0 };
  const firstRunDeltas: number[] = [];

  // 12-week Monday UTC cohorts
  const currentMondayMs = today - ((Math.floor(today / DAY_MS) + 3) % 7) * DAY_MS;
  const cohortStarts = Array.from({ length: ADMIN_COHORT_WEEKS }, (_, i) =>
    currentMondayMs - (ADMIN_COHORT_WEEKS - 1 - i) * 7 * DAY_MS,
  );
  const cohorts: AdminCohort[] = cohortStarts.map((startMs, idx) => ({
    week: utcDate(startMs),
    size: 0,
    active: Array.from({ length: ADMIN_COHORT_WEEKS - idx }, () => 0),
  }));
  const cohortIndexByWeek = new Map(cohorts.map((c, idx) => [c.week, idx]));

  for (const t of counted) {
    const signupDay = utcDate(t.createdAt);
    const activeDays = tenantActiveDays(t);
    const sortedActive = [...activeDays].sort();
    const firstActive = sortedActive[0] ?? null;
    const hasAgent = t.hadAgent || t.snapshot.totalAgents > 0;
    const cameBack = sortedActive.some((d) => d > signupDay);

    // Current window signups
    if (t.createdAt >= win.from && t.createdAt < win.until) {
      signupsCurrent++;
      funnel.signed_up++;
      if (hasAgent || firstActive !== null) funnel.made_agent++;
      if (firstActive !== null) {
        activatedCurrent++;
        funnel.ran_model++;
        const deltaDays = Math.max(0, Math.round((Date.parse(`${firstActive}T00:00:00Z`) - startOfUtcDay(t.createdAt)) / DAY_MS));
        firstRunDeltas.push(deltaDays);
      }
      if (cameBack) funnel.came_back++;

      const bucket = dailyMap.get(signupDay);
      if (bucket) {
        bucket.signups++;
        if (t.signIn === "github") { bucket.github++; signInTotals.github++; }
        else if (t.signIn === "google") { bucket.google++; signInTotals.google++; }
        else if (t.signIn === "email") { bucket.email++; signInTotals.email++; }
      }
    } else if (t.createdAt >= win.previousFrom && t.createdAt < win.from) {
      signupsPrevious++;
      previousFunnel.signed_up++;
      if (hasAgent || firstActive !== null) previousFunnel.made_agent++;
      if (firstActive !== null) {
        activatedPrevious++;
        previousFunnel.ran_model++;
      }
      if (cameBack) previousFunnel.came_back++;
    }

    // Daily active new vs returning
    for (const d of activeDays) {
      if (!dateSet.has(d)) continue;
      const bucket = dailyMap.get(d)!;
      if (signupDay === d) bucket.active_new++;
      else if (signupDay < d) bucket.active_returning++;
    }

    // Weekly active (last 7 whole UTC days, and the 7 before)
    const activeThisWeek = sortedActive.some((d) => d >= thisWeekStartStr && d <= thisWeekLastStr);
    if (activeThisWeek) {
      weeklyActiveCurrent++;
      if (signupDay < thisWeekStartStr) weeklyReturningCurrent++;
    }
    const activePrevWeek = sortedActive.some((d) => d >= prevWeekStartStr && d <= prevWeekLastStr);
    if (activePrevWeek) {
      weeklyActivePrevious++;
      if (signupDay < prevWeekStartStr) weeklyReturningPrevious++;
    }

    // Cohorts
    const signupWeek = weekStartUtc(signupDay);
    const cohortIdx = cohortIndexByWeek.get(signupWeek);
    if (cohortIdx !== undefined) {
      const cohort = cohorts[cohortIdx]!;
      cohort.size++;
      const cohortStartMs = cohortStarts[cohortIdx]!;
      const activeWeeks = new Set<number>();
      for (const d of activeDays) {
        const dMs = Date.parse(`${d}T00:00:00Z`);
        const offset = Math.floor((dMs - cohortStartMs) / (7 * DAY_MS));
        if (offset >= 0 && offset < cohort.active.length) {
          activeWeeks.add(offset);
        }
      }
      for (const offset of activeWeeks) {
        cohort.active[offset] = (cohort.active[offset] ?? 0) + 1;
      }
    }
  }

  // Cumulative accounts per day in the window
  const daily: AdminGrowthDay[] = dates.map((date) => {
    const row = dailyMap.get(date)!;
    const endOfDayMs = Date.parse(`${date}T00:00:00Z`) + DAY_MS;
    row.accounts = counted.filter((t) => t.createdAt < endOfDayMs).length;
    return row;
  });

  // Unused string vars guard
  void prevStartStr;
  void startStr;
  void endStr;

  return {
    schema_version: 1,
    range: win.range,
    generated_at: new Date(now).toISOString(),
    accounts: counted.length,
    tiles: {
      signups: { current: signupsCurrent, previous: signupsPrevious },
      activated: { current: activatedCurrent, previous: activatedPrevious },
      weekly_active: { current: weeklyActiveCurrent, previous: weeklyActivePrevious },
      weekly_returning: { current: weeklyReturningCurrent, previous: weeklyReturningPrevious },
    },
    daily,
    sign_in: signInTotals,
    funnel,
    previous_funnel: previousFunnel,
    median_days_to_first_run: median(firstRunDeltas),
    cohorts,
  };
}

const SIGNUP_PLUGIN_WINDOW_MS = 3_600_000; // 1 hour

/**
 * First OAuth grant created within 1 hour of self-serve signup attributes that signup to its MCP plugin.
 * Matches v1 `src/admin-mcp.ts` (`mcpSignupAttribution`).
 */
function mcpSignupAttributionMap(
  tenants: HydratedTenant[],
  grants: OAuthGrantRecord[],
  from: number,
  until: number,
): Map<string, { kind: (typeof MCP_CLIENT_KINDS)[number]; date: string }> {
  const earliestByTenant = new Map<string, OAuthGrantRecord>();
  for (const g of grants) {
    const prev = earliestByTenant.get(g.tenantId);
    if (!prev || g.createdAt < prev.createdAt || (g.createdAt === prev.createdAt && g.grantId < prev.grantId)) {
      earliestByTenant.set(g.tenantId, g);
    }
  }
  const out = new Map<string, { kind: (typeof MCP_CLIENT_KINDS)[number]; date: string }>();
  for (const t of tenants) {
    if (!t.counted || t.createdAt < from || t.createdAt >= until) continue;
    const first = earliestByTenant.get(t.reg.tenantId);
    if (!first) continue;
    if (first.createdAt >= t.createdAt && first.createdAt <= t.createdAt + SIGNUP_PLUGIN_WINDOW_MS) {
      out.set(t.reg.tenantId, { kind: first.clientKind, date: utcDate(t.createdAt) });
    }
  }
  return out;
}

function classifyAcquisitionSource(
  stored: SignupSource | null | undefined,
): [string, AdminSourceKind] {
  if (!stored) return ["Not captured", "not_captured"];
  const normalized = normalizeSignupSource(stored);
  if (!normalized) return ["Not captured", "not_captured"];
  if (normalized.ref) return [normalized.ref, "ref"];
  if (normalized.referrer) return [normalized.referrer, "referrer"];
  return ["Direct", "direct"];
}

function blankAcquisitionRow(source: string, kind: AdminSourceKind): AdminSource {
  return {
    source,
    kind,
    signups: 0,
    made_agent: 0,
    activated: 0,
    active_two_days: 0,
    paying: 0,
    median_days_to_first_run: null,
  };
}

export function buildAcquisition(
  tenants: HydratedTenant[],
  grants: OAuthGrantRecord[],
  rawDays: string,
  r2Sources: Map<string, StoredSignupSource> = new Map(),
  now = Date.now(),
): AdminAcquisition {
  const win = parseAdminWindow(rawDays, now);
  const dates = windowDates(win.from, win.days);
  const counted = tenants.filter((t) => t.counted && t.createdAt >= win.from && t.createdAt < win.until);
  const plugins = mcpSignupAttributionMap(tenants, grants, win.from, win.until);

  let recordedSinceMs: number | null = null;
  for (const t of tenants) {
    if (!t.counted) continue;
    const stored = r2Sources.get(t.reg.tenantId);
    const hasSource = Boolean(stored || t.reg.signupSource);
    if (hasSource) {
      const ts = stored ? Math.min(t.createdAt, stored.recordedAt) : t.createdAt;
      recordedSinceMs = recordedSinceMs === null ? ts : Math.min(recordedSinceMs, ts);
    }
  }

  const sources = new Map<string, AdminSource>();
  const daily = new Map<string, Map<string, number>>(dates.map((date) => [date, new Map()]));
  const waits = new Map<AdminSource, number[]>();
  const total = blankAcquisitionRow("All", "direct");

  for (const t of counted) {
    const signupDay = utcDate(t.createdAt);
    const activeDays = tenantActiveDays(t);
    const sorted = [...activeDays].sort();
    const madeAgent = t.hadAgent || t.snapshot.totalAgents > 0 || sorted.length > 0;
    const isActivated = sorted.length > 0;
    const ledger = effectiveLedgerTotals(t.snapshot);
    const isPaying = ledger.purchasedUsd - ledger.refundedUsd > 0;
    const deltaDays = isActivated
      ? Math.max(0, Math.round((Date.parse(`${sorted[0]!}T00:00:00Z`) - startOfUtcDay(t.createdAt)) / DAY_MS))
      : null;

    const plugin = plugins.get(t.reg.tenantId);
    const stored = r2Sources.get(t.reg.tenantId)?.source ?? t.reg.signupSource ?? null;
    const [label, kind]: [string, AdminSourceKind] = plugin
      ? [MCP_CLIENT_LABELS[plugin.kind], "plugin"]
      : classifyAcquisitionSource(stored);
    const key = `${kind}:${label}`;
    let row = sources.get(key);
    if (!row) {
      row = blankAcquisitionRow(label, kind);
      sources.set(key, row);
    }

    for (const target of [row, total]) {
      target.signups++;
      if (madeAgent) target.made_agent++;
      if (isActivated) target.activated++;
      if (activeDays.size >= 2) target.active_two_days++;
      if (isPaying) target.paying++;
      if (deltaDays !== null) {
        const list = waits.get(target) ?? [];
        list.push(deltaDays);
        waits.set(target, list);
      }
    }

    const dayMap = daily.get(signupDay);
    if (dayMap) {
      dayMap.set(key, (dayMap.get(key) ?? 0) + 1);
    }
  }

  for (const [row, list] of waits) {
    row.median_days_to_first_run = median(list);
  }

  const ranked = [...sources.entries()].sort((a, b) => b[1].signups - a[1].signups || a[0].localeCompare(b[0]));

  return {
    schema_version: 1,
    range: win.range,
    generated_at: new Date(now).toISOString(),
    sources: ranked.map(([, row]) => row),
    total,
    daily: dates.map((date) => {
      const countsMap = daily.get(date)!;
      return {
        date,
        counts: ranked.map(([key]) => countsMap.get(key) ?? 0),
      };
    }),
    recorded_since: recordedSinceMs !== null ? new Date(recordedSinceMs).toISOString() : null,
  };
}

export function buildUsage(
  tenants: HydratedTenant[],
  grants: OAuthGrantRecord[],
  rawDays: string,
  now = Date.now(),
): AdminUsage {
  const win = parseAdminWindow(rawDays, now);
  const dates = windowDates(win.from, win.days);
  const startStr = utcDate(win.from);
  const endStr = utcDate(win.until - DAY_MS);
  const prevStartStr = utcDate(win.previousFrom);

  const dailyMap = new Map<string, AdminUsageDay>();
  for (const date of dates) {
    dailyMap.set(date, { date, self_serve: 0, operator: 0, other: 0 });
  }

  let activeAccountsCur = 0;
  let activeAccountsPrev = 0;
  let allActiveAccountsCur = 0;
  let allActiveAccountsPrev = 0;
  let responsesCur = 0;
  let responsesPrev = 0;
  let selfServeResponsesCur = 0;
  let selfServeResponsesPrev = 0;
  let liveAgents = 0;
  let selfServeLiveAgents = 0;
  let agentsRanCur = 0;
  let agentsRanPrev = 0;
  let selfServeAgentsRanCur = 0;
  let selfServeAgentsRanPrev = 0;
  let endUsersCur = 0;
  let endUsersPrev = 0;
  let selfServeEndUsersCur = 0;
  let selfServeEndUsersPrev = 0;
  let earliestUsageAt: number | null = null;

  const modelStats = new Map<
    string,
    { responses: number; cost: number; accounts: Set<string>; ssResponses: number; ssAccounts: Set<string> }
  >();
  const cfgModelStats = new Map<
    string,
    { agents: number; accounts: Set<string>; ssAgents: number; ssAccounts: Set<string> }
  >();
  const featureStats = new Map<string, { label: string; agents: number; ssAgents: number }>();
  const integrationStats = new Map<string, { label: string; accounts: Set<string>; ssAccounts: Set<string> }>();
  const recordIntegration = (key: string, label: string, tenantId: string, isSelfServe: boolean) => {
    let entry = integrationStats.get(key);
    if (!entry) {
      entry = { label, accounts: new Set(), ssAccounts: new Set() };
      integrationStats.set(key, entry);
    }
    entry.accounts.add(tenantId);
    if (isSelfServe) entry.ssAccounts.add(tenantId);
  };

  const accounts: AdminUsageAccount[] = [];
  const topAgents: AdminTopAgent[] = [];

  const activeGrantsByTenant = new Map<string, OAuthGrantRecord[]>();
  const mcpClientAccounts = new Map<string, Set<string>>();
  for (const g of grants) {
    if (g.revokedAt != null) continue;
    const list = activeGrantsByTenant.get(g.tenantId) ?? [];
    list.push(g);
    activeGrantsByTenant.set(g.tenantId, list);
    const set = mcpClientAccounts.get(g.clientName) ?? new Set<string>();
    set.add(g.tenantId);
    mcpClientAccounts.set(g.clientName, set);
  }

  for (const t of tenants) {
    const isCounted = t.counted;
    liveAgents += t.snapshot.totalAgents;
    if (isCounted) selfServeLiveAgents += t.snapshot.totalAgents;

    if (typeof t.snapshot.earliestUsageAt === "number" && t.snapshot.earliestUsageAt > 0) {
      earliestUsageAt =
        earliestUsageAt === null
          ? t.snapshot.earliestUsageAt
          : Math.min(earliestUsageAt, t.snapshot.earliestUsageAt);
    }

    // Configured models across ALL live agents (from SQL GROUP BY, with fallback for unrecycled DOs)
    if (Array.isArray(t.snapshot.configuredModels)) {
      for (const cm of t.snapshot.configuredModels) {
        const m = cm.model || "unknown";
        let entry = cfgModelStats.get(m);
        if (!entry) {
          entry = { agents: 0, accounts: new Set(), ssAgents: 0, ssAccounts: new Set() };
          cfgModelStats.set(m, entry);
        }
        entry.agents += cm.count;
        entry.accounts.add(t.reg.tenantId);
        if (isCounted) {
          entry.ssAgents += cm.count;
          entry.ssAccounts.add(t.reg.tenantId);
        }
      }
    } else {
      for (const agent of t.snapshot.agents) {
        const m = agent.model || "unknown";
        let entry = cfgModelStats.get(m);
        if (!entry) {
          entry = { agents: 0, accounts: new Set(), ssAgents: 0, ssAccounts: new Set() };
          cfgModelStats.set(m, entry);
        }
        entry.agents++;
        entry.accounts.add(t.reg.tenantId);
        if (isCounted) {
          entry.ssAgents++;
          entry.ssAccounts.add(t.reg.tenantId);
        }
      }
    }

    // Agent features aggregated across all live agents
    if (t.snapshot.featureCounts) {
      for (const [key, cnt] of Object.entries(t.snapshot.featureCounts)) {
        if (cnt <= 0) continue;
        let entry = featureStats.get(key);
        if (!entry) {
          entry = { label: featureLabel(key), agents: 0, ssAgents: 0 };
          featureStats.set(key, entry);
        }
        entry.agents += cnt;
        if (isCounted) entry.ssAgents += cnt;
      }
    }

    // Per-agent run stats (from credit_ledger aggregation, with fallback to agents_index if DO not yet recycled)
    if (Array.isArray(t.snapshot.topAgentUsage) || (t.liveRegistration && t.snapshot.agentsRanCurrent !== undefined)) {
      const ranCur = t.snapshot.agentsRanCurrent ?? t.snapshot.topAgentUsage?.length ?? 0;
      const ranPrev = t.snapshot.agentsRanPrevious ?? 0;
      const euCur = t.snapshot.endUsersCurrent ?? 0;
      const euPrev = t.snapshot.endUsersPrevious ?? 0;
      agentsRanCur += ranCur;
      agentsRanPrev += ranPrev;
      endUsersCur += euCur;
      endUsersPrev += euPrev;
      if (isCounted) {
        selfServeAgentsRanCur += ranCur;
        selfServeAgentsRanPrev += ranPrev;
        selfServeEndUsersCur += euCur;
        selfServeEndUsersPrev += euPrev;
      }
      for (const item of t.snapshot.topAgentUsage ?? []) {
        topAgents.push({
          agent: item.agentId,
          name: item.agentKey || item.agentId,
          model: item.model,
          kind: "agent",
          deleted: item.deleted,
          account: { ...accountNameOf(t), staff: t.staff },
          responses: item.responses,
          end_users: item.endUsers,
          active_days: item.activeDays,
          last_at: new Date(item.lastAt).toISOString(),
        });
      }
    } else {
      for (const agent of t.snapshot.agents) {
        if (agent.updatedAt >= win.from && agent.updatedAt < win.until) {
          agentsRanCur++;
          if (isCounted) selfServeAgentsRanCur++;
          topAgents.push({
            agent: agent.id,
            name: agent.key || agent.id,
            model: agent.model,
            kind: "agent",
            deleted: false,
            account: { ...accountNameOf(t), staff: t.staff },
            responses: 0,
            end_users: 0,
            active_days: 1,
            last_at: new Date(agent.updatedAt).toISOString(),
          });
        }
      }
    }

    // Integrations
    if (t.snapshot.providers.length > 0) recordIntegration("own_keys", "Own model keys", t.reg.tenantId, isCounted);
    if (t.snapshot.counts.webhooks > 0) recordIntegration("webhook", "Webhooks", t.reg.tenantId, isCounted);
    if (t.snapshot.counts.repos > 0) recordIntegration("repos", "Repositories", t.reg.tenantId, isCounted);
    if ((activeGrantsByTenant.get(t.reg.tenantId)?.length ?? 0) > 0) {
      recordIntegration("mcp_clients", "Connected an MCP client", t.reg.tenantId, isCounted);
    }
    for (const ch of t.snapshot.channels) {
      const label = ch.kind === "slack" ? "Slack" : ch.kind === "email" ? "Email" : "HTTP channel";
      recordIntegration(`channel_${ch.kind}`, label, t.reg.tenantId, isCounted);
    }

    let tResponsesCur = 0;
    let tResponsesPrev = 0;
    let tCostCur = 0;
    const tActiveDays = new Set<string>();
    let lastActive: string | null = null;
    const tModelCounts = new Map<string, number>();

    for (const u of t.snapshot.usageDaily) {
      if (u.runsCount <= 0 && u.costUsd <= 0) continue;
      // V2-OPS-3: auxiliary rows (images, compaction, web, etc.) count metered events, not model answers.
      const rowResponses = modelResponses(u);
      if (lastActive === null || u.day > lastActive) lastActive = u.day;

      if (u.day >= startStr && u.day <= endStr) {
        tResponsesCur += rowResponses;
        tCostCur += u.costUsd;
        if (rowResponses > 0) {
          tActiveDays.add(u.day);
          tModelCounts.set(u.model, (tModelCounts.get(u.model) ?? 0) + rowResponses);
        }

        responsesCur += rowResponses;
        if (isCounted) selfServeResponsesCur += rowResponses;

        const dayBucket = dailyMap.get(u.day);
        if (dayBucket) {
          if (isCounted) dayBucket.self_serve += rowResponses;
          else if (t.kind === "operator") dayBucket.operator += rowResponses;
          else dayBucket.other += rowResponses;
        }

        let mEntry = modelStats.get(u.model);
        if (!mEntry) {
          mEntry = { responses: 0, cost: 0, accounts: new Set(), ssResponses: 0, ssAccounts: new Set() };
          modelStats.set(u.model, mEntry);
        }
        mEntry.responses += rowResponses;
        mEntry.cost += u.costUsd;
        mEntry.accounts.add(t.reg.tenantId);
        if (isCounted) {
          mEntry.ssResponses += rowResponses;
          mEntry.ssAccounts.add(t.reg.tenantId);
        }
      } else if (u.day >= prevStartStr && u.day < startStr) {
        tResponsesPrev += rowResponses;
        responsesPrev += rowResponses;
        if (isCounted) selfServeResponsesPrev += rowResponses;
      }
    }

    if (tResponsesCur > 0) allActiveAccountsCur++;
    if (tResponsesPrev > 0) allActiveAccountsPrev++;
    if (isCounted && tResponsesCur > 0) activeAccountsCur++;
    if (isCounted && tResponsesPrev > 0) activeAccountsPrev++;

    const topModels = [...tModelCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([model]) => model);

    // Include accounts with responses or live agents so operators can open any active/registered tenant
    if (tResponsesCur > 0 || t.snapshot.totalAgents > 0 || t.snapshot.profile.balanceUsd !== 0) {
      accounts.push({
        ...accountNameOf(t),
        staff: t.staff,
        deleted: false,
        agents: t.snapshot.totalAgents,
        responses: tResponsesCur,
        cost: tCostCur,
        platform_cost: tCostCur,
        active_days: tActiveDays.size,
        last_active: lastActive,
        models: topModels,
        balance: toMicros(t.snapshot.profile.balanceUsd),
        purchased: toMicros(Math.max(0, effectiveLedgerTotals(t.snapshot).purchasedUsd - effectiveLedgerTotals(t.snapshot).refundedUsd)),
      });
    }
  }

  accounts.sort((a, b) => b.responses - a.responses || b.agents - a.agents);
  topAgents.sort((a, b) => b.responses - a.responses || Date.parse(b.last_at) - Date.parse(a.last_at));

  return {
    schema_version: 1,
    range: win.range,
    generated_at: new Date(now).toISOString(),
    tiles: {
      active_accounts: { current: activeAccountsCur, previous: activeAccountsPrev },
      all_active_accounts: { current: allActiveAccountsCur, previous: allActiveAccountsPrev },
      responses: { current: responsesCur, previous: responsesPrev },
      self_serve_responses: { current: selfServeResponsesCur, previous: selfServeResponsesPrev },
      agents_ran: { current: agentsRanCur, previous: agentsRanPrev },
      self_serve_agents_ran: { current: selfServeAgentsRanCur, previous: selfServeAgentsRanPrev },
      end_users: { current: endUsersCur, previous: endUsersPrev },
      self_serve_end_users: { current: selfServeEndUsersCur, previous: selfServeEndUsersPrev },
      live_agents: liveAgents,
      self_serve_live_agents: selfServeLiveAgents,
    },
    daily: dates.map((date) => dailyMap.get(date)!),
    attempts_since: earliestUsageAt !== null ? new Date(earliestUsageAt).toISOString() : null,
    models: [...modelStats.entries()]
      .map(([model, s]) => ({
        model,
        responses: s.responses,
        accounts: s.accounts.size,
        cost: s.cost,
        self_serve_responses: s.ssResponses,
        self_serve_accounts: s.ssAccounts.size,
      }))
      .sort((a, b) => b.responses - a.responses),
    configured_models: [...cfgModelStats.entries()]
      .map(([model, s]) => ({
        model,
        agents: s.agents,
        accounts: s.accounts.size,
        self_serve_agents: s.ssAgents,
        self_serve_accounts: s.ssAccounts.size,
      }))
      .sort((a, b) => b.agents - a.agents),
    features: [...featureStats.entries()]
      .map(([key, s]) => ({
        key,
        label: s.label,
        agents: s.agents,
        self_serve_agents: s.ssAgents,
      }))
      .sort((a, b) => b.agents - a.agents),
    integrations: [...integrationStats.entries()]
      .map(([key, s]) => ({
        key,
        label: s.label,
        accounts: s.accounts.size,
        self_serve_accounts: s.ssAccounts.size,
      }))
      .sort((a, b) => b.accounts - a.accounts),
    mcp_clients: [...mcpClientAccounts.entries()]
      .map(([client, accts]) => ({ client, accounts: accts.size }))
      .sort((a, b) => b.accounts - a.accounts || a.client.localeCompare(b.client)),
    accounts: accounts.slice(0, 200),
    agents: topAgents.slice(0, 50),
  };
}

export function buildRevenue(tenants: HydratedTenant[], rawDays: string, now = Date.now()): AdminRevenue {
  const win = parseAdminWindow(rawDays, now);
  const dates = windowDates(win.from, win.days);
  const startStr = utcDate(win.from);
  const endStr = utcDate(win.until - DAY_MS);

  const dailyMap = new Map<string, AdminRevenueDay>();
  for (const date of dates) {
    dailyMap.set(date, { date, purchases: 0, amount: 0, refunds: 0 });
  }

  // Last 12 calendar months (UTC), oldest first
  const nowDate = new Date(now);
  const monthlyMap = new Map<string, { month: string; amount: number; refunds: number; buyers: Set<string> }>();
  const months: string[] = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() - i, 1));
    const ym = d.toISOString().slice(0, 7);
    months.push(ym);
    monthlyMap.set(ym, { month: ym, amount: 0, refunds: 0, buyers: new Set() });
  }

  let revCur = 0;
  let revPrev = 0;
  let refCur = 0;
  let refPrev = 0;
  const buyersCur = new Set<string>();
  const buyersPrev = new Set<string>();
  let firstPurchasesCur = 0;
  let firstPurchasesPrev = 0;
  let payingAccounts = 0;
  let outstandingPurchased = 0;
  let outstandingFree = 0;

  let payingCharged = 0;
  let freeCharged = 0;
  let freeProviderCostAllTime = 0;

  const buckets: Record<AdminFreeCreditBucket, number> = {
    untouched: 0,
    tried: 0,
    using: 0,
    nearly_out: 0,
    used_up: 0,
  };
  let freeAccountsCount = 0;
  let freeGivenTotal = 0;
  let freeUsedTotal = 0;
  let freeUsedAny = 0;
  let freeBought = 0;
  let freeWithout = 0;
  const freeRows: AdminFreeCreditAccount[] = [];

  for (const t of tenants) {
    if (t.staff || t.kind === "operator" || t.kind === "operator_made") continue;
    const ledgerTotals = effectiveLedgerTotals(t.snapshot);
    const netPurchasedUsd = Math.max(0, ledgerTotals.purchasedUsd - ledgerTotals.refundedUsd);
    const grantedUsd = Math.max(0, ledgerTotals.grantedUsd);
    const balanceUsd = Math.max(0, t.snapshot.profile.balanceUsd);
    const isPaying = netPurchasedUsd > 0;
    if (isPaying) payingAccounts++;

    // Free credit is spent first; remaining balance up to netPurchasedUsd is purchased, rest is free.
    const liveTotals = t.liveLedgerSummary
      ? effectiveLedgerTotals({ ...t.snapshot, ledger: t.liveLedger ?? t.snapshot.ledger, ledgerSummary: t.liveLedgerSummary })
      : ledgerTotals;
    const liveGrantedUsd = Math.max(0, liveTotals.grantedUsd);
    const freeLeftUsd = Math.max(0, Math.min(liveGrantedUsd, liveGrantedUsd - liveTotals.usageUsd, balanceUsd));
    const purchasedLeftUsd = Math.max(0, balanceUsd - freeLeftUsd);
    outstandingPurchased += toMicros(purchasedLeftUsd);
    const starter = t.snapshot.starterCredit;
    outstandingFree += toMicros(freeLeftUsd + (starter?.remainingUsd ?? 0));

    if (ledgerTotals.firstTopupAt !== null) {
      if (ledgerTotals.firstTopupAt >= win.from && ledgerTotals.firstTopupAt < win.until) {
        firstPurchasesCur++;
      } else if (ledgerTotals.firstTopupAt >= win.previousFrom && ledgerTotals.firstTopupAt < win.from) {
        firstPurchasesPrev++;
      }
    }

    for (const entry of t.snapshot.ledger) {
      const entryDate = utcDate(entry.createdAt);
      const entryMonth = entryDate.slice(0, 7);
      const amtMicros = toMicros(Math.abs(entry.amountUsd));

      if (isStripePurchase(entry)) {
        if (entry.createdAt >= win.from && entry.createdAt < win.until) {
          revCur += amtMicros;
          buyersCur.add(t.reg.tenantId);
          const dRow = dailyMap.get(entryDate);
          if (dRow) {
            dRow.purchases++;
            dRow.amount += amtMicros;
          }
        } else if (entry.createdAt >= win.previousFrom && entry.createdAt < win.from) {
          revPrev += amtMicros;
          buyersPrev.add(t.reg.tenantId);
        }
        const mRow = monthlyMap.get(entryMonth);
        if (mRow) {
          mRow.amount += amtMicros;
          mRow.buyers.add(t.reg.tenantId);
        }
      } else if (isStripeRefund(entry)) {
        if (entry.createdAt >= win.from && entry.createdAt < win.until) {
          refCur += amtMicros;
          const dRow = dailyMap.get(entryDate);
          if (dRow) dRow.refunds += amtMicros;
        } else if (entry.createdAt >= win.previousFrom && entry.createdAt < win.from) {
          refPrev += amtMicros;
        }
        const mRow = monthlyMap.get(entryMonth);
        if (mRow) mRow.refunds += amtMicros;
      }
    }

    let winUsageUsd = 0;
    let totalResponses = 0;
    const activeDaySet = new Set<string>();
    let lastActive: string | null = null;
    for (const u of t.snapshot.usageDaily) {
      const rowResponses = modelResponses(u);
      if (rowResponses > 0) {
        activeDaySet.add(u.day);
        if (lastActive === null || u.day > lastActive) lastActive = u.day;
      }
      totalResponses += rowResponses;
      if (u.day >= startStr && u.day <= endStr) {
        winUsageUsd += u.costUsd;
      }
    }

    if (isPaying) {
      payingCharged += winUsageUsd;
    } else {
      freeCharged += winUsageUsd;
    }

    if (t.counted) {
      const totalGranted = grantedUsd + (starter?.grantedUsd ?? 0);
      if (totalGranted > 0) {
        const totalUsed = Math.min(grantedUsd, t.snapshot.ledgerSummary.usageUsd) + (starter?.usedUsd ?? 0);
        freeProviderCostAllTime += totalUsed;
        const givenMicros = toMicros(totalGranted);
        const usedMicros = toMicros(totalUsed);
        const leftMicros = Math.max(0, givenMicros - usedMicros);
        const bucket = freeCreditBucket(givenMicros, usedMicros);
        freeAccountsCount++;
        freeGivenTotal += givenMicros;
        freeUsedTotal += usedMicros;
        buckets[bucket]++;
        if (usedMicros >= 10_000) freeUsedAny++;
        if (isPaying) freeBought++;
        freeRows.push({
          ...accountNameOf(t),
          via: t.signIn === "github" ? "github" : starter ? "other" : "operator",
          given: givenMicros,
          used: usedMicros,
          left: leftMicros,
          bucket,
          purchased: toMicros(netPurchasedUsd),
          responses: totalResponses,
          active_days: activeDaySet.size,
          last_active: lastActive,
        });
      } else {
        freeWithout++;
      }
    }
  }

  freeRows.sort((a, b) => b.used - a.used || b.given - a.given);

  const monthly: AdminRevenueMonth[] = months.map((m) => {
    const entry = monthlyMap.get(m)!;
    return { month: entry.month, amount: entry.amount, refunds: entry.refunds, buyers: entry.buyers.size };
  });

  return {
    schema_version: 1,
    range: win.range,
    generated_at: new Date(now).toISOString(),
    tiles: {
      revenue: { current: revCur, previous: revPrev },
      refunds: { current: refCur, previous: refPrev },
      buyers: { current: buyersCur.size, previous: buyersPrev.size },
      first_purchases: { current: firstPurchasesCur, previous: firstPurchasesPrev },
      paying_accounts: payingAccounts,
      auto_topup: 0,
      outstanding_purchased: outstandingPurchased,
      outstanding_free: outstandingFree,
    },
    daily: dates.map((date) => dailyMap.get(date)!),
    monthly,
    spend: {
      paying_charged: toMicros(payingCharged),
      paying_provider_cost: payingCharged,
      free_charged: toMicros(freeCharged),
      free_provider_cost: freeCharged,
    },
    free_credit: {
      accounts: freeAccountsCount,
      given: freeGivenTotal,
      used: freeUsedTotal,
      buckets,
      used_any: freeUsedAny,
      bought: freeBought,
      without: freeWithout,
      decisions: { eligible: freeAccountsCount, ineligible: 0, disabled: 0, legacy: 0, card_unlocked: 0 },
      provider_cost: freeProviderCostAllTime,
      rows: freeRows.slice(0, ADMIN_FREE_CREDIT_ROWS),
    },
  };
}

async function probeCamelfsHealth(env: Env): Promise<AdminCheck> {
  if (useCloudflareCamelfsBackend(env)) {
    const started = Date.now();
    try {
      await env.CAMELFS_BUCKET!.head("__healthcheck");
      const latencyMs = Date.now() - started;
      const hasContainers = Boolean(env.CAMELFS_CONTAINER_DO);
      return {
        key: "camelfsd",
        label: "camelFS storage",
        status: latencyMs > 1500 ? "warn" : "ok",
        value: `${latencyMs} ms`,
        detail: hasContainers
          ? "Cloudflare native camelFS (DO SQLite + R2 + Containers)."
          : "Cloudflare native camelFS (DO SQLite + R2).",
      };
    } catch (caught) {
      return {
        key: "camelfsd",
        label: "camelFS storage",
        status: "bad",
        value: "Unreachable",
        detail: caught instanceof Error ? caught.message : "R2 health probe failed.",
      };
    }
  }
  // Every deployed config is CAMELFS_BACKEND=cloudflare (the branch above); the HTTP camelfsd
  // backend below exists for local development and the e2e harness only.
  const baseUrl = env.CAMELFS_URL?.trim();
  if (!baseUrl) {
    return {
      key: "camelfsd",
      label: "camelfsd storage",
      status: "bad",
      value: "Unconfigured",
      detail: "Neither the Cloudflare camelFS bindings (CAMELFS_LINEAGE_DO + CAMELFS_BUCKET) nor CAMELFS_URL is set on this worker.",
    };
  }
  const started = Date.now();
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/healthz`, {
      method: "GET",
      signal: AbortSignal.timeout(3_000),
    });
    const latencyMs = Date.now() - started;
    if (res.ok) {
      return {
        key: "camelfsd",
        label: "camelfsd storage",
        status: latencyMs > 1500 ? "warn" : "ok",
        value: `${latencyMs} ms`,
        detail: `${new URL(baseUrl).host} responded HTTP ${res.status}.`,
      };
    }
    return {
      key: "camelfsd",
      label: "camelfsd storage",
      status: "bad",
      value: `HTTP ${res.status}`,
      detail: `${new URL(baseUrl).host}/healthz returned HTTP ${res.status} (${latencyMs} ms).`,
    };
  } catch (caught) {
    return {
      key: "camelfsd",
      label: "camelfsd storage",
      status: "bad",
      value: "Unreachable",
      detail: caught instanceof Error ? caught.message : "Health probe failed.",
    };
  }
}

const inDays = (n: number | null) => n === null ? "no recent spend" : `${n} days`;
const dollars = (n: number) => `$${n.toFixed(2)}`;

/** One operator tenant's funding as a Health check: billing, cap headroom and (prepaid) balance days. */
function fundingCheck(f: FundingHeadroom): AdminCheck {
  const cap = f.monthlyCapUsd > 0
    ? `cap ${dollars(f.monthlyCapUsd)} (${f.capEnforced ? "enforced" : "alert only"}): ${dollars(f.capHeadroomUsd ?? 0)} left, ${inDays(f.capHeadroomDays)}`
    : "no monthly cap";
  const balance = f.effectiveBilling === "internal" ? "internal billing (never refused for balance)" : `balance ${dollars(f.balanceUsd)}, ${inDays(f.balanceDays)}`;
  return {
    key: `funding_${f.tenantId}`,
    label: `Funding: ${f.tenantId}`,
    status: f.status === "blocked" ? "bad" : f.status === "warn" ? "warn" : "ok",
    value: f.capHeadroomDays !== null ? `${f.capHeadroomDays} days of cap` : f.balanceDays !== null ? `${f.balanceDays} days of balance` : f.effectiveBilling,
    detail: `${balance}; ${cap}; month to date ${dollars(f.monthSpendUsd)}, ${dollars(f.trailingDailyUsd)}/day over 7 days.${f.reasons.length ? ` ${f.reasons.join("; ")}.` : ""}`,
  };
}

/**
 * Whether ops alerts (canary, analytics, funding, abuse, customer attention, new customers) reach a receiver. Without
 * `OPS_ABUSE_ALERT_TENANT_ID` each alert is only a Workers Logs line (`ops_alert_undelivered`), which is sampled.
 */
export function opsAlertCheck(env: Pick<Env, "OPS_ABUSE_ALERT_TENANT_ID">): AdminCheck {
  const destination = opsAlertDestination(env);
  return destination
    ? { key: "ops_alerts", label: "Ops alert delivery", status: "ok", value: "Configured",
      detail: "Ops alerts go to the webhooks of the ops alert tenant (OPS_ABUSE_ALERT_TENANT_ID)." }
    : { key: "ops_alerts", label: "Ops alert delivery", status: "bad", value: "Not configured",
      detail: `${OPS_ALERT_NOT_CONFIGURED}. Each alert logs ops_alert_undelivered. Setup: v2/docs/MONITORING.md#alerts.` };
}

/** `GET /v2/health/deep` as Health tab checks: one per provider family, plus config and bindings. */
function deepHealthChecks(deep: DeepHealthReport): AdminCheck[] {
  const age = `checked ${Math.round(deep.ageMs / 60_000)} min ago`;
  const checks: AdminCheck[] = deep.providers.map((p) => ({
    key: `provider_${p.family}`,
    label: `Provider: ${p.label}`,
    status: p.status === "failed" ? "bad" : p.status === "ok" ? "ok" : "info",
    value: p.status === "not_configured" ? "Not configured" : p.status === "ok" ? `${p.latencyMs} ms` : (p.detail ?? "Failed"),
    detail: p.status === "not_configured" ? "No platform key on this Worker." : `Live check ${p.status} (${age}).`,
  }));
  const { missingRequired, missingPending } = deep.config;
  checks.push({
    key: "config_manifest",
    label: "Worker config",
    status: missingRequired.length ? "bad" : missingPending.length ? "warn" : "ok",
    value: missingRequired.length ? `${missingRequired.length} required missing` : missingPending.length ? `${missingPending.length} pending` : "Complete",
    detail: missingRequired.length || missingPending.length
      ? `Missing: ${[...missingRequired, ...missingPending].join(", ")} (production, in v2/config/settings.json).`
      : "Every secret and var config/settings.json marks required or pending for production is set.",
  });
  for (const f of deep.funding ?? []) checks.push(fundingCheck(f));
  const absent = Object.entries(deep.bindings).filter(([, present]) => !present).map(([name]) => name);
  checks.push({
    key: "bindings",
    label: "Bindings",
    status: absent.length ? "warn" : "ok",
    value: absent.length ? `${absent.length} absent` : "All present",
    detail: absent.length ? `Absent: ${absent.join(", ")}.` : `${Object.keys(deep.bindings).length} bindings present.`,
  });
  return checks;
}

export interface CapPressure {
  tenantId: string;
  monthlyCapUsd: number;
  monthSpendUsd: number;
  trailingDailyUsd: number;
  enforced: boolean;
  /** at_or_over: spend has reached the cap; within_day: under a day of headroom; near: at 80% or more. */
  state: "at_or_over" | "within_day" | "near";
}

/**
 * A tenant whose stored monthly cap is at or below its month-to-date spend, within a day of it at the trailing 7-day
 * rate, or at 80% of it. Run before enforcing or lowering caps: the 2026-12-01 outage was a dormant $5 cap that
 * enforcement turned into a block.
 */
export function capPressure(env: Env, t: HydratedTenant, monthStartStr: string, last7StartStr: string, todayStr: string): CapPressure | null {
  const cap = t.snapshot.profile.monthlyCapUsd;
  if (!(cap > 0)) return null;
  let month = 0;
  let week = 0;
  for (const u of t.snapshot.usageDaily) {
    if (u.day >= monthStartStr) month += u.costUsd;
    if (u.day >= last7StartStr && u.day < todayStr) week += u.costUsd;
  }
  const daily = week / 7;
  const internal = t.snapshot.profile.billingMode === "internal" || isOperatorReserveTenant(env, t.reg.tenantId);
  const enforced = !internal || t.snapshot.profile.hardMonthlyCap === true;
  const state = month >= cap ? "at_or_over" : daily > 0 && cap - month < daily ? "within_day" : month >= CAP_WARN_FRACTION * cap ? "near" : null;
  if (!state) return null;
  return { tenantId: t.reg.tenantId, monthlyCapUsd: cap, monthSpendUsd: Number(month.toFixed(6)), trailingDailyUsd: Number(daily.toFixed(6)), enforced, state };
}

function capPressureCheck(rows: CapPressure[]): AdminCheck {
  const blocking = rows.filter((r) => r.enforced && r.state !== "near");
  const list = rows
    .sort((a, b) => b.monthSpendUsd / b.monthlyCapUsd - a.monthSpendUsd / a.monthlyCapUsd)
    .slice(0, 10)
    .map((r) => `${r.tenantId} ${dollars(r.monthSpendUsd)} of ${dollars(r.monthlyCapUsd)} (${r.state.replace(/_/g, " ")}${r.enforced ? "" : ", alert only"})`);
  return {
    key: "monthly_caps",
    label: "Tenants at or near their monthly cap",
    status: blocking.length ? "bad" : rows.length ? "warn" : "ok",
    value: blocking.length ? `${blocking.length} blocked or within a day` : rows.length ? `${rows.length} near` : "None",
    detail: rows.length
      ? `${list.join("; ")}${rows.length > 10 ? `; and ${rows.length - 10} more` : ""}.`
      : "No tenant's month-to-date spend is at 80% of its monthly cap.",
  };
}

export async function buildHealth(
  env: Env,
  tenants: HydratedTenant[],
  registeredCount: number,
  failedCount: number,
  rawDays: string,
  now = Date.now(),
): Promise<AdminHealth> {
  const win = parseAdminWindow(rawDays, now);
  const dates = windowDates(win.from, win.days);
  const startStr = utcDate(win.from);
  const endStr = utcDate(win.until - DAY_MS);
  const prevStartStr = utcDate(win.previousFrom);

  const today = startOfUtcDay(now);
  const todayDate = new Date(today);
  const monthStartStr = utcDate(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth(), 1));
  const lastMonthStartStr = utcDate(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth() - 1, 1));
  const todayStr = utcDate(today);
  const last7StartStr = utcDate(today - 7 * DAY_MS);
  const monthDays = new Date(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth() + 1, 0)).getUTCDate();
  const daysElapsedBeforeToday = todayDate.getUTCDate() - 1;
  const daysLeft = Math.max(0, monthDays - daysElapsedBeforeToday);

  const dailyMap = new Map<string, AdminSpendDay>();
  for (const date of dates) {
    dailyMap.set(date, {
      date,
      models: 0,
      compaction: 0,
      voice: 0,
      images: 0,
      web: 0,
      tool_search: 0,
      compute: 0,
    });
  }

  let windowCur = 0;
  let windowPrev = 0;
  let monthToDate = 0;
  let monthBeforeToday = 0;
  let lastMonth = 0;
  let last7Whole = 0;
  let ownKeyResponses = 0;
  let platformResponses = 0;

  const byPayer: Record<AdminPayer, number> = { paying: 0, free: 0, operator: 0, unbilled: 0, staff: 0 };
  const byProvider = new Map<string, { cost: number; responses: number }>();
  const topAccounts: AdminSpendAccount[] = [];

  let totalAgents = 0;
  let totalBusyAgents = 0;
  let lowBalanceActiveTenants = 0;
  const nearCap: CapPressure[] = [];

  for (const t of tenants) {
    totalAgents += t.snapshot.totalAgents;
    totalBusyAgents += t.snapshot.busyAgents;
    const payer = payerOf(t);

    let tCostCur = 0;
    let tResponsesCur = 0;

    for (const u of t.snapshot.usageDaily) {
      if (u.day >= startStr && u.day <= endStr) {
        const rowResponses = modelResponses(u);
        windowCur += u.costUsd;
        tCostCur += u.costUsd;
        tResponsesCur += rowResponses;
        const ownKeyRuns =
          rowResponses === 0
            ? 0
            : typeof u.ownKeyRuns === "number"
              ? Math.min(rowResponses, Math.max(0, u.ownKeyRuns))
              : (u.costUsd === 0 && !isMockModel(u.model) && t.snapshot.providers.length > 0
                  ? rowResponses
                  : 0);
        const platformRuns = Math.max(0, rowResponses - ownKeyRuns);
        ownKeyResponses += ownKeyRuns;
        platformResponses += platformRuns;
        byPayer[payer] += u.costUsd;

        const dRow = dailyMap.get(u.day);
        if (dRow) {
          const kind = classifyUsageKind(u.model);
          dRow[kind] += u.costUsd;
        }

        if (u.costUsd > 0 || rowResponses > 0) {
          const prov = classifyProvider(u.model);
          const pEntry = byProvider.get(prov) ?? { cost: 0, responses: 0 };
          pEntry.cost += u.costUsd;
          pEntry.responses += rowResponses;
          byProvider.set(prov, pEntry);
        }
      } else if (u.day >= prevStartStr && u.day < startStr) {
        windowPrev += u.costUsd;
      }

      if (u.day >= monthStartStr) {
        monthToDate += u.costUsd;
        if (u.day < todayStr) monthBeforeToday += u.costUsd;
      } else if (u.day >= lastMonthStartStr && u.day < monthStartStr) {
        lastMonth += u.costUsd;
      }

      if (u.day >= last7StartStr && u.day < todayStr) {
        last7Whole += u.costUsd;
      }
    }

    if (tCostCur > 0 || tResponsesCur > 0) {
      topAccounts.push({
        ...accountNameOf(t),
        payer,
        cost: tCostCur,
        responses: tResponsesCur,
      });
    }
    if (!t.historicalOnly && tResponsesCur > 0 && t.snapshot.profile.balanceUsd <= 0 && (t.snapshot.starterCredit?.remainingUsd ?? 0) <= 0 && t.snapshot.providers.length === 0) {
      lowBalanceActiveTenants++;
    }
    if (!t.historicalOnly) {
      const pressure = capPressure(env, t, monthStartStr, last7StartStr, todayStr);
      if (pressure) nearCap.push(pressure);
    }
  }

  topAccounts.sort((a, b) => b.cost - a.cost || b.responses - a.responses);
  const monthProjection = Math.max(monthToDate, monthBeforeToday + (last7Whole / 7) * daysLeft);

  const [camelfsCheck, deep] = await Promise.all([probeCamelfsHealth(env), deepHealth(env)]);
  const liveTenantCount = tenants.filter((t) => !t.historicalOnly).length;
  const checks: AdminCheck[] = [
    camelfsCheck,
    {
      key: "tenants_registry",
      label: "Registered tenants",
      status: failedCount > 0 ? "warn" : "ok",
      value: `${liveTenantCount} / ${registeredCount}`,
      detail: failedCount > 0
        ? `${failedCount} tenant Durable Object(s) failed to answer the ops snapshot.`
        : "All registered TenantDO instances answered.",
    },
    {
      key: "v2_agents",
      label: "Active v2 agents",
      status: "info",
      value: `${totalBusyAgents} running`,
      detail: `${totalAgents.toLocaleString("en-US")} live agents across ${liveTenantCount.toLocaleString("en-US")} registered tenants.`,
    },
    {
      key: "balance_health",
      label: "Active tenants out of credit",
      status: lowBalanceActiveTenants > 0 ? "warn" : "ok",
      value: String(lowBalanceActiveTenants),
      detail: lowBalanceActiveTenants > 0
        ? `${lowBalanceActiveTenants} active tenant(s) have $0 or negative balance without BYOK provider keys.`
        : "No active tenants are blocked on zero credit balance.",
    },
    capPressureCheck(nearCap),
    opsAlertCheck(env),
    ...deepHealthChecks(deep),
  ];

  // Problems first (bad -> warn -> ok -> info)
  const order: Record<AdminCheck["status"], number> = { bad: 0, warn: 1, ok: 2, info: 3 };
  checks.sort((a, b) => order[a.status] - order[b.status]);

  return {
    schema_version: 1,
    range: win.range,
    generated_at: new Date(now).toISOString(),
    spend: {
      window: { current: windowCur, previous: windowPrev },
      month_to_date: monthToDate,
      month_projection: monthProjection,
      last_month: lastMonth,
      daily: dates.map((date) => dailyMap.get(date)!),
      by_payer: byPayer,
      by_provider: [...byProvider.entries()]
        .map(([provider, s]) => ({ provider, cost: s.cost, responses: s.responses }))
        .sort((a, b) => b.cost - a.cost),
      top_accounts: topAccounts.slice(0, 50),
      own_key_responses: ownKeyResponses,
      platform_responses: platformResponses,
    },
    checks,
    nodes: [],
  };
}

export function buildMcp(
  tenants: HydratedTenant[],
  grants: OAuthGrantRecord[],
  rawDays: string,
  now = Date.now(),
): AdminMcp {
  const win = parseAdminWindow(rawDays, now);
  const dates = windowDates(win.from, win.days);
  const countedById = new Map<string, HydratedTenant>();
  for (const t of tenants) {
    if (t.counted) countedById.set(t.reg.tenantId, t);
  }

  // Daily grid: every UTC date x every MCP client kind
  const daily = dates.flatMap((date) =>
    MCP_CLIENT_KINDS.map((kind) => ({ date, kind, signups: 0, token_active_accounts: 0 })),
  );
  const byDayKind = new Map(daily.map((row) => [`${row.date}/${row.kind}`, row]));

  // 1. Plugin-attributed signups (first OAuth grant within 1 hour of self-serve account creation)
  const signups = mcpSignupAttributionMap(tenants, grants, win.from, win.until);
  for (const entry of signups.values()) {
    const row = byDayKind.get(`${entry.date}/${entry.kind}`);
    if (row) row.signups++;
  }

  // 2. Daily & weekly token-active accounts based on grant `usedAt`
  const dayTenants = new Map<string, Set<string>>();
  const weekTenants = new Map<string, Set<string>>();
  const activeUpperBound = Math.min(win.until, now + 1);
  for (const g of grants) {
    if (!countedById.has(g.tenantId)) continue;
    if (g.usedAt === null || g.usedAt < win.from || g.usedAt >= activeUpperBound) continue;
    const dayStr = utcDate(g.usedAt);
    const weekStr = weekStartUtc(dayStr);
    const dayKey = `${dayStr}/${g.clientKind}`;
    const weekKey = `${weekStr}/${g.clientKind}`;
    if (!dayTenants.has(dayKey)) dayTenants.set(dayKey, new Set());
    if (!weekTenants.has(weekKey)) weekTenants.set(weekKey, new Set());
    dayTenants.get(dayKey)!.add(g.tenantId);
    weekTenants.get(weekKey)!.add(g.tenantId);
  }
  for (const [key, set] of dayTenants) {
    const row = byDayKind.get(key);
    if (row) row.token_active_accounts = set.size;
  }

  const weekLabels = [...new Set(dates.map((date) => weekStartUtc(date)))];
  const weekly = weekLabels.flatMap((week) =>
    MCP_CLIENT_KINDS.map((kind) => ({
      week,
      kind,
      token_active_accounts: weekTenants.get(`${week}/${kind}`)?.size ?? 0,
    })),
  );

  // 3. Funnel across self-serve accounts signed up in window that authorized each kind by now
  const grantsByTenant = new Map<string, OAuthGrantRecord[]>();
  for (const g of grants) {
    if (g.createdAt > now) continue;
    const list = grantsByTenant.get(g.tenantId) ?? [];
    list.push(g);
    grantsByTenant.set(g.tenantId, list);
  }

  const funnel = MCP_CLIENT_KINDS.map((kind) => ({
    kind,
    label: MCP_CLIENT_LABELS[kind],
    authorized: 0,
    made_agent: 0,
    ran_turn: 0,
    came_back: 0,
  }));
  const funnelByKind = new Map(funnel.map((row) => [row.kind, row]));

  for (const t of countedById.values()) {
    if (t.createdAt < win.from || t.createdAt >= win.until) continue;
    const tenantGrants = grantsByTenant.get(t.reg.tenantId);
    if (!tenantGrants || tenantGrants.length === 0) continue;

    const kinds = new Set(tenantGrants.map((g) => g.clientKind));
    const activeDays = [...tenantActiveDays(t)].sort();
    const firstRun = activeDays[0] ?? null;
    const lastRun = activeDays.at(-1) ?? null;
    const madeAgent = t.hadAgent || t.snapshot.totalAgents > 0 || firstRun !== null;
    const cameBack = firstRun !== null && lastRun !== null && lastRun > firstRun;

    for (const kind of kinds) {
      const f = funnelByKind.get(kind);
      if (!f) continue;
      f.authorized++;
      if (madeAgent) f.made_agent++;
      if (firstRun !== null) f.ran_turn++;
      if (cameBack) f.came_back++;
    }
  }

  return {
    schema_version: 1,
    range: win.range,
    generated_at: new Date(now).toISOString(),
    daily,
    weekly,
    funnel,
    limitations: [
      "Activity is the latest token issuance, refresh, or throttled access-token use in each OAuth grant, not per-request MCP call counts. Earlier days are overwritten when used_at advances. Weeks are Monday UTC, clipped to the selected window.",
      "Sign-ups use the first OAuth grant within one hour of account creation. Registration names and redirect hosts are client-declared, not verified vendor identity.",
      "The funnel includes self-serve accounts signed up in the window that authorized each kind by now. Agent creation and model-response usage are account-wide, not proof of work through that plugin. Return means a model response on a UTC day after the first response; an account can appear under multiple kinds.",
    ],
  };
}

export async function buildAccountDetail(
  env: Env,
  tenantId: string,
  rawDays: string,
  now = Date.now(),
): Promise<AdminAccountDetail | null> {
  const win = parseAdminWindow(rawDays, now);
  const dates = windowDates(win.from, win.days);
  const startStr = utcDate(win.from);
  const endStr = utcDate(win.until - DAY_MS);

  const lookbackDays = Math.max(win.days, 90);
  const snapshotOpts = {
    currentFromMs: win.from,
    currentUntilMs: win.until,
    previousFromMs: win.previousFrom,
  };
  const [registryResult, archive] = await Promise.all([
    getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).listOpsTenants()
      .then((tenants) => ({ tenants, available: true }))
      .catch(() => ({ tenants: [] as OpsRegisteredTenant[], available: false })),
    loadV1OpsHistory(env),
  ]);
  const registry = registryResult.tenants;
  let reg = registry.find((r) => r.tenantId === tenantId);
  const historical = archive?.tenants.find((t) => t.reg.tenantId === tenantId);
  // Old account links should show the live balance if that identity now has a new tenant ID.
  const canonical = !reg && historical ? findLiveV1OpsTenant(historical.reg, registry) : undefined;
  if (canonical) {
    tenantId = canonical.tenantId;
    reg = canonical;
  }
  // Looking up a retired ID in TenantDO can initialize its schema. Resolve archive-only
  // accounts first so opening their details never creates or modifies a Durable Object.
  const retired = registryResult.available && historical && !reg;
  const [live, tenantGrants, infraCredit] = retired
    ? [null, [] as OAuthGrantRecord[], null] as const
    : await Promise.all([
        getTenantStub(env, tenantId).getOpsSnapshot(lookbackDays, snapshotOpts),
        listTenantOAuthGrants(env, tenantId).catch(() => [] as OAuthGrantRecord[]),
        getTenantStub(env, tenantId).getInfraCredit(),
      ]);
  const abuse = live ? await getTenantStub(env, tenantId).getAbuseStatus() : null;
  // Older TenantDO code (a deferred update) lacks these: show the account without them.
  const [funding, audit, browserSessions] = live
    ? await Promise.all([
        Promise.resolve().then(() => getTenantStub(env, tenantId).getFundingHeadroom({})).catch(() => null),
        Promise.resolve().then(() => getTenantStub(env, tenantId).listOpsAudit(100)).catch(() => []),
        Promise.resolve().then(() => getTenantStub(env, tenantId).openBrowserSessions()).catch(() => null),
      ])
    : [null, [], null];
  let accountTenant: OpsHistoryTenant | undefined;
  if (live) {
    reg ??= historical?.reg ?? {
      tenantId, name: null, kind: "operator_made", signIn: null, email: null, login: null,
      createdAt: live.profile.createdAt, updatedAt: live.profile.createdAt,
    };
    const matchHistory = createV1OpsTenantMatcher(registry.some((r) => r.tenantId === tenantId) ? registry : [...registry, reg]);
    const matchingHistory = archive?.tenants.filter((t) => matchHistory(t.reg)?.tenantId === tenantId) ?? [];
    accountTenant = mergeV1OpsHistory([{ reg, snapshot: live }], archive ? { ...archive, tenants: matchingHistory } : null,
      lookbackDays, snapshotOpts, now)[0];
  } else if (historical && archive && !canonical) {
    accountTenant = mergeV1OpsHistory([], { ...archive, tenants: [historical] }, lookbackDays, snapshotOpts, now)[0];
  }
  if (!accountTenant) return null;
  const hydrated = hydrateTenant(env, accountTenant);
  const { snapshot, staff, kind, name, createdAt } = hydrated;
  reg = hydrated.reg;

  const dailyResponses = new Map<string, number>();
  for (const d of dates) dailyResponses.set(d, 0);

  let responses = 0;
  let cost = 0;
  const activeDaySet = new Set<string>();
  const modelMap = new Map<string, { responses: number; cost: number }>();

  for (const u of snapshot.usageDaily) {
    if (u.day < startStr || u.day > endStr) continue;
    const rowResponses = modelResponses(u);
    responses += rowResponses;
    cost += u.costUsd;
    if (rowResponses > 0) {
      activeDaySet.add(u.day);
      dailyResponses.set(u.day, (dailyResponses.get(u.day) ?? 0) + rowResponses);
    }
    const prev = modelMap.get(u.model) ?? { responses: 0, cost: 0 };
    prev.responses += rowResponses;
    prev.cost += u.costUsd;
    modelMap.set(u.model, prev);
  }

  // Hydrate up to ADMIN_ACCOUNT_AGENTS live agents from AgentDO in parallel (most used in window first)
  let totalSchedules = 0;
  const topUsageById = new Map((snapshot.topAgentUsage ?? []).map((u) => [u.agentId, u]));
  const liveAgentById = new Map(snapshot.agents.map((a) => [a.id, a]));
  const orderedTargetAgents: Array<{
    id: string;
    key: string;
    model: string;
    definition: string | null;
    updatedAt: number;
  }> = [];
  const seenAgentIds = new Set<string>();
  for (const top of snapshot.topAgentUsage ?? []) {
    if (top.deleted || seenAgentIds.has(top.agentId)) continue;
    const live = liveAgentById.get(top.agentId);
    seenAgentIds.add(top.agentId);
    orderedTargetAgents.push({
      id: top.agentId,
      key: live?.key ?? top.agentKey,
      model: live?.model ?? top.model,
      definition: live?.definition ?? null,
      updatedAt: live?.updatedAt ?? top.lastAt,
    });
    if (orderedTargetAgents.length >= ADMIN_ACCOUNT_AGENTS) break;
  }
  for (const agent of snapshot.agents) {
    if (orderedTargetAgents.length >= ADMIN_ACCOUNT_AGENTS) break;
    if (seenAgentIds.has(agent.id)) continue;
    seenAgentIds.add(agent.id);
    orderedTargetAgents.push(agent);
  }

  const agents = await mapWithConcurrency(orderedTargetAgents, 10, async (entry): Promise<AdminAccountAgent> => {
    const ledgerUsage = topUsageById.get(entry.id);
    try {
      const stub = getAgentStub(env, entry.id);
      const [state, schedRes, runStats] = await Promise.all([
        stub.getState(),
        stub.listSchedules().catch(() => ({ schedules: [] })),
        stub.getOpsRunStats(win.from, win.until).catch(() => null),
      ]);
      const schedCount = schedRes.schedules.length;
      totalSchedules += schedCount;
      const rawPrompt = state.instructions ?? "";
      const masked = maskSecrets(rawPrompt);
      const responsesCount = runStats
        ? Math.max(runStats.responses, ledgerUsage?.responses ?? 0)
        : (ledgerUsage?.responses ?? (state.lastRun ? 1 : 0));
      const endUsersCount = runStats
        ? Math.max(runStats.endUsers, ledgerUsage?.endUsers ?? 0)
        : (ledgerUsage?.endUsers ?? 0);
      const lastAtMs =
        runStats?.lastAt ??
        ledgerUsage?.lastAt ??
        (state.lastRun ? state.lastRun.startedAt : entry.updatedAt);
      return {
        agent: entry.id,
        name: entry.key || entry.id,
        type: "general",
        model: state.model || entry.model,
        definition: state.definition ?? entry.definition,
        builtins: state.builtins ?? [],
        mcp_servers: (state.mcpServers ?? []).map((s) => hostOf(s.url)),
        openapi: 0,
        app_tools: (state.tools ?? []).length,
        code_mode: (state.builtins ?? []).includes("codemode"),
        schedules: schedCount,
        channel: null,
        responses: responsesCount,
        end_users: endUsersCount,
        last_at: lastAtMs ? new Date(lastAtMs).toISOString() : null,
        system_prompt: masked.slice(0, ADMIN_PROMPT_CHARS),
        system_prompt_length: masked.length,
      };
    } catch {
      return {
        agent: entry.id,
        name: entry.key || entry.id,
        type: "general",
        model: entry.model,
        definition: entry.definition,
        builtins: [],
        mcp_servers: [],
        openapi: 0,
        app_tools: 0,
        code_mode: false,
        schedules: 0,
        channel: null,
        responses: ledgerUsage?.responses ?? 0,
        end_users: ledgerUsage?.endUsers ?? 0,
        last_at: new Date(ledgerUsage?.lastAt ?? entry.updatedAt).toISOString(),
        system_prompt: "",
        system_prompt_length: 0,
      };
    }
  });
  agents.sort((a, b) => b.responses - a.responses || (b.last_at ? Date.parse(b.last_at) : 0) - (a.last_at ? Date.parse(a.last_at) : 0));

  const ledgerTotals = effectiveLedgerTotals(snapshot);
  const netPurchased = Math.max(0, ledgerTotals.purchasedUsd - ledgerTotals.refundedUsd);

  return {
    schema_version: 1,
    range: win.range,
    generated_at: new Date(now).toISOString(),
    account: {
      tenant: tenantId,
      name,
      kind,
      sign_in: reg?.signIn ?? null,
      signed_up_at: createdAt > 0 ? new Date(createdAt).toISOString() : null,
      staff,
      deleted: false,
      billing: snapshot.profile.billingMode === "internal" || isOperatorReserveTenant(env, tenantId) ? "internal" : "prepaid",
      billing_mode: snapshot.profile.billingMode === "internal" ? "internal" : "prepaid",
      ...(isOperatorReserveTenant(env, tenantId) ? { configured_first_party: true } : {}),
      hard_monthly_cap: snapshot.profile.hardMonthlyCap === true,
      balance: toMicros(snapshot.profile.balanceUsd + (snapshot.starterCredit?.remainingUsd ?? 0)),
      purchased: toMicros(netPurchased),
      granted: toMicros(Math.max(0, ledgerTotals.grantedUsd) + (snapshot.starterCredit?.grantedUsd ?? 0)),
      ...(infraCredit ? { infra_credit: toMicros(infraCredit.remainingUsd) } : {}),
      tier: snapshot.profile.tier,
      monthly_cap_usd: snapshot.profile.monthlyCapUsd,
      concurrency_limit: snapshot.profile.concurrencyLimit,
      rate_limit_rpm: snapshot.profile.rateLimitRpm,
      browser_session_limit: snapshot.profile.browserSessionLimit,
      ...(browserSessions ? { browser_sessions_open: browserSessions.open } : {}),
      busy_agents: snapshot.busyAgents,
      ...(abuse ? { abuse } : {}),
      ...(funding ? { funding } : {}),
    },
    audit: audit.map((a) => ({ at: new Date(a.at).toISOString(), actor: a.actor, action: a.action, field: a.field, old_value: a.oldValue, new_value: a.newValue, reason: a.reason })),
    usage: {
      responses,
      cost,
      platform_cost: cost,
      active_days: activeDaySet.size,
      models: [...modelMap.entries()]
        .map(([model, s]) => ({ model, responses: s.responses, cost: s.cost }))
        .sort((a, b) => b.responses - a.responses),
    },
    daily: dates.map((date) => ({ date, responses: dailyResponses.get(date) ?? 0 })),
    agents,
    live_agents: snapshot.totalAgents,
    channels: snapshot.channels.map((c) => ({ type: c.kind, name: c.name })),
    counts: {
      api_keys: snapshot.counts.apiKeys,
      definitions: snapshot.counts.definitions,
      repos: snapshot.counts.repos,
      /** Deprecated alias of `repos`, kept for one release. */
      volumes: snapshot.counts.repos,
      schedules: totalSchedules,
    },
    provider_keys: snapshot.providers,
    mcp_clients: [...new Set(tenantGrants.filter((g) => g.revokedAt === null).map((g) => g.clientName))].sort(),
  };
}

function buildSignals(
  tenants: HydratedTenant[],
  startDate: string,
  endDate: string,
  timeZone: string,
  now = Date.now(),
): AdminSignals {
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = Date.parse(`${endDate}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    throw new ApiError(400, "invalid_date", "invalid_date");
  }
  const dayCount = Math.floor((endMs - startMs) / DAY_MS) + 1;
  if (dayCount > 366) {
    throw new ApiError(422, "range_too_long", "range_too_long");
  }
  const dates = windowDates(startMs, dayCount);
  const dailyMap = new Map(dates.map((date) => [date, { date, signups: 0, activations: 0 as number | null, payments: 0, amount_minor: 0 }]));
  const payingTenants = new Set<string>();

  for (const t of tenants) {
    if (!t.counted) continue;
    const signupDay = dateInTimeZone(t.createdAt, timeZone);
    const sRow = dailyMap.get(signupDay);
    if (sRow) sRow.signups++;

    const active = [...tenantActiveDays(t)].sort();
    if (active[0]) {
      const aRow = dailyMap.get(active[0]);
      if (aRow && aRow.activations !== null) aRow.activations++;
    }

    for (const l of t.snapshot.ledger) {
      if (isStripePurchase(l)) {
        const lDay = dateInTimeZone(l.createdAt, timeZone);
        const lRow = dailyMap.get(lDay);
        if (lRow) {
          lRow.payments++;
          lRow.amount_minor += Math.round(l.amountUsd * 100);
          payingTenants.add(t.reg.tenantId);
        }
      }
    }
  }

  const daily = dates.map((d) => dailyMap.get(d)!);
  return {
    schema_version: 1,
    range: { start_date: startDate, end_date: endDate, time_zone: timeZone },
    generated_at: new Date(now).toISOString(),
    summary: {
      signups: daily.reduce((s, r) => s + r.signups, 0),
      activations: daily.reduce((s, r) => s + (r.activations ?? 0), 0),
      payments: daily.reduce((s, r) => s + r.payments, 0),
      paying_accounts: payingTenants.size,
      amount_minor: daily.reduce((s, r) => s + r.amount_minor, 0),
      currency: "USD",
    },
    daily,
    activation_coverage: { status: "full", since: null },
  };
}

export function buildActivityTrend(
  tenants: HydratedTenant[],
  rawDays: number,
  endDateParam: string | undefined,
  now = Date.now(),
): AdminTrend {
  const days = Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= ADMIN_TREND_MAX_DAYS ? rawDays : ADMIN_TREND_DAYS;
  const todayStr = utcDate(now);
  const endStr = endDateParam && /^\d{4}-\d{2}-\d{2}$/.test(endDateParam) ? endDateParam : todayStr;
  const endMs = Date.parse(`${endStr}T00:00:00Z`);
  if (!Number.isFinite(endMs)) throw new ApiError(400, "invalid_date", "invalid_date");
  const startMs = endMs - (days - 1) * DAY_MS;
  const dates = windowDates(startMs, days);
  const dailyMap = new Map(dates.map((date) => [date, { date, signups: 0, returning_active: 0 }]));

  for (const t of tenants) {
    if (!t.counted) continue;
    const signupDay = utcDate(t.createdAt);
    const sRow = dailyMap.get(signupDay);
    if (sRow) sRow.signups++;
    for (const activeDay of tenantActiveDays(t)) {
      if (activeDay > signupDay) {
        const aRow = dailyMap.get(activeDay);
        if (aRow) aRow.returning_active++;
      }
    }
  }

  return {
    schema_version: 1,
    range: { start_date: dates[0]!, end_date: dates.at(-1)!, time_zone: "UTC" },
    generated_at: new Date(now).toISOString(),
    daily: dates.map((d) => dailyMap.get(d)!),
    incomplete_date: dates.includes(todayStr) ? todayStr : null,
  };
}

function operatorTenantId(raw: unknown): string {
  if (typeof raw !== "string" || !/^[A-Za-z0-9_.:@-]{1,200}$/.test(raw)) {
    throw new ApiError(400, "invalid_request", "`tenantId` must be an account id");
  }
  return raw;
}

function parseDaysOrThrow(raw: string | undefined): string {
  const value = raw ?? "30";
  try {
    parseAdminWindow(value);
  } catch (err) {
    if (err instanceof AdminWindowError) {
      throw new ApiError(400, "invalid_window", err.message);
    }
    throw err;
  }
  return value;
}

export async function recordOpsTenantRegistration(
  env: Env,
  input: {
    tenantId: string;
    name?: string | null;
    kind?: "self_serve" | "operator_made" | "operator";
    signIn?: "github" | "google" | "email" | null;
    email?: string | null;
    login?: string | null;
    signupSource?: SignupSource | null;
    createdAt?: number;
  },
): Promise<void> {
  try {
    await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).registerOpsTenant(input);
  } catch {
    // Non-critical ops index update; never fail the primary tenant/auth write path.
  }
}

const OpsExecutionContext = Context.Reference<ExecutionContext | undefined>("camelrun/OpsExecutionContext", {
  defaultValue: () => undefined,
});

const opsEndpoint = { success: Schema.Unknown, error: DomainError };
const autoTopUpUnlockPath = "/v2/admin/ops/account/auto-top-up/unlock";

export const OpsGroup = HttpApiGroup.make("ops").add(
  // Audited, redacted transcript reads and run outcomes (`ops-transcripts.ts`).
  HttpApiEndpoint.get("accountAgents", "/v2/admin/ops/account/agents", opsEndpoint),
  HttpApiEndpoint.get("accountTranscript", "/v2/admin/ops/account/transcript", opsEndpoint),
  HttpApiEndpoint.get("customerHealth", "/v2/admin/ops/customer-health", { ...opsEndpoint, success: AdminCustomerHealthReportSchema }),
  HttpApiEndpoint.get("oauthIdentity", "/v2/admin/ops/oauth-identity", opsEndpoint),
  HttpApiEndpoint.get("me", "/v2/admin/ops/me", opsEndpoint),
  HttpApiEndpoint.get("invites", "/v2/admin/ops/invites", opsEndpoint),
  HttpApiEndpoint.post("mintInvite", "/v2/admin/ops/invites", opsEndpoint),
  HttpApiEndpoint.post("revokeInvite", "/v2/admin/ops/invites/revoke", opsEndpoint),
  HttpApiEndpoint.post("suspendAccount", "/v2/admin/ops/account/suspend", opsEndpoint),
  HttpApiEndpoint.post("unsuspendAccount", "/v2/admin/ops/account/unsuspend", opsEndpoint),
  HttpApiEndpoint.get("abuseWorkflow", "/v2/admin/ops/account/abuse-workflow", opsEndpoint),
  HttpApiEndpoint.post("raiseAbuseQuota", "/v2/admin/ops/account/abuse-quota", opsEndpoint),
  HttpApiEndpoint.get("pendingCosts", "/v2/admin/ops/account/pending-costs", opsEndpoint),
  HttpApiEndpoint.post("resolvePendingCost", "/v2/admin/ops/account/pending-cost", opsEndpoint),
  HttpApiEndpoint.post("resetAbuseUsage", "/v2/admin/ops/account/reset-usage", opsEndpoint),
  HttpApiEndpoint.post("forceRetireVm", "/v2/admin/ops/account/force-retire", opsEndpoint),
  HttpApiEndpoint.get("legacyGithubInventory", "/v2/admin/ops/legacy-github-inventory", opsEndpoint),
  HttpApiEndpoint.post("storageInventory", "/v2/admin/ops/account/storage-inventory", opsEndpoint),
  HttpApiEndpoint.post("startRollup", "/v2/admin/ops/rollup", opsEndpoint),
  HttpApiEndpoint.get("rollupStatus", "/v2/admin/ops/rollup", opsEndpoint),
  HttpApiEndpoint.get("tenants", "/v2/admin/ops/tenants", opsEndpoint),
  HttpApiEndpoint.post("registerTenant", "/v2/admin/ops/register-tenant", opsEndpoint),
  HttpApiEndpoint.get("growth", "/v2/admin/ops/growth", { ...opsEndpoint, success: AdminGrowthSchema }),
  HttpApiEndpoint.get("acquisition", "/v2/admin/ops/acquisition", { ...opsEndpoint, success: AdminAcquisitionSchema }),
  HttpApiEndpoint.get("usage", "/v2/admin/ops/usage", { ...opsEndpoint, success: AdminUsageSchema }),
  HttpApiEndpoint.get("revenue", "/v2/admin/ops/revenue", { ...opsEndpoint, success: AdminRevenueSchema }),
  HttpApiEndpoint.get("health", "/v2/admin/ops/health", { ...opsEndpoint, success: AdminHealthSchema }),
  HttpApiEndpoint.get("mcp", "/v2/admin/ops/mcp", { ...opsEndpoint, success: AdminMcpSchema }),
  HttpApiEndpoint.get("account", "/v2/admin/ops/account", { ...opsEndpoint, success: AdminAccountDetailSchema }),
  HttpApiEndpoint.post("addAccountCredits", "/v2/admin/ops/account/credits", opsEndpoint),
  HttpApiEndpoint.patch("updateAccount", "/v2/admin/ops/account", opsEndpoint),
  HttpApiEndpoint.post("backfillInternalBilling", "/v2/admin/ops/internal-billing/backfill", opsEndpoint),
  HttpApiEndpoint.get("productSignals", "/v2/admin/ops/product-signals", { ...opsEndpoint, success: AdminSignalsSchema }),
  HttpApiEndpoint.get("activityTrend", "/v2/admin/ops/activity-trend", { ...opsEndpoint, success: AdminTrendSchema }),
  HttpApiEndpoint.post("report", "/v2/admin/ops/report", opsEndpoint),
).middleware(AdminAuthMiddleware).add(
  // The unlock handler checks the feature flag before authenticating the caller.
  HttpApiEndpoint.post("unlockAutoTopUp", autoTopUpUnlockPath, opsEndpoint),
);

const OpsApi = HttpApi.make("ops").add(OpsGroup).middleware(ApiErrorEnvelope);

function opsWebRoute(
  handle: (env: Env, request: HttpServerRequest.HttpServerRequest) => Effect.Effect<HttpServerResponse.HttpServerResponse, DomainError>,
) {
  return ({ request }: { request: HttpServerRequest.HttpServerRequest }) =>
    Effect.flatMap(WorkerEnv, (env) => handle(env, request));
}

function opsRoute(
  body: (
    env: Env, request: HttpServerRequest.HttpServerRequest,
  ) => Effect.fn.Return<HttpServerResponse.HttpServerResponse, DomainError>,
) {
  return opsWebRoute(Effect.fnUntraced(body));
}

const opsHandlers = HttpApiBuilder.group(OpsApi, "ops", (handlers) => handlers
  .handleRaw("accountAgents", opsWebRoute(opsAccountAgents))
  .handleRaw("accountTranscript", opsWebRoute(opsAccountTranscript))
  .handleRaw("customerHealth", opsWebRoute(opsCustomerHealth))

  // V2-L3: ingress owns the operator allowlist; this admin-only bridge uses the
  // same token resolver as hosted MCP and returns only its verified identity.
  .handleRaw("oauthIdentity", opsRoute(function* (env, request) {
    const executionCtx = yield* OpsExecutionContext;
    const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers["authorization"] ?? "")?.[1];
    const identity = bearer ? (yield* legacy(() => resolveOAuthAccessToken(
      env, bearer, executionCtx, `${oauthResourceOriginFor(webRequest(request), env)}/ops/mcp`,
    ))) : null;
    if (!identity || !(yield* legacy(() => getTenantStub(env, identity.tenantId).getProfile()))) {
      return json({ error: "invalid_token" }, 401, { "Cache-Control": "no-store" });
    }
    return json({
      tenantId: identity.tenantId,
      email: identity.email,
      login: identity.login,
      provider: identity.provider,
    }, 200, { "Cache-Control": "no-store" });
  }))

  .handleRaw("me", opsRoute(function* (_env, request) {
    const viewer = request.headers["x-ops-viewer"]?.trim() || "admin";
    return json({ viewer }, 200, { "Cache-Control": "no-store" });
  }))

  .handleRaw("invites", opsRoute(function* (env) {
    return json({ invites: yield* legacy(() => listSignupInvites(env)) }, 200, { "Cache-Control": "no-store" });
  }))

  .handleRaw("mintInvite", opsRoute(function* (env, request) {
    const body = (yield* legacy(() => readJson(request).catch(() => ({})))) as { expiresInHours?: unknown; uses?: unknown; note?: unknown };
    const { expiresInHours, uses, note } = body;
    if (expiresInHours !== undefined && (typeof expiresInHours !== "number" || !Number.isFinite(expiresInHours) || expiresInHours <= 0)) {
      return yield* new BadRequestError({ code: "invalid_request", message: "`expiresInHours` must be a positive number" });
    }
    if (uses !== undefined && (typeof uses !== "number" || !Number.isSafeInteger(uses) || uses < 1)) {
      return yield* new BadRequestError({ code: "invalid_request", message: "`uses` must be a positive integer" });
    }
    if (note !== undefined && typeof note !== "string") {
      return yield* new BadRequestError({ code: "invalid_request", message: "`note` must be a string" });
    }
    const invite = yield* legacy(() => mintSignupInvite(env, {
      expiresInHours, uses, note,
    }, request.headers["x-ops-viewer"]?.trim() || "operator"));
    return json({ invite }, 201, { "Cache-Control": "no-store" });
  }))

  .handleRaw("revokeInvite", opsRoute(function* (env, request) {
    const body = (yield* legacy(() => readJson(request).catch(() => ({})))) as { id?: unknown };
    const { id } = body;
    if (typeof id !== "string" || !id.trim()) {
      return yield* new BadRequestError({ code: "invalid_request", message: "`id` must identify an invite" });
    }
    const result = yield* legacy(() => revokeSignupInvite(env, id.trim(), request.headers["x-ops-viewer"]?.trim() || "operator"));
    return json({ ok: true, result }, 200, { "Cache-Control": "no-store" });
  }))

  .handleRaw("unlockAutoTopUp", opsRoute(function* (env, request) {
    const notFound = () => new NotFoundError({
      code: "not_found", message: `Route not found: POST ${autoTopUpUnlockPath}`,
    });
    if (env.STRIPE_AUTO_TOP_UP !== "on") return yield* notFound();
    if (!verifyAdminHeader(env, webRequest(request))) {
      return yield* new UnauthorizedError({ code: "unauthorized", message: "Invalid or missing X-Admin-Key" });
    }
    const body = yield* legacy(() => readJson<Record<string, unknown>>(request).catch(() => ({} as Record<string, unknown>)));
    const tenant = getTenantStub(env, operatorTenantId(body?.tenantId));
    const { reason, revision, attemptId } = body;
    if (typeof reason !== "string" || !reason.trim()) {
      return yield* new BadRequestError({ code: "invalid_request", message: "Give a reason for unlocking auto top-up." });
    }
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
      return yield* new BadRequestError({
        code: "invalid_request",
        message: "Give the auto top-up revision you read, so a replayed unlock can't clear a newer lock.",
      });
    }
    const state = yield* legacy(() => tenant.unlockAutoTopUp(
      request.headers["x-ops-viewer"]?.trim() || "operator", reason.trim(),
      typeof attemptId === "string" ? attemptId : undefined, revision,
    ).catch((error) => autoTopUpRpcError(error, "unlockAutoTopUp")));
    return state === null ? yield* notFound() : json(state);
  }))

  .handleRaw("suspendAccount", opsRoute(function* (env, request) {
    const body = (yield* legacy(() => readJson(request).catch(() => ({})))) as { tenantId?: unknown; tenant?: unknown; reason?: unknown };
    const tenantId = operatorTenantId(body.tenantId ?? body.tenant);
    const { reason } = body;
    if (typeof reason !== "string" || !reason.trim()) {
      return yield* new BadRequestError({ code: "invalid_request", message: "Give a reason for suspending the account" });
    }
    const tenant = getTenantStub(env, tenantId);
    if (!(yield* legacy(() => tenant.getProfile()))) return yield* new NotFoundError({ code: "account_not_found", message: "Account not found" });
    const { vmsStopping = [], vmLookupFailures = 0, workflow = null, ...abuse } = yield* legacy(() =>
      tenant.suspendAbuse(reason.trim(), request.headers["x-ops-viewer"]?.trim() || "operator"));
    // The VMs stop in a Workflow: `workflow` names it (instanceId, status), and account/abuse-workflow reports its progress.
    return json({ ok: true, tenantId, abuse, vmsStopping, vmLookupFailures, workflow }, 200, { "Cache-Control": "no-store" });
  }))

  .handleRaw("unsuspendAccount", opsRoute(function* (env, request) {
    const body = (yield* legacy(() => readJson(request).catch(() => ({})))) as { tenantId?: unknown; reason?: unknown };
    const tenantId = operatorTenantId(body.tenantId);
    const { reason } = body;
    if (typeof reason !== "string" || !reason.trim()) {
      return yield* new BadRequestError({ code: "invalid_request", message: "Give a reason for restoring access" });
    }
    const tenant = getTenantStub(env, tenantId);
    if (!(yield* legacy(() => tenant.getProfile()))) return yield* new NotFoundError({ code: "account_not_found", message: "Account not found" });
    const { vmRecovery = [], workflow = null, ...abuse } = yield* legacy(() =>
      tenant.unsuspendAbuse(reason.trim(), request.headers["x-ops-viewer"]?.trim() || "operator"));
    return json({ ok: true, tenantId, abuse, vmRecovery, workflow }, 200, { "Cache-Control": "no-store" });
  }))

  /** One abuse Workflow (a suspension's VM stop or an operator recovery): its record, per-VM outcomes and engine state. */
  .handleRaw("abuseWorkflow", opsRoute(function* (env, request) {
    const tenantId = operatorTenantId(query(request, "tenantId"));
    const instanceId = query(request, "instanceId")?.trim();
    if (!instanceId) return yield* new BadRequestError({ code: "invalid_request", message: "Give the workflow's instanceId" });
    const tenant = getTenantStub(env, tenantId);
    const record = yield* legacy(() => tenant.getAbuseWorkflow(instanceId));
    if (!record) return yield* new NotFoundError({ code: "abuse_workflow_not_found", message: "No abuse workflow with this instance ID for the account" });
    let instance: DurableTaskStatus | null = null;
    if (isDurableTaskEngine(record.engine)) {
      instance = yield* legacy(() => durableTask(env, record.kind === "unsuspend" ? "abuse_unsuspend" : "abuse_stop").status(instanceId));
    }
    const status = record.finishedAt !== null ? (record.outcomes?.every((vm) => vm.ok) ? "completed" : "completed_with_failures")
      : !isDurableTaskEngine(record.engine) ? "not_configured"
      : instance?.state === "errored" || instance?.state === "terminated" ? "failed" : "running";
    return json({ ok: true, tenantId, status, record, instance }, 200, { "Cache-Control": "no-store" });
  }))

  .handleRaw("raiseAbuseQuota", opsRoute(function* (env, request) {
    const body = (yield* legacy(() => readJson(request).catch(() => ({})))) as Record<string, unknown>;
    const tenantId = operatorTenantId(body.tenantId);
    const values: { vmMinutesPerDay?: number; r2Bytes?: number; runsPerDay?: number } = {};
    for (const key of ["vmMinutesPerDay", "r2Bytes", "runsPerDay"] as const) {
      const value = body[key];
      if (value === undefined) continue;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        return yield* new BadRequestError({ code: "invalid_request", message: `\`${key}\` must be a positive integer` });
      }
      values[key] = value;
    }
    if (Object.keys(values).length === 0) return yield* new BadRequestError({ code: "invalid_request", message: "Provide at least one quota to raise" });
    const tenant = getTenantStub(env, tenantId);
    if (!(yield* legacy(() => tenant.getProfile()))) return yield* new NotFoundError({ code: "account_not_found", message: "Account not found" });
    const abuse = yield* legacy(() => tenant.raiseAbuseQuota(values, request.headers["x-ops-viewer"]?.trim() || "operator"));
    return json({ ok: true, tenantId, abuse }, 200, { "Cache-Control": "no-store" });
  }))

  // Charges whose amount is read from the provider afterwards (OpenRouter's generation record). An unresolved one
  // pauses its model for the tenant (model_cost_unresolved) until it settles here or by itself.
  .handleRaw("pendingCosts", opsRoute(function* (env, request) {
    const tenantId = operatorTenantId(query(request, "tenantId"));
    const tenant = getTenantStub(env, tenantId);
    if (!(yield* legacy(() => tenant.getProfile()))) return yield* new NotFoundError({ code: "account_not_found", message: "Account not found" });
    return json({ tenantId, pendingCosts: yield* legacy(() => tenant.listPendingCosts()) }, 200, { "Cache-Control": "no-store" });
  }))

  .handleRaw("resolvePendingCost", opsRoute(function* (env, request) {
    const body = (yield* legacy(() => readJson(request).catch(() => ({})))) as { tenantId?: unknown; refId?: unknown; action?: unknown; costUsd?: unknown; reason?: unknown };
    const tenantId = operatorTenantId(body.tenantId);
    const { refId, action, reason, costUsd } = body;
    if (typeof refId !== "string" || !refId.trim()) return yield* new BadRequestError({ code: "invalid_request", message: "`refId` must name a pending charge" });
    if (action !== "settle" && action !== "clear") return yield* new BadRequestError({ code: "invalid_request", message: "`action` must be settle or clear" });
    if (typeof reason !== "string" || !reason.trim()) return yield* new BadRequestError({ code: "invalid_request", message: "Give a reason" });
    if (action === "settle" && (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0)) {
      return yield* new BadRequestError({ code: "invalid_request", message: "`costUsd` must be a non-negative number to settle" });
    }
    const tenant = getTenantStub(env, tenantId);
    if (!(yield* legacy(() => tenant.getProfile()))) return yield* new NotFoundError({ code: "account_not_found", message: "Account not found" });
    const result = yield* legacy(() => tenant.operatorResolvePendingCost({
      refId: refId.trim(),
      action,
      ...(typeof costUsd === "number" ? { costUsd } : {}),
      reason: reason.trim(),
      operator: request.headers["x-ops-viewer"]?.trim() || "operator",
    }));
    return json({ ok: true, tenantId, result }, 200, { "Cache-Control": "no-store" });
  }))

  .handleRaw("resetAbuseUsage", opsRoute(function* (env, request) {
    const body = (yield* legacy(() => readJson(request).catch(() => ({})))) as { tenantId?: unknown; reason?: unknown };
    const tenantId = operatorTenantId(body.tenantId);
    const { reason } = body;
    if (typeof reason !== "string" || !reason.trim()) return yield* new BadRequestError({ code: "invalid_request", message: "Give a reason for resetting usage" });
    const tenant = getTenantStub(env, tenantId);
    if (!(yield* legacy(() => tenant.getProfile()))) return yield* new NotFoundError({ code: "account_not_found", message: "Account not found" });
    const abuse = yield* legacy(() => tenant.resetAbuseUsage(reason.trim(), request.headers["x-ops-viewer"]?.trim() || "operator"));
    return json({ ok: true, tenantId, abuse }, 200, { "Cache-Control": "no-store" });
  }))

  .handleRaw("forceRetireVm", opsRoute(function* (env, request) {
    const body = (yield* legacy(() => readJson(request).catch(() => ({})))) as { tenantId?: unknown; vmId?: unknown; reason?: unknown; confirm?: unknown };
    const tenantId = operatorTenantId(body.tenantId);
    const { vmId, reason } = body;
    if (typeof vmId !== "string" || !vmId.trim() || typeof reason !== "string" || !reason.trim() || body.confirm !== true) {
      return yield* new BadRequestError({ code: "invalid_request", message: "Provide vmId, a reason and confirm:true; force retirement may discard uncheckpointed VM data" });
    }
    const tenant = getTenantStub(env, tenantId);
    if (!(yield* legacy(() => tenant.getProfile()))) return yield* new NotFoundError({ code: "account_not_found", message: "Account not found" });
    const result = yield* legacy(() => tenant.forceRetireAbuseVm(vmId.trim(), reason.trim(), request.headers["x-ops-viewer"]?.trim() || "operator"));
    return json({ ok: true, tenantId, result }, 200, { "Cache-Control": "no-store" });
  }))

  .handleRaw("legacyGithubInventory", opsRoute(function* (env) {
    const result = yield* legacy(() => getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).consoleIdentityInventory());
    return json(result, 200, { "Cache-Control": "no-store" });
  }))

  .handleRaw("storageInventory", opsRoute(function* (env, request) {
    const body = (yield* legacy(() => readJson(request).catch(() => ({})))) as { tenantId?: unknown };
    const tenantId = operatorTenantId(body.tenantId);
    const tenant = getTenantStub(env, tenantId);
    if (!(yield* legacy(() => tenant.getProfile()))) return yield* new NotFoundError({ code: "account_not_found", message: "Account not found" });
    const result = yield* legacy(() => tenant.inventoryAbuseStorage());
    console.info(JSON.stringify({
      event: "tenant_abuse_storage_inventory", tenantId,
      operator: request.headers["x-ops-viewer"]?.trim() || "operator",
      done: result.done, phase: result.phase, objects: result.objects, bytes: result.bytes,
    }));
    return json(result, 200, { "Cache-Control": "no-store" });
  }))

  // The ops rollup (ops-rollup.ts): start a slot now, run one again, or read a slot's state.
  .handleRaw("startRollup", opsRoute(function* (env, request) {
    const body = (yield* legacy(() => readJson(request).catch(() => ({})))) as { slot?: unknown; rerun?: unknown };
    if (body.slot !== undefined && typeof body.slot !== "string") {
      return json({ error: "invalid_request", message: "`slot` must be a string" }, 400, { "Cache-Control": "no-store" });
    }
    if (body.rerun === true) {
      if (typeof body.slot !== "string") {
        return json({ error: "invalid_request", message: "`rerun` needs the `slot` to run again" }, 400, { "Cache-Control": "no-store" });
      }
      const row = yield* readRollupSlotEffect(env, body.slot);
      if (!row) return json({ error: "slot_not_found" }, 404, { "Cache-Control": "no-store" });
      // The same slot and clock under a new instance id: every write is an upsert, so the rows end the same.
      const started = yield* startOpsRollupEffect(env, { slot: row.slot, asOf: row.as_of, instanceSuffix: `rerun-${Date.now()}` });
      return json({ ok: true, ...started }, 202, { "Cache-Control": "no-store" });
    }
    const started = yield* startOpsRollupEffect(env, { slot: body.slot as string | undefined });
    return json({ ok: true, ...started }, 202, { "Cache-Control": "no-store" });
  }))

  .handleRaw("rollupStatus", opsRoute(function* (env, request) {
    const slotName = query(request, "slot");
    const instance = query(request, "instance");
    const slot = slotName ? (yield* readRollupSlotEffect(env, slotName)) : (yield* readLatestRollupSlotEffect(env));
    const id = instance ?? (slot ? (yield* legacy(() => durableTaskId("ops-rollup", slot.slot))) : null);
    const workflow = id ? (yield* legacy(() => durableTask<OpsRollupParams>(env, "ops_rollup").status(id))) : null;
    return json({ slot, workflow }, 200, { "Cache-Control": "no-store" });
  }))

  .handleRaw("tenants", opsRoute(function* (env, request) {
    let snapshot: AdminSnapshotInfo | undefined;
    let registered: OpsRegisteredTenant[];
    const source = query(request, "source");
    if (source !== undefined && source !== "live" && source !== "d1") return yield* new BadRequestError({ code: "invalid_request", message: "`source` must be live or d1" });
    if ((source ?? opsReportSource(env)) === "d1") {
      ({ tenants: registered, snapshot } = yield* loadRollupRegistryEffect(env));
    } else {
      registered = yield* legacy(() => getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).listOpsTenants());
    }
    const seen = new Set(registered.map((t) => t.tenantId));
    const extraIds = [
      ...(env.BUILDER_CUTOVER_CREDIT_TENANT_ID ? [env.BUILDER_CUTOVER_CREDIT_TENANT_ID.trim()] : []),
      ...(env.APP_RUNTIME_CREDIT_TENANT_IDS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ];
    const tenants = [...registered];
    for (const id of extraIds) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const profile = yield* legacy(() => getTenantStub(env, id).getProfile().catch(() => null));
      tenants.push({
        tenantId: id,
        name: profile?.name ?? null,
        kind: "operator",
        signIn: null,
        email: null,
        login: null,
        createdAt: profile?.createdAt ?? 0,
        updatedAt: profile?.createdAt ?? 0,
      });
    }
    snapshot ??= {
      source: "live", as_of: new Date().toISOString(), slot: null, age_seconds: 0,
      tenants: tenants.length, stale_tenants: 0, failed_tenants: 0,
    };
    return json({ tenants, snapshot }, 200, reportHeaders(snapshot));
  }))

  .handleRaw("registerTenant", opsRoute(function* (env, request) {
    const body = (yield* legacy(() => readJson(request).catch(() => ({})))) as {
      tenantId?: unknown;
      name?: unknown;
      kind?: unknown;
      signIn?: unknown;
      email?: unknown;
      login?: unknown;
      tenants?: Array<{
        tenantId?: unknown;
        name?: unknown;
        kind?: unknown;
        signIn?: unknown;
        email?: unknown;
        login?: unknown;
      }>;
    };

    const items = Array.isArray(body.tenants) ? body.tenants : [body];
    if (items.length === 0) {
      return yield* new BadRequestError({ code: "invalid_request", message: "Provide `tenantId` or a non-empty `tenants` array" });
    }

    const registered: OpsRegisteredTenant[] = [];
    for (const item of items) {
      const tenantId = typeof item.tenantId === "string" ? item.tenantId.trim() : "";
      if (!tenantId || !/^[A-Za-z0-9_.:@-]{1,200}$/.test(tenantId)) {
        return yield* new BadRequestError({ code: "invalid_request", message: "Each entry requires a valid `tenantId`" });
      }
      const profile = yield* legacy(() => getTenantStub(env, tenantId).getProfile().catch(() => null));
      const kind =
        item.kind === "self_serve" || item.kind === "operator_made" || item.kind === "operator"
          ? item.kind
          : isOperatorReserveTenant(env, tenantId)
            ? "operator"
            : "operator_made";
      const signIn =
        item.signIn === "github" || item.signIn === "google" || item.signIn === "email"
          ? item.signIn
          : null;
      const saved = yield* legacy(() => getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).registerOpsTenant({
        tenantId,
        name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : (profile?.name ?? null),
        kind,
        signIn,
        email: typeof item.email === "string" && item.email.trim() ? item.email.trim().toLowerCase() : null,
        login: typeof item.login === "string" && item.login.trim() ? item.login.trim() : null,
        createdAt: profile?.createdAt,
      }));
      if(profile && (kind==="operator" || kind==="operator_made")) {
        yield* legacy(() => getTenantStub(env,tenantId).markAbuseOperator(kind,request.headers["x-ops-viewer"]?.trim()||"operator"));
      }
      // Registering a tenant as one of our own products is the explicit switch to internal billing.
      if (profile && kind === "operator" && profile.billingMode !== "internal") {
        yield* legacy(() => getTenantStub(env, tenantId).updateTenantLimits({
          billingMode: "internal", audit: { actor: request.headers["x-ops-viewer"]?.trim() || "operator", reason: "registered as kind operator" },
        }));
      }
      registered.push(saved);
    }

    return json(
      Array.isArray(body.tenants) ? { ok: true, registered } : { ok: true, tenant: registered[0] },
      200,
      { "Cache-Control": "no-store" },
    );
  }))

  .handleRaw("growth", opsRoute(function* (env, request) {
    const days = parseDaysOrThrow(query(request, "days"));
    const { tenants, snapshot, now } = yield* collectReportTenantsEffect(env, Math.max(Number(days) * 2, ADMIN_COHORT_WEEKS * 7 + 14), undefined, query(request, "source"));
    return json(reportJson(buildGrowth(tenants, days, now), snapshot), 200, reportHeaders(snapshot));
  }))

  .handleRaw("acquisition", opsRoute(function* (env, request) {
    const days = parseDaysOrThrow(query(request, "days"));
    const [{ tenants, snapshot, now }, liveGrants, r2Sources, archive] = yield* Effect.all([
      collectReportTenantsEffect(env, Math.max(Number(days), 90), undefined, query(request, "source")),
      legacy(() => listAllOAuthGrants(env).catch(() => [] as OAuthGrantRecord[])),
      legacy(() => loadAllSignupSources(env)),
      loadV1OpsHistoryEffect(env),
    ], { concurrency: "unbounded" });
    const liveRegs = tenants.filter((t) => !t.historicalOnly).map((t) => t.liveRegistration ?? t.reg);
    const sources = mergeV1SignupSources(r2Sources, archive, liveRegs);
    const grants = mergeV1OAuthGrants(liveGrants, archive, liveRegs);
    return json(reportJson(buildAcquisition(tenants, grants, days, sources, now), snapshot), 200, reportHeaders(snapshot));
  }))

  .handleRaw("usage", opsRoute(function* (env, request) {
    const days = parseDaysOrThrow(query(request, "days"));
    const [{ tenants, snapshot, now }, liveGrants, archive] = yield* Effect.all([
      collectReportTenantsEffect(env, Number(days) * 2 + 2, parseAdminWindow(days).days, query(request, "source")),
      legacy(() => listAllOAuthGrants(env).catch(() => [] as OAuthGrantRecord[])),
      loadV1OpsHistoryEffect(env),
    ], { concurrency: "unbounded" });
    const liveRegs = tenants.filter((t) => !t.historicalOnly).map((t) => t.liveRegistration ?? t.reg);
    const grants = mergeV1OAuthGrants(liveGrants, archive, liveRegs);
    return json(reportJson(buildUsage(tenants, grants, days, now), snapshot), 200, reportHeaders(snapshot));
  }))

  .handleRaw("revenue", opsRoute(function* (env, request) {
    const days = parseDaysOrThrow(query(request, "days"));
    const { tenants, snapshot, now } = yield* collectReportTenantsEffect(env, Math.max(Number(days) * 2, 370), undefined, query(request, "source"));
    return json(reportJson(buildRevenue(tenants, days, now), snapshot), 200, reportHeaders(snapshot));
  }))

  .handleRaw("health", opsRoute(function* (env, request) {
    const days = parseDaysOrThrow(query(request, "days"));
    const { tenants, registeredCount, failedCount, snapshot, now } = yield* collectReportTenantsEffect(env, Math.max(Number(days) * 2, 70), undefined, query(request, "source"));
    const report = yield* legacy(() => buildHealth(env, tenants, registeredCount, failedCount, days, now));
    return json(reportJson(report, snapshot), 200, reportHeaders(snapshot));
  }))

  .handleRaw("mcp", opsRoute(function* (env, request) {
    const days = parseDaysOrThrow(query(request, "days"));
    const [{ tenants, snapshot, now }, liveGrants, archive] = yield* Effect.all([
      collectReportTenantsEffect(env, Math.max(Number(days), 90), undefined, query(request, "source")),
      legacy(() => listAllOAuthGrants(env).catch(() => [] as OAuthGrantRecord[])),
      loadV1OpsHistoryEffect(env),
    ], { concurrency: "unbounded" });
    const liveRegs = tenants.filter((t) => !t.historicalOnly).map((t) => t.liveRegistration ?? t.reg);
    const grants = mergeV1OAuthGrants(liveGrants, archive, liveRegs);
    return json(reportJson(buildMcp(tenants, grants, days, now), snapshot), 200, reportHeaders(snapshot));
  }))

  .handleRaw("account", opsRoute(function* (env, request) {
    const days = parseDaysOrThrow(query(request, "days"));
    const tenant = query(request, "tenant") ?? "";
    if (!/^[A-Za-z0-9_.:@-]{1,200}$/.test(tenant)) {
      return json({ error: "tenant must be an account id" }, 400, { "Cache-Control": "no-store" });
    }
    const detail = yield* legacy(() => buildAccountDetail(env, tenant, days));
    if (!detail) {
      return json({ error: "account_not_found" }, 404, { "Cache-Control": "no-store" });
    }
    return json(detail, 200, { "Cache-Control": "no-store" });
  }))

  .handleRaw("addAccountCredits", opsRoute(function* (env, request) {
    const body = (yield* legacy(() => readJson(request).catch(() => ({})))) as {
      tenantId?: unknown;
      amountUsd?: unknown;
      note?: unknown;
      refId?: unknown;
      kind?: unknown;
      creditType?: unknown;
    };
    const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
    if (!tenantId || !/^[A-Za-z0-9_.:@-]{1,200}$/.test(tenantId)) {
      return yield* new BadRequestError({ code: "invalid_request", message: "`tenantId` is required" });
    }
    const amountUsd = Number(body.amountUsd);
    if (!Number.isFinite(amountUsd) || amountUsd === 0) {
      return yield* new BadRequestError({ code: "invalid_request", message: "`amountUsd` must be a non-zero number" });
    }
    const creditType = body.creditType === "infra" ? "infra" : "platform";
    const kind = body.kind === "grant" ? "grant" : "topup";
    const viewer = request.headers["x-ops-viewer"]?.trim() || "operator";
    const refId =
      typeof body.refId === "string" && body.refId.trim()
        ? body.refId.trim()
        : `ops:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;
    if (refId.startsWith("stripe:")) {
      return yield* new BadRequestError({ code: "invalid_credit_ref", message: "Stripe references are reserved for verified payments" });
    }
    const note =
      typeof body.note === "string" && body.note.trim()
        ? `${body.note.trim()} (by ${viewer})`
        : `Operator adjustment by ${viewer}`;

    const audit = { actor: viewer, reason: typeof body.note === "string" && body.note.trim() ? body.note.trim() : null };
    if (creditType === "infra") {
      const rec = yield* legacy(() => getTenantStub(env, tenantId).grantInfraCredit({ amountUsd, refId, note, audit }));
      return json(
        {
          ok: true,
          tenantId,
          creditType: "infra",
          infraCreditUsd: rec.remainingUsd,
          grantedUsd: rec.grantedUsd,
          refId,
        },
        200,
        { "Cache-Control": "no-store" },
      );
    }

    const out = yield* legacy(() => getTenantStub(env, tenantId).addCredits({
      amountUsd,
      refId,
      note,
      kind,
      audit,
    }));
    return json({ ok: true, tenantId, balanceUsd: out.balanceUsd, refId }, 200, { "Cache-Control": "no-store" });
  }))

  /**
   * Billing, cap and limits of one tenant. Only the fields sent change, and each change is audited (`ops_audit`).
   * A change that would refuse the tenant's work at once or within a day at its trailing rate (a cap at or below its
   * month-to-date spend, a hard cap, leaving internal billing), and a browser session cap of 0 or under the sessions
   * open now, answers 409 `confirmation_required` with what it would block, unless the body has `confirm: true` and a
   * `reason`. `dryRun: true` answers the effects only (`effect` for funding, `browserEffect` for the browser cap).
   */
  .handleRaw("updateAccount", opsRoute(function* (env, request) {
    const body = (yield* legacy(() => readJson(request).catch(() => ({})))) as {
      tenantId?: unknown;
      tier?: unknown;
      monthlyCapUsd?: unknown;
      hardMonthlyCap?: unknown;
      billingMode?: unknown;
      concurrencyLimit?: unknown;
      rateLimitRpm?: unknown;
      browserSessionLimit?: unknown;
      name?: unknown;
      confirm?: unknown;
      dryRun?: unknown;
      reason?: unknown;
    };
    const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
    if (!tenantId || !/^[A-Za-z0-9_.:@-]{1,200}$/.test(tenantId)) {
      return yield* new BadRequestError({ code: "invalid_request", message: "`tenantId` is required" });
    }
    const monthlyCapUsd = body.monthlyCapUsd !== undefined ? Number(body.monthlyCapUsd) : undefined;
    if (monthlyCapUsd !== undefined && (!Number.isFinite(monthlyCapUsd) || monthlyCapUsd < 0)) {
      return yield* new BadRequestError({ code: "invalid_request", message: "`monthlyCapUsd` must be 0 or greater" });
    }
    const concurrencyLimit = body.concurrencyLimit !== undefined ? Number(body.concurrencyLimit) : undefined;
    if (concurrencyLimit !== undefined && (!Number.isInteger(concurrencyLimit) || concurrencyLimit < 1)) {
      return yield* new BadRequestError({ code: "invalid_request", message: "`concurrencyLimit` must be a positive integer" });
    }
    const rateLimitRpm = body.rateLimitRpm !== undefined ? Number(body.rateLimitRpm) : undefined;
    if (rateLimitRpm !== undefined && (!Number.isInteger(rateLimitRpm) || rateLimitRpm < 1)) {
      return yield* new BadRequestError({ code: "invalid_request", message: "`rateLimitRpm` must be a positive integer" });
    }
    const browserSessionLimit = body.browserSessionLimit === null ? null : body.browserSessionLimit !== undefined ? Number(body.browserSessionLimit) : undefined;
    if (browserSessionLimit !== undefined && browserSessionLimit !== null && (!Number.isInteger(browserSessionLimit) || browserSessionLimit < 0 || browserSessionLimit > 1000)) {
      return yield* new BadRequestError({ code: "invalid_request", message: "`browserSessionLimit` must be an integer from 0 to 1000, or null for the default" });
    }
    if (body.hardMonthlyCap !== undefined && typeof body.hardMonthlyCap !== "boolean") {
      return yield* new BadRequestError({ code: "invalid_request", message: "`hardMonthlyCap` must be a boolean" });
    }
    if (body.billingMode !== undefined && body.billingMode !== "prepaid" && body.billingMode !== "internal") {
      return yield* new BadRequestError({ code: "invalid_request", message: "`billingMode` must be prepaid or internal" });
    }
    const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 500) : null;
    const confirm = body.confirm === true;
    if (confirm && !reason) {
      return yield* new BadRequestError({ code: "invalid_request", message: "`reason` is required with `confirm`" });
    }
    const tenant = getTenantStub(env, tenantId);
    const profile = yield* legacy(() => tenant.getProfile());
    if (!profile) return yield* new NotFoundError({ code: "account_not_found", message: "Account not found" });
    const billingMode = body.billingMode as "prepaid" | "internal" | undefined;
    const hardMonthlyCap = body.hardMonthlyCap as boolean | undefined;
    const fundingChange = monthlyCapUsd !== undefined || hardMonthlyCap !== undefined || billingMode !== undefined;
    let effect: ReturnType<typeof capChangeEffect> | null = null;
    let headroom: FundingHeadroom | null = null;
    if (fundingChange) {
      headroom = yield* legacy(() => tenant.getFundingHeadroom({}));
      if (!headroom) return yield* new NotFoundError({ code: "account_not_found", message: "Account not found" });
      effect = capChangeEffect(headroom, { monthlyCapUsd, hardMonthlyCap, billingMode },
        isOperatorReserveTenant(env, tenantId), profile.hardMonthlyCap === true, Date.now());
    }
    // A browser session cap of 0, or under the sessions open now, refuses browser work: confirmed like a funding change.
    const browserEffect = browserSessionLimit !== undefined
      ? browserLimitEffect(yield* legacy(() => tenant.openBrowserSessions()), browserSessionLimit)
      : null;
    if (body.dryRun === true) {
      return json({ ok: true, dryRun: true, effect, browserEffect, ...(headroom ? { headroom } : {}) }, 200, { "Cache-Control": "no-store" });
    }
    const needsConfirmation = effect?.requiresConfirmation === true || browserEffect?.requiresConfirmation === true;
    if (needsConfirmation && !confirm) {
      const message = [effect, browserEffect].filter((e) => e?.requiresConfirmation).map((e) => e!.message).join(" ");
      return json({ error: { code: "confirmation_required", message }, effect, browserEffect, ...(headroom ? { headroom } : {}) }, 409, { "Cache-Control": "no-store" });
    }

    const updated = yield* legacy(() => tenant.updateTenantLimits({
      tier: typeof body.tier === "string" ? body.tier : undefined,
      monthlyCapUsd,
      concurrencyLimit,
      rateLimitRpm,
      browserSessionLimit,
      name: typeof body.name === "string" ? body.name : undefined,
      billingMode,
      hardMonthlyCap,
      audit: { actor: request.headers["x-ops-viewer"]?.trim() || "operator", reason: confirm && needsConfirmation ? `confirmed: ${reason}` : reason },
    }));
    return json({ ok: true, profile: updated, ...(effect ? { effect } : {}), ...(browserEffect ? { browserEffect } : {}) }, 200, { "Cache-Control": "no-store" });
  }))

  /**
   * Marks every registered kind-operator tenant (and every configured first-party tenant) internal. The registry's
   * kind is an explicit record, so this infers nothing. `apply: true` writes; without it the answer is the plan.
   */
  .handleRaw("backfillInternalBilling", opsRoute(function* (env, request) {
    const body = (yield* legacy(() => readJson(request).catch(() => ({})))) as { apply?: unknown };
    const actor = request.headers["x-ops-viewer"]?.trim() || "operator";
    const registered = yield* legacy(() => getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).listOpsTenants());
    const ids = new Set(registered.filter((t) => t.kind === "operator").map((t) => t.tenantId));
    for (const id of [env.BUILDER_CUTOVER_CREDIT_TENANT_ID?.trim() ?? "", ...(env.APP_RUNTIME_CREDIT_TENANT_IDS ?? "").split(",").map((v) => v.trim())]) {
      if (id) ids.add(id);
    }
    const plan: Array<{ tenantId: string; from: string; changed: boolean }> = [];
    for (const id of ids) {
      const profile = yield* legacy(() => getTenantStub(env, id).getProfile().catch(() => null));
      if (!profile) continue;
      const from = profile.billingMode ?? "prepaid";
      if (from !== "internal" && body.apply === true) {
        yield* legacy(() => getTenantStub(env, id).updateTenantLimits({ billingMode: "internal", audit: { actor, reason: "internal billing backfill: registered kind operator" } }));
      }
      plan.push({ tenantId: id, from, changed: from !== "internal" && body.apply === true });
    }
    return json({ ok: true, applied: body.apply === true, tenants: plan }, 200, { "Cache-Control": "no-store" });
  }))

  .handleRaw("productSignals", opsRoute(function* (env, request) {
    const timeZone = query(request, "time_zone") ?? ADMIN_TIME_ZONE;
    const { tenants, snapshot, now } = yield* collectReportTenantsEffect(env, 370, undefined, query(request, "source"));
    const today = dateInTimeZone(now, timeZone);
    const start = query(request, "start_date") ?? today;
    const end = query(request, "end_date") ?? today;
    return json(reportJson(buildSignals(tenants, start, end, timeZone, now), snapshot), 200, reportHeaders(snapshot));
  }))

  .handleRaw("activityTrend", opsRoute(function* (env, request) {
    const days = Number(query(request, "days") ?? ADMIN_TREND_DAYS);
    const endDate = query(request, "end_date") ?? undefined;
    const { tenants, snapshot, now } = yield* collectReportTenantsEffect(env, ADMIN_TREND_MAX_DAYS + 7, undefined, query(request, "source"));
    return json(reportJson(buildActivityTrend(tenants, days, endDate, now), snapshot), 200, reportHeaders(snapshot));
  }))

  .handleRaw("report", opsRoute(function* () {
    return json({ error: "report_not_configured" }, 503, { "Cache-Control": "no-store" });
  })));

const requestRuntime = HttpRouter.middleware((next) => Effect.gen(function* () {
  const env = yield* WorkerEnv;
  const request = yield* HttpServerRequest.HttpServerRequest;
  return yield* next.pipe(
    Effect.provide(ConfigProvider.layer(workerConfigProvider(env))),
    Effect.interruptible,
    Effect.catchDefect((cause) => Effect.succeed(domainErrorResponse(domainFailure(cause)))),
    Effect.catchIf(
      (error) => HttpServerError.isHttpServerError(error) && error.reason._tag === "RouteNotFound",
      () => Effect.succeed(domainErrorResponse(new NotFoundError({
        code: "not_found", message: `Route not found: ${request.method} ${new URL(webRequest(request).url).pathname}`,
      }))),
    ),
    Effect.map(HttpServerResponse.setHeader("access-control-allow-origin", "*")),
  );
}), { global: true });

const opsRoutes = HttpApiBuilder.layer(OpsApi).pipe(
  Layer.provide(opsHandlers),
  Layer.provideMerge(Layer.mergeAll(
    HttpServer.layerServices, ApiErrorEnvelope.layer, AdminAuthMiddleware.layer.pipe(Layer.provide(Auth.layer)),
  )),
  Layer.merge(requestRuntime),
);

const { handler } = HttpRouter.toWebHandler<
  Layer.Success<typeof opsRoutes>, Layer.Error<typeof opsRoutes>, Layer.Services<typeof opsRoutes>, never, WorkerEnv, WorkerEnv
>(opsRoutes, {
  disableLogger: true,
  routerConfig: { ...FindMyWay.strictConfig, decodeStaticPath: true },
});

export async function handleOpsApiRequest(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const response = await handler(request, Context.make(WorkerEnv, env).pipe(Context.add(OpsExecutionContext, ctx)));
  if (response.headers.get("content-type") === "application/json; charset=utf-8") {
    response.headers.delete("content-length");
  }
  return response;
}

// The Wave 3 cutover removes this Hono shim.
export function registerOpsRoutes(app: Hono<{ Bindings: Env }>): void {
  for (const { method, path } of Object.values(OpsGroup.endpoints)) {
    app.on(method, path, (c) => {
      let ctx: ExecutionContext | undefined;
      try {
        ctx = c.executionCtx as unknown as ExecutionContext;
      } catch {
        // Hono's app.request() can run without a Worker execution context.
      }
      return handleOpsApiRequest(c.req.raw, c.env, ctx);
    });
  }
}
