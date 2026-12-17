import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { Env } from "../worker/src/types.ts";

// Customer health's pure parts, the hourly alert against stub DOs, and the alert dedupe on the real TenantDO.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: "data:text/javascript,export class WorkflowEntrypoint {} export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class WorkerEntrypoint {} export class RpcTarget {}" };
    }
    return nextResolve(specifier, context);
  },
});
const ch = await import("../worker/src/customer-health.ts");
const nca = await import("../worker/src/new-customer-alerts.ts");
const { opsAlertCheck, probeOpsAlertReceivers } = await import("../worker/src/ops-api.ts");
const { memoryOutbox } = await import("../worker/src/email/outbox.ts");
const { abuseControls, deliverAbuseAlerts } = await import("../worker/src/tenant/abuse.ts");
const { deliverWebhookMessage, OPS_ALERT_NO_RECEIVER, sendOpsAlertTest } = await import("../worker/src/webhooks.ts");
const { OPS_ALERT_EVENT_TYPES } = await import("../worker/src/ops-alert-events.ts");
const { TenantDO } = await import("../worker/src/tenant-do.ts");
const { recordFirstApiKeyRun } = await import("../worker/src/tenant/accounts.ts");
type Tenant = import("../worker/src/tenant/context.ts").Tenant;
hooks.deregister();

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-02T12:00:00Z");

type Run = { id: string; startedAt: number; status: string; errorCode: string | null; lastToolFailed: boolean };
const run = (id: string, at: number, status: string, errorCode: string | null = null, lastToolFailed = false): Run =>
  ({ id, startedAt: at, status, errorCode, lastToolFailed });

function agentStats(tenantId: string, runs: Run[], extra: Partial<{ tools: Record<string, { calls: number; failed: number }>; costUsd: number }> = {}) {
  const byStatus: Record<string, number> = {};
  const failedByCode: Record<string, number> = {};
  for (const r of runs) {
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    if (r.status === "failed") failedByCode[r.errorCode ?? "unknown"] = (failedByCode[r.errorCode ?? "unknown"] ?? 0) + 1;
  }
  const after = runs.filter((r) => r.lastToolFailed);
  return {
    tenantId,
    byStatus,
    failedByCode,
    tools: extra.tools ?? {},
    endedAfterToolFailure: { runs: after.length, failed: after.filter((r) => r.status === "failed").length },
    costUsd: extra.costUsd ?? 0,
    activeDays: [...new Set(runs.map((r) => new Date(r.startedAt).toISOString().slice(0, 10)))].sort(),
    firstRunAt: runs.length ? Math.min(...runs.map((r) => r.startedAt)) : null,
    lastRunAt: runs.length ? Math.max(...runs.map((r) => r.startedAt)) : null,
    first: [...runs].sort((a, b) => a.startedAt - b.startedAt).slice(0, 10),
    recent: [...runs].sort((a, b) => a.startedAt - b.startedAt).slice(-10),
  };
}

const who = (over: Partial<import("../worker/src/customer-health.ts").AccountIdentity> = {}) => ({
  tenantId: "tnt_a", name: "alice", kind: "self_serve" as const, signIn: "github" as const, staff: false, signedUpAt: NOW - 3 * DAY, ...over,
});

test("two agents merge into one account: counts, codes, tools per name, ordering of first and newest runs", () => {
  const stats = ch.emptyRunStats();
  ch.mergeAgentStats(stats, agentStats("tnt_a", [
    run("r1", NOW - 3 * DAY, "failed", "missing_provider_key"),
    run("r3", NOW - 2 * DAY, "completed", null, true),
  ], { tools: { bash: { calls: 3, failed: 1 } }, costUsd: 0.25 }));
  ch.mergeAgentStats(stats, agentStats("tnt_a", [
    run("r2", NOW - 3 * DAY + 1000, "failed", "max_steps_exceeded"),
    run("r4", NOW - 2 * DAY + 1000, "running"),
  ], { tools: { bash: { calls: 1, failed: 1 }, web_search: { calls: 2, failed: 0 } }, costUsd: 0.5 }));
  const h = ch.toCustomerHealth(who(), stats, { listed: 2, with_runs: 2, truncated: false }, null, 30, NOW);
  assert.deepEqual(h.runs, { total: 4, completed: 1, failed: 2, cancelled: 0, open: 1, completion_rate: 0.3333, failure_rate: 0.6667, cancelled_rate: 0 });
  assert.deepEqual(h.agents, { listed: 2, with_runs: 2, read: 2, ever_succeeded: 1, truncated: false }, "an older AgentDO's completed count stands in");
  assert.equal(h.first_api_run, null);
  assert.deepEqual(h.failed_by_code, [{ code: "max_steps_exceeded", runs: 1 }, { code: "missing_provider_key", runs: 1 }]);
  assert.deepEqual(h.tools, [{ name: "bash", calls: 4, failed: 2 }, { name: "web_search", calls: 2, failed: 0 }]);
  assert.equal(h.tool_calls, 6);
  assert.equal(h.tool_failures, 2);
  assert.deepEqual(h.ended_after_tool_failure, { runs: 1, failed: 0 });
  assert.deepEqual(h.first_runs.map((r) => [r.status, r.error_code]), [["failed", "missing_provider_key"], ["failed", "max_steps_exceeded"], ["completed", null]]);
  assert.equal(h.consecutive_failures, 2);
  assert.equal(h.active_days, 2);
  assert.equal(h.spend, 750_000, "integer USD micros");
  assert.equal(h.first_run_at, new Date(NOW - 3 * DAY).toISOString());
  assert.equal(h.last_run_at, new Date(NOW - 2 * DAY + 1000).toISOString());
  // The newest finished run (r3) ended on a failed tool call two days ago: abandoned after an error.
  assert.deepEqual(h.attention.reasons, ["first_runs_failed", "consecutive_failures", "abandoned_after_error", "failed_runs", "tool_failures"]);
  assert.equal(h.attention.score, 8 + 6 + 6 + 2 + 1);
});

