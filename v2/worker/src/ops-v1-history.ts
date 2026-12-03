import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DAY_MS, utcDate } from "../../../shared/ops-types.ts";
import { legacy } from "./api/support.ts";
import { isMockModel } from "./lib/runtime-env.ts";
import type { OAuthGrantRecord } from "./oauth.ts";
import type { StoredSignupSource } from "./ops-metadata.ts";
import type { OpsRegisteredTenant, TenantOpsSnapshot } from "./tenant-do.ts";
import type { Env } from "./types.ts";
import { isStripePurchase, isStripeRefund, stripeFundingSummary } from "./stripe-ledger.ts";

export const V1_OPS_HISTORY_R2_KEY = "ops/v1-history.json";
const CACHE_TTL_MS = 5 * 60_000;

export interface V1DailyAgentCount {
  day: string; // YYYY-MM-DD UTC
  agentsRan: number;
  endUsers: number;
}

export interface V1OpsHistoryTenant {
  reg: OpsRegisteredTenant;
  snapshot: TenantOpsSnapshot;
  /** Per-day distinct counts. Window totals use their maximum, a conservative lower bound. */
  dailyAgentCounts?: V1DailyAgentCount[];
  /** True if this tenant ever created an agent, including agents retired before export. */
  hadAgent?: boolean;
}

export interface V1OpsHistoryArchive {
  version: 1;
  exportedAt: number;
  cutoffAt: number;
  sourceSnapshot: string;
  tenants: V1OpsHistoryTenant[];
  signupSources?: StoredSignupSource[];
  oauthGrants?: OAuthGrantRecord[];
}

export interface OpsSnapshotOptions {
  currentFromMs?: number;
  currentUntilMs?: number;
  previousFromMs?: number;
}

/** Read-only dashboard data; the live snapshot and archive are never mutated. */
export interface OpsHistoryTenant {
  reg: OpsRegisteredTenant;
  snapshot: TenantOpsSnapshot;
  hadAgent?: boolean;
  /** Match signup sources against the original identity, before historical fields fill gaps. */
  liveRegistration?: OpsRegisteredTenant;
  /** The original live totals, before adding historical purchases and refunds. */
  liveLedgerSummary?: TenantOpsSnapshot["ledgerSummary"];
  liveLedger?: TenantOpsSnapshot["ledger"];
  historicalOnly?: boolean;
}

let archiveCache = new WeakMap<R2Bucket, { fetchedAt: number; archive: V1OpsHistoryArchive | null }>();

