import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { Hono } from "hono";
import { DAY_MS, parseAdminWindow, utcDate } from "../../shared/ops-types.ts";
import type { AdminAccountDetail, AdminAcquisition, AdminSignals } from "../../shared/ops-types.ts";
import type { Env } from "../worker/src/types.ts";
import type { OpsRegisteredTenant, TenantOpsSnapshot } from "../worker/src/tenant-do.ts";
import {
  loadV1OpsHistory,
  mergeV1OpsHistory,
  mergeV1SignupSources,
  resetV1OpsHistoryCacheForTest,
  sliceV1OpsTenant,
  V1_OPS_HISTORY_R2_KEY,
  type V1OpsHistoryArchive,
  type V1OpsHistoryTenant,
} from "../worker/src/ops-v1-history.ts";

// Only replace DO class modules: their routing helpers still use the supplied
// namespaces, while the production collectors, aggregators and HTTP routes run.
// This keeps these tests local without loading the unrelated agent engine.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier === "./agent-do.ts" || specifier === "./tenant-do.ts") && context.parentURL?.includes("/worker/src/")) {
      const agent = specifier === "./agent-do.ts";
      const source = `export function ${agent ? "getAgentStub" : "getTenantStub"}(env, id) {
        const ns = env.${agent ? "AGENT_DO" : "TENANT_DO"};
        return ns.get(ns.idFromName(id));
      }`;
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const ops = await import("../worker/src/ops-api.ts");
hooks.deregister();

const NOW = Date.parse("2026-11-28T12:00:00Z");
const CUTOFF = Date.parse("2026-11-22T00:40:46Z");
const ago = (days: number) => NOW - days * DAY_MS;
const day = (days: number) => utcDate(ago(days));
const window = parseAdminWindow("30", NOW);
const opts = { currentFromMs: window.from, currentUntilMs: window.until, previousFromMs: window.previousFrom };

function tenant(id: string, daysAgo = 20, signIn: OpsRegisteredTenant["signIn"] = "github"): V1OpsHistoryTenant {
  const createdAt = ago(daysAgo);
  return {
    reg: { tenantId: id, name: id, kind: "self_serve", signIn, email: `${id}@example.com`, login: id, createdAt, updatedAt: createdAt },
    snapshot: {
      profile: { id, defaultModel: null, name: id, tier: "free", balanceUsd: 5, monthlyCapUsd: 100, concurrencyLimit: 2, rateLimitRpm: 60, browserSessionLimit: 20, createdAt, billingMode: "prepaid", hardMonthlyCap: false },
      busyAgents: 0, activeLeaseAgentIds: [], totalAgents: 0, agents: [], configuredModels: [], featureCounts: {},
      usageDaily: [], ledger: [], ledgerSummary: { purchasedUsd: 0, grantedUsd: 5, refundedUsd: 0, usageUsd: 0, firstTopupAt: null },
      providers: [], channels: [], counts: { apiKeys: 0, definitions: 0, repos: 0, webhooks: 0, channels: 0 },
      topAgentUsage: [], agentsRanCurrent: 0, agentsRanPrevious: 0, endUsersCurrent: 0, endUsersPrevious: 0,
    },
  };
}

function usage(daysAgo: number, runsCount: number, model = "mock/echo"): TenantOpsSnapshot["usageDaily"][number] {
  return { day: day(daysAgo), model, runsCount, ownKeyRuns: 1, inputTokens: runsCount * 10, outputTokens: runsCount * 2, vmMs: runsCount * 100, costUsd: runsCount / 10 };
}

function purchase(t: V1OpsHistoryTenant, daysAgo: number, amount: number, refId = `${t.reg.tenantId}-${daysAgo}`): void {
  if (!refId.startsWith("starter_grant:")) refId = `stripe:${refId}`;
  t.snapshot.ledger.push({ id: `ledger-${refId}`, refId, kind: amount < 0 ? "refund" : "purchase", amountUsd: amount, note: null, createdAt: ago(daysAgo) });
  if (amount < 0) t.snapshot.ledgerSummary.refundedUsd += -amount;
  else {
    t.snapshot.ledgerSummary.purchasedUsd += amount;
    t.snapshot.ledgerSummary.firstTopupAt = Math.min(t.snapshot.ledgerSummary.firstTopupAt ?? Infinity, ago(daysAgo));
  }
}

function archive(tenants: V1OpsHistoryTenant[] = []): V1OpsHistoryArchive {
  return { version: 1, exportedAt: NOW, cutoffAt: CUTOFF, sourceSnapshot: "camelai-agent-runtime-control-final-retirement", tenants };
}

function bucketFor(value: unknown, compressed = false) {
  const records = new Map<string, Uint8Array>();
  const encode = (v: unknown) => compressed ? gzipSync(JSON.stringify(v)) : new TextEncoder().encode(JSON.stringify(v));
  if (value !== undefined) records.set(V1_OPS_HISTORY_R2_KEY, encode(value));
  const reads: string[] = [];
  const bucket = {
    async get(key: string) {
      reads.push(key);
      const bytes = records.get(key);
      if (!bytes) return null;
      return {
        arrayBuffer: async () => Uint8Array.from(bytes).buffer,
        text: async () => new TextDecoder().decode(bytes),
        json: async () => JSON.parse(new TextDecoder().decode(bytes)),
        body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }),
      };
    },
    async list({ prefix = "" }: { prefix?: string } = {}) {
      return { objects: [...records.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })), truncated: false };
    },
    async put() { assert.fail("ops history reads must not write R2"); },
  };
  return { bucket: bucket as unknown as R2Bucket, records, reads };
}