test("the attention score names abandonment, a single day of use and an account that never ran", () => {
  const abandoned = ch.emptyRunStats();
  ch.mergeAgentStats(abandoned, agentStats("t", [
    run("a1", NOW - 3 * DAY, "completed"), run("a2", NOW - 2 * DAY, "completed"), run("a3", NOW - 2 * DAY + 5, "completed", null, true),
  ]));
  const a = ch.toCustomerHealth(who(), abandoned, { listed: 1, with_runs: 1, truncated: false }, null, 30, NOW);
  assert.deepEqual(a.attention.reasons, ["abandoned_after_error"], "its last run ended on a failed tool call two days ago");

  const fresh = ch.emptyRunStats();
  ch.mergeAgentStats(fresh, agentStats("t", [run("f1", NOW - 60_000, "failed", "x", false)]));
  const f = ch.toCustomerHealth(who({ signedUpAt: NOW - 3_600_000 }), fresh, { listed: 1, with_runs: 1, truncated: false }, null, 30, NOW);
  assert.ok(!f.attention.reasons.includes("abandoned_after_error"), "a failure a minute ago is not yet abandoned");
  assert.ok(!f.attention.reasons.includes("no_second_session"));

  const once = ch.emptyRunStats();
  ch.mergeAgentStats(once, agentStats("t", [run("o1", NOW - 5 * DAY, "completed"), run("o2", NOW - 5 * DAY + 10, "completed")]));
  assert.deepEqual(ch.toCustomerHealth(who({ signedUpAt: NOW - 6 * DAY }), once, { listed: 1, with_runs: 1, truncated: false }, null, 30, NOW).attention,
    { score: 4, reasons: ["no_second_session"] });

  const never = ch.toCustomerHealth(who({ signedUpAt: NOW - 2 * DAY }), ch.emptyRunStats(), { listed: 0, with_runs: 0, truncated: false }, null, 30, NOW);
  assert.deepEqual(never.attention, { score: 3, reasons: ["no_runs"] });
  assert.equal(never.runs.completion_rate, null);
  const quietWindow = ch.toCustomerHealth(who({ signedUpAt: NOW - 60 * DAY }), ch.emptyRunStats(), { listed: 1, with_runs: 1, truncated: false }, null, 30, NOW);
  assert.deepEqual(quietWindow.attention.reasons, [], "runs before the window are not never running");
  const newborn = ch.toCustomerHealth(who({ signedUpAt: NOW - 60_000 }), ch.emptyRunStats(), { listed: 0, with_runs: 0, truncated: false }, null, 30, NOW);
  assert.deepEqual(newborn.attention, { score: 0, reasons: [] });
});

test("failure streaks count finished runs only, oldest first", () => {
  assert.equal(ch.longestFailureStreak([]), 0);
  assert.equal(ch.longestFailureStreak([run("1", 1, "failed"), run("2", 2, "running"), run("3", 3, "failed"), run("4", 4, "completed"), run("5", 5, "failed")]), 2);
  assert.equal(ch.longestFailureStreak([run("1", 1, "failed"), run("2", 2, "cancelled"), run("3", 3, "failed")]), 1);
});

test("the alert fires on failed first runs or a failure streak, with ids, counts and codes only", () => {
  const stats = ch.emptyRunStats();
  ch.mergeAgentStats(stats, agentStats("tnt_a", [
    run("r1", NOW - DAY, "completed"), run("r2", NOW - DAY + 1, "failed", "provider_error"), run("r3", NOW - DAY + 2, "completed"),
  ], { tools: { bash: { calls: 2, failed: 1 } } }));
  const h = ch.toCustomerHealth(who({ name: "alice@example.com" }), stats, { listed: 1, with_runs: 1, truncated: false }, null, 14, NOW);
  const due = ch.customerAttentionAlert(h);
  assert.deepEqual(due?.reasons, ["first_runs_failed"]);
  const payload = ch.customerAttentionPayload(h, due!.reasons);
  const raw = JSON.stringify(payload);
  assert.ok(!raw.includes("alice"), "no names or emails in an alert");
  assert.deepEqual(payload.failedByCode, { provider_error: 1 });
  assert.deepEqual(payload.toolFailures, { bash: 1 });
  assert.deepEqual(payload.firstRuns, [{ status: "completed", errorCode: null }, { status: "failed", errorCode: "provider_error" }, { status: "completed", errorCode: null }]);

  const clean = ch.emptyRunStats();
  ch.mergeAgentStats(clean, agentStats("t", [run("c1", NOW - 1000, "completed"), run("c2", NOW - 900, "completed"), run("c3", NOW - 800, "completed"), run("c4", NOW - 700, "failed", "x")]));
  assert.equal(ch.customerAttentionAlert(ch.toCustomerHealth(who(), clean, { listed: 1, with_runs: 1, truncated: false }, null, 14, NOW)), null,
    "one failure after three good first runs does not page");
});

test("boot times: one validated query, rows parsed, unavailable without a token or on an error", async () => {
  const sql = ch.bootTimesSql(["tnt_a", "tnt_b", "x' OR 1=1 --"], 14);
  assert.match(sql, /index1 IN \('tnt_a', 'tnt_b'\)/);
  assert.ok(!sql.includes("OR 1=1"));
  assert.match(sql, /INTERVAL '14' DAY/);
  assert.match(sql, /blob1 = 'vm_boot'/);
  assert.deepEqual([...ch.parseBootRows([{ tenant: "tnt_a", boots: "4", reused: 1, p50: 812.4, p95: "2400" }, { boots: 1 }])],
    [["tnt_a", { boots: 4, reused: 1, p50_ms: 812, p95_ms: 2400 }]]);

  assert.deepEqual(await ch.readBootTimes({} as Env, ["tnt_a"], 30), { available: false, reason: "CF_ANALYTICS_API_TOKEN is not set" });
  const env = { CF_ANALYTICS_API_TOKEN: "test-token" } as Env;
  let body = "";
  const ok = await ch.readBootTimes(env, ["tnt_a"], 30, (async (_url: unknown, init?: RequestInit) => {
    body = String(init?.body);
    return Response.json({ data: [{ tenant: "tnt_a", boots: 2, reused: 0, p50: 900, p95: 1500 }] });
  }) as typeof fetch);
  assert.ok(ok.available && ok.byTenant.get("tnt_a")?.p95_ms === 1500);
  assert.match(body, /camelrun_runs_prod/);
  const failed = await ch.readBootTimes(env, ["tnt_a"], 30, (async () => new Response("no", { status: 403 })) as typeof fetch);
  assert.deepEqual(failed, { available: false, reason: "Analytics Engine answered HTTP 403" });
});

function objectState(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = {
    exec(query: string, ...params: SQLInputValue[]) {
      if (!params.length && /^(CREATE|ALTER)/i.test(query.trim())) {
        db.exec(query);
        return { toArray: () => [], rowsWritten: 0 };
      }
      const stmt = db.prepare(query);
      const rows = /\?\d+/.test(query)
        ? stmt.all(Object.fromEntries(params.map((value, i) => [String(i + 1), value])))
        : stmt.all(...params);
      const iterator = rows.values();
      return { next: () => iterator.next(), [Symbol.iterator]: () => iterator, toArray: () => rows,
        rowsWritten: Number(db.prepare("SELECT changes() AS n").get()!.n), one: () => { assert.equal(rows.length, 1); return rows[0]; } };
    },
  };
  const kv = new Map<string, unknown>();
  const storage = {
    sql, get: async (k: string) => kv.get(k), put: async (k: string, v: unknown) => kv.set(k, v),
    list: async ({ prefix }: { prefix: string }) => new Map([...kv].filter(([k]) => k.startsWith(prefix))),
    kv: { get: kv.get.bind(kv), put: kv.set.bind(kv), delete: kv.delete.bind(kv), list: () => kv },
    getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {},
    transactionSync<T>(callback: () => T) {
      db.exec("SAVEPOINT sync_transaction");
      try { const value = callback(); db.exec("RELEASE sync_transaction"); return value; } catch (error) {
        db.exec("ROLLBACK TO sync_transaction"); db.exec("RELEASE sync_transaction"); throw error;
      }
    },
  };
  let gate: Promise<unknown> = Promise.resolve();
  return {
    storage, getWebSockets: () => [],
    blockConcurrencyWhile<T>(fn: () => Promise<T>) { const p = gate.then(fn); gate = p.catch(() => {}); return p; },
    waitUntil() {},
  } as unknown as DurableObjectState;
}

