import assert from "node:assert/strict";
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
const { TenantDO } = await import("../worker/src/tenant-do.ts");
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
  assert.deepEqual(h.runs, { total: 4, completed: 1, failed: 2, cancelled: 0, open: 1, completion_rate: 0.3333 });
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