function environment(live: V1OpsHistoryTenant[] = [], media?: R2Bucket, registryError = false) {
  const snapshotReads: string[] = [];
  const abuseReads:string[]=[];
  const env = {
    ADMIN_SECRET: "local-archive-test-admin",
    OPS_REPORT_SOURCE: "live",
    VAULT_SECRET: "local-archive-test-vault",
    ...(media ? { MEDIA_BUCKET: media } : {}),
    TENANT_DO: {
      idFromName(id: string) { return id; },
      get(id: string) {
        return new Proxy({
          async listOpsTenants() {
            if (registryError) throw new Error("local simulated registry failure");
            return live.map((t) => t.reg);
          },
          async getOpsSnapshot() { snapshotReads.push(id); return live.find((t) => t.reg.tenantId === id)?.snapshot ?? null; },
          async getProfile() { return live.find((t) => t.reg.tenantId === id)?.snapshot.profile ?? null; },
          async getInfraCredit() { return null; },
          async getFundingHeadroom() { return null; },
          async listOpsAudit() { return []; },
          async openBrowserSessions() { return { open: 0, limit: 2 }; },
          async getAbuseStatus() {
            abuseReads.push(id);
            assert.ok(live.some(tenant=>tenant.reg.tenantId===id),"abuse status is read only for an existing live tenant");
            return {
              verified:true,provider:"github",eligible:false,exemption:"account_age",suspended:false,reason:null,suspendedAt:null,autoSuspendMode:"log",
              usage:{day:day(0),runs:0,vmMinutes:0,r2Bytes:0},
              quotas:{runsPerDay:200,vmMinutesPerDay:60,r2Bytes:1024**3},overrides:null,alerts:[],
            };
          },
        }, { get(target, key) { if (key in target) return target[key as keyof typeof target]; throw new Error(`Unexpected TenantDO operation: ${String(key)}`); } });
      },
    },
    AGENT_DO: { idFromName(id: string) { return id; }, get() { assert.fail("historical agents must not cause live AgentDO reads"); } },
  } as unknown as Env;
  return { env, snapshotReads, abuseReads };
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

function historyFixture(): V1OpsHistoryArchive {
  const github = tenant("historical-github", 20);
  github.snapshot.usageDaily = [usage(20, 2), usage(19, 3)];
  github.dailyAgentCounts = [{ day: day(20), agentsRan: 2, endUsers: 4 }, { day: day(19), agentsRan: 1, endUsers: 3 }];
  github.hadAgent = true;
  purchase(github, 18, 10);
  const google = tenant("historical-google", 10, "google");
  google.snapshot.usageDaily = [usage(10, 4), usage(8, 6)];
  google.dailyAgentCounts = [{ day: day(10), agentsRan: 3, endUsers: 7 }, { day: day(8), agentsRan: 2, endUsers: 5 }];
  purchase(google, 9, 20);
  purchase(google, 8, -2);
  const email = tenant("historical-email", 8, "email");
  email.hadAgent = true;
  const previous = tenant("historical-previous", 45, "google");
  previous.snapshot.usageDaily = [usage(44, 7)];
  previous.dailyAgentCounts = [{ day: day(44), agentsRan: 2, endUsers: 3 }];
  purchase(previous, 43, 30);
  const older = tenant("historical-older", 60, "email");
  older.snapshot.usageDaily = [usage(50, 8)];
  older.dailyAgentCounts = [{ day: day(50), agentsRan: 4, endUsers: 5 }];
  purchase(older, 49, 40);
  return archive([github, google, email, previous, older]);
}

test("missing, malformed and empty archives preserve existing ops results", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  resetV1OpsHistoryCacheForTest();
  const live = [tenant("live", 3)];
  const baseline = await ops.collectTenants(environment(live).env, 98, opts);
  assert.equal(await loadV1OpsHistory(environment().env), null);
  for (const value of [undefined, { version: 2, tenants: [] }, { ...archive(), tenants: [{}] }, archive()]) {
    const { bucket } = bucketFor(value);
    assert.deepEqual(await ops.collectTenants(environment(live, bucket).env, 98, opts), baseline);
  }
  assert.strictEqual(mergeV1OpsHistory(live, null, 98, opts, NOW), live);
  assert.strictEqual(mergeV1OpsHistory(live, archive(), 98, opts, NOW), live);
});