test("the TenantDO dedupe: once a day per account, never twice for the same evidence", async t => {
  const tenant = new TenantDO(objectState(t), {} as Env);
  await tenant.initTenant({ tenantId: "tnt_a", name: "a", keyId: "k", keyPrefix: "k", keyHash: "h" });
  const claim = (fingerprint: string, now: number) => tenant.claimCustomerAttentionAlert({ fingerprint, now, intervalMs: DAY });
  assert.equal(await claim("first_runs_failed:1:1", NOW), true);
  assert.equal(await claim("first_runs_failed:2:2", NOW + 3_600_000), false, "new evidence within the day waits");
  assert.equal(await claim("first_runs_failed:1:1", NOW + 2 * DAY), false, "the same evidence never alerts again");
  assert.equal(await claim("first_runs_failed+consecutive_failures:2:2", NOW + 2 * DAY), true);
});

test("the hourly monitor alerts new customers' failing first runs once, leaving out staff, operators and old accounts", async () => {
  const registry = [
    { tenantId: "tnt_fail", kind: "self_serve", login: "newdev", email: null, name: null, signIn: "github", createdAt: NOW - 2 * DAY, updatedAt: NOW },
    { tenantId: "tnt_ok", kind: "self_serve", login: "happy", email: null, name: null, signIn: "github", createdAt: NOW - 2 * DAY, updatedAt: NOW },
    { tenantId: "tnt_staff", kind: "self_serve", login: "Vercantez", email: null, name: null, signIn: "github", createdAt: NOW - DAY, updatedAt: NOW },
    { tenantId: "tnt_domain", kind: "self_serve", login: null, email: "dev@camelai.com", name: null, signIn: "google", createdAt: NOW - DAY, updatedAt: NOW },
    { tenantId: "tnt_op", kind: "operator", login: null, email: null, name: "bots", signIn: null, createdAt: NOW - DAY, updatedAt: NOW },
    { tenantId: "tnt_internal", kind: "operator_made", login: null, email: null, name: "app", signIn: null, createdAt: NOW - DAY, updatedAt: NOW },
    { tenantId: "tnt_old", kind: "self_serve", login: "veteran", email: null, name: null, signIn: "github", createdAt: NOW - 60 * DAY, updatedAt: NOW },
  ];
  const runsByTenant: Record<string, Run[]> = {
    tnt_fail: [run("f1", NOW - DAY, "failed", "missing_provider_key"), run("f2", NOW - DAY + 10, "failed", "missing_provider_key")],
    tnt_ok: [run("o1", NOW - DAY, "completed"), run("o2", NOW - DAY + 10, "completed")],
    tnt_staff: [run("s1", NOW - DAY, "failed", "x")],
    tnt_domain: [run("d1", NOW - DAY, "failed", "x")],
    tnt_op: [run("p1", NOW - DAY, "failed", "x")],
    tnt_internal: [run("i1", NOW - DAY, "failed", "x")],
    tnt_old: [run("v1", NOW - DAY, "failed", "x")],
  };
  const claims = new Map<string, Set<string>>();
  const tenantStub = (name: string) => ({
    listOpsTenants: async () => registry,
    getProfile: async () => ({ id: name, createdAt: registry.find((r) => r.tenantId === name)!.createdAt, billingMode: name === "tnt_internal" ? "internal" : "prepaid" }),
    listAgents: async () => [{ id: `agent:${name}`, latestRun: { at: NOW - DAY } }],
    getFirstApiRun: async () => null,
    claimCustomerAttentionAlert: async ({ fingerprint }: { fingerprint: string }) => {
      const seen = claims.get(name) ?? new Set();
      claims.set(name, seen);
      if (seen.size) return false;
      seen.add(fingerprint);
      return true;
    },
  });
  const env = {
    OPS_INTERNAL_DOMAINS: "camelai.com",
    OPS_ABUSE_ALERT_TENANT_ID: "tnt_ops",
    TENANT_DO: { idFromName: (name: string) => name, get: (name: string) => tenantStub(name) },
    AGENT_DO: {
      idFromName: (name: string) => name,
      get: (name: string) => ({ getOpsHealthStats: async () => agentStats(name.slice("agent:".length), runsByTenant[name.slice("agent:".length)] ?? []) }),
    },
  } as unknown as Env;
  const sent: Array<{ type: string; id: string; payload: Record<string, unknown> }> = [];
  const send = async (_env: Env, type: string, id: string, payload: Record<string, unknown>) => void sent.push({ type, id, payload });

  const first = await ch.runCustomerAttentionMonitor(env, NOW, send);
  assert.deepEqual(first, [{ tenantId: "tnt_fail", reasons: ["first_runs_failed", "consecutive_failures"] }]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.type, "ops.customer_attention");
  assert.equal(sent[0]!.id, "customer_attention:tnt_fail:2026-12-02");
  assert.deepEqual(sent[0]!.payload.failedByCode, { missing_provider_key: 2 });
  assert.ok(!JSON.stringify(sent[0]!.payload).includes("newdev"));
  assert.deepEqual(await ch.runCustomerAttentionMonitor(env, NOW + 3_600_000, send), [], "deduplicated");
  assert.equal(sent.length, 1);

  const list = await ch.buildNewCustomers(env, 14, 50, NOW, { withBootTimes: false });
  assert.deepEqual(list.accounts.map((a) => a.account.tenant), ["tnt_fail", "tnt_ok"]);
  assert.deepEqual(list.excluded, { staff: 2, operator: 2, unreadable: 0, over_limit: 0 });
  assert.deepEqual(list.sandbox_boot, { available: false, reason: "not requested" });
});

// ---- Rates, models, agents that ever succeeded, activity drop-off ----