export function resetV1OpsHistoryCacheForTest(): void {
  archiveCache = new WeakMap();
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function timestamp(value: unknown): value is number {
  return finite(value) && Math.abs(value) <= 8_640_000_000_000_000;
}

function nullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function day(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && utcDate(ms) === value;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function signupSource(value: unknown): boolean {
  return record(value) && (value.ref === undefined || typeof value.ref === "string") &&
    (value.referrer === undefined || typeof value.referrer === "string");
}

function registration(value: unknown): value is OpsRegisteredTenant {
  return record(value) && typeof value.tenantId === "string" && value.tenantId.length > 0 &&
    nullableString(value.name) && nullableString(value.email) && nullableString(value.login) &&
    (value.kind === "self_serve" || value.kind === "operator_made" || value.kind === "operator") &&
    (value.signIn === null || value.signIn === "github" || value.signIn === "google" || value.signIn === "email") &&
    timestamp(value.createdAt) && timestamp(value.updatedAt) &&
    (value.signupSource == null || signupSource(value.signupSource));
}

function snapshot(value: unknown): value is TenantOpsSnapshot {
  if (!record(value) || !record(value.profile) || !record(value.ledgerSummary) || !record(value.counts)) return false;
  const profile = value.profile;
  const summary = value.ledgerSummary;
  const counts = value.counts;
  return typeof profile.id === "string" && typeof profile.name === "string" && typeof profile.tier === "string" &&
    [profile.balanceUsd, profile.monthlyCapUsd, profile.concurrencyLimit, profile.rateLimitRpm].every(finite) &&
    timestamp(profile.createdAt) && finite(value.busyAgents) && finite(value.totalAgents) &&
    strings(value.activeLeaseAgentIds) && strings(value.providers) &&
    Array.isArray(value.channels) && value.channels.every((row) => record(row) && typeof row.kind === "string" && typeof row.name === "string") &&
    ["apiKeys", "definitions", "repos", "webhooks", "channels"].every((key) => finite(counts[key])) &&
    [summary.purchasedUsd, summary.grantedUsd, summary.refundedUsd, summary.usageUsd].every(finite) &&
    (summary.firstTopupAt === null || timestamp(summary.firstTopupAt)) &&
    (value.earliestUsageAt == null || timestamp(value.earliestUsageAt)) &&
    ["agentsRanCurrent", "agentsRanPrevious", "endUsersCurrent", "endUsersPrevious"].every((key) => value[key] === undefined || finite(value[key])) &&
    Array.isArray(value.agents) && value.agents.every((row) => record(row) &&
      [row.id, row.key, row.model, row.branch].every((field) => typeof field === "string") &&
      nullableString(row.repoId) && nullableString(row.definition) && typeof row.running === "boolean" &&
      timestamp(row.createdAt) && timestamp(row.updatedAt)) &&
    Array.isArray(value.usageDaily) && value.usageDaily.every((row) => record(row) && day(row.day) && typeof row.model === "string" &&
      [row.runsCount, row.inputTokens, row.outputTokens, row.vmMs, row.costUsd].every(finite) &&
      (row.ownKeyRuns === undefined || finite(row.ownKeyRuns))) &&
    Array.isArray(value.ledger) && value.ledger.every((row) => record(row) &&
      [row.id, row.refId, row.kind].every((field) => typeof field === "string") &&
      finite(row.amountUsd) && nullableString(row.note) && timestamp(row.createdAt)) &&
    (value.configuredModels === undefined || (Array.isArray(value.configuredModels) && value.configuredModels.every((row) => record(row) && typeof row.model === "string" && finite(row.count)))) &&
    (value.featureCounts === undefined || (record(value.featureCounts) && Object.values(value.featureCounts).every(finite))) &&
    (value.topAgentUsage === undefined || (Array.isArray(value.topAgentUsage) && value.topAgentUsage.every((row) => record(row) &&
      [row.agentId, row.agentKey, row.model].every((field) => typeof field === "string") && typeof row.deleted === "boolean" &&
      [row.responses, row.activeDays, row.endUsers].every(finite) && timestamp(row.lastAt))));
}

function isArchive(value: unknown): value is V1OpsHistoryArchive {
  if (!record(value) || value.version !== 1 || !timestamp(value.exportedAt) || !timestamp(value.cutoffAt) ||
    typeof value.sourceSnapshot !== "string" || !Array.isArray(value.tenants)) return false;
  const ids = new Set<string>();
  for (const tenant of value.tenants) {
    if (!record(tenant) || !registration(tenant.reg) || !snapshot(tenant.snapshot) || ids.has(tenant.reg.tenantId) ||
      (tenant.hadAgent !== undefined && typeof tenant.hadAgent !== "boolean") ||
      (tenant.dailyAgentCounts !== undefined && (!Array.isArray(tenant.dailyAgentCounts) || !tenant.dailyAgentCounts.every((row) =>
        record(row) && day(row.day) && finite(row.agentsRan) && finite(row.endUsers))))) return false;
    ids.add(tenant.reg.tenantId);
  }
  return value.signupSources === undefined || (Array.isArray(value.signupSources) && value.signupSources.every((row) =>
    record(row) && typeof row.tenantId === "string" && signupSource(row.source) && timestamp(row.recordedAt)));
}

const decodeArchive = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.declare(isArchive)));

const readArchive = Effect.fn("OpsV1History.readArchive")(function*(bucket: R2Bucket) {
  const object = yield* legacy(() => bucket.get(V1_OPS_HISTORY_R2_KEY));
  if (!object) return null;
  const bytes = new Uint8Array(yield* legacy(() => object.arrayBuffer()));
  const compressed = bytes[0] === 0x1f && bytes[1] === 0x8b;
  const text = compressed
    ? yield* legacy(() => new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text())
    : new TextDecoder().decode(bytes);
  return yield* decodeArchive(text);
});

export const loadV1OpsHistoryEffect = Effect.fn("OpsV1History.load")(function*(env: Env) {
  const bucket = env.MEDIA_BUCKET;
  if (!bucket) return null;
  const now = Date.now();
  const cached = archiveCache.get(bucket);
  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) return cached.archive;
  const archive = yield* readArchive(bucket).pipe(Effect.catchCause((cause) => {
    // Archive availability is independent of live TenantDO health.
    return Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null);
  }));
  archiveCache.set(bucket, { fetchedAt: now, archive });
  return archive;
});