test("JSON and gzip archives cache for five minutes without leaking between buckets", async (t) => {
  let clock = NOW;
  t.mock.method(Date, "now", () => clock);
  resetV1OpsHistoryCacheForTest();
  const first = bucketFor(archive([tenant("plain")]));
  const second = bucketFor(archive([tenant("gzip")]), true);
  const loaded = await loadV1OpsHistory(environment([], first.bucket).env);
  assert.equal(loaded?.tenants[0]?.reg.tenantId, "plain");
  assert.strictEqual(await loadV1OpsHistory(environment([], first.bucket).env), loaded);
  assert.equal(first.reads.length, 1);
  assert.equal((await loadV1OpsHistory(environment([], second.bucket).env))?.tenants[0]?.reg.tenantId, "gzip");
  assert.equal(second.reads.length, 1);
  first.records.set(V1_OPS_HISTORY_R2_KEY, new TextEncoder().encode(JSON.stringify(archive([tenant("updated")]))));
  clock += 299_999;
  assert.strictEqual(await loadV1OpsHistory(environment([], first.bucket).env), loaded);
  clock += 1;
  assert.equal((await loadV1OpsHistory(environment([], first.bucket).env))?.tenants[0]?.reg.tenantId, "updated");
  assert.equal(first.reads.length, 2);
  first.records.set(V1_OPS_HISTORY_R2_KEY, new Uint8Array([0x1f, 0x8b, 0, 1]));
  resetV1OpsHistoryCacheForTest();
  assert.equal(await loadV1OpsHistory(environment([], first.bucket).env), null);
  const throwing = { get: async () => { throw new Error("local simulated R2 error"); } } as unknown as R2Bucket;
  assert.equal(await loadV1OpsHistory(environment([], throwing).env), null);
});

test("historical accounts populate growth, usage and revenue without live agent or credit liabilities", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const data = freeze(historyFixture());
  const { bucket } = bucketFor(data);
  const { env } = environment([], bucket);
  const collected = await ops.collectTenants(env, 98, opts);
  const tenants = collected.tenants;
  const growth = ops.buildGrowth(tenants, "30", NOW);
  assert.equal(growth.accounts, 5);
  assert.deepEqual(growth.tiles.signups, { current: 3, previous: 1 });
  assert.deepEqual(growth.tiles.activated, { current: 2, previous: 1 });
  assert.deepEqual(growth.funnel, { signed_up: 3, made_agent: 3, ran_model: 2, came_back: 2 });
  assert.deepEqual(growth.previous_funnel, { signed_up: 1, made_agent: 1, ran_model: 1, came_back: 1 });
  assert.deepEqual(growth.sign_in, { github: 1, google: 1, email: 1 });
  assert.deepEqual(growth.tiles.weekly_active, { current: 0, previous: 1 });
  assert.equal(growth.daily.find((row) => row.date === day(20))?.active_new, 1);
  assert.equal(growth.daily.find((row) => row.date === day(19))?.active_returning, 1);
  assert.equal(growth.daily.at(-1)?.accounts, 5);
  assert.equal(growth.cohorts.reduce((sum, cohort) => sum + cohort.size, 0), 5);
  assert.ok(growth.cohorts.some((cohort) => cohort.active.some((count) => count > 0)));

  const usageReport = ops.buildUsage(tenants, [], "30", NOW);
  assert.deepEqual(usageReport.tiles.responses, { current: 15, previous: 15 });
  assert.deepEqual(usageReport.tiles.agents_ran, { current: 5, previous: 6 });
  assert.deepEqual(usageReport.tiles.end_users, { current: 11, previous: 8 });
  assert.equal(usageReport.tiles.live_agents, 0);
  assert.equal(usageReport.tiles.self_serve_live_agents, 0);
  assert.deepEqual(usageReport.configured_models, []);
  assert.deepEqual(usageReport.features, []);
  assert.deepEqual(usageReport.integrations, []);
  const revenue = ops.buildRevenue(tenants, "30", NOW);
  assert.deepEqual(revenue.tiles.revenue, { current: 30_000_000, previous: 70_000_000 });
  assert.deepEqual(revenue.tiles.refunds, { current: 2_000_000, previous: 0 });
  assert.deepEqual(revenue.tiles.buyers, { current: 2, previous: 2 });
  assert.equal(revenue.tiles.paying_accounts, 4);
  assert.equal(revenue.tiles.outstanding_purchased, 0);
  assert.equal(revenue.tiles.outstanding_free, 0);
  assert.equal(revenue.monthly.find((row) => row.month === "2026-10")?.amount, 70_000_000);
  assert.equal(revenue.monthly.find((row) => row.month === "2026-11")?.buyers, 2);

  const trend = ops.buildActivityTrend(tenants, 30, day(0), NOW);
  assert.equal(trend.daily.find((row) => row.date === day(19))?.returning_active, 1);
  const health = await ops.buildHealth(env, tenants, collected.registeredCount, collected.failedCount, "30", NOW);
  assert.equal(health.spend.window.current, 1.5);
  assert.equal(health.checks.find((check) => check.key === "v2_agents")?.value, "0 running");
  assert.equal(health.checks.find((check) => check.key === "tenants_registry")?.value, "0 / 0");
  assert.equal(health.checks.find((check) => check.key === "balance_health")?.value, "0");
});