test("models, rates, per-day runs and agents that ever succeeded merge from each agent's figures", () => {
  const stats = ch.emptyRunStats();
  ch.mergeAgentStats(stats, {
    ...agentStats("tnt_a", [run("a1", NOW - 2 * DAY, "completed"), run("a2", NOW - DAY, "failed", "provider_error")]),
    runsByDay: { "2026-11-30": 1, "2026-12-01": 1 },
    models: { "azure/gpt-6-luna": { runs: 2, failed: 1, costUsd: 0.5 } },
    everCompleted: true,
  });
  ch.mergeAgentStats(stats, {
    ...agentStats("tnt_a", [run("b1", NOW - DAY, "cancelled"), run("b2", NOW - DAY + 5, "failed", "provider_error")]),
    runsByDay: { "2026-12-01": 2 },
    models: { "azure/gpt-6-luna": { runs: 1, failed: 1, costUsd: 0.25 }, "anthropic/claude-sonnet-5-5": { runs: 1, failed: 0, costUsd: 0.125 } },
    everCompleted: false,
  });
  const h = ch.toCustomerHealth(who(), stats, { listed: 5, with_runs: 2, truncated: false }, null, 30, NOW,
    { at: new Date(NOW - 2 * DAY).toISOString(), credential: "api_key" });
  assert.deepEqual(h.runs, { total: 4, completed: 1, failed: 2, cancelled: 1, open: 0, completion_rate: 0.25, failure_rate: 0.5, cancelled_rate: 0.25 });
  assert.deepEqual(h.models, [
    { model: "azure/gpt-6-luna", runs: 3, failed: 2, spend: 750_000 },
    { model: "anthropic/claude-sonnet-5-5", runs: 1, failed: 0, spend: 125_000 },
  ]);
  assert.deepEqual(h.agents, { listed: 5, with_runs: 2, read: 2, ever_succeeded: 1, truncated: false });
  assert.deepEqual(h.activity, { last_7_days: 4, previous_7_days: 0 });
  assert.deepEqual(h.first_api_run, { at: new Date(NOW - 2 * DAY).toISOString(), credential: "api_key" });
});

test("struggling accounts: never succeeded, mostly failing, and activity dropping off", () => {
  const failing = ch.emptyRunStats();
  const runs = Array.from({ length: 6 }, (_, i) => run(`f${i}`, NOW - 3 * DAY + i * 60_000, i % 3 === 0 ? "completed" : "failed", "provider_error"));
  ch.mergeAgentStats(failing, { ...agentStats("t", runs), everCompleted: true });
  const f = ch.toCustomerHealth(who(), failing, { listed: 1, with_runs: 1, truncated: false }, null, 30, NOW);
  assert.ok(f.attention.reasons.includes("high_failure_rate"), "4 of 6 finished runs failed");
  assert.ok(!f.attention.reasons.includes("no_successful_run"));
  const few = ch.emptyRunStats();
  ch.mergeAgentStats(few, { ...agentStats("t", runs.slice(0, 4)), everCompleted: true });
  assert.ok(!ch.toCustomerHealth(who(), few, { listed: 1, with_runs: 1, truncated: false }, null, 30, NOW).attention.reasons.includes("high_failure_rate"),
    "under 5 finished runs is too few to call a rate");

  const never = ch.emptyRunStats();
  ch.mergeAgentStats(never, { ...agentStats("t", [run("n1", NOW - 2 * DAY, "failed", "missing_provider_key")]), everCompleted: false });
  const n = ch.toCustomerHealth(who(), never, { listed: 3, with_runs: 1, truncated: false }, null, 30, NOW);
  assert.ok(n.attention.reasons.includes("no_successful_run"));
  const unread = ch.emptyRunStats();
  ch.mergeAgentStats(unread, { ...agentStats("t", [run("u1", NOW - 2 * DAY, "failed", "x")]), everCompleted: false });
  assert.ok(!ch.toCustomerHealth(who(), unread, { listed: 3, with_runs: 2, truncated: true }, null, 30, NOW).attention.reasons.includes("no_successful_run"),
    "an agent left unread may have succeeded");
  const running = ch.emptyRunStats();
  ch.mergeAgentStats(running, { ...agentStats("t", [run("r1", NOW - 60_000, "running")]), everCompleted: false });
  assert.ok(!ch.toCustomerHealth(who(), running, { listed: 1, with_runs: 1, truncated: false }, null, 30, NOW).attention.reasons.includes("no_successful_run"),
    "a first run still running is not a failure to succeed");

  const dropping = ch.emptyRunStats();
  ch.mergeAgentStats(dropping, { ...agentStats("t", [run("d1", NOW - 10 * DAY, "completed"), run("d2", NOW - DAY, "completed")]),
    runsByDay: { "2026-11-22": 6, "2026-11-25": 4, "2026-12-01": 2 }, everCompleted: true });
  const d = ch.toCustomerHealth(who({ signedUpAt: NOW - 20 * DAY }), dropping, { listed: 1, with_runs: 1, truncated: false }, null, 30, NOW);
  assert.deepEqual(d.activity, { last_7_days: 2, previous_7_days: 10 });
  assert.ok(d.attention.reasons.includes("activity_dropping"));
  assert.equal(ch.activityTrend({ "2026-11-25": 10 }, 7, NOW), null, "a 7-day window cannot compare two weeks");
  assert.deepEqual(ch.activityTrend({ "2026-11-25": 10, "2026-12-02": 6 }, 14, NOW), { last_7_days: 6, previous_7_days: 10 });
  const steady = ch.emptyRunStats();
  ch.mergeAgentStats(steady, { ...agentStats("t", [run("s1", NOW - DAY, "completed")]), runsByDay: { "2026-11-25": 10, "2026-12-01": 6 }, everCompleted: true });
  assert.ok(!ch.toCustomerHealth(who({ signedUpAt: NOW - 20 * DAY }), steady, { listed: 1, with_runs: 1, truncated: false }, null, 30, NOW)
    .attention.reasons.includes("activity_dropping"), "6 of 10 is not half");
});

// ---- Alert destination ----

function opsTenantEnv(profile: unknown, hooks: Array<{ id: string; url: string; events: string[]; sealedSecret: string }>) {
  const stub = { getProfile: async () => profile, listEnabledWebhookTargets: async () => hooks };
  return { OPS_ABUSE_ALERT_TENANT_ID: " tnt_ops ", TENANT_DO: { idFromName: (n: string) => n, get: (n: string) => {
    assert.equal(n, "tnt_ops");
    return stub;
  } } } as unknown as Env;
}