/** Missing, unreadable, or malformed archives never prevent the live ops dashboard from loading. */
export function loadV1OpsHistory(env: Env): Promise<V1OpsHistoryArchive | null> {
  return Effect.runPromise(loadV1OpsHistoryEffect(env));
}

function earliest(a: number | null | undefined, b: number | null | undefined): number | null {
  if (a == null) return b ?? null;
  return b == null ? a : Math.min(a, b);
}

/**
 * Daily distinct counts cannot produce a distinct multi-day union. Use the maximum daily
 * count as a conservative lower bound, never a sum that repeats the same actor each day.
 * Without daily counts, the export's unspecified aggregate window cannot be reused safely.
 */
export function sliceV1OpsTenant(
  tenant: V1OpsHistoryTenant,
  lookbackDays: number,
  opts?: OpsSnapshotOptions,
  now = Date.now(),
): V1OpsHistoryTenant {
  const days = Math.min(730, Math.max(1, Math.floor(lookbackDays)));
  const since = utcDate(now - days * DAY_MS);
  const from = opts?.currentFromMs ?? now - days * DAY_MS;
  const until = opts?.currentUntilMs ?? now + DAY_MS;
  const previousFrom = opts?.previousFromMs ?? from - (until - from);
  const fromDay = utcDate(from);
  const untilDay = utcDate(Math.max(from, until - 1));
  const previousDay = utcDate(previousFrom);
  let agentsRanCurrent = 0;
  let agentsRanPrevious = 0;
  let endUsersCurrent = 0;
  let endUsersPrevious = 0;
  for (const row of tenant.dailyAgentCounts ?? []) {
    if (until > from && row.day >= fromDay && row.day <= untilDay) {
      agentsRanCurrent = Math.max(agentsRanCurrent, row.agentsRan);
      endUsersCurrent = Math.max(endUsersCurrent, row.endUsers);
    } else if (row.day >= previousDay && row.day < fromDay) {
      agentsRanPrevious = Math.max(agentsRanPrevious, row.agentsRan);
      endUsersPrevious = Math.max(endUsersPrevious, row.endUsers);
    }
  }
  return {
    ...tenant,
    snapshot: {
      ...tenant.snapshot,
      ledgerSummary: stripeFundingSummary(tenant.snapshot.ledgerSummary, tenant.snapshot.ledger),
      usageDaily: tenant.snapshot.usageDaily.filter((row) => row.day >= since).map((row) => ({
        ...row,
        // Preserve the older snapshot's BYOK inference before retired provider keys
        // are removed. Current v2 providers must not reclassify historical responses.
        ownKeyRuns: row.ownKeyRuns ?? (row.costUsd === 0 && !isMockModel(row.model) &&
          row.runsCount > 0 && tenant.snapshot.providers.length > 0 ? row.runsCount : 0),
      })),
      agentsRanCurrent,
      agentsRanPrevious,
      endUsersCurrent,
      endUsersPrevious,
    },
  };
}