test("model response metrics exclude auxiliary usage while preserving live and historical costs", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const metered = (daysAgo: number, responses: number, model: string, costUsd: number) =>
    ({ ...usage(daysAgo, responses, model), costUsd });
  const live = tenant("live-model-usage", 3);
  live.snapshot.usageDaily = [
    metered(1, 3, "openai/gpt-model", 1),
    metered(1, 4, "compaction:openai/gpt-model", 2),
    metered(2, 5, "image:resvg", 0),
    metered(2, 6, "speech:openai/tts", 3),
    metered(3, 7, "openai/gpt-realtime", 4),
    metered(31, 8, "web:search", 5),
    // The v1 classifier treated decision rows as model responses.
    metered(1, 1, "decision:openai/gpt-model", 20),
  ];
  const auxiliaryOnly = tenant("auxiliary-only", 3);
  auxiliaryOnly.snapshot.usageDaily = [metered(3, 9, "web:search", 6)];
  const historical = tenant("historical-model-usage", 50);
  historical.snapshot.usageDaily = [
    metered(7, 2, "anthropic/claude-model", 7),
    metered(7, 10, "compaction:anthropic/claude-model", 8),
    metered(8, 11, "transcription:openai/whisper", 9),
    metered(9, 12, "elevenlabs/voice", 10),
    metered(40, 4, "anthropic/claude-model", 11),
    metered(40, 13, "image:generator", 12),
    metered(7, 14, "exa/web_search", 13),
    metered(7, 15, "brave/web_search", 14),
    metered(7, 16, "xai/x_search", 15),
    metered(7, 17, "firecrawl/web_fetch", 16),
    metered(7, 18, "runtime/tool_search", 17),
    metered(7, 19, "computer:standard", 18),
    metered(7, 20, "another-provider/web_search", 19),
  ];
  const { bucket } = bucketFor(archive([historical]));
  const { env } = environment([live, auxiliaryOnly], bucket);
  const { tenants } = await ops.collectTenants(env, 98, opts);
  const report = ops.buildUsage(tenants, [], "30", NOW);

  assert.deepEqual(report.tiles.responses, { current: 6, previous: 4 });
  assert.deepEqual(report.tiles.self_serve_responses, { current: 6, previous: 4 });
  assert.deepEqual(report.tiles.active_accounts, { current: 2, previous: 1 });
  assert.equal(report.daily.reduce((sum, row) => sum + row.self_serve, 0), 6);
  assert.equal(report.daily.find((row) => row.date === day(2))?.self_serve, 0);
  assert.equal(report.daily.find((row) => row.date === day(7))?.self_serve, 2);
  const account = report.accounts.find((row) => row.tenant === live.reg.tenantId)!;
  assert.equal(account.responses, 4);
  assert.equal(account.active_days, 1);
  assert.deepEqual(account.models, ["openai/gpt-model", "decision:openai/gpt-model"]);
  assert.equal(account.cost, 30);
  assert.equal(report.accounts.find((row) => row.tenant === auxiliaryOnly.reg.tenantId)?.responses, 0);
  assert.equal(report.models.reduce((sum, row) => sum + row.responses, 0), 6);
  assert.equal(report.models.reduce((sum, row) => sum + row.cost, 0), 182);

  const detail = await ops.buildAccountDetail(env, historical.reg.tenantId, "30", NOW);
  assert.ok(detail);
  assert.equal(detail.usage.responses, 2);
  assert.equal(detail.usage.active_days, 1);
  assert.equal(detail.usage.cost, 146);
  assert.equal(detail.daily.reduce((sum, row) => sum + row.responses, 0), 2);
  assert.equal(detail.usage.models.reduce((sum, row) => sum + row.responses, 0), 2);
  assert.equal(detail.usage.models.reduce((sum, row) => sum + row.cost, 0), 146);
});

test("retired provider keys preserve legacy BYOK usage attribution without live integrations", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const old = tenant("old-byok");
  old.snapshot.providers = ["anthropic"];
  const row = usage(10, 4, "anthropic/claude-sonnet");
  delete row.ownKeyRuns;
  row.costUsd = 0;
  old.snapshot.usageDaily = [row];
  const { bucket } = bucketFor(archive([old]));
  const { env } = environment([], bucket);
  const result = await ops.collectTenants(env, 98, opts);
  assert.deepEqual(result.tenants[0]!.snapshot.providers, []);
  const health = await ops.buildHealth(env, result.tenants, result.registeredCount, result.failedCount, "30", NOW);
  assert.equal(health.spend.own_key_responses, 4);
  assert.equal(health.spend.platform_responses, 0);
  assert.deepEqual(ops.buildUsage(result.tenants, [], "30", NOW).integrations, []);
});