test("the ops alert check fails until the configured tenant exists and its webhooks subscribe to every ops alert", async () => {
  const env = { OPS_ABUSE_ALERT_TENANT_ID: "tnt_ops" };
  assert.equal(await probeOpsAlertReceivers({} as Env), null);

  const missingTenant = await probeOpsAlertReceivers(opsTenantEnv(null, []));
  assert.deepEqual(missingTenant, { tenantExists: false, webhookEvents: [] });
  assert.equal(opsAlertCheck(env, missingTenant).status, "bad");
  assert.match(opsAlertCheck(env, missingTenant).detail, /tnt_ops, which is not a tenant/);

  const noHooks = await probeOpsAlertReceivers(opsTenantEnv({ id: "tnt_ops" }, []));
  assert.equal(opsAlertCheck(env, noHooks).status, "bad");
  assert.equal(opsAlertCheck(env, noHooks).value, "No webhook");
  assert.equal(opsAlertCheck(env, { tenantExists: true, webhookEvents: [["run.completed"]] }).status, "bad", "a webhook for other events is no receiver");

  assert.equal(opsAlertCheck(env, { tenantExists: true, webhookEvents: [
    { events: ["agent.ops.canary_failed"], schemaVersion: "v3" },
  ] }).value, "No webhook");
  const partial = opsAlertCheck(env, { tenantExists: true, webhookEvents: [["ops.new_customer", "ops.customer_attention"]] });
  assert.equal(partial.status, "warn");
  assert.equal(partial.value, `2 / ${OPS_ALERT_EVENT_TYPES.length} types`);
  assert.match(partial.detail, /ops\.canary_failed/);
  assert.doesNotMatch(partial.detail, /ops\.new_customer[,.]/);

  const all = await probeOpsAlertReceivers(opsTenantEnv({ id: "tnt_ops" }, [{ id: "wh_1", url: "https://alerts.example.com/", events: ["*"], sealedSecret: "x" }]));
  assert.equal(opsAlertCheck(env, all).status, "ok");
  assert.equal(opsAlertCheck(env, { tenantExists: true, webhookEvents: [[...OPS_ALERT_EVENT_TYPES]] }).status, "ok");
  assert.equal(opsAlertCheck(env, { tenantExists: true, webhookEvents: [undefined] }).status, "ok", "a webhook stored without events gets every event");

  const unreadable = opsTenantEnv(null, []);
  (unreadable.TENANT_DO as unknown as { get: () => unknown }).get = () => { throw new Error("DO unavailable"); };
  const failed = await probeOpsAlertReceivers(unreadable);
  assert.equal(opsAlertCheck(env, failed).status, "warn");
  assert.match(opsAlertCheck(env, failed).detail, /DO unavailable/);
});

test("an ops alert that no webhook of the ops tenant subscribes to logs ops_alert_undelivered", async (t) => {
  const logged: string[] = [];
  t.mock.method(console, "error", (line: unknown) => { logged.push(String(line)); });
  const message = (eventType: string, tenantId = "tnt_ops") => ({ kind: "webhook" as const, tenantId, eventType, eventId: "e1", createdAt: NOW, payload: {} });

  await deliverWebhookMessage(opsTenantEnv({ id: "tnt_ops" }, []), message("ops.new_customer"), true);
  assert.deepEqual(logged.map((line) => JSON.parse(line)), [{ event: "ops_alert_undelivered", eventType: "ops.new_customer", eventId: "e1", reason: OPS_ALERT_NO_RECEIVER }]);

  logged.length = 0;
  await deliverWebhookMessage(opsTenantEnv({ id: "tnt_ops" }, [{ id: "wh_1", url: "https://alerts.example.com/", events: ["ops.canary_failed"], sealedSecret: "x" }]),
    message("tenant.suspended"), true);
  assert.equal(logged.length, 1, "subscribed to other ops alerts only");

  logged.length = 0;
  await deliverWebhookMessage(opsTenantEnv({ id: "tnt_ops" }, []), message("run.completed"), true);
  assert.deepEqual(logged, [], "not an ops alert");
});


test("email alone covers every automatic ops alert, without leaking recipients or mailing unrelated events", async (t) => {
  const env = opsTenantEnv({ id: "tnt_ops" }, []);
  env.EMAIL_OUTBOX = "memory";
  env.OPS_ALERT_EMAIL = " a@example.invalid,, b@example.invalid, a@example.invalid ";
  const outbox = memoryOutbox(env)!;
  t.after(() => { outbox.length = 0; });
  const logged: unknown[] = [];
  for (const level of ["log", "error"] as const) t.mock.method(console, level, (line: unknown) => logged.push(line));
  const receivers = await probeOpsAlertReceivers(env);
  const check = opsAlertCheck(env, receivers);
  assert.equal(check.status, "ok");
  assert.equal(opsAlertCheck({ ...env, OPS_ALERT_EMAIL: " , " }, receivers).status, "bad");
  assert.equal(opsAlertCheck({ ...env, OPS_ALERT_EMAIL: "invalid" }, receivers).status, "bad");
  assert.equal(opsAlertCheck({ ...env, EMAIL_OUTBOX: undefined }, receivers).status, "bad");

  const item = { kind: "webhook" as const, tenantId: "tnt_ops", eventId: "evt_1", createdAt: NOW, payload: { reason: "<tag>&" } };
  for (const eventType of OPS_ALERT_EVENT_TYPES) {
    await deliverWebhookMessage(env, { ...item, eventType });
    const messages = outbox.splice(0);
    assert.deepEqual(messages.map(m => m.to), ["a@example.invalid", "b@example.invalid"]);
    for (const m of messages) {
      assert.equal(m.subject, `[camelRun ops] ${eventType}`);
      for (const body of [m.text, m.html]) {
        assert.ok(body.includes(eventType) && body.includes(item.eventId) && body.includes(new Date(NOW).toISOString()));
      }
      assert.ok(m.text.includes(JSON.stringify(item.payload, null, 2)));
      assert.match(m.html, /&lt;tag&gt;&amp;/);
      assert.doesNotMatch(m.html, /<tag>/);
    }
  }
  // The queue's webhooks-only half must count email as a receiver without sending a second copy.
  await deliverWebhookMessage(env, { ...item, eventType: "ops.canary_failed", opsDelivery: "webhooks" });
  await deliverWebhookMessage(env, { ...item, eventType: "run.completed" });
  await deliverWebhookMessage({ ...env, OPS_ABUSE_ALERT_TENANT_ID: "another" }, { ...item, eventType: "tenant.suspended" });
  assert.equal(outbox.length, 0);
  assert.doesNotMatch(JSON.stringify({ check, logged }), /ops_alert_undelivered|@example/);
});

