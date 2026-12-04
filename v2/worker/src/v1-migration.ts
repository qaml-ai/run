// v1 -> v2 account migration (claimed once, at a verified console sign-in or by an operator).
//
// The one-time export of the retired v1 control database lives in MEDIA_BUCKET under `ops/v1-export/`: one JSON per
// v1 tenant (`<v1tenant>.json`) and `index.json`, which maps identity keys to v1 tenants and gives each tenant's
// status (`eligible`, `excluded` for abuse, `premigrated` for accounts moved by hand on 2026-11-29, `operator` for
// operator-made test tenants). See docs/V1_MIGRATION.md.
//
// A claim is a `v1_migrations` row in the console-accounts DO, written compare-and-set: the first v2 tenant to claim a
// v1 tenant owns it for good. Everything applied is keyed deterministically (credit refIds, definition slugs, agent
// keys and schedule ids) and created only when absent, so a retry is a no-op and nothing the person made in
// v2 is overwritten. Nothing is substituted silently: a v1 model with no v2 equivalent keeps its definition with
// `modelNeedsChoosing`, and its agents wait for a model instead of getting the default.

import * as Schema from "effect/Schema";
import { getAgentStub } from "./agent-do.ts";
import {
  CONSOLE_ACCOUNTS_DO_NAME,
  getTenantStub,
  type V1MigrationClaim,
  type V1MigrationNoticeEntry,
} from "./tenant-do.ts";
import type { Env } from "./types.ts";
import {
  decodeV1ExportIndex,
  decodeV1ExportTenant,
  planV1Migration,
  V1_EXPORT_INDEX_KEY,
  V1_EXPORT_PREFIX,
  V1_GRANT_CAP_USD,
  type V1ExportIndex,
  type V1ExportTenant,
  type V1Match,
  type V1MigrationPlan,
} from "./v1-migration-plan.ts";

export * from "./v1-migration-plan.ts";

const INDEX_CACHE_MS = 60_000;

// ---- Loading ----

let indexCache = new WeakMap<R2Bucket, { at: number; index: V1ExportIndex | null }>();
export function resetV1MigrationCacheForTest(): void {
  indexCache = new WeakMap();
}

export function v1MigrationEnabled(env: Pick<Env, "V1_MIGRATION">): boolean {
  return env.V1_MIGRATION === "claim";
}

function decodeWithMessage<A>(decode: (raw: unknown) => A, raw: unknown, message: string): A {
  try {
    return decode(raw);
  } catch (cause) {
    throw new Error(message, { cause });
  }
}

/** The identity index, or null when no export is present. Read errors throw: a claim must not guess. */
export async function loadV1ExportIndex(env: Env): Promise<V1ExportIndex | null> {
  const bucket = env.MEDIA_BUCKET;
  if (!bucket) return null;
  const cached = indexCache.get(bucket);
  if (cached && Date.now() - cached.at < INDEX_CACHE_MS) return cached.index;
  const object = await bucket.get(V1_EXPORT_INDEX_KEY);
  const index = object ? decodeWithMessage(decodeV1ExportIndex, await object.text(), "v1 export index has an unknown shape") : null;
  indexCache.set(bucket, { at: Date.now(), index });
  return index;
}

export async function loadV1ExportTenant(env: Env, v1Tenant: string): Promise<V1ExportTenant | null> {
  const bucket = env.MEDIA_BUCKET;
  if (!/^[A-Za-z0-9_.@-]{1,200}$/.test(v1Tenant) || !bucket) return null;
  const object = await bucket.get(`${V1_EXPORT_PREFIX}${v1Tenant}.json`);
  if (!object) return null;
  const message = `v1 export for ${v1Tenant} has an unknown shape`;
  const record = decodeWithMessage(decodeV1ExportTenant, await object.text(), message);
  if (record.v1Tenant !== v1Tenant) throw new Error(message);
  return record;
}

// ---- Applying ----

export type FetchSelf = (request: Request) => Promise<Response>;

export interface V1ApplyResult {
  credit: { paidUsd: number; grantUsd: number; grantSkipped: string | null };
  definitions: number;
  agents: number;
  schedules: number;
}

const decodeCreatedAgent = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