test("staff and operator archive accounts use the live tenant counting rules", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const staff = tenant("staff"); staff.reg.email = "person@camelai.com";
  const customStaff = tenant("custom-staff"); customStaff.reg.email = "person@internal.example";
  const reserve = tenant("reserve"); reserve.reg.kind = "operator_made";
  const normal = tenant("normal");
  normal.snapshot.agents.push({ id: "deleted-before-cutover", key: "old-agent", model: "mock/echo", repoId: null, branch: "main", definition: null, running: false, createdAt: normal.reg.createdAt, updatedAt: normal.reg.createdAt });
  const { bucket } = bucketFor(archive([staff, customStaff, reserve, normal]));
  const { env } = environment([], bucket);
  env.OPS_INTERNAL_DOMAINS = "camelai.com,qaml.ai,internal.example";
  env.APP_RUNTIME_CREDIT_TENANT_IDS = "reserve";
  const { tenants } = await ops.collectTenants(env, 98, opts);
  assert.equal(ops.buildGrowth(tenants, "30", NOW).accounts, 1);
  assert.equal(ops.buildGrowth(tenants, "30", NOW).funnel.made_agent, 1);
  assert.equal(tenants.find((item) => item.reg.tenantId === "reserve")?.kind, "operator");
  const mcp = ops.buildMcp(tenants, [{
    grantId: "local-grant", tenantId: "normal", clientId: "local-client", clientName: "Local Codex", clientKind: "codex",
    scope: "agents", email: normal.reg.email, login: normal.reg.login, createdAt: normal.reg.createdAt,
    usedAt: normal.reg.createdAt, revokedAt: null,
  }], "30", NOW);
  assert.equal(mcp.funnel.find((row) => row.kind === "codex")?.made_agent, 1);
  assert.equal(ops.buildUsage(tenants, [], "30", NOW).tiles.live_agents, 0);
});

test("daily distinct counts use a conservative maximum within each requested window", () => {
  const original = tenant("daily-counts");
  original.snapshot.agentsRanCurrent = 999;
  original.snapshot.usageDaily = [usage(90, 1), usage(60, 1), usage(7, 1), usage(6, 1)];
  original.dailyAgentCounts = [
    { day: day(20), agentsRan: 5, endUsers: 8 },
    { day: day(8), agentsRan: 3, endUsers: 9 },
    { day: day(2), agentsRan: 2, endUsers: 4 },
  ];
  const win = parseAdminWindow("7", NOW);
  const sliced = sliceV1OpsTenant(freeze(original), 60, { currentFromMs: win.from, currentUntilMs: win.until, previousFromMs: win.previousFrom }, NOW);
  assert.deepEqual(sliced.snapshot.usageDaily.map((row) => row.day), [day(60), day(7), day(6)]);
  assert.equal(sliced.snapshot.agentsRanCurrent, 2);
  assert.equal(sliced.snapshot.agentsRanPrevious, 3);
  assert.equal(sliced.snapshot.endUsersCurrent, 4);
  assert.equal(sliced.snapshot.endUsersPrevious, 9);
  assert.equal(original.snapshot.agentsRanCurrent, 999);
});

test("migrated tenants match by ID, normalized email, then provider/login without mutating live balances", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const live = [tenant("same", 3), tenant("email-live", 3), tenant("login-live", 3)];
  live[1]!.reg.email = " Email@Example.com ";
  live[2]!.reg.email = null; live[2]!.reg.login = " Alice "; live[2]!.reg.signIn = "google";
  const old = [tenant("same", 50), tenant("email-old", 40), tenant("login-old", 30, "google")];
  old[1]!.reg.email = "email@example.COM";
  old[2]!.reg.email = null; old[2]!.reg.login = "alice";
  old[0]!.hadAgent = true;
  old[0]!.snapshot.usageDaily = [usage(7, 5), usage(6, 4), usage(5, 6)];
  old[0]!.dailyAgentCounts = [{ day: day(7), agentsRan: 2, endUsers: 3 }];
  live[0]!.snapshot.usageDaily = [usage(7, 2), usage(6, 3), usage(5, 7)];
  live[0]!.snapshot.profile.balanceUsd = 17;
  live[0]!.snapshot.totalAgents = 2;
  live[0]!.snapshot.busyAgents = 1;
  live[0]!.snapshot.agentsRanCurrent = 3;
  live[0]!.snapshot.endUsersCurrent = 4;
  live[0]!.snapshot.ledgerSummary.usageUsd = 3;
  purchase(live[0]!, 3, 25, "shared-payment");
  purchase(live[0]!, 2, 5, "new-payment");
  purchase(old[0]!, 40, 25, "shared-payment");
  old[0]!.snapshot.ledger[0]!.id = "different-id-same-ref";
  purchase(old[0]!, 39, 5, "different-ref-same-id");
  old[0]!.snapshot.ledger[1]!.id = live[0]!.snapshot.ledger[1]!.id;
  purchase(old[0]!, 35, 10, "historical-payment");
  purchase(old[0]!, 34, -2, "historical-refund");
  old[0]!.snapshot.earliestUsageAt = ago(45);
  live[0]!.snapshot.earliestUsageAt = ago(3);
  const before = structuredClone(live);
  freeze(live); freeze(old);
  const merged = mergeV1OpsHistory(live, archive(old), 98, opts, NOW);
  assert.equal(merged.length, 3);
  assert.deepEqual(live, before);
  assert.deepEqual(merged.map((item) => item.reg.createdAt), [ago(50), ago(40), ago(30)]);
  const m = merged[0]!;
  assert.equal(m.snapshot.profile.createdAt, ago(50));
  assert.equal(m.snapshot.profile.balanceUsd, 17);
  assert.equal(m.snapshot.totalAgents, 2);
  assert.equal(m.snapshot.busyAgents, 1);
  assert.equal(m.snapshot.earliestUsageAt, ago(45));
  assert.equal(m.snapshot.agentsRanCurrent, 5);
  assert.equal(m.snapshot.endUsersCurrent, 7);
  assert.equal(m.snapshot.usageDaily.find((row) => row.day === day(7))?.runsCount, 7);
  assert.deepEqual(m.snapshot.usageDaily.find((row) => row.day === day(7)), {
    day: day(7), model: "mock/echo", runsCount: 7, ownKeyRuns: 2, inputTokens: 70, outputTokens: 14, vmMs: 700, costUsd: 0.7,
  });
  assert.equal(m.snapshot.usageDaily.find((row) => row.day === day(6))?.runsCount, 7);
  assert.equal(m.snapshot.usageDaily.find((row) => row.day === day(5))?.runsCount, 7);
  assert.equal(m.snapshot.ledger.length, 4);
  assert.equal(m.snapshot.ledgerSummary.purchasedUsd, 40);
  assert.equal(m.snapshot.ledgerSummary.refundedUsd, 2);
  assert.equal(m.snapshot.ledgerSummary.grantedUsd, 5);
  assert.equal(m.snapshot.ledgerSummary.usageUsd, 3);
  const { bucket } = bucketFor(archive(old));
  const hydrated = await ops.collectTenants(environment(live, bucket).env, 98, opts);
  const report = ops.buildRevenue(hydrated.tenants, "30", NOW);
  assert.equal(report.tiles.outstanding_free, 12_000_000);
  assert.equal(report.tiles.outstanding_purchased, 15_000_000);
  assert.equal(ops.buildGrowth(hydrated.tenants, "30", NOW).tiles.signups.current, 0);
});