test("abuse delivery uses the original event time and emails each pending suspension once", async t => {
  const env = opsTenantEnv({ id: "tnt_ops" }, []);
  env.EMAIL_OUTBOX = "memory";
  env.OPS_ALERT_EMAIL = "ops@example.invalid";
  const outbox = memoryOutbox(env)!;
  t.after(() => { outbox.length = 0; });
  const state = objectState(t);
  const tenant = new TenantDO(state, env);
  await tenant.initTenant({ tenantId: "tnt_a", name: "a", keyId: "k", keyPrefix: "k", keyHash: "h" });
  const context = tenant as unknown as Tenant;
  abuseControls(context);
  state.storage.sql.exec("INSERT INTO abuse_events(id, at, kind, reason) VALUES('ab_1', ?, 'suspended', 'fixture')", NOW);
  assert.equal(await deliverAbuseAlerts(context), false);
  assert.equal(await deliverAbuseAlerts(context), false);
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0]!.subject, "[camelRun ops] tenant.suspended");
  for (const value of ["ab_1", new Date(NOW).toISOString(), "tnt_a", "fixture"]) assert.ok(outbox[0]!.text.includes(value));
});

test("the manual test reports a missing receiver or rejected email", async t => {
  const env = opsTenantEnv({ id: "tnt_ops" }, []);
  const errors: string[] = [];
  t.mock.method(console, "error", (line: string) => errors.push(line));
  await assert.rejects(sendOpsAlertTest(env, "tnt_ops"), { code: "ops_alert_test_failed" });
  env.OPS_ALERT_EMAIL = "ops@example.invalid";
  env.EMAIL = { async send() { throw new Error("E_RECIPIENT_SUPPRESSED ops@example.invalid"); } };
  await assert.rejects(sendOpsAlertTest(env, "tnt_ops"), { code: "ops_alert_test_failed" });
  assert.match(errors.join(" "), /ops_alert_email_failed.*E_RECIPIENT_SUPPRESSED/);
  assert.doesNotMatch(errors.join(" "), /@example/);
});

test("a missing alert destination is a bad health check, and the attention monitor claims nothing and logs the loss", async () => {
  assert.equal(opsAlertCheck({}, null).status, "bad");
  assert.match(opsAlertCheck({}, null).detail, /OPS_ABUSE_ALERT_TENANT_ID is not set/);
  assert.equal(opsAlertCheck({ OPS_ABUSE_ALERT_TENANT_ID: "tnt_ops" }, { tenantExists: true, webhookEvents: [["*"]] }).status, "ok");

  const registry = [{ tenantId: "tnt_fail", kind: "self_serve", login: "newdev", email: null, name: null, signIn: "github", createdAt: NOW - 2 * DAY, updatedAt: NOW }];
  let claimed = 0;
  const env = {
    TENANT_DO: { idFromName: (n: string) => n, get: (n: string) => ({
      listOpsTenants: async () => registry,
      getProfile: async () => ({ id: n, createdAt: NOW - 2 * DAY, billingMode: "prepaid" }),
      listAgents: async () => [{ id: "agent:tnt_fail", latestRun: { at: NOW - DAY } }],
      getFirstApiRun: async () => null,
      claimCustomerAttentionAlert: async () => { claimed++; return true; },
    }) },
    AGENT_DO: { idFromName: (n: string) => n, get: () => ({
      getOpsHealthStats: async () => agentStats("tnt_fail", [run("f1", NOW - DAY, "failed", "x"), run("f2", NOW - DAY + 1, "failed", "x")]),
    }) },
  } as unknown as Env;
  const logged = await captureErrors(() => ch.runCustomerAttentionMonitor(env, NOW, async () => assert.fail("nothing is sent")));
  assert.deepEqual(logged.result, []);
  assert.equal(claimed, 0, "not claimed: it alerts once a destination is set");
  assert.deepEqual(logged.lines.map((l) => JSON.parse(l)), [{
    event: "ops_alert_undelivered", eventType: "ops.customer_attention", due: 1,
    reason: "OPS_ABUSE_ALERT_TENANT_ID is not set: ops alerts reach no receiver, only Workers Logs",
  }]);
});

test("runCustomerAttentionMonitor reuses a fresh completed ops_customer_health_slots report instead of fanning out AgentDO RPCs", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../worker/migrations/ops/0001_ops_rollup.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../worker/migrations/ops/0002_ops_rollup_rcu.sql", import.meta.url), "utf8"));
  const runStmt = (query: string, params: unknown[]) => {
    const stmt = db.prepare(query);
    return /\?\d+/.test(query)
      ? stmt.all(Object.fromEntries(params.map((v, i) => [String(i + 1), v as SQLInputValue])))
      : stmt.all(...(params as SQLInputValue[]));
  };
  const makePrepared = (query: string, params: unknown[] = []) => ({
    query, params,
    bind: (...next: unknown[]) => makePrepared(query, next),
    all: async <T>() => ({ results: runStmt(query, params) as T[], success: true, meta: {} }),
    first: async <T>() => (runStmt(query, params)[0] as T | undefined) ?? null,
    run: async () => { runStmt(query, params); return { success: true, meta: {} }; },
  });
  const d1 = {
    prepare: (query: string) => makePrepared(query),
    batch: async (stmts: Array<ReturnType<typeof makePrepared>>) => stmts.map((s) => ({ results: runStmt(s.query, s.params), success: true, meta: {} })),
  } as unknown as D1Database;

  const stats = ch.emptyRunStats();
  ch.mergeAgentStats(stats, agentStats("tnt_cached", [run("f1", NOW - DAY, "failed", "provider_error"), run("f2", NOW - DAY + 10, "failed", "provider_error")]));
  const failingHealth = ch.toCustomerHealth(who({ tenantId: "tnt_cached" }), stats, { listed: 1, with_runs: 1, truncated: false }, null, 14, NOW);
  const cachedReport = {
    schema_version: 1, generated_at: new Date(NOW).toISOString(), mode: "new_customers", window_days: 14,
    sandbox_boot: { available: false, reason: "test" }, accounts: [failingHealth],
    excluded: { staff: 0, operator: 0, unreadable: 0, over_limit: 0 },
  };

  let agentRpcCalls = 0;
  let registryCalls = 0;
  const claimed = new Set<string>();
  const env = {
    OPS_DB: d1,
    OPS_ABUSE_ALERT_TENANT_ID: "tnt_ops",
    TENANT_DO: {
      idFromName: (n: string) => n,
      get: (n: string) => ({
        listOpsTenants: async () => { registryCalls++; return []; },
        claimCustomerAttentionAlert: async () => { if (claimed.has(n)) return false; claimed.add(n); return true; },
      }),
    },
    AGENT_DO: {
      idFromName: (n: string) => n,
      get: () => ({ getOpsHealthStats: async () => { agentRpcCalls++; return agentStats("tnt_cached", []); } }),
    },
  } as unknown as Env;
  const sent: Array<{ type: string; id: string }> = [];
  const send = async (_env: Env, type: string, id: string) => void sent.push({ type, id });

  // Stale (previous hour) and running (incomplete) rows must NOT be reused.
  db.prepare("INSERT INTO ops_rollup_slots (slot, as_of, started_at, finished_at, status) VALUES ('prev', ?, ?, ?, 'complete')").run(NOW - 3_600_000, NOW, NOW);
  db.prepare("INSERT INTO ops_customer_health_slots (slot, days, list_limit, as_of, report_json) VALUES ('prev', 14, 100, ?, ?)").run(NOW - 3_600_000, JSON.stringify(cachedReport));
  db.prepare("INSERT INTO ops_rollup_slots (slot, as_of, started_at, status) VALUES ('cur-run', ?, ?, 'running')").run(NOW, NOW);
  db.prepare("INSERT INTO ops_customer_health_slots (slot, days, list_limit, as_of, report_json) VALUES ('cur-run', 14, 100, ?, ?)").run(NOW, JSON.stringify(cachedReport));

  await ch.runCustomerAttentionMonitor(env, NOW + 15 * 60_000, send);
  assert.equal(registryCalls, 1, "falls back to live buildNewCustomers when only stale/running rows exist");
  assert.equal(sent.length, 0);

  // Publish completed current-hour report for (days=14, limit=100) -> reused at NOW+15m with 0 live DO fan-outs!
  db.prepare("UPDATE ops_rollup_slots SET status = 'complete', finished_at = ? WHERE slot = 'cur-run'").run(NOW + 60_000);
  const alerted = await ch.runCustomerAttentionMonitor(env, NOW + 15 * 60_000, send);
  assert.equal(registryCalls, 1, "no duplicate listOpsTenants");
  assert.equal(agentRpcCalls, 0, "no duplicate AgentDO.getOpsHealthStats RPCs");
  assert.deepEqual(alerted, [{ tenantId: "tnt_cached", reasons: ["first_runs_failed", "consecutive_failures"] }]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.id, "customer_attention:tnt_cached:2026-12-02");
});