function normalized(value: string | null | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

/** Match only against live registrations; an exact ID always takes priority over identity fields. */
function indexRegistrations(live: OpsRegisteredTenant[]): (historical: OpsRegisteredTenant) => number | undefined {
  const ids = new Map<string, number>();
  const emails = new Map<string, number>();
  const logins = new Map<string, number>();
  live.forEach((reg, index) => {
    if (!ids.has(reg.tenantId)) ids.set(reg.tenantId, index);
    if (reg.kind !== "self_serve") return;
    const email = normalized(reg.email);
    if (email && !emails.has(email)) emails.set(email, index);
    const login = normalized(reg.login);
    const key = `${reg.signIn}:${login}`;
    if ((reg.signIn === "github" || reg.signIn === "google") && login && !logins.has(key)) logins.set(key, index);
  });
  return (reg) => {
    const byId = ids.get(reg.tenantId);
    if (byId !== undefined || reg.kind !== "self_serve") return byId;
    const email = normalized(reg.email);
    const byEmail = email ? emails.get(email) : undefined;
    if (byEmail !== undefined) return byEmail;
    const login = normalized(reg.login);
    return (reg.signIn === "github" || reg.signIn === "google") && login ? logins.get(`${reg.signIn}:${login}`) : undefined;
  };
}

export function createV1OpsTenantMatcher(
  live: OpsRegisteredTenant[],
): (historical: OpsRegisteredTenant) => OpsRegisteredTenant | undefined {
  const match = indexRegistrations(live);
  return (historical) => {
    const index = match(historical);
    return index === undefined ? undefined : live[index];
  };
}

export function findLiveV1OpsTenant(
  historical: OpsRegisteredTenant,
  live: OpsRegisteredTenant[],
): OpsRegisteredTenant | undefined {
  return createV1OpsTenantMatcher(live)(historical);
}

function hadAgent(tenant: OpsHistoryTenant): boolean {
  return Boolean(tenant.hadAgent || tenant.snapshot.totalAgents > 0 || tenant.snapshot.agents.length > 0);
}

function retiredTenant(tenant: V1OpsHistoryTenant): OpsHistoryTenant {
  const s = tenant.snapshot;
  const createdAt = Math.min(tenant.reg.createdAt, s.profile.createdAt);
  return {
    reg: { ...tenant.reg, createdAt },
    hadAgent: hadAgent(tenant),
    historicalOnly: true,
    snapshot: {
      ...s,
      profile: { ...s.profile, createdAt, balanceUsd: 0 },
      busyAgents: 0,
      activeLeaseAgentIds: [],
      totalAgents: 0,
      agents: [],
      configuredModels: [],
      featureCounts: {},
      topAgentUsage: [],
      providers: [],
      channels: [],
      counts: { apiKeys: 0, definitions: 0, repos: 0, webhooks: 0, channels: 0 },
      ledger: [...s.ledger].sort((a, b) => b.createdAt - a.createdAt),
    },
  };
}

function mergeUsage(
  live: TenantOpsSnapshot["usageDaily"],
  historical: TenantOpsSnapshot["usageDaily"],
  cutoffDay: string,
): TenantOpsSnapshot["usageDaily"] {
  const rows = new Map(live.map((row) => [JSON.stringify([row.day, row.model]), { ...row }]));
  for (const row of historical) {
    const key = JSON.stringify([row.day, row.model]);
    const existing = rows.get(key);
    if (!existing) rows.set(key, { ...row });
    else if (row.day <= cutoffDay) {
      rows.set(key, {
        day: row.day,
        model: row.model,
        runsCount: existing.runsCount + row.runsCount,
        ownKeyRuns: (existing.ownKeyRuns ?? 0) + (row.ownKeyRuns ?? 0),
        inputTokens: existing.inputTokens + row.inputTokens,
        outputTokens: existing.outputTokens + row.outputTokens,
        vmMs: existing.vmMs + row.vmMs,
        costUsd: Number((existing.costUsd + row.costUsd).toFixed(8)),
      });
    }
  }
  return [...rows.values()].sort((a, b) => b.day.localeCompare(a.day) || a.model.localeCompare(b.model));
}

function mergeTenant(live: OpsHistoryTenant, historical: V1OpsHistoryTenant, cutoffDay: string): OpsHistoryTenant {
  const ids = new Set(live.snapshot.ledger.map((row) => row.id).filter(Boolean));
  const refs = new Set(live.snapshot.ledger.map((row) => row.refId).filter(Boolean));
  const additions: TenantOpsSnapshot["ledger"] = [];
  let duplicatePurchases = 0;
  let duplicateRefunds = 0;
  for (const row of historical.snapshot.ledger) {
    if ((row.id && ids.has(row.id)) || (row.refId && refs.has(row.refId))) {
      if (isStripePurchase(row)) duplicatePurchases += row.amountUsd;
      if (isStripeRefund(row)) duplicateRefunds += Math.abs(row.amountUsd);
    } else {
      additions.push(row);
      if (row.id) ids.add(row.id);
      if (row.refId) refs.add(row.refId);
    }
  }
  const s = live.snapshot;
  const h = historical.snapshot;
  const liveSummary = stripeFundingSummary(s.ledgerSummary, s.ledger);
  const historicalSummary = stripeFundingSummary(h.ledgerSummary, h.ledger);
  const createdAt = Math.min(live.reg.createdAt, s.profile.createdAt, historical.reg.createdAt, h.profile.createdAt);
  return {
    ...live,
    hadAgent: hadAgent(live) || hadAgent(historical),
    liveRegistration: live.liveRegistration ?? live.reg,
    liveLedgerSummary: live.liveLedgerSummary ?? liveSummary,
    liveLedger: live.liveLedger ?? s.ledger,
    reg: {
      ...live.reg,
      createdAt,
      signIn: live.reg.signIn ?? historical.reg.signIn,
      email: normalized(live.reg.email) ? live.reg.email : historical.reg.email,
      login: normalized(live.reg.login) ? live.reg.login : historical.reg.login,
      name: normalized(live.reg.name) ? live.reg.name : historical.reg.name,
      signupSource: live.reg.signupSource ?? historical.reg.signupSource,
    },
    snapshot: {
      ...s,
      profile: { ...s.profile, createdAt: Math.min(s.profile.createdAt, h.profile.createdAt) },
      usageDaily: mergeUsage(s.usageDaily, h.usageDaily, cutoffDay),
      ledger: [...s.ledger, ...additions].sort((a, b) => b.createdAt - a.createdAt),
      ledgerSummary: {
        ...liveSummary,
        purchasedUsd: Number((liveSummary.purchasedUsd + Math.max(0, historicalSummary.purchasedUsd - duplicatePurchases)).toFixed(8)),
        refundedUsd: Number((liveSummary.refundedUsd + Math.max(0, historicalSummary.refundedUsd - duplicateRefunds)).toFixed(8)),
        firstTopupAt: earliest(liveSummary.firstTopupAt, historicalSummary.firstTopupAt),
      },
      earliestUsageAt: earliest(s.earliestUsageAt, h.earliestUsageAt),
      agentsRanCurrent: (s.agentsRanCurrent ?? 0) + (h.agentsRanCurrent ?? 0),
      agentsRanPrevious: (s.agentsRanPrevious ?? 0) + (h.agentsRanPrevious ?? 0),
      endUsersCurrent: (s.endUsersCurrent ?? 0) + (h.endUsersCurrent ?? 0),
      endUsersPrevious: (s.endUsersPrevious ?? 0) + (h.endUsersPrevious ?? 0),
    },
  };
}

export function mergeV1OpsHistory(
  live: OpsHistoryTenant[],
  archive: V1OpsHistoryArchive | null,
  lookbackDays: number,
  opts?: OpsSnapshotOptions,
  now = Date.now(),
): OpsHistoryTenant[] {
  if (!archive?.tenants.length) return live;
  const out = [...live];
  const match = indexRegistrations(live.map((tenant) => tenant.reg));
  const cutoffDay = utcDate(archive.cutoffAt);
  for (const raw of archive.tenants) {
    const historical = sliceV1OpsTenant(raw, lookbackDays, opts, now);
    const index = match(raw.reg);
    if (index === undefined) out.push(retiredTenant(historical));
    else out[index] = mergeTenant(out[index]!, historical, cutoffDay);
  }
  return out;
}

/** Live source rows win, including after a historical identity moves to a new tenant ID. */
export function mergeV1SignupSources(
  live: Map<string, StoredSignupSource>,
  archive: V1OpsHistoryArchive | null,
  liveTenants: OpsRegisteredTenant[] = [],
): Map<string, StoredSignupSource> {
  if (!archive?.signupSources?.length) return live;
  const out = new Map<string, StoredSignupSource>();
  const match = indexRegistrations(liveTenants);
  const registrations = new Map(archive.tenants.map((tenant) => [tenant.reg.tenantId, tenant.reg]));
  for (const source of archive.signupSources) {
    const reg = registrations.get(source.tenantId);
    const index = reg ? match(reg) : undefined;
    const tenantId = index === undefined ? source.tenantId : liveTenants[index]!.tenantId;
    out.set(tenantId, { ...source, tenantId });
  }
  for (const [id, source] of live) out.set(id, source);
  return out;
}

/** Merge historical v1 OAuth grants for MCP/Acquisition tabs, remapping migrated tenant IDs and deduplicating by grantId. */
export function mergeV1OAuthGrants(
  live: OAuthGrantRecord[],
  archive: V1OpsHistoryArchive | null,
  liveTenants: OpsRegisteredTenant[] = [],
): OAuthGrantRecord[] {
  if (!archive?.oauthGrants?.length) return live;
  const seen = new Set(live.map((g) => g.grantId));
  const match = indexRegistrations(liveTenants);
  const registrations = new Map(archive.tenants.map((tenant) => [tenant.reg.tenantId, tenant.reg]));
  const out = [...live];
  for (const grant of archive.oauthGrants) {
    if (!grant || typeof grant.grantId !== "string" || seen.has(grant.grantId)) continue;
    seen.add(grant.grantId);
    const reg = registrations.get(grant.tenantId);
    const index = reg ? match(reg) : undefined;
    const tenantId = index === undefined ? grant.tenantId : liveTenants[index]!.tenantId;
    out.push({ ...grant, tenantId });
  }
  return out;
}