test("exact IDs outrank identity matches; blank and non-self-serve identities do not merge", () => {
  const emailMatch = tenant("email-match"); emailMatch.reg.email = "shared@example.com";
  const exact = tenant("exact");
  const old = tenant("exact", 50); old.reg.email = "shared@example.com";
  const operator = tenant("operator-old"); operator.reg.email = emailMatch.reg.email; operator.reg.kind = "operator";
  const blank = tenant("blank-old"); blank.reg.email = " "; blank.reg.login = " ";
  const blankLive = tenant("blank-live"); blankLive.reg.email = ""; blankLive.reg.login = "";
  const merged = mergeV1OpsHistory([emailMatch, exact, blankLive], archive([old, operator, blank]), 98, opts, NOW);
  assert.equal(merged.length, 5);
  assert.equal(merged.find((item) => item.reg.tenantId === "exact")?.reg.createdAt, ago(50));
  assert.equal(merged.find((item) => item.reg.tenantId === "email-match")?.reg.createdAt, ago(20));
});

test("acquisition combines archived sources with live sources winning, including migrated IDs", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const old = tenant("old-source", 20);
  const live = tenant("live-source", 3); live.reg.email = old.reg.email;
  const email = tenant("email-source", 8, "email"); email.hadAgent = true;
  const data = archive([old, email]);
  data.signupSources = [
    { tenantId: old.reg.tenantId, source: { ref: "archived" }, recordedAt: old.reg.createdAt },
    { tenantId: email.reg.tenantId, source: { referrer: "example.org" }, recordedAt: email.reg.createdAt },
  ];
  const { bucket, records } = bucketFor(data);
  records.set(`ops/signup-sources/${live.reg.tenantId}.json`, new TextEncoder().encode(JSON.stringify({ tenantId: live.reg.tenantId, source: { ref: "live-campaign" }, recordedAt: live.reg.createdAt })));
  const sources = mergeV1SignupSources(new Map(), data, [live.reg]);
  assert.equal(sources.get(live.reg.tenantId)?.source.ref, "archived");
  const app = new Hono<{ Bindings: Env }>(); ops.registerOpsRoutes(app);
  const response = await app.request("https://local.test/v2/admin/ops/acquisition?days=30", { headers: { "X-Admin-Key": "local-archive-test-admin" } }, environment([live], bucket).env);
  assert.equal(response.status, 200);
  const report = await response.json() as AdminAcquisition;
  assert.equal(report.total.signups, 2);
  assert.equal(report.total.made_agent, 1);
  assert.ok(report.sources.some((row) => row.source === "live-campaign" && row.signups === 1));
  assert.ok(report.sources.some((row) => row.source === "example.org" && row.signups === 1));
  assert.ok(!report.sources.some((row) => row.source === "archived"));
});

test("acquisition matches original live identities before historical fields fill missing email", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const liveA = tenant("live-a", 3); liveA.reg.email = null;
  const liveB = tenant("live-b", 3); liveB.reg.email = "shared@example.com";
  const oldA = tenant("live-a", 20); oldA.reg.email = "shared@example.com";
  const oldC = tenant("old-c", 10); oldC.reg.email = "shared@example.com";
  const data = archive([oldA, oldC]);
  data.signupSources = [
    { tenantId: oldA.reg.tenantId, source: { ref: "source-a" }, recordedAt: oldA.reg.createdAt },
    { tenantId: oldC.reg.tenantId, source: { ref: "source-c" }, recordedAt: oldC.reg.createdAt },
  ];
  const { bucket } = bucketFor(data);
  const { env } = environment([liveA, liveB], bucket);
  const app = new Hono<{ Bindings: Env }>(); ops.registerOpsRoutes(app);
  const response = await app.request("https://local.test/v2/admin/ops/acquisition?days=30", { headers: { "X-Admin-Key": env.ADMIN_SECRET } }, env);
  assert.equal(response.status, 200);
  const report = await response.json() as AdminAcquisition;
  assert.equal(report.total.signups, 2);
  assert.deepEqual(report.sources.map((row) => [row.source, row.signups]).sort(), [["source-a", 1], ["source-c", 1]]);
});