async function captureErrors<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (line: string) => void lines.push(line);
  try {
    return { result: await fn(), lines };
  } finally {
    console.error = original;
  }
}

// ---- New-customer alerts ----

const apiKey = { auth: { tenantId: "tnt_a", keyId: "k", scopes: ["*"] }, isConsoleSignInKey: false, isLegacyConsoleKeyCandidate: false };
const profileColumn = (state: DurableObjectState) => (state.storage.sql.exec(
  "SELECT first_api_key_run_at AS at, first_api_key_run_credential AS credential FROM tenant_profile WHERE id = 1",
) as unknown as { toArray(): Array<{ at: number | null; credential: string | null }> }).toArray().map((row) => ({ ...row }))[0];

test("the first API-key run is one record: what GET /v2/settings answers is what the alert reads and claims once", async t => {
  const state = objectState(t);
  const tenant = new TenantDO(state, {} as Env);
  await tenant.initTenant({ tenantId: "tnt_a", name: "a", keyId: "k", keyPrefix: "k", keyHash: "h" });
  assert.equal(await tenant.getFirstApiRun(), null);
  assert.deepEqual(await tenant.claimNewCustomerAlerts({ signup: false, now: NOW }), { signup: false, firstApiRun: null });

  recordFirstApiKeyRun(tenant as unknown as Tenant, { ...apiKey, isConsoleSignInKey: true });
  assert.equal(await tenant.getFirstApiRun(), null, "a console sign-in key's run is not an API-key run");
  recordFirstApiKeyRun(tenant as unknown as Tenant, apiKey);
  recordFirstApiKeyRun(tenant as unknown as Tenant, "agent_token");
  const mark = await tenant.getFirstApiRun();
  assert.equal(mark?.credential, "api_key", "the first one stays");
  assert.deepEqual(profileColumn(state), { at: mark!.at, credential: "api_key" }, "tenant_profile.first_api_key_run_at, which GET /v2/settings reads");

  assert.deepEqual(await tenant.claimNewCustomerAlerts({ signup: true, now: NOW, dryRun: true }), { signup: true, firstApiRun: mark });
  assert.deepEqual(await tenant.claimNewCustomerAlerts({ signup: true, now: NOW }), { signup: true, firstApiRun: mark }, "a dry run claims nothing");
  assert.deepEqual(await tenant.claimNewCustomerAlerts({ signup: true, now: NOW + 1 }), { signup: false, firstApiRun: null }, "each event once ever");
});

test("a mark #1510's TenantDO kept in KV moves into the column once at the next start, and never overrides the column", async t => {
  const state = objectState(t);
  const first = new TenantDO(state, {} as Env);
  await first.initTenant({ tenantId: "tnt_a", name: "a", keyId: "k", keyPrefix: "k", keyHash: "h" });
  // What an object on #1510's code alone wrote.
  state.storage.kv.put("first_api_run", { at: NOW - DAY, credential: "agent_token", runId: "run_old" });
  let firstRuns = 0;
  const analytics: AnalyticsEngineDataset = {
    writeDataPoint(point) {
      if (point?.blobs?.[0] === "first_api_key_run") firstRuns++;
    },
  };
  const restarted = new TenantDO(state, { ANALYTICS: analytics } as Env);
  assert.deepEqual(await restarted.getFirstApiRun(), { at: NOW - DAY, credential: "agent_token" });
  assert.equal(state.storage.kv.get("first_api_run"), undefined, "read once, then gone: nothing writes it twice");
  recordFirstApiKeyRun(restarted as unknown as Tenant, apiKey);
  assert.deepEqual(profileColumn(state), { at: NOW - DAY, credential: "agent_token" }, "the migrated mark is the first run");
  assert.equal(firstRuns, 0, "a no-op update after migration must not report a new first run");

  const both = objectState(t);
  const a = new TenantDO(both, {} as Env);
  await a.initTenant({ tenantId: "tnt_b", name: "b", keyId: "k", keyPrefix: "k", keyHash: "h" });
  recordFirstApiKeyRun(a as unknown as Tenant, apiKey);
  const kept = await a.getFirstApiRun();
  both.storage.kv.put("first_api_run", { at: 1, credential: "agent_token", runId: "x" });
  assert.deepEqual(await new TenantDO(both, {} as Env).getFirstApiRun(), kept, "the column wins");
  assert.equal(both.storage.kv.get("first_api_run"), undefined);
});

test("an internal-billing account is never a new customer", async t => {
  const tenant = new TenantDO(objectState(t), {} as Env);
  await tenant.initTenant({ tenantId: "tnt_i", name: "i", keyId: "k", keyPrefix: "k", keyHash: "h", billingMode: "internal" });
  recordFirstApiKeyRun(tenant as unknown as Tenant, apiKey);
  assert.deepEqual(await tenant.claimNewCustomerAlerts({ signup: true, now: NOW }), { signup: false, firstApiRun: null });
});

