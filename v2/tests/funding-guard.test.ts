import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { ApiError, type Env } from "../worker/src/types.ts";
import { assertPlatformFunds, monthlyCapEnforced } from "../worker/src/starter-credit.ts";

// The production TenantDO, ops routes and admission paths on node:sqlite, as in starter-credit-and-billing.test.ts.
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
const { default: app, TenantDO } = await import("../worker/src/index.ts");
const { executeStatelessRun } = await import("../worker/src/stateless-run.ts");
const { assertByokInfraFunds } = await import("../worker/src/tenant-do.ts");
const { capChangeEffect, computeFundingHeadroom, runFundingMonitor } = await import("../worker/src/funding-guard.ts");
const { buildDeepHealth } = await import("../worker/src/health-deep.ts");
const { PiAgentEngine } = await import("../worker/src/pi/agent-engine.ts");
hooks.deregister();

const ADMIN = "test-admin-funding-guard";
const DAY = 86_400_000;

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
      params = params.map(p => p instanceof ArrayBuffer ? new Uint8Array(p) : p);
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
    transaction: async <T>(fn: () => Promise<T>) => {
      db.exec("SAVEPOINT async_transaction");
      try { return await fn(); } catch (error) { db.exec("ROLLBACK TO async_transaction"); throw error; } finally { db.exec("RELEASE async_transaction"); }
    },
    transactionSync<T>(callback: () => T) {
      db.exec("SAVEPOINT sync_transaction");
      try { const value = callback(); db.exec("RELEASE sync_transaction"); return value; } catch (error) {
        db.exec("ROLLBACK TO sync_transaction"); db.exec("RELEASE sync_transaction"); throw error;
      }
    },
  };
  let gate: Promise<unknown> = Promise.resolve();
  const ctx = {
    storage, getWebSockets: () => [],
    blockConcurrencyWhile<T>(fn: () => Promise<T>) { const p = gate.then(fn); gate = p.catch(() => {}); return p; },
    waitUntil() {},
  } as unknown as DurableObjectState;
  return { db, ctx };
}

interface Setup {
  cash?: number;
  cap?: number;
  internal?: boolean;
  /** USD spent on each of the 7 days before today, and today. */
  pastDaily?: number;
  today?: number;
}

async function setup(t: TestContext, opts: Setup = {}) {
  const { db, ctx } = objectState(t);
  const points: Array<{ blobs: string[]; indexes: string[] }> = [];
  const alerts: Array<{ eventType: string; tenantId: string; payload: Record<string, unknown> }> = [];
  const env = {
    ADMIN_SECRET: ADMIN,
    DEFAULT_MODEL: "azure/gpt-6.1-terra",
    AZURE_OPENAI_LUNA_ENDPOINT: "https://luna.example.test",
    AZURE_OPENAI_LUNA_API_KEY: "test-luna",
    OPENAI_API_KEY: "test-only",
    OPS_ABUSE_ALERT_TENANT_ID: "tnt_ops_alerts",
    ANALYTICS: { writeDataPoint: (p: { blobs: string[]; indexes: string[] }) => points.push(p) },
    EVENTS_QUEUE: { send: async (m: { eventType: string; tenantId: string; payload: Record<string, unknown> }) => void alerts.push(m) },
    TENANT_DO: { idFromName: (name: string) => name, get: () => tenant },
  } as unknown as Env;
  const tenant = new TenantDO(ctx, env);
  await tenant.initTenant({
    tenantId: "test", name: "fixture", initialCreditsUsd: opts.cash ?? 0, monthlyCapUsd: opts.cap ?? 0,
    keyId: "test", keyPrefix: "test", keyHash: "fixture-hash", billingMode: opts.internal ? "internal" : "prepaid",
  });
  await tenant.configureAbuseIdentity({ kind: opts.internal ? "operator" : "self_serve", email: null, verified: true, provider: "github" });
  const now = Date.now();
  const spend = (day: string, usd: number) => db.prepare(
    "INSERT INTO usage_daily (day, model, runs_count, input_tokens, output_tokens, vm_ms, cost_usd) VALUES (?, 'fixture/model', 1, 1, 1, 0, ?)",
  ).run(day, usd);
  if (opts.pastDaily) {
    for (let d = 1; d <= 7; d++) spend(new Date(now - d * DAY).toISOString().slice(0, 10), opts.pastDaily);
  }
  if (opts.today) spend(new Date(now).toISOString().slice(0, 10), opts.today);
  const patch = (body: Record<string, unknown>) => app.fetch(new Request("https://test/v2/admin/ops/account", {
    method: "PATCH",
    headers: { "X-Admin-Key": ADMIN, "X-Ops-Viewer": "operator-a", "content-type": "application/json" },
    body: JSON.stringify({ tenantId: "test", ...body }),
  }), env, {} as ExecutionContext);
  return { db, ctx, tenant, env, points, alerts, patch };
}

