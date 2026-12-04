import * as Effect from "effect/Effect";
import { DAY_MS, utcDate } from "../../../shared/ops-types.ts";
import { normalizeSignupSource, type SignupSource } from "../../../shared/signup-source.ts";
import type { OpsWindowStats, TenantOpsSnapshot } from "./tenant/ops.ts";
import { BadRequestError } from "./effect/errors.ts";
import type { Env } from "./types.ts";

export { normalizeSignupSource, type SignupSource };

export const CONSOLE_ACCOUNTS_DO_NAME = "__console_accounts__";
export const SELF_SERVE_INFRA_CREDIT_USD = 5;
/** Longest ops snapshot window, and retention of daily aggregate rows. */
export const OPS_DAILY_RETENTION_DAYS = 730;

export interface OpsSnapshotOptions {
  currentFromMs?: number;
  currentUntilMs?: number;
  previousFromMs?: number;
}

export function snapshotBounds(lookbackDays: number, now: number, opts?: OpsSnapshotOptions) {
  const days = Math.min(OPS_DAILY_RETENTION_DAYS, Math.max(1, Math.floor(lookbackDays)));
  const currentFromMs = opts?.currentFromMs ?? now - days * DAY_MS;
  const currentUntilMs = opts?.currentUntilMs ?? now + DAY_MS;
  const previousFromMs = opts?.previousFromMs ?? currentFromMs - (currentUntilMs - currentFromMs);
  return { since: utcDate(now - days * DAY_MS), currentFromMs, currentUntilMs, previousFromMs };
}

export function snapshotWindowStats(snapshot: TenantOpsSnapshot): OpsWindowStats {
  return {
    agentsRanCurrent: snapshot.agentsRanCurrent ?? 0,
    agentsRanPrevious: snapshot.agentsRanPrevious ?? 0,
    endUsersCurrent: snapshot.endUsersCurrent ?? 0,
    endUsersPrevious: snapshot.endUsersPrevious ?? 0,
    topAgentUsage: snapshot.topAgentUsage ?? [],
  };
}

/** camelAI people who sign in with a non-staff email (lowercased GitHub logins). Staff are not counted as customers. */
export const STAFF_LOGINS: ReadonlySet<string> = new Set(["illianaa", "vercantez"]);

/** OPS_INTERNAL_DOMAINS: the deployment's staff email domains. No default. */
export function getStaffDomains(env: Pick<Env, "OPS_INTERNAL_DOMAINS">): Set<string> {
  return new Set((env.OPS_INTERNAL_DOMAINS ?? "")
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean));
}

/** A staff account: an email at a staff domain, or a staff GitHub login. */
export function isStaffAccount(reg: { email?: string | null; login?: string | null }, domains: Set<string>): boolean {
  const email = reg.email ?? "";
  const at = email.lastIndexOf("@");
  if (at > 0 && domains.has(email.slice(at + 1).toLowerCase())) return true;
  return STAFF_LOGINS.has((reg.login ?? "").trim().toLowerCase());
}

export interface StoredSignupSource {
  tenantId: string;
  source: SignupSource;
  recordedAt: number;
}

export interface InfraCreditRecord {
  tenantId: string;
  grantedUsd: number;
  usedUsd: number;
  remainingUsd: number;
  note?: string | null;
  createdAt: number;
  updatedAt: number;
  /** Legacy R2 record only: ids of grants already applied. */
  grantRefs?: string[];
  /** Legacy R2 record only: ids of settlements already drawn. */
  settledRefs?: string[];
}

const SIGNUP_SOURCE_PREFIX = "ops/signup-sources/";
const INFRA_CREDIT_PREFIX = "ops/infra-credits/";

// Process-local fallback for local unit tests that run without an R2 MEDIA_BUCKET binding.
const memorySignupSources = new Map<string, StoredSignupSource>();

function roundUsd(value: number): number {
  return Number(value.toFixed(8));
}

function signupSourceKey(tenantId: string): string {
  return `${SIGNUP_SOURCE_PREFIX}${tenantId}.json`;
}

function infraCreditKey(tenantId: string): string {
  return `${INFRA_CREDIT_PREFIX}${tenantId}.json`;
}