test("historical starter grants do not change migrated accounts' live credit liability", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const live = tenant("grant-migration", 3);
  live.snapshot.profile.balanceUsd = 10;
  live.snapshot.ledgerSummary.usageUsd = 1;
  const old = tenant("grant-migration", 20);
  old.snapshot.ledgerSummary.grantedUsd = 0;
  purchase(old, 20, 5, "starter_grant:legacy");
  old.snapshot.ledger[0]!.kind = "topup";
  const before = await ops.collectTenants(environment([live]).env, 98, opts);
  const { bucket } = bucketFor(archive([old]));
  const after = await ops.collectTenants(environment([live], bucket).env, 98, opts);
  const beforeRevenue = ops.buildRevenue(before.tenants, "30", NOW);
  const afterRevenue = ops.buildRevenue(after.tenants, "30", NOW);
  assert.equal(afterRevenue.tiles.outstanding_free, beforeRevenue.tiles.outstanding_free);
  assert.equal(afterRevenue.tiles.outstanding_purchased, beforeRevenue.tiles.outstanding_purchased);
  assert.equal(afterRevenue.tiles.revenue.current, 0);
  assert.equal(after.tenants[0]!.snapshot.profile.balanceUsd, 10);
});

test("historical account links resolve canonical live IDs while exact IDs retain priority", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const canonical = tenant("canonical", 3); canonical.reg.email = "shared@example.com";
  canonical.snapshot.profile.balanceUsd = 19;
  const exact = tenant("exact-id", 3); exact.snapshot.profile.balanceUsd = 31;
  const oldExact = tenant("exact-id", 50); oldExact.reg.email = "shared@example.com";
  const alias = tenant("old-alias", 20); alias.reg.email = "shared@example.com";
  purchase(oldExact, 40, 40);
  purchase(alias, 15, 15);
  const { bucket } = bucketFor(archive([oldExact, alias]));
  const { env,abuseReads } = environment([canonical, exact], bucket);
  const app = new Hono<{ Bindings: Env }>(); ops.registerOpsRoutes(app);
  const get = async (id: string) => {
    const response = await app.request(`https://local.test/v2/admin/ops/account?tenant=${id}&days=30`, { headers: { "X-Admin-Key": env.ADMIN_SECRET } }, env);
    assert.equal(response.status, 200);
    return await response.json() as AdminAccountDetail;
  };
  const canonicalDetail = await get("canonical");
  const aliasDetail = await get("old-alias");
  assert.deepEqual(aliasDetail, canonicalDetail);
  assert.equal(aliasDetail.account.tenant, "canonical");
  assert.equal(aliasDetail.account.balance, 19_000_000);
  assert.equal(aliasDetail.account.purchased, 15_000_000);
  const exactDetail = await get("exact-id");
  assert.equal(exactDetail.account.tenant, "exact-id");
  assert.equal(exactDetail.account.balance, 31_000_000);
  assert.equal(exactDetail.account.purchased, 40_000_000);
  assert.equal(exactDetail.account.signed_up_at, new Date(ago(50)).toISOString());
  assert.deepEqual(abuseReads,["canonical","canonical","exact-id"]);
});

test("account route falls back to historical tenants and keeps unknown accounts at 404", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const old = historyFixture().tenants[0]!;
  old.snapshot.totalAgents = 1;
  old.snapshot.agents = [{ id: "retired-agent", key: "retired", model: "mock/echo", repoId: null, branch: "main", definition: null, running: true, createdAt: ago(20), updatedAt: ago(19) }];
  old.snapshot.busyAgents = 1;
  const { bucket } = bucketFor(archive([old]));
  const { env, snapshotReads,abuseReads } = environment([], bucket);
  const app = new Hono<{ Bindings: Env }>(); ops.registerOpsRoutes(app);
  const response = await app.request(`https://local.test/v2/admin/ops/account?tenant=${old.reg.tenantId}&days=30`, { headers: { "X-Admin-Key": env.ADMIN_SECRET } }, env);
  assert.equal(response.status, 200);
  const detail = await response.json() as AdminAccountDetail;
  assert.equal(detail.account.tenant, old.reg.tenantId);
  assert.equal(detail.account.kind, "self_serve");
  assert.equal(detail.account.signed_up_at, new Date(old.reg.createdAt).toISOString());
  assert.equal(detail.account.balance, 0);
  assert.equal(detail.account.busy_agents, 0);
  assert.equal(detail.account.purchased, 10_000_000);
  assert.equal(detail.usage.responses, 5);
  assert.equal(detail.live_agents, 0);
  assert.deepEqual(detail.agents, []);
  assert.deepEqual(snapshotReads, [], "historical account reads must not initialize a TenantDO");
  assert.deepEqual(abuseReads,[],"historical account reads must not initialize abuse state");
  const unknown = await app.request("https://local.test/v2/admin/ops/account?tenant=missing", { headers: { "X-Admin-Key": env.ADMIN_SECRET } }, env);
  assert.equal(unknown.status, 404);
});