const isApiError = (code: string) => (err: unknown) => err instanceof ApiError && err.status === 402 && err.code === code;
const monthStartIsToday = () => new Date().getUTCDate() === 1;

test("prepaid funding is unchanged; internal funding never refuses for balance and its cap only alerts unless hard", () => {
  const base = { balanceUsd: 0, starterCreditUsd: 0, monthlyCapUsd: 5, monthSpendUsd: 100 };
  assert.throws(() => assertPlatformFunds(base, "azure/gpt-6.1-terra"), isApiError("monthly_cap_exceeded"));
  assert.throws(() => assertPlatformFunds({ ...base, monthlyCapUsd: 0 }, "azure/gpt-6.1-terra"), isApiError("insufficient_credits"));
  assert.equal(assertPlatformFunds({ ...base, monthlyCapUsd: 1000, balanceUsd: 3 }, "azure/gpt-6.1-terra"), 3);

  const internal = { ...base, billingMode: "internal" as const };
  assert.equal(assertPlatformFunds(internal, "azure/gpt-6.1-terra"), Infinity, "over a soft cap at zero balance");
  assert.equal(monthlyCapEnforced(internal), false);
  assert.throws(() => assertPlatformFunds({ ...internal, hardMonthlyCap: true }, "x"), isApiError("monthly_cap_exceeded"));
  assert.equal(assertPlatformFunds({ ...internal, hardMonthlyCap: true, monthlyCapUsd: 150 }, "x"), 50);
  // A configured first-party tenant (reserve var) is internal even before its stored mode is set.
  assert.equal(assertPlatformFunds(base, "azure/gpt-6.1-terra", true), Infinity);
});

test("an internal tenant at zero balance and over its soft cap is admitted; BYOK infra too", async t => {
  const { tenant, env } = await setup(t, { internal: true, cash: 0, cap: 5, today: 40 });
  const profile = await tenant.getProfile();
  assert.equal(profile?.billingMode, "internal");
  assert.equal(assertPlatformFunds(profile, "azure/gpt-6.1-terra"), Infinity);
  await assertByokInfraFunds(env, "test", 0);
  const headroom = await tenant.getFundingHeadroom({});
  assert.equal(headroom?.effectiveBilling, "internal");
  assert.equal(headroom?.capEnforced, false);
  assert.equal(headroom?.balanceDays, null, "balance days mean nothing for internal billing");
  assert.equal(headroom?.status, "warn");
});