function newCustomerFixture(registry: Array<Record<string, unknown>>, due: Record<string, { firstApiRunAt?: number }>) {
  const claimed = new Set<string>();
  const calls: Array<{ tenant: string; signup: boolean; dryRun?: boolean }> = [];
  const env = {
    OPS_INTERNAL_DOMAINS: "camelai.com",
    OPS_ABUSE_ALERT_TENANT_ID: "tnt_ops",
    TENANT_DO: { idFromName: (n: string) => n, get: (n: string) => ({
      listOpsTenants: async () => registry,
      claimNewCustomerAlerts: async ({ signup, dryRun }: { signup: boolean; dryRun?: boolean }) => {
        calls.push({ tenant: n, signup, dryRun });
        if (n === "tnt_broken") throw new Error("old code");
        const at = due[n]?.firstApiRunAt;
        const take = (key: string) => { if (claimed.has(key)) return false; if (!dryRun) claimed.add(key); return true; };
        return {
          signup: signup && take(`${n}:signup`),
          firstApiRun: at !== undefined && take(`${n}:api`) ? { at, credential: "api_key" as const } : null,
        };
      },
    }) },
  } as unknown as Env;
  const sent: Array<{ type: string; id: string; payload: Record<string, unknown> }> = [];
  const send = async (_env: Env, type: string, id: string, payload: Record<string, unknown>) => void sent.push({ type, id, payload });
  return { env, sent, send, calls };
}

const reg = (tenantId: string, createdAt: number, over: Record<string, unknown> = {}) =>
  ({ tenantId, kind: "self_serve", login: `${tenantId}-login`, email: `${tenantId}@example.com`, name: "Pat Doe", signIn: "github", createdAt, updatedAt: createdAt, ...over });

test("new-customer alerts: a fresh signup and a first API-key run alert once each, staff, operators and old accounts never", async () => {
  const f = newCustomerFixture([
    reg("tnt_new", NOW - 3_600_000),
    reg("tnt_ran", NOW - 3 * DAY),
    reg("tnt_quiet", NOW - 3 * DAY),
    reg("tnt_staff", NOW - 60_000, { login: "illianaa" }),
    reg("tnt_domain", NOW - 60_000, { login: null, email: "dev@camelai.com", signIn: "google" }),
    reg("tnt_op", NOW - 60_000, { kind: "operator" }),
    reg("tnt_old", NOW - 30 * DAY),
    reg("tnt_broken", NOW - 60_000),
  ], { tnt_ran: { firstApiRunAt: NOW - 600_000 }, tnt_old: { firstApiRunAt: NOW - 60_000 }, tnt_staff: { firstApiRunAt: NOW } });
  const result = await captureErrors(() => nca.runNewCustomerAlerts(f.env, NOW, f.send));
  assert.equal(result.result.status, "sent");
  assert.equal(result.result.checked, 4, "new, broken, ran and quiet: staff, operator and old accounts left out");
  assert.deepEqual(f.calls.find((c) => c.tenant === "tnt_quiet"), { tenant: "tnt_quiet", signup: false, dryRun: false }, "a 3-day-old signup is not news");
  assert.deepEqual(f.sent.map((s) => [s.type, s.id]), [
    ["ops.new_customer", "new_customer:tnt_new:signup"],
    ["ops.new_customer", "new_customer:tnt_ran:first_api_run"],
  ]);
  assert.deepEqual(f.sent[1]!.payload, {
    tenantId: "tnt_ran", events: ["first_api_run"], kind: "self_serve", signIn: "github", signedUpAt: new Date(NOW - 3 * DAY).toISOString(),
    firstApiRun: { at: new Date(NOW - 600_000).toISOString(), credential: "api_key" },
  });
  const raw = JSON.stringify(f.sent);
  assert.ok(!raw.includes("Pat") && !raw.includes("example.com") && !raw.includes("-login"), "no names, emails or logins");
  assert.equal(JSON.parse(result.lines[0]!).event, "new_customer_alert_check_failed", "a TenantDO that cannot answer is logged, not fatal");

  await nca.runNewCustomerAlerts(f.env, NOW + 900_000, f.send);
  assert.equal(f.sent.length, 2, "nothing twice");
});

test("new-customer alerts are rate limited: five a tick, the rest in one digest", async () => {
  const registry = Array.from({ length: 8 }, (_, i) => reg(`tnt_${i}`, NOW - (i + 1) * 60_000));
  const f = newCustomerFixture(registry, { tnt_0: { firstApiRunAt: NOW - 1000 } });
  const result = await nca.runNewCustomerAlerts(f.env, NOW, f.send);
  assert.equal(result.alerts.length, nca.NEW_CUSTOMER_ALERTS_PER_TICK);
  assert.equal(result.digest, 3);
  assert.equal(f.sent.length, 6);
  assert.deepEqual(f.sent.slice(0, 5).map((s) => s.payload.tenantId), ["tnt_7", "tnt_6", "tnt_5", "tnt_4", "tnt_3"], "oldest events first");
  const digest = f.sent[5]!;
  assert.equal(digest.type, "ops.new_customer_digest");
  assert.equal(digest.id, "new_customer_digest:2026-12-02T12:00");
  assert.deepEqual(digest.payload, {
    tick: "2026-12-02T12:00", count: 3, signups: 3, firstApiRuns: 1,
    accounts: [{ tenantId: "tnt_2", events: ["signup"] }, { tenantId: "tnt_1", events: ["signup"] }, { tenantId: "tnt_0", events: ["signup", "first_api_run"] }],
  });
  assert.deepEqual(nca.splitForRateLimit([]), { individual: [], digest: [] });
});

test("new-customer alerts without a destination: nothing claimed or sent, an error line counts what was due", async () => {
  const f = newCustomerFixture([reg("tnt_new", NOW - 60_000), reg("tnt_quiet", NOW - 2 * DAY)], {});
  delete (f.env as { OPS_ABUSE_ALERT_TENANT_ID?: string }).OPS_ABUSE_ALERT_TENANT_ID;
  const result = await captureErrors(() => nca.runNewCustomerAlerts(f.env, NOW, f.send));
  assert.deepEqual(result.result, { status: "not_configured", checked: 2, alerts: [], digest: 0, due: 1 });
  assert.equal(f.sent.length, 0);
  assert.ok(f.calls.every((c) => c.dryRun === true), "dry runs only");
  assert.deepEqual(JSON.parse(result.lines[0]!), {
    event: "ops_alert_undelivered", eventType: "ops.new_customer", due: 1,
    reason: "OPS_ABUSE_ALERT_TENANT_ID is not set: ops alerts reach no receiver, only Workers Logs",
  });
  (f.env as { OPS_ABUSE_ALERT_TENANT_ID?: string }).OPS_ABUSE_ALERT_TENANT_ID = "tnt_ops";
  await nca.runNewCustomerAlerts(f.env, NOW + 900_000, f.send);
  assert.deepEqual(f.sent.map((s) => s.id), ["new_customer:tnt_new:signup"], "sent once the destination is set");
});