test("account credit left includes remaining Luna credit in the same units as outstanding free credit", async () => {
  const live = tenant("starter");
  live.snapshot.starterCredit = { grantedUsd: 1, usedUsd: 0.25, remainingUsd: 0.75, allowedModel: "azure/gpt-6-luna" };
  const detail = await ops.buildAccountDetail(environment([live]).env, "starter", "30", NOW);
  assert.equal(detail!.account.balance, 5_750_000);
});

test("account registry outages preserve live balances and agent counts for archived identities", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const live = tenant("registry-outage", 3);
  live.snapshot.profile.balanceUsd = 22;
  live.snapshot.totalAgents = 2;
  live.snapshot.busyAgents = 1;
  const old = tenant("registry-outage", 50);
  const { bucket } = bucketFor(archive([old]));
  const { env, snapshotReads,abuseReads } = environment([live], bucket, true);
  const detail = await ops.buildAccountDetail(env, live.reg.tenantId, "30", NOW);
  assert.ok(detail);
  assert.equal(detail.account.balance, 22_000_000);
  assert.equal(detail.live_agents, 2);
  assert.equal(detail.account.busy_agents, 1);
  assert.deepEqual(snapshotReads, [live.reg.tenantId]);
  assert.deepEqual(abuseReads,[live.reg.tenantId]);
});

test("ops revenue, buyers and product signals exclude manual and migration topups", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const account = tenant("funding-classification", 2);
  purchase(account, 1, 10);
  for (const [refId, amountUsd, kind] of [
    ["ops:adjustment", 10, "topup"],
    ["migration:balance", 10, "purchase"],
    ["purchase:cs_live_legacy", 5.1, "topup"],
  ] as const) {
    account.snapshot.ledger.push({ id: refId, refId, amountUsd, kind, note: null, createdAt: ago(1) });
    account.snapshot.ledgerSummary.purchasedUsd += amountUsd;
  }
  account.snapshot.profile.balanceUsd = 40.1;
  const { tenants } = await ops.collectTenants(environment([account]).env, 98, opts);
  const revenue = ops.buildRevenue(tenants, "30", NOW);
  assert.equal(revenue.tiles.revenue.current, 10_000_000);
  assert.equal(revenue.tiles.buyers.current, 1);
  assert.equal(revenue.tiles.first_purchases.current, 1);
  assert.equal(revenue.daily.find((row) => row.date === day(1))?.purchases, 1);
  assert.equal(revenue.free_credit.given, 30_100_000);

  const { env } = environment([account]);
  const app = new Hono<{ Bindings: Env }>(); ops.registerOpsRoutes(app);
  const response = await app.request(`https://local.test/v2/admin/ops/product-signals?start_date=${day(2)}&end_date=${day(0)}&time_zone=UTC`, { headers: { "X-Admin-Key": env.ADMIN_SECRET } }, env);
  assert.equal(response.status, 200);
  const report = await response.json() as AdminSignals;
  assert.equal(report.summary.payments, 1);
  assert.equal(report.summary.amount_minor, 1000);
});

test("image:resvg renders do not inflate ops health, revenue, provider responses, or out-of-credit alerts", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const renderOnly = tenant("svg-render-only", 5);
  renderOnly.snapshot.profile.balanceUsd = 0;
  renderOnly.snapshot.usageDaily.push(
    { day: day(1), model: "image:resvg", runsCount: 15, ownKeyRuns: 0, inputTokens: 0, outputTokens: 0, vmMs: 420, costUsd: 0 },
    { day: day(0), model: "image:resvg:failed:invalid_svg", runsCount: 3, ownKeyRuns: 0, inputTokens: 0, outputTokens: 0, vmMs: 50, costUsd: 0 },
  );

  const { env } = environment([renderOnly]);
  const collected = await ops.collectTenants(env, 98, opts);
  const health = await ops.buildHealth(env, collected.tenants, collected.registeredCount, collected.failedCount, "30", NOW);
  assert.equal(health.spend.platform_responses, 0);
  assert.equal(health.spend.own_key_responses, 0);
  assert.deepEqual(health.spend.by_provider, []);
  assert.deepEqual(health.spend.top_accounts, []);
  const balanceCheck = health.checks.find((c) => c.key === "balance_health");
  assert.equal(balanceCheck?.status, "ok");
  assert.equal(balanceCheck?.value, "0");

  const revenue = ops.buildRevenue(collected.tenants, "30", NOW);
  const freeRow = revenue.free_credit.rows.find((r) => r.tenant === renderOnly.reg.tenantId);
  assert.ok(freeRow, "render-only account with starter grant appears in free_credit rows");
  assert.equal(freeRow.responses, 0);
  assert.equal(freeRow.active_days, 0);
  assert.equal(freeRow.last_active, null);
});