test("a cap at or below month-to-date spend is refused without confirm, applied with it, and audited", async t => {
  const { tenant, patch } = await setup(t, { cash: 50, cap: 1000, pastDaily: 30, today: 20 });
  const mtd = (await tenant.getProfile())!.monthSpendUsd;
  assert.ok(mtd >= 20);

  const refused = await patch({ monthlyCapUsd: 5 });
  assert.equal(refused.status, 409);
  const body = await refused.json() as { error: { code: string; message: string }; effect: { blocksNow: boolean; requiresConfirmation: boolean } };
  assert.equal(body.error.code, "confirmation_required");
  assert.ok(body.effect.blocksNow);
  assert.match(body.error.message, /\$5\.00 monthly cap is at or below this tenant's month-to-date spend/);
  assert.match(body.error.message, /402 monthly_cap_exceeded until \d{4}-\d{2}-01 UTC/);
  assert.equal((await tenant.getProfile())!.monthlyCapUsd, 1000, "nothing changed");
  assert.deepEqual(await tenant.listOpsAudit(), []);

  const dry = await patch({ monthlyCapUsd: 5, dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal((await tenant.getProfile())!.monthlyCapUsd, 1000, "a dry run writes nothing");

  assert.equal((await patch({ monthlyCapUsd: 5, confirm: true })).status, 400, "confirm needs a reason");
  const applied = await patch({ monthlyCapUsd: 5, confirm: true, reason: "abuse stop" });
  assert.equal(applied.status, 200, await applied.clone().text());
  assert.equal((await tenant.getProfile())!.monthlyCapUsd, 5);
  const [entry] = await tenant.listOpsAudit();
  assert.deepEqual({ actor: entry.actor, field: entry.field, oldValue: entry.oldValue, newValue: entry.newValue, reason: entry.reason },
    { actor: "operator-a", field: "monthly_cap_usd", oldValue: "1000", newValue: "5", reason: "confirmed: abuse stop" });

  // Under a day of headroom at the trailing rate also needs confirmation; a roomy cap does not.
  if (!monthStartIsToday()) {
    assert.equal((await patch({ monthlyCapUsd: mtd + 10 })).status, 409, "leaves $10 at $30/day");
  }
  const roomy = await patch({ monthlyCapUsd: 5000, reason: "raise" });
  assert.equal(roomy.status, 200);
  // Only the fields sent change: a tier edit leaves the cap and writes one audit row.
  assert.equal((await patch({ tier: "enterprise" })).status, 200);
  const profile = (await tenant.getProfile())!;
  assert.deepEqual([profile.tier, profile.monthlyCapUsd], ["enterprise", 5000]);
  assert.deepEqual((await tenant.listOpsAudit()).map((a) => a.field), ["tier", "monthly_cap_usd", "monthly_cap_usd"]);
});

test("billing mode and hard caps are confirmed and audited; credits are audited", async t => {
  const { tenant, patch } = await setup(t, { internal: true, cash: 0, cap: 100, today: 150 });
  assert.equal((await patch({ hardMonthlyCap: true })).status, 409, "a hard cap over spend blocks at once");
  assert.equal((await patch({ billingMode: "prepaid" })).status, 409, "leaving internal billing at zero balance blocks");
  assert.equal((await patch({ monthlyCapUsd: 50 })).status, 200, "a soft cap on an internal tenant refuses nothing");
  await tenant.addCredits({ amountUsd: 10, refId: "ops:fixture", kind: "grant", audit: { actor: "operator-b", reason: "test grant" } });
  const audit = await tenant.listOpsAudit();
  assert.deepEqual(audit.map((a) => [a.action, a.field, a.oldValue, a.newValue, a.actor]), [
    ["credit_grant", "balance_usd", "0", "10", "operator-b"],
    ["update_limits", "monthly_cap_usd", "100", "50", "operator-a"],
  ]);
});

test("every funding 402 writes funding_blocked; an operator tenant's alerts at most once an hour", async t => {
  // A hard cap on an internal tenant is the one way an operator tenant can still be refused.
  const operator = await setup(t, { internal: true, cash: 0, cap: 5, today: 10 });
  await operator.tenant.updateTenantLimits({ hardMonthlyCap: true, audit: { actor: "test", reason: "fixture" } });
  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => executeStatelessRun(operator.env, "test", { input: "hello" }), isApiError("monthly_cap_exceeded"));
  }
  const blocked = operator.points.filter((p) => p.blobs[0] === "funding_blocked");
  assert.equal(blocked.length, 3, "one point per refusal");
  assert.deepEqual(blocked[0].blobs.slice(0, 10), [
    "funding_blocked", "test", "funding:stateless_run", "", "blocked", "azure/gpt-6.1-terra", "monthly_cap_exceeded",
    "Monthly spending cap of $5 reached.", "", "platform",
  ]);
  const sent = operator.alerts.filter((a) => a.eventType === "ops.funding_blocked");
  assert.equal(sent.length, 1, "once per tenant per hour");
  assert.equal(sent[0].tenantId, "tnt_ops_alerts");
  assert.equal(sent[0].payload.code, "monthly_cap_exceeded");

  // A self-serve refusal is recorded too, but does not page.
  const customer = await setup(t, { cash: 0 });
  await assert.rejects(() => executeStatelessRun(customer.env, "test", { input: "hello", model: "azure/gpt-6.1-terra" }), isApiError("insufficient_credits"));
  assert.equal(customer.points.filter((p) => p.blobs[0] === "funding_blocked" && p.blobs[6] === "insufficient_credits").length, 1);
  assert.equal(customer.alerts.length, 0);
});

test("the monitor warns once at 80% of the cap and on a spend spike; deep health reports headroom", async t => {
  const { tenant, env, alerts } = await setup(t, { internal: true, cash: 0, cap: 100, pastDaily: 5, today: 85 });
  (env as unknown as Record<string, string>).APP_RUNTIME_CREDIT_TENANT_IDS = "test";
  const first = await runFundingMonitor(env);
  assert.equal(first.length, 1);
  const warnings = alerts.filter((a) => a.eventType === "ops.funding_warning");
  assert.equal(warnings.length, 1);
  const kinds = (warnings[0].payload.warnings as Array<{ kind: string }>).map((w) => w.kind).sort();
  assert.ok(kinds.includes("spend_spike"), "85 today against 5/day");
  if (!monthStartIsToday()) assert.ok(kinds.includes("cap_80") || kinds.includes("cap_100"));
  await runFundingMonitor(env);
  assert.equal(alerts.filter((a) => a.eventType === "ops.funding_warning").length, 1, "deduplicated");

  const report = await buildDeepHealth(env, (async () => new Response("{}", { status: 200 })) as typeof fetch);
  assert.equal(report.funding.length, 1);
  assert.equal(report.funding[0].tenantId, "test");
  assert.equal(report.funding[0].effectiveBilling, "internal");
  assert.equal(report.funding[0].capEnforced, false);
  assert.ok(report.funding[0].capHeadroomUsd !== null);
  void tenant;
});

test("capChangeEffect and computeFundingHeadroom name what a cap would refuse", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const h = computeFundingHeadroom({
    tenantId: "tnt_x", billingMode: "prepaid", configuredFirstParty: false, operator: false, hardMonthlyCap: false,
    balanceUsd: 500, monthlyCapUsd: 1000, monthSpendUsd: 990, todaySpendUsd: 30, trailingDailyUsd: 236, now,
  });
  assert.equal(h.status, "warn");
  assert.equal(h.capHeadroomDays, 0.04);
  const effect = capChangeEffect(h, { monthlyCapUsd: 1100 }, false, false, now);
  assert.equal(effect.requiresConfirmation, true);
  assert.match(effect.message, /under a day at the trailing 7-day rate of \$236\.00\/day/);
  assert.equal(capChangeEffect(h, { monthlyCapUsd: 0 }, false, false, now).requiresConfirmation, false, "0 is no cap");
  const internal = computeFundingHeadroom({ ...h, billingMode: "internal", configuredFirstParty: false, operator: true, hardMonthlyCap: false,
    balanceUsd: 0, monthlyCapUsd: 5, monthSpendUsd: 990, todaySpendUsd: 30, trailingDailyUsd: 236, now, tenantId: "tnt_y" });
  assert.equal(internal.status, "warn", "over an alert-only cap is a warning, not a block");
  assert.equal(capChangeEffect(internal, { monthlyCapUsd: 5 }, false, false, now).requiresConfirmation, false);
  // A cap typed "at" spend that rounds a fraction of a cent above it, with no trailing rate to project from.
  const fresh = computeFundingHeadroom({
    tenantId: "tnt_z", billingMode: "prepaid", configuredFirstParty: false, operator: false, hardMonthlyCap: false,
    balanceUsd: 2, monthlyCapUsd: 1000, monthSpendUsd: 0.160035, todaySpendUsd: 0.160035, trailingDailyUsd: 0, now,
  });
  const atSpend = capChangeEffect(fresh, { monthlyCapUsd: 0.1600351 }, false, false, now);
  assert.equal(atSpend.requiresConfirmation, true, "within a cent of month-to-date spend is at the cap");
  assert.match(atSpend.message, /at or below this tenant's month-to-date spend/);
  assert.equal(capChangeEffect(fresh, { monthlyCapUsd: 5 }, false, false, now).requiresConfirmation, false, "real headroom, no rate: no confirm");
});

test("funding status counts the starter credit: a new account on it is ok, not '$0.00, refused'", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const base = {
    tenantId: "tnt_new", billingMode: "prepaid" as const, configuredFirstParty: false, operator: false, hardMonthlyCap: false,
    balanceUsd: 0, monthlyCapUsd: 0, monthSpendUsd: 0, todaySpendUsd: 0, trailingDailyUsd: 0, now,
  };
  const fresh = computeFundingHeadroom({ ...base, starterCreditUsd: 1, starterCreditModel: "azure/gpt-6-luna" });
  assert.equal(fresh.status, "ok");
  assert.deepEqual(fresh.reasons, []);
  assert.equal(fresh.starterCreditUsd, 1);
  assert.equal(fresh.funding, "starter credit $1.00 (default model azure/gpt-6-luna only); balance $0.00");
  const spent = computeFundingHeadroom({ ...base, starterCreditUsd: 0, starterCreditModel: "azure/gpt-6-luna" });
  assert.equal(spent.status, "warn");
  assert.equal(spent.funding, "balance $0.00, refused");
  assert.match(spent.reasons.join(" "), /refused with insufficient_credits/);
  const paying = computeFundingHeadroom({ ...base, balanceUsd: 5, starterCreditUsd: 0.25, starterCreditModel: "azure/gpt-6-luna" });
  assert.equal(paying.funding, "balance $5.00 + starter credit $0.25 (default model azure/gpt-6-luna only)");
  const operator = computeFundingHeadroom({ ...base, operator: true, starterCreditUsd: 1, starterCreditModel: "azure/gpt-6-luna" });
  assert.equal(operator.status, "blocked", "an operator tenant on prepaid with no cash still pages");
  assert.match(operator.reasons.join(" "), /only the starter credit \$1\.00/);
  const internal = computeFundingHeadroom({ ...base, billingMode: "internal", starterCreditUsd: 1 });
  assert.equal(internal.funding, "internal billing (never refused for balance)");
});