export async function recordSignupSourceOnce(
  env: Env,
  tenantId: string,
  source: SignupSource,
  recordedAt = Date.now(),
): Promise<boolean> {
  const cleanId = tenantId.trim();
  if (!cleanId) return false;
  const normalized = normalizeSignupSource(source);
  if (!normalized) return false;

  const record: StoredSignupSource = {
    tenantId: cleanId,
    source: normalized,
    recordedAt,
  };

  if (!env.MEDIA_BUCKET) {
    if (memorySignupSources.has(cleanId)) return false;
    memorySignupSources.set(cleanId, record);
    return true;
  }

  // Throws on an R2 failure: the sign-up that calls this has not committed anything yet and fails as a whole,
  // so the console's retry records attribution again instead of silently losing it.
  const key = signupSourceKey(cleanId);
  const existing = await env.MEDIA_BUCKET.head(key);
  if (existing) return false;
  await env.MEDIA_BUCKET.put(key, JSON.stringify(record), {
    httpMetadata: { contentType: "application/json" },
  });
  return true;
}

export async function loadAllSignupSources(env: Env): Promise<Map<string, StoredSignupSource>> {
  const out = new Map<string, StoredSignupSource>();
  if (!env.MEDIA_BUCKET) {
    for (const [k, v] of memorySignupSources) out.set(k, v);
    return out;
  }

  try {
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const listed = await env.MEDIA_BUCKET.list({
        prefix: SIGNUP_SOURCE_PREFIX,
        limit: 1000,
        cursor,
      });
      for (const obj of listed.objects) {
        if (obj.key.endsWith(".json")) keys.push(obj.key);
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);

    const bucket = env.MEDIA_BUCKET;
    await mapOpsAccounts(keys, 20, async (key) => {
      try {
        const obj = await bucket.get(key);
        if (!obj) return;
        const parsed = (await obj.json()) as Partial<StoredSignupSource> | null;
        const tenantId = typeof parsed?.tenantId === "string" && parsed.tenantId.trim()
          ? parsed.tenantId.trim()
          : key.slice(SIGNUP_SOURCE_PREFIX.length, -".json".length);
        const normalized = normalizeSignupSource(parsed?.source);
        if (!tenantId || !normalized) return;
        out.set(tenantId, {
          tenantId, source: normalized,
          recordedAt: typeof parsed?.recordedAt === "number" && Number.isFinite(parsed.recordedAt)
            ? parsed.recordedAt : Date.now(),
        });
      } catch {
        // Skip unreadable objects.
      }
    });
  } catch {
    // Non-fatal; return whatever was loaded
  }
  return out;
}

/**
 * Read the legacy R2 infra-credit record. Infra credit now lives in TenantDO SQLite (`infra_credit`); this reader
 * exists only for TenantDO's one-time import of the record a tenant had before that move. It THROWS on an R2 failure:
 * the importer must retry rather than start the tenant at $0.
 */
export async function readLegacyInfraCredit(env: Env, tenantId: string): Promise<InfraCreditRecord | null> {
  const cleanId = tenantId.trim();
  if (!cleanId || !env.MEDIA_BUCKET) return null;
  const obj = await env.MEDIA_BUCKET.get(infraCreditKey(cleanId));
  if (!obj) return null;
  const parsed = (await obj.json()) as Partial<InfraCreditRecord> | null;
  if (!parsed || typeof parsed !== "object") return null;
  const grantedUsd = Number(parsed.grantedUsd ?? 0);
  const usedUsd = Number(parsed.usedUsd ?? 0);
  const remainingUsd = Number(parsed.remainingUsd ?? Math.max(0, grantedUsd - usedUsd));
  return {
    tenantId: cleanId,
    grantedUsd: Number.isFinite(grantedUsd) ? roundUsd(grantedUsd) : 0,
    usedUsd: Number.isFinite(usedUsd) ? roundUsd(usedUsd) : 0,
    remainingUsd: Number.isFinite(remainingUsd) ? roundUsd(Math.max(0, remainingUsd)) : 0,
    note: typeof parsed.note === "string" ? parsed.note : null,
    createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : Date.now(),
    updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
    grantRefs: Array.isArray(parsed.grantRefs) ? parsed.grantRefs.filter((r): r is string => typeof r === "string") : [],
    settledRefs: Array.isArray(parsed.settledRefs) ? parsed.settledRefs.filter((r): r is string => typeof r === "string") : [],
  };
}

export async function mapOpsAccounts<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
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

export const opsIntegerParam = Effect.fnUntraced(function*(raw: string | null, name: string, fallback: number, min: number, max: number) {
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return yield* new BadRequestError({ code: "invalid_request", message: `\`${name}\` must be an integer from ${min} to ${max}` });
  }
  return value;
});

export function isOpsId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.:@-]{1,200}$/.test(value);
}

export const opsIdParam = Effect.fnUntraced(function*(raw: string | null, name: string) {
  const value = raw?.trim();
  if (!isOpsId(value)) return yield* new BadRequestError({ code: "invalid_request", message: `\`${name}\` must be an id` });
  return value;
});