/** Applies `plan` to `v2Tenant`. Every step creates only what is absent, so a repeat is a no-op. */
async function applyV1MigrationPlan(env: Env, v2Tenant: string, plan: V1MigrationPlan, fetchSelf: FetchSelf): Promise<V1ApplyResult> {
  const tenant = getTenantStub(env, v2Tenant);
  const result: V1ApplyResult = { credit: { paidUsd: 0, grantUsd: 0, grantSkipped: null }, definitions: 0, agents: 0, schedules: 0 };

  for (const definition of plan.definitions) {
    if (!(await tenant.getDefinition(definition.slug))) {
      await tenant.upsertDefinition(definition.slug, definition.config);
    }
    result.definitions++;
  }

  const agentIds = new Map<string, string>();
  for (const agent of plan.agents) {
    if (!agent.input) continue;
    const existing = await tenant.resolveAgent(agent.key);
    if (existing) {
      agentIds.set(agent.key, existing.id);
      result.agents++;
      continue;
    }
    // Dispatch through the Worker's agent route in-process so creation follows the normal provisioning path.
    const response = await fetchSelf(new Request(`https://v1-migration.internal/v2/agents/${encodeURIComponent(agent.key)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Admin-Key": env.ADMIN_SECRET ?? "", "X-Tenant-Id": v2Tenant },
      body: JSON.stringify(agent.input),
    }));
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`v1 migration: creating agent ${agent.key} failed (${response.status}): ${text.slice(0, 300)}`);
    }
    const { id } = decodeWithMessage(
      decodeCreatedAgent, await response.json(), `v1 migration: creating agent ${agent.key} returned an invalid id`,
    );
    agentIds.set(agent.key, id);
    result.agents++;
  }

  for (const schedule of plan.schedules) {
    const agentId = agentIds.get(schedule.agentKey);
    const { body } = schedule;
    if (!body || !agentId) continue;
    const stub = getAgentStub(env, agentId);
    const { schedules } = await stub.listSchedules();
    if (!schedules.some(existing => existing.id === schedule.id)) await stub.createSchedule(body);
    result.schedules++;
  }

  if (plan.credit.paidUsd > 0 || plan.credit.grantUsd > 0) {
    const credit = await tenant.applyV1MigrationCredits({
      v1Tenant: plan.v1Tenant, paidUsd: plan.credit.paidUsd, grantUsd: plan.credit.grantUsd, grantCapUsd: V1_GRANT_CAP_USD,
    });
    result.credit = { paidUsd: credit.paidUsd, grantUsd: credit.grantUsd, grantSkipped: credit.grantSkipped };
  }
  return result;
}

function noticeEntry(plan: V1MigrationPlan, applied: V1ApplyResult): V1MigrationNoticeEntry {
  return {
    v1Tenant: plan.v1Tenant,
    at: Date.now(),
    creditUsd: Math.round((applied.credit.paidUsd + applied.credit.grantUsd) * 100) / 100,
    definitions: applied.definitions,
    agents: applied.agents,
    schedules: applied.schedules,
    channels: 0,
    modelsToChoose: [
      ...plan.definitions.filter(d => d.modelNeedsChoosing).map(d => `definition ${d.slug} (was ${d.modelNeedsChoosing})`),
      ...plan.agents.filter(a => a.waitingForModel).map(a => `agent ${a.key} (was ${a.waitingForModel})`),
    ],
    secretsToReenter: [
      ...plan.secretsToReenter,
      ...plan.channelsToRecreate.map(c => `Channel ${c.name} (${c.type}): recreate it in v2`),
      ...plan.webhooksToRecreate.map(w => `Webhook to ${w.host}: recreate it in v2`),
    ],
    providerKeys: plan.providerKeys,
  };
}

export interface V1ClaimOutcome {
  v1Tenant: string;
  matchedBy: string;
  /** migrated: applied now; already: done before for this tenant; elsewhere: owned by another v2 tenant; busy: another attempt holds the lease. */
  result: "migrated" | "already" | "elsewhere" | "busy" | "excluded" | "premigrated" | "operator" | "missing";
  applied?: V1ApplyResult;
}

/**
 * Claims each matched v1 tenant for `v2Tenant`, exactly once, and applies it. An apply failure releases the lease and
 * throws, so the next sign-in retries; already-applied steps are skipped then.
 */
export async function claimV1Migrations(env: Env, input: { v2Tenant: string; matches: V1Match[]; fetchSelf: FetchSelf }): Promise<V1ClaimOutcome[]> {
  const directory = getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME);
  const outcomes: V1ClaimOutcome[] = [];
  for (const match of input.matches) {
    if (match.status === "operator") { outcomes.push({ v1Tenant: match.v1Tenant, matchedBy: match.matchedBy, result: "operator" }); continue; }
    const claim: V1MigrationClaim = await directory.claimV1Migration({
      v1Tenant: match.v1Tenant,
      v2Tenant: input.v2Tenant,
      matchedBy: match.matchedBy,
      disposition: match.status === "excluded" ? "excluded" : match.status === "premigrated" ? "premigrated" : "migrate",
      premigratedTo: match.premigratedTo ?? null,
    });
    const base = { v1Tenant: match.v1Tenant, matchedBy: match.matchedBy };
    if (claim.state === "excluded") { outcomes.push({ ...base, result: "excluded" }); continue; }
    if (claim.state === "manual") { outcomes.push({ ...base, result: "premigrated" }); continue; }
    if (claim.v2Tenant !== input.v2Tenant) { outcomes.push({ ...base, result: "elsewhere" }); continue; }
    if (claim.state === "done") { outcomes.push({ ...base, result: "already" }); continue; }
    if (!claim.apply) { outcomes.push({ ...base, result: "busy" }); continue; }
    const owner = { v1Tenant: match.v1Tenant, v2Tenant: input.v2Tenant };
    try {
      const record = await loadV1ExportTenant(env, match.v1Tenant);
      if (!record) throw new Error(`v1 export for ${match.v1Tenant} is missing`);
      const plan = await planV1Migration(record, env);
      const applied = await applyV1MigrationPlan(env, input.v2Tenant, plan, input.fetchSelf);
      await getTenantStub(env, input.v2Tenant).recordV1MigrationNotice(noticeEntry(plan, applied));
      await directory.completeV1Migration({ ...owner, summary: applied });
      outcomes.push({ ...base, result: "migrated", applied });
    } catch (error) {
      try {
        await directory.releaseV1MigrationLease(owner);
      } catch {
        // Keep the original migration failure. The lease expires independently.
      }
      throw error;
    }
  }
  return outcomes;
}