test("an agent run refused at admission (before any run row) writes funding_blocked", async t => {
  const { env, points, alerts, ctx } = await setup(t, { cash: 0 });
  const engine = new PiAgentEngine({ ctx, env, alarmJobs: {}, isDestroying: () => false, scheduleNextAlarm: () => {}, failRunsForCrashLoop: () => {} } as never);
  await assert.rejects(
    () => engine.assertRunAdmission({ tenantId: "test", model: "azure/gpt-6.1-terra" } as never, null),
    isApiError("insufficient_credits"),
  );
  const point = points.find((p) => p.blobs[0] === "funding_blocked");
  assert.deepEqual(point?.blobs.slice(0, 7), ["funding_blocked", "test", "funding:run", "", "blocked", "azure/gpt-6.1-terra", "insufficient_credits"]);
  assert.equal(alerts.length, 0, "a self-serve tenant does not page");
});

test("a browser session cap of 0 or under the open sessions is confirmed and audited; other values apply alone", async t => {
  const { tenant, patch } = await setup(t, { cash: 50 });
  assert.equal((await tenant.acquireBrowserSessionLease("agt_a", "s1", 60_000)).ok, true);
  assert.equal((await tenant.acquireBrowserSessionLease("agt_b", "s2", 60_000)).ok, true);

  const dry = await patch({ browserSessionLimit: 0, dryRun: true });
  assert.equal(dry.status, 200);
  const dryBody = await dry.json() as { effect: unknown; browserEffect: { requiresConfirmation: boolean; open: number; before: number; after: number } };
  assert.equal(dryBody.effect, null);
  assert.deepEqual({ ...dryBody.browserEffect, message: undefined }, { requiresConfirmation: true, open: 2, before: 20, after: 0, message: undefined });

  const refused = await patch({ browserSessionLimit: 0 });
  assert.equal(refused.status, 409);
  const body = await refused.json() as { error: { code: string; message: string } };
  assert.equal(body.error.code, "confirmation_required");
  assert.match(body.error.message, /cap of 0 refuses every browser_open/);
  assert.equal((await patch({ browserSessionLimit: 1 })).status, 409, "under the 2 sessions open now");
  assert.equal((await tenant.getProfile())!.browserSessionLimit, 20, "nothing changed");

  assert.equal((await patch({ browserSessionLimit: 0, confirm: true })).status, 400, "confirm needs a reason");
  assert.equal((await patch({ browserSessionLimit: 0, confirm: true, reason: "runaway browser use" })).status, 200);
  assert.equal((await tenant.getProfile())!.browserSessionLimit, 0);
  assert.equal((await tenant.acquireBrowserSessionLease("agt_c", "s3", 60_000)).ok, false);

  // A roomy cap needs no confirmation and changes only that field; null puts the default back.
  const roomy = await patch({ browserSessionLimit: 40, reason: "pilot" });
  assert.equal(roomy.status, 200, await roomy.clone().text());
  assert.equal((await patch({ browserSessionLimit: null })).status, 200);
  const profile = (await tenant.getProfile())!;
  assert.deepEqual([profile.browserSessionLimit, profile.monthlyCapUsd, profile.tier], [20, 0, profile.tier]);
  assert.deepEqual((await tenant.listOpsAudit()).map((a) => [a.field, a.oldValue, a.newValue, a.reason]), [
    ["browser_session_limit", "40", null, null],
    ["browser_session_limit", "0", "40", "pilot"],
    ["browser_session_limit", null, "0", "confirmed: runaway browser use"],
  ]);
});

test("#1442: a voice usage correction credits once and takes the amount off the original day's spend, so the cap admits again", async t => {
  const { db, tenant } = await setup(t, { cash: 10, cap: 10, today: 9 });
  const model = "elevenlabs/gemini-2.5-flash-lite";
  await tenant.settleUsage({ refId: "voice_elevenlabs:vc_fix", model, inputTokens: 0, outputTokens: 0, vmMs: 0, costUsd: 1, agentId: "agt_voice", note: "voice:vc_fix", responseCount: 0 });
  assert.equal((await tenant.getProfile())!.monthSpendUsd, 10);
  await assert.rejects(async () => assertPlatformFunds(await tenant.getProfile()), (e: unknown) => e instanceof ApiError && e.code === "monthly_cap_exceeded");

  const correction = { originalRefId: "voice_elevenlabs:vc_fix", refId: "voice_elevenlabs:vc_fix:refund", amountUsd: 0.8, model, agentId: "agt_voice", note: "voice:vc_fix:reconcile_refund" };
  assert.equal((await tenant.correctUsageCharge(correction)).creditedUsd, 0.8);
  assert.equal((await tenant.correctUsageCharge(correction)).creditedUsd, 0.8, "a retry returns the first credit");

  const credits = db.prepare("SELECT amount_usd FROM credit_ledger WHERE ref_id = ?").all(correction.refId);
  assert.deepEqual(credits.map((r) => r.amount_usd), [0.8], "one credit");
  const profile = (await tenant.getProfile())!;
  assert.equal(Math.round(profile.balanceUsd * 1e6) / 1e6, 9.8);
  assert.equal(profile.monthSpendUsd, 9.2);
  const today = new Date().toISOString().slice(0, 10);
  const daily = db.prepare("SELECT cost_usd FROM usage_daily WHERE day = ? AND model = ?").get(today, model) as { cost_usd: number };
  assert.equal(Math.round(daily.cost_usd * 1e6) / 1e6, 0.2);
  const agentDaily = db.prepare("SELECT cost_usd FROM usage_agent_daily WHERE day = ? AND agent_id = 'agt_voice' AND model = ?").get(today, model) as { cost_usd: number };
  assert.equal(Math.round(agentDaily.cost_usd * 1e6) / 1e6, 0.2);
  assert.ok(assertPlatformFunds(profile) > 0, "admitted again under the $10 cap");

  // All corrections of one charge together never return more than it, and none applies to a charge that does not exist.
  const rest = await tenant.correctUsageCharge({ ...correction, refId: "voice_elevenlabs:vc_fix:refund2", amountUsd: 5 });
  assert.equal(rest.creditedUsd, 0.2);
  assert.equal((await tenant.correctUsageCharge({ ...correction, refId: "voice_elevenlabs:vc_fix:refund3" })).creditedUsd, 0);
  await assert.rejects(() => tenant.correctUsageCharge({ ...correction, originalRefId: "voice_elevenlabs:missing", refId: "voice_elevenlabs:missing:refund" }),
    (e: unknown) => e instanceof ApiError && e.code === "usage_charge_not_found");
  await assert.rejects(() => tenant.correctUsageCharge({ ...correction, refId: "elsewhere" }),
    (e: unknown) => e instanceof ApiError && e.code === "invalid_credit_ref");
});
