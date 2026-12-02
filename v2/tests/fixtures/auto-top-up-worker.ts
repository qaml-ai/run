import assert from "node:assert/strict";
import { DurableObject } from "cloudflare:workers";
import type { BillingControls } from "../../sdk/src/types.ts";
import { encodeBillingCursor } from "../../worker/src/billing-activity.ts";
import app, { TenantDO as BaseTenantDO } from "../../worker/src/index.ts";
import { openSecret, vaultSecret } from "../../worker/src/crypto.ts";
import { webhookSubscribes } from "../../worker/src/webhooks.ts";
import { assertPlatformFunds } from "../../worker/src/starter-credit.ts";
import { TENANT_AUTO_TOP_UP_JOB } from "../../worker/src/tenant-do.ts";
import { ApiError, type Env } from "../../worker/src/types.ts";
import { TenantBilling } from "../../worker/src/tenant-billing.ts";
import { AlarmJobs } from "../../worker/src/lib/alarm-jobs.ts";
import { reviewCases } from "./auto-top-up-review.ts";
import { signedEvent } from "./auto-top-up-stripe.ts";
export { SignupGuardDO } from "../../worker/src/index.ts";
export { StripeServer } from "./auto-top-up-stripe.ts";

type Json = Record<string, any>;
type FixtureEnv = Env & { BILLING_CASE?: string; LEGACY: DurableObjectNamespace; LEGACY_WITH_CONTROLS: DurableObjectNamespace };
const nativeFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input, init) => {
  const request = new Request(input, init), url = new URL(request.url);
  if (url.hostname === "api.stripe.com") url.hostname = "stripe-fixture.test";
  assert.equal(url.hostname, "stripe-fixture.test");
  return nativeFetch(new Request(url, request)).then(response => {
    if (response.headers.has("x-fixture-network-error")) throw new Error("Fixture connection closed");
    return response;
  });
};
async function fake(path: string, body?: unknown): Promise<Json> {
  const res = await fetch(`https://stripe-fixture.test/${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
  return res.json();
}

export class LegacyTenantDO extends DurableObject {
  verifyApiKey() { return { tenantId: "skew", keyId: "key", scopes: ["*"] }; }
  getBillingSummary() { return { balanceUsd: 42, recent: [] }; }
  getInfraCredit() { return null; }
  reverseStripeCredit(input: Json) { this.ctx.storage.kv.put("reversal", input); }
  lastReversal() { return this.ctx.storage.kv.get("reversal"); }
}

export class LegacyTenantWithControlsDO extends LegacyTenantDO {
  getBillingControls(): BillingControls {
    return {
      monthlyCapControl: { selfServe: true, minUsd: 1, maxUsd: 10000, lastChange: null },
      autoTopUp: { available: true, enabled: false, status: "off", thresholdUsd: null, amountUsd: null, chargeUsd: null,
        card: null, monthCreditUsd: 0, remainingThisMonth: { topUps: 0, chargeUsd: 0 } },
    };
  }
}

export class TenantDO extends BaseTenantDO {
  protected override readonly alarmJobs = new AlarmJobs(this.ctx.storage, { now: () => Date.now() });
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, { ...env, OPS_ABUSE_ALERT_TENANT_ID: "ops", EVENTS_QUEUE: { send: (event: Json) => fake("_event", event) } as unknown as Queue });
  }
  // Advance the actual alarm handler explicitly, leaving Retry/lease deadlines inspectable between calls.
  override async alarm() {}
  private capDuringGet?: number;
  changeCapDuringNextBillingGet(cap: number) { this.capDuringGet = cap; }
  override async getInfraCredit() {
    // This RPC runs alongside the summary read, before a separate controls read could start.
    if (this.capDuringGet !== undefined) {
      const monthlyCapUsd = this.capDuringGet;
      this.capDuringGet = undefined;
      assert.ok((await this.applyBillingPatch({ monthlyCapUsd, confirm: true, actor: { kind: "console", keyId: "", keyPrefix: "" } })).ok);
    }
    return super.getInfraCredit();
  }
  private failRecord = false;
  failSessionRecording() { this.failRecord = true; }
  private checkRecording() {
    if (this.failRecord) {
      this.failRecord = false;
      throw new ApiError(503, "stripe_unavailable", "Stripe request failed; retry later");
    }
  }
  override async recordStripeSetupSession(order: string, session: string) {
    this.checkRecording();
    await super.recordStripeSetupSession(order, session);
  }
  override async recordStripeCheckoutSession(order: string, session: string) {
    this.checkRecording();
    await super.recordStripeCheckoutSession(order, session);
  }
  private legacyCheckout = false;
  rollBackCheckout() { this.legacyCheckout = true; }
  restoreEarlierCheckoutAmount(order: string, amount: number) {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("UPDATE stripe_checkout_orders SET credit_micros=? WHERE order_id=?", amount, order);
      this.ctx.storage.sql.exec("UPDATE stripe_order_customers SET credit_micros=NULL WHERE order_id=?", order);
    });
    this.reopenBilling();
  }
  override async prepareStripeCheckout(input: Parameters<BaseTenantDO["prepareStripeCheckout"]>[0]) {
    if (!this.legacyCheckout) return super.prepareStripeCheckout(input);
    // origin/main's checkout reservation and amount check, against this tenant's persisted rows.
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec(`INSERT OR IGNORE INTO stripe_checkout_orders (request_id, live, order_id, credit_micros, billing_url, created_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6)`, input.requestId, Number(input.live), crypto.randomUUID(), input.creditMicros, input.billingUrl, Date.now());
      const row = sql.exec<{ order_id: string; credit_micros: number; billing_url: string; created_at: number }>(
        `SELECT order_id, credit_micros, billing_url, created_at FROM stripe_checkout_orders WHERE request_id = ?1 AND live = ?2`, input.requestId, Number(input.live),
      ).one();
      if (row.credit_micros !== input.creditMicros) throw new ApiError(409, "checkout_conflict", "requestId was already used for another credit amount");
      if (Date.now() - row.created_at >= 23 * 60 * 60_000) throw new ApiError(409, "checkout_expired", "Refresh your balance and start a new purchase");
      return { orderId: row.order_id, billingUrl: row.billing_url };
    });
  }
  private checkoutAge = 0;
  ageNextCheckout(ms: number) { this.checkoutAge = ms; }
  override async reserveStripePaymentCheckoutWithConfirmation(input: Parameters<BaseTenantDO["reserveStripePaymentCheckoutWithConfirmation"]>[0]) {
    const result = await super.reserveStripePaymentCheckoutWithConfirmation(input);
    if (this.checkoutAge && result.ok && result.order.expiresAt) {
      result.order.expiresAt -= this.checkoutAge;
      const { orderId, expiresAt } = result.order;
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("UPDATE stripe_order_customers SET expires_at=? WHERE order_id=?", expiresAt, orderId);
        this.ctx.storage.sql.exec("UPDATE stripe_checkout_holds SET expires_at=?,next_check_at=? WHERE order_id=?", expiresAt, expiresAt, orderId);
      });
      this.checkoutAge = 0;
    }
    return result;
  }
  async tick() { await this.makeAlarmJobsDue(); await super.alarm(); }
  makeDue(age = 0, sinceTry = age) {
    this.ctx.storage.sql.exec("UPDATE auto_top_up_attempts SET next_try_at=0,lease_until=0,created_at=created_at-?,updated_at=updated_at-?,last_create_at=last_create_at-? WHERE status IN ('pending','processing') OR poll_review=1", age, sinceTry, sinceTry);
  }
  async atTime(at: number, costUsd?: number) {
    const native = Date;
    globalThis.Date = new Proxy(native, {
      get(target, key) { return key === "now" ? () => at : Reflect.get(target, key); },
      construct(target, args) { return Reflect.construct(target, args.length ? args : [at]); },
    });
    try {
      if (costUsd === undefined) await this.tick();
      else await this.settleUsage({ costUsd, refId: crypto.randomUUID(), model: "fixture", vmMs: 0, inputTokens: 0, outputTokens: 0 });
    } finally { globalThis.Date = native; }
  }
  async triggerReads() {
    // Reopen TenantBilling against the persisted schema, as after DO hibernation.
    const reads: string[] = [];
    const profile = (await this.getProfile())!;
    const spend = (await this.getBillingSummary()).monthSpendUsd;
    const sql = this.ctx.storage.sql;
    const storage = { transactionSync: <T>(fn: () => T) => this.ctx.storage.transactionSync(fn), sql: { exec(query: string, ...args: SqlStorageValue[]) {
      reads.push(query);
      return sql.exec(query, ...args);
    } } } as DurableObjectStorage;
    const unexpected = (): never => { throw Error("unexpected trigger dependency"); };
    const billing = new TenantBilling(storage, this.env, {
      profile: () => profile, internal: () => false, spend: () => { reads.push("month spend"); return spend; },
      suspended: unexpected, headroom: unexpected, audit: unexpected, alarm: async () => {}, waitUntil: () => {}, claimAlert: unexpected, credit: unexpected,
    });
    billing.trigger();
    billing.trigger();
    return reads;
  }
  settingsCount() { return this.ctx.storage.sql.exec("SELECT 1 FROM auto_top_up").toArray().length; }
  legacyDeclinePause(attempt: string) {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("UPDATE auto_top_up_attempts SET fingerprint_check_at=NULL WHERE id=?", attempt);
      this.ctx.storage.sql.exec(`INSERT OR REPLACE INTO stripe_card_action_required
        SELECT c.live,c.payment_method_id,c.fingerprint,a.card_failure_reason FROM stripe_cards c
        JOIN auto_top_up_attempts a USING(live) WHERE a.id=?`, attempt);
    });
    this.reopenBilling();
  }
  legacyRemoveCap() {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DROP TRIGGER IF EXISTS stripe_cap_removed");
      this.ctx.storage.sql.exec("UPDATE tenant_profile SET monthly_cap_usd=0 WHERE id=1");
    });
    this.reopenBilling();
  }
  legacyReviewPause() { this.ctx.storage.sql.exec("UPDATE auto_top_up SET paused_reason='needs_review' WHERE id=1"); }
  reviewCreatedAt(id: string, at: number) { this.ctx.storage.sql.exec("UPDATE auto_top_up_attempts SET created_at=? WHERE id=? AND status='needs_review'", at, id); }
  order(id: string) { return this.ctx.storage.sql.exec("SELECT * FROM stripe_card_setups WHERE order_id=?", id).one(); }
  setupCheckAt(order: string) { return this.ctx.storage.sql.exec("SELECT setup_check_at FROM stripe_order_customers WHERE order_id=?", order).one().setup_check_at; }
  tieSetupTimes(first: string, second: string) {
    this.ctx.storage.sql.exec("UPDATE stripe_card_setups SET created_at=(SELECT created_at FROM stripe_card_setups WHERE order_id=?) WHERE order_id=?", first, second);
  }
  savedCardId() { return this.ctx.storage.sql.exec("SELECT payment_method_id FROM stripe_cards WHERE live=0").one().payment_method_id; }
  pendingPayments() { return this.ctx.storage.sql.exec("SELECT payment_intent FROM stripe_pending_purchases ORDER BY rowid").toArray().map(r => r.payment_intent); }
  expirePurchases() { this.ctx.storage.sql.exec("UPDATE stripe_checkout_holds SET expires_at=0,next_check_at=0"); }
  reopenBilling() { this["billingState"] = undefined; }
  legacyReceipt(pi: string, usd: number) {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("INSERT INTO credit_ledger(id,ref_id,amount_usd,kind,created_at) VALUES(?,?,?,'topup',?)",
        crypto.randomUUID(), `stripe:${pi}`, usd, Date.now());
      this.ctx.storage.sql.exec("UPDATE tenant_profile SET balance_usd=balance_usd+? WHERE id=1", usd);
    });
  }
  legacyPendingRefund(pi: string) {
    this.ctx.storage.sql.exec("DELETE FROM stripe_pending_refunds WHERE payment_intent=?", pi);
  }
  legacyReversal(pi: string) {
    this.ctx.storage.sql.exec("INSERT INTO stripe_credit_reversals VALUES(?,?,?)", "stripe:refund:re_rollback", pi, 1055);
  }
  reviewLastCreate(id: string, at: number) { this.ctx.storage.sql.exec("UPDATE auto_top_up_attempts SET last_create_at=? WHERE id=?", at, id); }
  previousMonth(at: number) { this.ctx.storage.sql.exec("UPDATE auto_top_up_attempts SET created_at=?", at); }
  previousReceipts(at: number) { this.ctx.storage.sql.exec("UPDATE credit_ledger SET created_at=? WHERE kind='topup'", at); }
  holds() { return this.ctx.storage.sql.exec("SELECT * FROM stripe_checkout_holds").toArray(); }
  job() { return this.alarmJobs.list().find(job => job.id === TENANT_AUTO_TOP_UP_JOB)?.time; }
  reviewIndex() {
    return this.ctx.storage.sql.exec("EXPLAIN QUERY PLAN SELECT 1 FROM auto_top_up_attempts WHERE live=? AND status='needs_review' LIMIT 1", 0).one().detail;
  }
  legacySettings() { this.ctx.storage.sql.exec("UPDATE auto_top_up SET threshold_cents=2500,amount_cents=1000"); }
  previousBillingSchema() {
    this.ctx.storage.sql.exec(`DROP INDEX IF EXISTS stripe_pending_debit_intent; DROP INDEX IF EXISTS auto_top_up_card_failure; DROP TABLE stripe_unsaveable_sessions; ALTER TABLE auto_top_up_attempts DROP COLUMN fingerprint; DROP INDEX auto_top_up_failed_card; ALTER TABLE auto_top_up_attempts DROP COLUMN confirm_count; ALTER TABLE auto_top_up_attempts DROP COLUMN first_threshold_cents; DROP INDEX stripe_pending_refunds_by_intent; DROP INDEX stripe_checkout_holds_ready; DROP INDEX auto_top_up_month; DROP INDEX auto_top_up_latest_success; DROP INDEX auto_top_up_review;
      DROP TABLE stripe_pending_purchases; DROP TABLE stripe_pending_reversals; ALTER TABLE stripe_cards DROP COLUMN order_created_at;
      ALTER TABLE stripe_cards DROP COLUMN fingerprint; ALTER TABLE auto_top_up_attempts DROP COLUMN last_create_at;
      ALTER TABLE auto_top_up_attempts DROP COLUMN stripe_request_id; ALTER TABLE auto_top_up_attempts DROP COLUMN held_retry_at; ALTER TABLE auto_top_up_attempts DROP COLUMN first_cap_usd;
      ALTER TABLE auto_top_up_attempts DROP COLUMN poll_review; ALTER TABLE auto_top_up DROP COLUMN resume_after_pi; ALTER TABLE auto_top_up_attempts DROP COLUMN lookup_only;`);
  }
  disputeCount() { return this.ctx.storage.sql.exec("SELECT 1 FROM stripe_disputes").toArray().length; }
  consoleIndex() {
    return this.ctx.storage.sql.exec("EXPLAIN QUERY PLAN SELECT sealed_console_key FROM console_accounts WHERE tenant_id=?", "fixture").one().detail;
  }
  attempts() { return this.ctx.storage.sql.exec("SELECT * FROM auto_top_up_attempts ORDER BY rowid").toArray(); }
  expireCustomerReservation() { this.ctx.storage.sql.exec("UPDATE stripe_customers SET created_at=0 WHERE customer_id IS NULL"); }
  forgetOwnedConsoleKey() { this.ctx.storage.kv.delete("console_session_key"); }
  shiftSpend(day: string) { this.ctx.storage.sql.exec("UPDATE usage_daily SET day=?", day); }
  deadline() { return this.ctx.storage.getAlarm(); }
  reserveTenants(ids: string) { this.env.APP_RUNTIME_CREDIT_TENANT_IDS = ids; }
  gate(on: boolean) { this.env.STRIPE_AUTO_TOP_UP = on ? "on" : undefined; }
  async clearDeadline() { await this.alarmJobs.cancel(TENANT_AUTO_TOP_UP_JOB); }
  async admission() {
    try { assertPlatformFunds(await this.getProfile()); return { status: 200 }; }
    catch (error) { if (error instanceof ApiError) return { status: error.status, code: error.code }; throw error; }
  }
}

function billingFixture(env: FixtureEnv, ctx: ExecutionContext) {
  const stub = (name: string) => env.TENANT_DO.get(env.TENANT_DO.idFromName(name)) as unknown as DurableObjectStub<TenantDO>;
  const route = async (path: string, method: string, token: string, body?: unknown, bindings: Env = env) => {
    const request = new Request("https://billing.test/v2/" + path, { method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const res = await app.fetch(request, bindings, ctx);
    return { status: res.status, body: await res.json() as Json };
  };
  const account = async (id = "tnt_" + crypto.randomUUID().replaceAll("-", "")) => {
    const sealed = await stub("__console_session_key__:" + id).ensureConsoleSessionKey(id, "billing fixture", {});
    const token = await openSecret(sealed, vaultSecret(env));
    const doStub = stub(id);
    const billing = async (path: string, method: string, body?: unknown, key = token, bindings = env as Env) => {
      const result = await route("billing" + path, method, key, body, bindings);
      if (method === "POST" && result.status === 200 && (path === "/checkout" || path === "/card")) {
        await fake("_session", { session: result.body.url.split("/").at(-1), status: "complete" });
      }
      return result;
    };
    const patch = (body: Json, key = token) => billing("", "PATCH", body, key);
    const get = async () => (await billing("", "GET")).body;
    const setup = async (settings?: Json) => {
      const r = await billing("/card", "POST", { autoTopUp: settings, confirm: true });
      assert.equal(r.status, 200, r.body.error?.code);
      return (await fake("_state")).sessions.at(-1);
    };
    const sync = async (session: Json) => billing("/card/sync", "POST", { session: session.id });
    const settle = (costUsd: number) => doStub.settleUsage({ costUsd, refId: crypto.randomUUID(), model: "fixture", vmMs: 0, inputTokens: 0, outputTokens: 0 });
    return { id, token, stub: doStub, billing, patch, get, setup, sync, settle };
  };
  const ok = (r: { status: number; body: Json }) => { assert.equal(r.status, 200, r.body.error?.code); return r.body; };
  const error = (r: { status: number; body: Json }, status: number, code: string) => {
    assert.equal(r.status, status, r.body.error?.code); assert.equal(r.body.error.code, code); return r.body;
  };
  const post = async (type: string, object: Json) => {
    const res = await app.fetch(signedEvent(type, object), env, ctx);
    assert.equal(res.status, 200, await res.text());
  };
  const state = () => fake("_state");
  const calls = async (path: string) => (await state()).requests.filter((r: Json) => r.path === path);
  const charge = async (settings = { thresholdUsd: 2, amountUsd: 10 }) => {
    const a = await account();
    ok(await a.sync(await a.setup(settings)));
    return a;
  };
  const deliver = (type: string, data: Json, bindings: Env = env) => app.fetch(signedEvent(type, data), bindings, ctx);
  const admin = async (path: string, method: string, body?: Json, bindings: Env = env) => {
    const res = await app.fetch(new Request("https://billing.test/v2/admin/" + path, { method,
      headers: { "x-admin-key": env.ADMIN_SECRET!, "x-ops-viewer": "billing-operator", "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }) }), bindings, ctx);
    return { status: res.status, body: await res.json() as Json };
  };
  return { stub, route, admin, account, ok, error, post, deliver, state, calls, charge, fake, env };
}
export type BillingFixture = ReturnType<typeof billingFixture>;

export default {
  async test(_controller: unknown, env: FixtureEnv, ctx: ExecutionContext) {
    const fixture = billingFixture(env, ctx);
    if (env.BILLING_CASE) return reviewCases[env.BILLING_CASE](fixture);
    const { stub, route, admin, account, ok, error, post, state, calls, charge } = fixture;
    const customerAccount = await account();
    const firstKey = (await customerAccount.stub.prepareStripeCustomer({ live: false })).createKey!;
    assert.equal((await customerAccount.stub.prepareStripeCustomer({ live: false })).createKey, firstKey);
    await customerAccount.stub.expireCustomerReservation();
    const secondKey = (await customerAccount.stub.prepareStripeCustomer({ live: false })).createKey!;
    assert.notEqual(firstKey, secondKey);
    await assert.rejects(customerAccount.stub.recordStripeCustomer({ live: false, createKey: firstKey, customerId: "cus_stale" }));
    for (const customerId of ["cus_first", "cus_other"]) {
      assert.equal(await customerAccount.stub.recordStripeCustomer({ live: false, createKey: secondKey, customerId }), "cus_first");
    }

    // Some older sign-ins have only the directory copy of the sealed key.
    const login = ok(await admin("console/oauth-login", "POST", { provider: "github", externalId: "473", login: "captest",
      emailVerified: true, email: "captest@example.test" }));
    await stub("__console_session_key__:" + login.tenantId).forgetOwnedConsoleKey();
    ok(await route("billing", "PATCH", login.apiKey, { monthlyCapUsd: 1001, confirm: true }));
    const mixed = { ...env, TENANT_DO: {
      idFromName: (name: string) => name, get: (name: string) => name === "__console_accounts__" ? env.LEGACY.getByName(name) : stub(name),
    } } as unknown as Env;
    error(await route("billing", "PATCH", login.apiKey, { monthlyCapUsd: 1100, confirm: true }, mixed), 503, "billing_settings_unavailable");

    assert.match(String(await stub("__console_accounts__").consoleIndex()), /idx_console_accounts_tenant/);
    // Missing method and a failed directory read both preserve authenticated API-key brakes.
    const down = { ...env, TENANT_DO: { idFromName: (name: string) => name, get: (name: string) => name === "__console_accounts__"
      ? { isConsoleSessionToken: async () => { throw Error("fixture outage"); } } : stub(name) } } as unknown as Env;
    for (const bindings of [mixed, down]) {
      const brakes = await charge();
      const update = (body: Json) => brakes.billing("", "PATCH", body, brakes.token, bindings);
      ok(await update({ monthlyCapUsd: 90 }));
      assert.equal((await brakes.get()).monthlyCapControl.lastChange.by, "api_key");
      assert.equal(ok(await update({ autoTopUp: { enabled: false } })).autoTopUp.offReason, "api_key");
      error(await update({ monthlyCapUsd: 100, confirm: true }), 503, "billing_settings_unavailable");
      ok(await brakes.billing("/card", "DELETE", undefined, brakes.token, bindings));
    }

    // Both directions of the return-page/webhook race, card replacement and order ownership.
    const a = await account();
    assert.equal((await a.get()).autoTopUp.available, true);
    const session = await a.setup();
    const creation = (await calls("/v1/checkout/sessions")).at(-1);
    const order = session.metadata.order;
    assert.deepEqual(creation.params, { mode: "setup", customer: session.customer, currency: "usd", "payment_method_types[0]": "card",
      expires_at: String(Math.floor((Number((await a.stub.order(order)).created_at) + 3600000) / 1000)),
      client_reference_id: order, success_url: "https://billing.test/console/billing?card=saved&session={CHECKOUT_SESSION_ID}",
      cancel_url: "https://billing.test/console/billing?card=cancelled", "metadata[purpose]": "agent-runtime-card",
      "setup_intent_data[metadata][purpose]": "agent-runtime-card", "metadata[order]": order, "setup_intent_data[metadata][order]": order,
      "metadata[tenant]": a.id, "setup_intent_data[metadata][tenant]": a.id });
    assert.equal(creation.key, "camelrun:card-setup:" + order);
    const createdCustomer = (await calls("/v1/customers")).at(-1);
    assert.equal(createdCustomer.params["metadata[tenant]"], a.id);
    assert.equal(createdCustomer.params["metadata[purpose]"], "agent-runtime-credit");
    await fake("_session", { session: session.id, status: "open" });
    error(await a.sync(session), 409, "card_session_incomplete");
    await fake("_session", { session: session.id, status: "complete" });
    error(await (await account()).sync(session), 404, "card_session_not_found");
    error(await a.sync({ id: "cs_test_unknown" }), 404, "card_session_not_found");
    ok(await a.sync(session));
    await post("checkout.session.completed", session);
    const second = await a.setup();
    await post("checkout.session.completed", second);
    ok(await a.sync(second));
    error(await a.sync(session), 409, "card_setup_superseded");
    assert.equal((await calls(`/v1/payment_methods/${session.setup_intent.payment_method.id}/detach`)).length, 1);
    assert.deepEqual((await a.get()).autoTopUp.card, { brand: "visa", last4: "4242", expMonth: 7, expYear: 2032 });

    ok(await a.billing("/checkout", "POST", { amountUsd: 10, saveCard: true }));
    const payment = (await state()).sessions.at(-1), paidParams = (await calls("/v1/checkout/sessions")).at(-1).params;
    assert.equal(paidParams.customer, session.customer);
    assert.equal(paidParams["payment_intent_data[setup_future_usage]"], "off_session");
    assert.equal(paidParams["metadata[save_card]"], "1");
    assert.equal(paidParams["payment_intent_data[metadata][save_card]"], "1");
    assert.equal(paidParams.success_url, "https://billing.test/console/billing?checkout=success&card=saved&session={CHECKOUT_SESSION_ID}");
    await post("checkout.session.completed", payment);
    await post("checkout.session.completed", payment);
    assert.equal((await a.get()).balanceUsd, 10);

    // Sign-in issuer, the cap effect, funding admission and the per-field audit.
    const tokenResponse = await route("tokens", "POST", a.token, { name: "console-session", scopes: ["billing:read", "billing:write"] });
    assert.equal(tokenResponse.status, 201);
    const api = tokenResponse.body.token;
    error(await a.patch({ monthlyCapUsd: 2000, confirm: true }, api), 403, "console_required");
    error(await a.billing("/card", "POST", {}, api), 403, "console_required");
    error(await a.billing("/checkout", "POST", { amountUsd: 10, saveCard: true }, api), 403, "console_required");
    error(await a.patch({ monthlyCapUsd: 10001 }), 400, "cap_above_self_serve_max");
    for (const input of [{ confirm: true }, { monthlyCapUsd: 0 }, { monthlyCapUsd: 1.5 }, { autoTopUp: {} }, { autoTopUp: { amountUsd: 4 } },
      { autoTopUp: { thresholdUsd: 1001 } }, { autoTopUp: { enabled: "on" } }, { monthlyCapUsd: 100, confirm: 1 }]) error(await a.patch(input), 400, "invalid_request");
    const invalid = async (path: string, method: string, input: unknown, message: string) => {
      assert.equal(error(await a.billing(path, method, input), 400, "invalid_request").error.message, message);
    };
    await invalid("", "PATCH", [], "Expected a JSON object.");
    await invalid("", "PATCH", {}, "Send `monthlyCapUsd` or `autoTopUp`.");
    await invalid("", "PATCH", { monthlyCapUsd: 0 }, "`monthlyCapUsd` must be whole dollars from $1 to $10,000.");
    await invalid("", "PATCH", { autoTopUp: {} }, "Send `enabled`, `thresholdUsd` or `amountUsd` in `autoTopUp`.");
    await invalid("", "PATCH", { autoTopUp: { amountUsd: 3 } }, "`autoTopUp.amountUsd` must be whole dollars from $5 to $1,000.");
    await invalid("", "PATCH", { autoTopUp: { thresholdUsd: 1001 } }, "`autoTopUp.thresholdUsd` must be whole dollars from $1 to $1,000.");
    await invalid("", "PATCH", { autoTopUp: { enabled: 1 } }, "`autoTopUp.enabled` must be true or false.");
    await invalid("", "PATCH", { autoTopUp: { enabled: true } }, "Auto top-up needs `thresholdUsd` and `amountUsd`.");
    await invalid("/card", "POST", { autoTopUp: {} }, "Auto top-up needs `thresholdUsd` and `amountUsd`.");
    await invalid("/card", "POST", { autoTopUp: { thresholdUsd: 4 } }, "Auto top-up needs `thresholdUsd` and `amountUsd`.");
    await invalid("/card", "POST", { confirm: 1 }, "`confirm` must be true or false.");
    ok(await a.billing("/checkout", "POST", { amountUsd: 10, saveCard: false }));
    assert.equal((await calls("/v1/checkout/sessions")).at(-1).params.customer, undefined);
    await invalid("/card/sync", "POST", { session: "pi_fixture" }, "`session` must be a Stripe Checkout session id.");
    const preview = error(await a.patch({ monthlyCapUsd: 2000 }), 409, "confirmation_required");
    assert.equal(preview.error.message, "A $2,000.00 monthly cap lets your agents spend $2,000.00 more this month. Send confirm: true to apply it.");
    assert.equal(preview.effect.monthlyCap.fromUsd, 1000);
    assert.equal(ok(await a.patch({ monthlyCapUsd: 2000, confirm: true })).monthlyCapControl.lastChange.by, "console");
    assert.equal(ok(await a.patch({ monthlyCapUsd: 100 }, api)).monthlyCapControl.lastChange.keyPrefix, tokenResponse.body.prefix);
    await a.settle(10);
    error(await a.patch({ monthlyCapUsd: 9 }, api), 409, "confirmation_required");
    ok(await a.patch({ monthlyCapUsd: 9, confirm: true }, api));
    assert.deepEqual(await a.stub.admission(), { status: 402, code: "monthly_cap_exceeded" });
    const recent = await account();
    await recent.settle(70);
    await recent.stub.shiftSpend(new Date(Date.now() - 86400000).toISOString().slice(0, 10));
    const monthSpend = (await recent.get()).monthSpendUsd;
    const soon = error(await recent.patch({ monthlyCapUsd: monthSpend + 5 }), 409, "confirmation_required");
    assert.equal(soon.effect.monthlyCap.blocksInDays, 0.5);
    assert.match(soon.error.message, /recent rate of \$10\.00 a day.*about 12 hours/);
    const body = { enabled: true, amountUsd: 25, thresholdUsd: 5 };
    const confirmNow = error(await a.patch({ monthlyCapUsd: 2000, autoTopUp: body }), 409, "confirmation_required");
    assert.equal(confirmNow.effect.chargesNowUsd, 26.38);
    assert.deepEqual(confirmNow.effect.autoTopUp, { maxTopUps: 80, maxChargeUsd: 2110.4 });
    ok(await a.patch({ monthlyCapUsd: 2000, autoTopUp: body, confirm: true }));
    const audit = await a.stub.listOpsAudit();
    for (const field of ["monthly_cap_usd", "auto_top_up_enabled", "auto_top_up_threshold_usd", "auto_top_up_amount_usd"]) {
      assert.ok(audit.some(row => row.field === field && row.actor === "console" && row.action === "self_serve" && row.reason === null));
    }
    const off = ok(await a.patch({ autoTopUp: { enabled: false } }, api));
    assert.equal(off.autoTopUp.offReason, "api_key");
    assert.equal(ok(await a.patch({ autoTopUp: { enabled: false } })).autoTopUp.offReason, undefined);
    const pendingCard = await a.setup({ thresholdUsd: 2, amountUsd: 10 });
    assert.equal(ok(await a.billing("/card", "DELETE", undefined, api)).autoTopUp.offReason, "card_removed");
    await post("checkout.session.completed", pendingCard);
    assert.equal((await a.get()).autoTopUp.card, null);
    error(await a.billing("/card", "DELETE"), 404, "card_not_found");

    const limits = await account();
    ok(await limits.sync(await limits.setup()));
    ok(await limits.patch({ monthlyCapUsd: 10 }));
    const aboveCap = (response: Awaited<ReturnType<typeof limits.patch>>) => {
      assert.equal(error(response, 409, "amount_above_monthly_cap").error.message,
        "Auto top-up can't add more than your monthly cap in a month. Lower the amount or raise the cap.");
    };
    const settings = { thresholdUsd: 2, amountUsd: 15 };
    aboveCap(await limits.patch({ autoTopUp: settings, confirm: true }));
    const beforeSetup = (await state()).requests.length;
    aboveCap(await limits.billing("/card", "POST", { autoTopUp: settings, confirm: true }));
    assert.equal((await state()).requests.length, beforeSetup);
    // The amount fits the proposed raise exactly. A rejected combined lower changes neither field.
    ok(await limits.patch({ monthlyCapUsd: 15, autoTopUp: settings, confirm: true }));
    aboveCap(await limits.patch({ monthlyCapUsd: 9, autoTopUp: { amountUsd: 10 }, confirm: true }));
    assert.equal((await limits.get()).monthlyCapUsd, 15);
    assert.equal((await limits.get()).autoTopUp.amountUsd, 15);
    const delayedSetup = await limits.setup(settings);
    ok(await limits.patch({ monthlyCapUsd: 10 }));
    aboveCap(await limits.sync(delayedSetup));
    aboveCap(await limits.patch({ autoTopUp: { thresholdUsd: 3 } }));
    aboveCap(await limits.patch({ autoTopUp: { enabled: true }, confirm: true }));
    assert.equal((await limits.stub.attempts()).length, 0);
    ok(await limits.patch({ autoTopUp: { enabled: false } }));
    const enabledAtCap = ok(await limits.patch({ autoTopUp: { enabled: true, amountUsd: 10 }, confirm: true }));
    assert.equal(enabledAtCap.autoTopUp.monthCreditUsd, 10);
    await limits.stub.tick();
    ok(await limits.patch({ monthlyCapUsd: 5 }));
    const disabledAboveCap = ok(await limits.patch({ autoTopUp: { enabled: false } })).autoTopUp;
    assert.equal(disabledAboveCap.enabled, false);
    assert.equal(disabledAboveCap.monthCreditUsd, 10);

    // The preview quotes all the immediate purchases, bounded by both the threshold and the cap.
    const chain = await account();
    ok(await chain.patch({ monthlyCapUsd: 17 }));
    const chainSettings = { thresholdUsd: 10, amountUsd: 10 };
    const chainMessage = "Your credit is $0.00, under $10.00, so this charges $10.55 to your card now, adding $10.00 of credit.";
    const setupRequests = (await state()).requests.length;
    const setupPreview = error(await chain.billing("/card", "POST", { autoTopUp: chainSettings }), 409, "confirmation_required");
    assert.deepEqual(setupPreview.effect.chargesNow, { topUps: 1, chargeUsd: 10.55, creditUsd: 10 });
    assert.equal(setupPreview.effect.chargesNowUsd, 10.55);
    assert.equal(setupPreview.error.message, chainMessage + " Send confirm: true to apply it.");
    assert.equal((await state()).requests.length, setupRequests);
    ok(await chain.sync(await chain.setup(chainSettings)));
    await chain.stub.tick();
    await chain.stub.tick();
    await chain.settle(2);
    assert.equal((await chain.get()).autoTopUp.status, "capped");
    const uncapped = error(await chain.patch({ monthlyCapUsd: 100 }), 409, "confirmation_required");
    assert.deepEqual(uncapped.effect.chargesNow, { topUps: 1, chargeUsd: 10.55, creditUsd: 10 });
    assert.equal((await chain.stub.attempts()).length, 1);

    // A replacement with no settings previews the whole chain from the stored settings.
    const cardOnly = await charge(chainSettings);
    await fake("_outcomes", [{ code: "card_declined" }]);
    await cardOnly.stub.tick();
    ok(await cardOnly.patch({ monthlyCapUsd: 17 }));
    const beforePreview = (await state()).requests.length;
    const storedPreview = error(await cardOnly.billing("/card", "POST", {}), 409, "confirmation_required");
    assert.deepEqual(storedPreview.effect, setupPreview.effect);
    assert.equal((await state()).requests.length, beforePreview);
    ok(await cardOnly.sync(await cardOnly.setup()));
    assert.equal((await cardOnly.get()).autoTopUp.status, "charging");

    // Older setup completions preserve later card saves and later settings edits independently.
    const superseded = await account();
    const older = await superseded.setup({ thresholdUsd: 4, amountUsd: 50 });
    const newer = await superseded.setup({ thresholdUsd: 2, amountUsd: 5 });
    await superseded.stub.tieSetupTimes(older.metadata.order, newer.metadata.order);
    ok(await superseded.sync(newer));
    const requestsBeforeReplay = (await state()).requests.length;
    await post("checkout.session.completed", older);
    error(await superseded.sync(older), 409, "card_setup_superseded");
    assert.equal(await superseded.stub.savedCardId(), newer.setup_intent.payment_method.id);
    assert.equal((await superseded.get()).autoTopUp.amountUsd, 5);
    assert.equal((await superseded.stub.order(older.metadata.order)).status, "superseded");
    assert.equal((await state()).requests.length, requestsBeforeReplay + 2);
    assert.equal((await calls(`/v1/payment_methods/${newer.setup_intent.payment_method.id}/detach`)).length, 0);
    const ordered = await account();
    const firstSetup = await ordered.setup({ thresholdUsd: 4, amountUsd: 50 });
    const lastSetup = await ordered.setup({ thresholdUsd: 2, amountUsd: 5 });
    await ordered.stub.tieSetupTimes(firstSetup.metadata.order, lastSetup.metadata.order);
    error(await ordered.sync(firstSetup), 409, "card_setup_superseded");
    await post("checkout.session.completed", lastSetup);
    assert.equal(await ordered.stub.savedCardId(), lastSetup.setup_intent.payment_method.id);
    assert.equal((await ordered.get()).autoTopUp.amountUsd, 5);
    assert.equal((await ordered.get()).autoTopUp.thresholdUsd, 2);

    const pendingSettings = await superseded.setup({ thresholdUsd: 5, amountUsd: 50 });
    ok(await superseded.patch({ autoTopUp: { amountUsd: 9 }, confirm: true }));
    ok(await superseded.sync(pendingSettings));
    assert.equal(await superseded.stub.savedCardId(), pendingSettings.setup_intent.payment_method.id);
    assert.equal((await superseded.get()).autoTopUp.amountUsd, 9);

    const threshold = await account();
    // SQLite dollar balances can carry floating-point residue after settlements.
    await threshold.stub.addCredits({ amountUsd: 9.999999999999998, refId: "grant" });
    const freeSetup = ok(await threshold.billing("/card", "POST", { autoTopUp: { amountUsd: 15, thresholdUsd: 10 } }));
    assert.ok(freeSetup.url);
    ok(await threshold.sync((await state()).sessions.at(-1)));
    assert.equal((await threshold.stub.triggerReads()).filter(q => q === "month spend").length, 1); // Only the wake checks the month reset.
    const thresholdPreview = error(await threshold.patch({ autoTopUp: { thresholdUsd: 11 } }), 409, "confirmation_required");
    assert.deepEqual(thresholdPreview.effect.chargesNow, { topUps: 1, chargeUsd: 15.83, creditUsd: 15 });
    assert.equal(thresholdPreview.effect.message, "Your credit is $10.00, under $11.00, so this charges $15.83 to your card now, adding $15.00 of credit.");
    ok(await threshold.patch({ autoTopUp: { thresholdUsd: 11 }, confirm: true }));
    ok(await threshold.patch({ autoTopUp: { thresholdUsd: 12 } })); // The open attempt already has this amount.

    // Paid Checkout keeps the card pause across alarms, settlements and funding checks until its receipt arrives.
    for (const [thresholdUsd, syncFirst, event] of [[7, true, "checkout.session.completed"], [20, true, "legacy credit"],
      [20, true, "payment_intent.succeeded"], [20, false, "checkout.session.completed"]] as const) {
      const purchase = await charge({ thresholdUsd, amountUsd: Math.max(thresholdUsd, 10) });
      await fake("_outcomes", [{ code: "authentication_required" }]);
      await purchase.stub.tick();
      ok(await purchase.billing("/checkout", "POST", { amountUsd: 10, saveCard: true, confirm: true }));
      const paid = (await state()).sessions.at(-1);
      if (syncFirst) {
        ok(await purchase.sync(paid));
        assert.equal((await purchase.get()).balanceUsd, 0);
        assert.deepEqual(await purchase.stub.pendingPayments(), [paid.payment_intent.id]);
        ok(await purchase.patch({ autoTopUp: { thresholdUsd } }));
        await purchase.stub.noteFundingBlocked({ tenantId: purchase.id, code: "insufficient_credit", message: "fixture", billing: "platform", surface: "run" });
        await purchase.settle(1);
        await purchase.stub.tick();
        assert.equal((await purchase.get()).autoTopUp.pausedReason, "authentication_required");
        assert.equal((await purchase.stub.attempts()).length, 1);
      }
      const paidObject = event === "payment_intent.succeeded" ? (await state()).intents.at(-1) : paid;
      if (event === "legacy credit") {
        await purchase.stub.addCredits({ refId: `stripe:${paid.payment_intent.id}`, amountUsd: 10 });
        assert.equal((await purchase.get()).autoTopUp.pausedReason, undefined);
      } else await post(event, paidObject);
      ok(await purchase.sync(paid));
      await post("checkout.session.completed", paid);
      assert.equal((await purchase.get()).balanceUsd, syncFirst ? 9 : 10);
      assert.deepEqual(await purchase.stub.pendingPayments(), []);
      assert.equal((await purchase.stub.listOpsAudit()).filter(r => r.action === "auto_top_up_resume" && r.actor === "stripe").length, syncFirst ? 1 : 0);
      assert.equal((await purchase.stub.attempts()).length, thresholdUsd > 10 ? 2 : 1);
    }

    // Multiple paid sessions hold both unpaused accounts and card recovery until the last receipt.
    const paidCheckout = async (subject: Awaited<ReturnType<typeof account>>, amountUsd: number) => {
      ok(await subject.billing("/checkout", "POST", { amountUsd, saveCard: true, confirm: true }));
      return (await state()).sessions.at(-1);
    };
    for (const paused of [false, true]) {
      const subject = await charge({ thresholdUsd: 20, amountUsd: 20 });
      if (paused) {
        await fake("_outcomes", [{ code: "card_declined" }]);
        await subject.stub.tick();
      }
      const small = await paidCheckout(subject, 5), large = await paidCheckout(subject, 25);
      error(await subject.sync(small), 409, "card_setup_superseded");
      ok(await subject.sync(large));
      ok(await subject.patch({ autoTopUp: { enabled: true }, confirm: true }));
      const before = (await calls("/v1/payment_intents")).length;
      await subject.stub.tick();
      await post("checkout.session.completed", small);
      await subject.settle(1);
      await subject.stub.tick();
      assert.deepEqual(await subject.stub.pendingPayments(), [large.payment_intent.id]);
      assert.equal((await subject.get()).autoTopUp.pausedReason, paused ? "card_declined" : undefined);
      assert.equal((await calls("/v1/payment_intents")).length, before);
      // Old DO code credits the ledger without notifying the new billing module.
      await subject.stub.legacyReceipt(large.payment_intent.id, 25);
      await subject.stub.reopenBilling();
      assert.equal((await subject.get()).autoTopUp.pausedReason, undefined);
      assert.deepEqual(await subject.stub.pendingPayments(), []);
      await subject.stub.tick();
      assert.deepEqual(await subject.stub.pendingPayments(), []);
      assert.equal((await subject.get()).autoTopUp.pausedReason, undefined);
      assert.equal((await subject.get()).balanceUsd, 29);
      assert.equal((await calls("/v1/payment_intents")).length, before);
    }

    const timeout = await charge();
    await fake("_outcomes", [{ code: "card_declined" }]);
    await timeout.stub.tick();
    ok(await timeout.sync(await paidCheckout(timeout, 5)));
    await timeout.stub.expirePurchases();
    await timeout.stub.tick();
    assert.equal((await timeout.stub.holds()).length, 1);
    assert.equal((await timeout.get()).autoTopUp.pausedReason, "card_declined");
    assert.equal((await timeout.get()).balanceUsd, 0);

    const holdConfirm = await charge();
    await fake("_outcomes", [{ code: "processing_error" }]);
    await holdConfirm.stub.tick();
    const [waiting] = await holdConfirm.stub.attempts();
    ok(await holdConfirm.sync(await paidCheckout(holdConfirm, 10)));
    await holdConfirm.stub.makeDue();
    await holdConfirm.stub.tick();
    assert.equal((await calls(`/v1/payment_intents/${waiting.payment_intent}/confirm`)).length, 0);
    assert.equal((await holdConfirm.stub.attempts())[0].tries, waiting.tries);

    // Concurrent settlements and a signed webhook racing the alarm. A single immutable create and credit.
    const busy = await account();
    await busy.stub.addCredits({ amountUsd: 12, refId: "fixture", kind: "grant" });
    ok(await busy.sync(await busy.setup({ thresholdUsd: 10, amountUsd: 25 })));
    const before = (await calls("/v1/payment_intents")).length;
    await Promise.all(Array.from({ length: 50 }, () => busy.settle(0.1)));
    assert.equal((await busy.stub.attempts()).length, 1);
    await fake("_outcomes", [{ race: "webhook" }]);
    await busy.stub.tick();
    const intent = (await state()).intents.at(-1);
    assert.equal((await calls("/v1/payment_intents")).length, before + 1);
    const piCall = (await calls("/v1/payment_intents")).at(-1);
    assert.deepEqual(piCall.params, { amount: "2638", currency: "usd", customer: intent.customer, payment_method: intent.payment_method.id,
      off_session: "true", confirm: "true", "payment_method_types[0]": "card", description: "camelRun auto top-up",
      "metadata[purpose]": "agent-runtime-credit", "metadata[credit]": "25000000", "metadata[order]": intent.metadata.order,
      "metadata[tenant]": busy.id, "metadata[source]": "auto_top_up", "expand[]": "payment_method", receipt_email: "fixture@example.test" });
    assert.equal(piCall.key, "camelrun:auto-top-up:" + intent.metadata.order);
    await post("payment_intent.succeeded", intent);
    const balance = await busy.get();
    assert.equal(Math.round(balance.balanceUsd * 1e6), 32e6);
    assert.equal(balance.recent.filter((r: Json) => r.refId === "stripe:" + intent.id).length, 1);
    assert.equal(balance.recent.find((r: Json) => r.refId === "stripe:" + intent.id).note, "Auto top-up");
    assert.equal(balance.autoTopUp.card.expYear, 2033);
    const firstBillingPage = ok(await busy.billing("?limit=1", "GET"));
    assert.equal(typeof firstBillingPage.nextCursor, "string");
    assert.equal(firstBillingPage.recent[0].id, balance.recent[0].id);
    assert.deepEqual(firstBillingPage.monthlyCapControl, balance.monthlyCapControl);
    assert.deepEqual(firstBillingPage.autoTopUp, balance.autoTopUp);
    const secondBillingPage = ok(await busy.billing(`?limit=1&cursor=${firstBillingPage.nextCursor}`, "GET"));
    assert.equal(secondBillingPage.recent[0].id, balance.recent[1].id);
    assert.deepEqual(secondBillingPage.monthlyCapControl, firstBillingPage.monthlyCapControl);
    assert.deepEqual(secondBillingPage.autoTopUp, firstBillingPage.autoTopUp);
    assert.equal((await state()).events.some((e: Json) => e.tenantId === busy.id && e.eventType.startsWith("billing.auto_top_up.")), false);
    for (const event of ["billing.auto_top_up.charged", "billing.auto_top_up.paused"]) {
      assert.equal(webhookSubscribes(["*"], event), false);
      assert.equal(webhookSubscribes([event], event), true);
    }
    await post("refund.updated", { id: "re_fixture", currency: "usd", status: "succeeded", amount: 2638, payment_intent: intent.id });
    assert.equal((await busy.get()).autoTopUp.offReason, "refund");

    // A refund can arrive before either the create response or the purchase receipt.
    const earlyRefund = await charge({ thresholdUsd: 10, amountUsd: 10 });
    await fake("_outcomes", [{ network: true }]);
    await earlyRefund.stub.tick();
    const uncredited = (await state()).intents.at(-1);
    const refund = { id: "re_early", currency: "usd", status: "succeeded", amount: 1055, payment_intent: uncredited.id };
    for (let delivery = 0; delivery < 2; delivery++) {
      const res = await app.fetch(signedEvent("refund.updated", refund), env, ctx);
      error({ status: res.status, body: await res.json() }, 503, "stripe_payment_pending");
      assert.equal((await earlyRefund.get()).autoTopUp.enabled, false);
    }
    await post("payment_intent.succeeded", uncredited);
    assert.equal((await earlyRefund.get()).autoTopUp.offReason, "refund");
    assert.equal((await earlyRefund.stub.attempts()).length, 1);
    await post("refund.updated", refund);
    await post("refund.updated", refund);
    assert.equal((await earlyRefund.get()).balanceUsd, 0);
    assert.equal((await earlyRefund.stub.listOpsAudit()).filter(r => r.actor === "stripe").length, 1);

    // An older Worker cannot supply the attempt ID. Neither side knows the other's PI yet.
    for (const byWebhook of [false, true]) {
      const subject = await charge({ thresholdUsd: 10, amountUsd: 10 });
      await fake("_outcomes", [{ network: true }]);
      await subject.stub.tick();
      const pi = (await state()).intents.at(-1);
      await assert.rejects(subject.stub.reverseStripeCredit({ paymentIntent: pi.id, refId: "stripe:refund:re_unmatched",
        creditMicros: 10e6, totalCents: 1055, amountCents: 1055 }), /original Stripe credit/);
      if (byWebhook) await post("payment_intent.succeeded", pi);
      else {
        await subject.stub.makeDue(23 * 3600000);
        await subject.stub.tick();
      }
      assert.equal((await subject.get()).autoTopUp.offReason, "refund");
      assert.equal((await subject.get()).balanceUsd, 0);
      assert.deepEqual((await subject.stub.attempts()).map(a => a.status), ["succeeded"]);
    }
    // A refund can supersede a pending opt-in even while the account is off. The old Worker has only the PI.
    const pendingOptIn = await charge();
    await fake("_outcomes", [{ network: true }]);
    await pendingOptIn.stub.tick();
    const refundedPi = (await state()).intents.at(-1);
    ok(await pendingOptIn.patch({ autoTopUp: { enabled: false } }));
    const beforeRefund = await pendingOptIn.setup({ thresholdUsd: 10, amountUsd: 10 });
    await assert.rejects(pendingOptIn.stub.reverseStripeCredit({ paymentIntent: refundedPi.id, refId: "stripe:refund:re_pending",
      creditMicros: 10e6, totalCents: 1055, amountCents: 1055 }), /original Stripe credit/);
    await post("payment_intent.succeeded", refundedPi);
    ok(await pendingOptIn.sync(beforeRefund));
    await pendingOptIn.stub.tick();
    assert.equal((await pendingOptIn.get()).autoTopUp.enabled, false, "an earlier setup must honor the refund");
    assert.equal((await pendingOptIn.stub.attempts()).length, 1);
    assert.equal((await pendingOptIn.get()).balanceUsd, 0);
    ok(await pendingOptIn.patch({ autoTopUp: { enabled: true, thresholdUsd: 10 }, confirm: true }));
    await post("payment_intent.succeeded", refundedPi);
    assert.equal((await pendingOptIn.get()).autoTopUp.enabled, true);

    const oldReversal = await charge({ thresholdUsd: 10, amountUsd: 10 });
    await oldReversal.stub.tick();
    await oldReversal.settle(1);
    const paidPi = String((await oldReversal.stub.attempts())[0].payment_intent);
    await oldReversal.stub.legacyReversal(paidPi);
    const beforeReversal = (await calls("/v1/payment_intents")).length;
    await oldReversal.stub.tick();
    assert.equal((await oldReversal.get()).autoTopUp.offReason, "refund");
    assert.equal((await calls("/v1/payment_intents")).length, beforeReversal);
    ok(await oldReversal.patch({ autoTopUp: { enabled: true }, confirm: true }));
    await oldReversal.stub.tick();
    assert.equal((await oldReversal.get()).autoTopUp.enabled, true, "a handled refund must allow a later opt-in");
    assert.equal((await calls("/v1/payment_intents")).length, beforeReversal + 1);

    // A rolled-back webhook can write the receipt without the new attempt field.
    const old = await charge();
    await fake("_outcomes", [{ race: "old" }]);
    await old.stub.tick();
    assert.equal((await old.get()).balanceUsd, 10);
    assert.equal((await old.stub.attempts())[0].status, "succeeded");
    const oldIntent = (await state()).intents.at(-1);
    const originalCharge = await fake("_chargeSnapshot", { intent: oldIntent.id });
    const dispute = { charge: originalCharge.id, id: "dp_fixture", currency: "usd", status: "needs_response", amount: 1055, payment_intent: oldIntent.id };
    const delayed = await old.setup();
    const detaches = (await state()).requests.filter((r: Json) => r.path.endsWith("/detach")).length;
    await post("charge.dispute.created", dispute);
    await post("checkout.session.completed", delayed);
    assert.equal((await state()).requests.filter((r: Json) => r.path.endsWith("/detach")).length, detaches);
    assert.equal((await old.get()).autoTopUp.offReason, "dispute");
    assert.equal((await old.get()).balanceUsd, 10);
    assert.equal((await old.get()).autoTopUp.card, null);
    error(await old.patch({ autoTopUp: { enabled: true }, confirm: true }), 409, "card_required");
    // The same physical card can have a fresh payment method. Both webhook-first and sync-first refuse it.
    for (const webhookFirst of [true, false]) {
      const reused = await old.setup({ thresholdUsd: 2, amountUsd: 10 });
      await fake("_session", { session: reused.id, fingerprint: oldIntent.payment_method.card.fingerprint });
      if (webhookFirst) await post("checkout.session.completed", reused);
      const refused = error(await old.sync(reused), 409, "card_disputed");
      assert.equal(refused.error.message, "This card has a payment dispute, so auto top-up can't use it. Save a different card, or email support@camelai.com.");
      await post("checkout.session.completed", reused);
      assert.equal((await old.stub.order(reused.metadata.order)).status, "ignored");
      assert.equal((await calls(`/v1/payment_methods/${reused.setup_intent.payment_method.id}/detach`)).length, 1);
      assert.equal((await old.get()).autoTopUp.card, null);
    }
    const replacement = await old.setup({ thresholdUsd: 2, amountUsd: 10 });
    ok(await old.sync(replacement));
    await post("charge.dispute.closed", { ...dispute, status: "lost" });
    await post("charge.dispute.created", dispute);
    assert.equal((await old.get()).balanceUsd, 0);
    assert.equal(await old.stub.savedCardId(), replacement.setup_intent.payment_method.id);
    assert.equal((await old.get()).autoTopUp.enabled, true);
    assert.equal(await old.stub.disputeCount(), 1);
    assert.equal((await calls(`/v1/charges/${originalCharge.id}`)).length, 1);
    await old.stub.tick();
    assert.equal((await old.get()).autoTopUp.enabled, true, "a handled dispute must allow a different card");
    assert.equal((await old.get()).balanceUsd, 10);

    // During rollback the old Worker forwards a lost close with just the ledger reference.
    const rollback = await charge();
    await rollback.stub.tick();
    const rollbackPi = (await state()).intents.at(-1);
    const rollbackCharge = await fake("_chargeSnapshot", { intent: rollbackPi.id });
    const lost = { ...dispute, charge: rollbackCharge.id, id: "dp_rollback", payment_intent: rollbackPi.id, status: "lost" };
    await rollback.stub.reverseStripeCredit({ paymentIntent: rollbackPi.id, refId: "stripe:dispute:" + lost.id,
      creditMicros: 10e6, totalCents: 1055, amountCents: 1055 });
    assert.equal((await rollback.get()).autoTopUp.offReason, "dispute");
    const afterRollback = await rollback.setup();
    ok(await rollback.sync(afterRollback));
    await post("charge.dispute.created", { ...lost, status: "needs_response" });
    await post("charge.dispute.closed", lost);
    assert.equal(await rollback.stub.savedCardId(), afterRollback.setup_intent.payment_method.id);
    assert.equal((await rollback.get()).balanceUsd, 0);
    const replayed = await rollback.setup();
    await fake("_session", { session: replayed.id, fingerprint: rollbackPi.payment_method.card.fingerprint });
    error(await rollback.sync(replayed), 409, "card_disputed");

    // Losing the fingerprint stops the account before the webhook asks Stripe to retry.
    const unidentified = await charge({ thresholdUsd: 10, amountUsd: 10 });
    await unidentified.stub.tick();
    const disputedPi = (await state()).intents.at(-1);
    const snapshot = await fake("_chargeSnapshot", { intent: disputedPi.id });
    const unknown = { ...dispute, id: "dp_unknown", payment_intent: disputedPi.id };
    const failedDelivery = await app.fetch(signedEvent("charge.dispute.created", { ...unknown, charge: "ch_missing" }), env, ctx);
    assert.equal(failedDelivery.status, 502);
    assert.equal((await unidentified.get()).autoTopUp.offReason, "dispute");
    assert.equal((await unidentified.get()).autoTopUp.card, null);
    error(await unidentified.billing("/card", "POST", {}), 503, "stripe_unavailable");
    const beforeDispute = (await calls("/v1/payment_intents")).length;
    await unidentified.stub.tick();
    assert.equal((await calls("/v1/payment_intents")).length, beforeDispute);
    await post("charge.dispute.created", { ...unknown, charge: snapshot.id });
    assert.equal((await unidentified.get()).autoTopUp.offReason, "dispute");
    assert.equal((await unidentified.get()).autoTopUp.card, null);

    // Manual purchases can be disputed too, including a lost close without a preceding opened event.
    for (const withCard of [false, true]) {
      const manual = await account();
      await manual.get();
      if (withCard) ok(await manual.sync(await manual.setup()));
      ok(await manual.billing("/checkout", "POST", { amountUsd: 10 }));
      assert.equal((await calls("/v1/checkout/sessions")).at(-1).params.success_url, "https://billing.test/console/billing?checkout=success");
      const session = (await state()).sessions.at(-1);
      await post("checkout.session.completed", session);
      const snapshot = withCard ? await fake("_chargeSnapshot", { intent: session.payment_intent.id }) : undefined;
      const dispute = { id: "dp_" + crypto.randomUUID().replaceAll("-", ""), currency: "usd", amount: 1055, payment_intent: session.payment_intent.id, charge: snapshot?.id };
      if (!withCard) await post("charge.dispute.created", dispute);
      const detachCount = (await state()).requests.filter((r: Json) => r.path.endsWith("/detach")).length;
      await post("charge.dispute.closed", { ...dispute, status: "lost" });
      await post("charge.dispute.closed", { ...dispute, status: "lost" });
      const stopped = (await manual.get()).autoTopUp;
      assert.equal(stopped.card, null);
      assert.equal(stopped.offReason, withCard ? "dispute" : undefined);
      assert.equal((await manual.stub.listOpsAudit()).filter(r => r.actor === "stripe").length, withCard ? 1 : 0);
      assert.equal(await manual.stub.settingsCount(), withCard ? 1 : 0);
      assert.equal(await manual.stub.disputeCount(), 1);
      assert.equal((await state()).requests.filter((r: Json) => r.path.endsWith("/detach")).length, detachCount);
      if (snapshot) {
        assert.ok((await calls(`/v1/charges/${snapshot.id}`)).length);
        const reused = await manual.setup();
        await fake("_session", { session: reused.id, fingerprint: snapshot.payment_method_details.card.fingerprint });
        error(await manual.sync(reused), 409, "card_disputed");
      }
    }
    for (const [problem, reason] of [
      [{ code: "card_declined" }, "card_declined"],
      [{ code: "card_declined", decline_code: "insufficient_funds" }, "insufficient_funds"],
      [{ code: "authentication_required" }, "authentication_required"],
      [{ code: "card_declined", decline_code: "authentication_required" }, "authentication_required"],
      [{ code: "expired_card" }, "card_expired"],
      [{ code: "resource_missing" }, "card_missing"],
    ] as const) {
      const failed = await charge();
      await fake("_outcomes", [problem]);
      await failed.stub.tick();
      assert.equal((await failed.get()).autoTopUp.pausedReason, reason);
      const [attempt] = await failed.stub.attempts();
      assert.equal(attempt.failure_code, problem.code);
      assert.equal(attempt.decline_code, "decline_code" in problem ? problem.decline_code : null);
      assert.equal(attempt.status, "failed");
      assert.equal((await state()).events.some((e: Json) => e.tenantId === failed.id && e.eventType.startsWith("billing.auto_top_up.")), false);
      await failed.stub.tick();
      assert.equal((await failed.stub.attempts()).length, 1);
      if (reason === "card_declined") {
        await failed.stub.updateTenantLimits({ monthlyCapUsd: 0 });
        assert.equal((await failed.get()).autoTopUp.pausedReason, reason);
        await failed.stub.updateTenantLimits({ monthlyCapUsd: 10 });
        await failed.stub.tick();
        assert.equal((await failed.get()).autoTopUp.pausedReason, reason);
        assert.equal((await failed.stub.attempts()).length, 1);
        error(await failed.patch({ autoTopUp: { enabled: true } }), 409, "confirmation_required");
        ok(await failed.patch({ autoTopUp: { enabled: true }, confirm: true }));
        assert.equal((await calls(`/v1/payment_intents/${attempt.payment_intent}/cancel`)).length, 1);
      } else {
        if (reason === "card_missing") await fake("_deleteCustomer", { customer: attempt.customer_id });
        ok(await failed.sync(await failed.setup()));
      }
      assert.equal((await failed.get()).autoTopUp.status, "charging");
      assert.equal((await failed.stub.attempts()).length, 2);
      if (reason === "card_missing") {
        const [original, replacement] = await failed.stub.attempts();
        assert.notEqual(original.customer_id, replacement.customer_id);
      }
      if (reason === "card_declined") {
        await fake("_outcomes", [problem]);
        await failed.stub.tick();
        assert.equal((await state()).events.filter((e: Json) => e.eventType === "ops.auto_top_up_paused" && e.payload.tenantId === failed.id).length, 1);
      }
    }

    const retry = await charge();
    await fake("_outcomes", [{ http: 500 }]);
    const startRequests = (await state()).requests.length;
    for (const wait of [30_000, 120_000, 600_000, 1_800_000, 3_600_000]) {
      const beforeTick = Date.now();
      await retry.stub.tick();
      const [r] = await retry.stub.attempts();
      assert.equal(r.status, "pending");
      assert.ok(Number(r.next_try_at) >= beforeTick + wait && Number(r.next_try_at) <= Date.now() + wait);
      await retry.stub.makeDue(wait);
    }
    await retry.stub.tick();
    const retried = (await state()).requests.slice(startRequests);
    assert.equal(retried.length, 6);
    for (const call of retried) {
      assert.equal(call.method, "POST");
      assert.equal(call.key, retried[0].key);
      assert.deepEqual(call.params, retried[0].params);
    }
    assert.equal((await retry.get()).balanceUsd, 0);
    await retry.stub.makeDue(22 * 3600000);
    await retry.stub.tick();
    assert.equal((await retry.get()).balanceUsd, 10);

    for (const status of ["processing", "requires_capture"]) {
      const poll = await charge();
      await fake("_outcomes", [{ status }]);
      await poll.stub.tick();
      const [processing] = await poll.stub.attempts();
      assert.equal(processing.status, "processing");
      assert.equal(Number(processing.next_try_at) - Number(processing.updated_at), 300000);
      await fake("_intent", { intent: processing.payment_intent, status: "succeeded" });
      await poll.stub.makeDue();
      await poll.stub.tick();
      assert.equal((await poll.get()).balanceUsd, 10);
      assert.ok((await state()).requests.some((r: Json) => r.method === "GET" && r.path.startsWith(`/v1/payment_intents/${processing.payment_intent}?`)));
    }

    const processing = await charge();
    await fake("_outcomes", Array.from({ length: 3 }, () => ({ code: "processing_error" })));
    await processing.stub.tick();
    const [first] = await processing.stub.attempts();
    assert.equal(Number(first.next_try_at) - Number(first.updated_at), 60000);
    await processing.stub.makeDue();
    await processing.stub.tick();
    const [again] = await processing.stub.attempts();
    assert.equal(Number(again.next_try_at) - Number(again.updated_at), 600000);
    await processing.stub.makeDue();
    await processing.stub.tick();
    assert.equal((await processing.get()).autoTopUp.pausedReason, "card_declined");
    const confirms = await calls(`/v1/payment_intents/${first.payment_intent}/confirm`);
    assert.deepEqual(confirms.map((r: Json) => r.key), [1,2].map(n => `camelrun:auto-top-up:${first.id}:confirm:${n}`));
    assert.equal(confirms[0].params.off_session, "true");

    const ambiguous = await charge();
    await fake("_outcomes", [{ http: 500 }]);
    await ambiguous.stub.tick();
    await ambiguous.stub.makeDue(23 * 3600000);
    await fake("_outcomes", [{ http: 503 }]);
    const count = (await calls("/v1/payment_intents")).length;
    await ambiguous.stub.tick();
    assert.equal((await ambiguous.get()).autoTopUp.pausedReason, "needs_review");
    assert.equal((await ambiguous.stub.attempts())[0].status, "needs_review");
    assert.match(String(await ambiguous.stub.reviewIndex()), /USING (?:COVERING )?INDEX auto_top_up_review/);
    ok(await ambiguous.sync(await ambiguous.setup()));
    await ambiguous.stub.tick();
    assert.equal((await calls("/v1/payment_intents")).length, count);
    const alerts = (await state()).events.filter((e: Json) => e.eventType === "ops.auto_top_up_paused" && e.payload.tenantId === ambiguous.id);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].payload.reason, "needs_review");

    // Operator reconciliation uses the same list. All terminal outcomes are audited once.
    const resolve = (tenantId: string, attemptId: string, reason = "Stripe incident follow-up") =>
      admin("ops/auto-top-up/resolve", "POST", { tenantId, attemptId, reason, outcome: "not_created" });
    const [review] = await ambiguous.stub.attempts();
    error(await resolve(ambiguous.id, String(review.id), " "), 400, "invalid_request");
    error(await resolve(ambiguous.id, "unknown"), 404, "attempt_not_found");
    const userResolve = await route("admin/ops/auto-top-up/resolve", "POST", ambiguous.token,
      { tenantId: ambiguous.id, attemptId: review.id, reason: "fixture" });
    error(userResolve, 401, "unauthorized");
    await fake("_outcomes", [{ http: 503 }]);
    error(await resolve(ambiguous.id, String(review.id)), 502, "stripe_unavailable");
    assert.equal((await ambiguous.get()).autoTopUp.pausedReason, "needs_review");
    assert.equal(ok(await resolve(ambiguous.id, String(review.id))).result.status, "succeeded");
    assert.equal(ok(await resolve(ambiguous.id, String(review.id))).result.status, "succeeded");
    assert.equal((await ambiguous.get()).balanceUsd, 10);
    assert.equal((await ambiguous.get()).autoTopUp.pausedReason, undefined);
    for (const status of ["succeeded", "failed", "cancelled"]) {
      const subject = status === "succeeded" ? ambiguous : await charge();
      if (subject !== ambiguous) {
        await fake("_outcomes", [status === "failed" ? { network: true, status: "processing" } : { notCreated: true }, { http: 500 }]);
        await subject.stub.tick();
        await subject.stub.makeDue(23 * 3600000);
        await subject.stub.tick();
        const [a] = await subject.stub.attempts();
        if (status === "failed") {
          const pi = (await state()).intents.at(-1);
          const processing = error(await resolve(subject.id, String(a.id)), 409, "auto_top_up_attempt_processing");
          assert.equal(processing.error.message, "Stripe is still processing this charge. Resolve it once it has finished.");
          assert.equal((await calls(`/v1/payment_intents/${pi.id}/cancel`)).length, 0);
          const [adopted] = await subject.stub.attempts();
          assert.equal(adopted.payment_intent, pi.id);
          assert.equal(adopted.poll_review, 1);
          await fake("_intent", { intent: pi.id, status: "requires_payment_method" });
          for (const failure of [{ http: 429 }, { http: 503 }]) {
            await fake("_outcomes", [{ status: "requires_payment_method" }, failure]);
            error(await resolve(subject.id, String(a.id)), 502, "stripe_unavailable");
            assert.deepEqual((await subject.stub.attempts())[0], adopted);
            assert.equal((await subject.get()).autoTopUp.pausedReason, "needs_review");
            assert.equal((await subject.stub.listOpsAudit()).some(r => r.action === "auto_top_up_resolve"), false);
          }
          await fake("_intent", { intent: pi.id, status: "canceled" });
        } else {
          const created = Date.now() - 22 * 3600000;
          await subject.stub.reviewCreatedAt(String(a.id), created);
          const young = error(await resolve(subject.id, String(a.id)), 409, "auto_top_up_attempt_too_new");
          assert.equal(young.error.message, `Stripe may still finish this charge. Resolve it after ${new Date(created + 23 * 3600000).toISOString()}.`);
          assert.equal((await subject.get()).autoTopUp.pausedReason, "needs_review");
          await subject.stub.reviewCreatedAt(String(a.id), Number(a.created_at));
        }
        const result = ok(await resolve(subject.id, String(a.id))).result;
        assert.equal(result.status, status);
        if (status === "failed") assert.equal((await calls(`/v1/payment_intents/${result.paymentIntent}/cancel`)).length, 2);
      }
      const audit = (await subject.stub.listOpsAudit()).filter(r => r.action === "auto_top_up_resolve");
      assert.equal(audit.length, 1);
      assert.equal(audit[0].actor, "billing-operator");
      assert.equal(audit[0].reason, "Stripe incident follow-up");
      assert.equal(audit[0].newValue, status);
      assert.equal((await subject.get()).autoTopUp.pausedReason, undefined);
    }

    // A lost create stops being retried at 22 h. Simulate a late create from the previous DO version.
    for (const operator of [false, true]) {
      const subject = await charge();
      await fake("_outcomes", [{ notCreated: true }]);
      await subject.stub.tick();
      const before = (await calls("/v1/payment_intents")).length;
      await subject.stub.makeDue(22 * 3600000);
      await subject.stub.tick();
      assert.equal((await calls("/v1/payment_intents")).length, before);
      const [attempt] = await subject.stub.attempts();
      assert.equal(attempt.status, "pending");
      await subject.stub.makeDue(3600000);
      const lateRequest = Date.now() - 60_000;
      await subject.stub.reviewLastCreate(String(attempt.id), lateRequest);
      if (operator) await fake("_outcomes", [{ http: 503 }]);
      await subject.stub.tick();
      assert.equal((await subject.stub.attempts()).length, 1);
      if (operator) {
        const young = error(await resolve(subject.id, String(attempt.id)), 409, "auto_top_up_attempt_too_new");
        assert.ok(young.error.message.includes(new Date(lateRequest + 1800000).toISOString()));
      } else assert.equal((await subject.stub.attempts())[0].status, "needs_review");
      await subject.stub.reviewLastCreate(String(attempt.id), lateRequest - 1800000);
      if (operator) ok(await resolve(subject.id, String(attempt.id)));
      else { await subject.stub.makeDue(); await subject.stub.tick(); }
      assert.equal((await subject.stub.attempts())[0].failure_code, operator ? "not_created" : null);
      assert.equal((await calls("/v1/payment_intents")).length, before);
    }

    for (const operator of [false, true]) {
      const subject = await charge();
      await fake("_outcomes", [{ network: true }]);
      await subject.stub.tick();
      const pi = (await state()).intents.at(-1);
      await fake("_intent", { intent: pi.id, status: "requires_payment_method", error: { code: "card_declined", decline_code: "insufficient_funds" } });
      await subject.stub.makeDue(23 * 3600000);
      if (operator) await fake("_outcomes", [{ http: 503 }]);
      await subject.stub.tick();
      const [attempt] = await subject.stub.attempts();
      if (operator) {
        await fake("_outcomes", [{}, { http: 503 }]); // Best-effort cancel fails after the decline commits.
        assert.equal(ok(await resolve(subject.id, String(attempt.id))).result.status, "failed");
      }
      assert.deepEqual((await subject.stub.attempts()).map(row => [row.status, row.failure_code, row.decline_code]),
        [["failed", "card_declined", "insufficient_funds"]]);
      assert.equal((await subject.get()).autoTopUp.pausedReason, "insufficient_funds");
      assert.equal((await calls(`/v1/payment_intents/${pi.id}/cancel`)).length, 1);
    }

    for (const status of ["processing", "requires_capture"]) {
      const subject = await charge();
      await fake("_outcomes", [{ status }]);
      await subject.stub.tick();
      await subject.stub.makeDue(23 * 3600000);
      for (let poll = 0; poll < 2; poll++) {
        await fake("_outcomes", [{ status }]);
        await subject.stub.tick();
        assert.equal((await subject.get()).autoTopUp.pausedReason, "needs_review");
        await subject.stub.makeDue();
      }
      const events = (await state()).events;
      assert.equal(events.some((e: Json) => e.tenantId === subject.id && e.eventType.startsWith("billing.auto_top_up.")), false);
      assert.equal(events.filter((e: Json) => e.payload.tenantId === subject.id && e.eventType === "ops.auto_top_up_paused").length, 1);
      const [attempt] = await subject.stub.attempts();
      await fake("_outcomes", [{ status }]);
      if (status === "processing") {
        error(await resolve(subject.id, String(attempt.id)), 409, "auto_top_up_attempt_processing");
        await fake("_intent", { intent: attempt.payment_intent, status: "succeeded" });
        await subject.stub.tick();
        assert.equal((await subject.get()).balanceUsd, 10);
      } else {
        assert.equal(ok(await resolve(subject.id, String(attempt.id))).result.status, "failed");
        assert.equal((await calls(`/v1/payment_intents/${attempt.payment_intent}/cancel`)).length, 1);
      }
      assert.equal((await subject.get()).autoTopUp.pausedReason, undefined);
    }

    const legacyPause = await charge();
    await legacyPause.stub.tick();
    await legacyPause.stub.legacyReviewPause();
    const [alreadyPaid] = await legacyPause.stub.attempts();
    ok(await resolve(legacyPause.id, String(alreadyPaid.id)));
    assert.equal((await legacyPause.get()).autoTopUp.status, "on");
    assert.equal((await legacyPause.get()).balanceUsd, 10);

    const canceled = await charge();
    await fake("_outcomes", [{ http: 500, status: "canceled" }, { http: 500 }]);
    await canceled.stub.tick();
    await canceled.stub.makeDue(23 * 3600000);
    await canceled.stub.tick();
    const [canceledReview] = await canceled.stub.attempts();
    const closed = ok(await resolve(canceled.id, String(canceledReview.id))).result;
    assert.equal(closed.status, "failed");
    assert.equal((await calls(`/v1/payment_intents/${closed.paymentIntent}/cancel`)).length, 0);

    // Re-enabling may retry the same key. Empty lookups keep the original reservation.
    const missing = await charge();
    await fake("_outcomes", [{ notCreated: true }]);
    await missing.stub.tick();
    ok(await missing.patch({ autoTopUp: { enabled: false } }));
    const requestCount = (await state()).requests.length;
    await missing.stub.makeDue();
    await missing.stub.tick();
    assert.equal((await state()).requests.length, requestCount);
    await missing.stub.makeDue(120_000);
    await missing.stub.tick();
    const [looking] = await missing.stub.attempts();
    assert.equal(looking.status, "pending");
    assert.ok(Number(looking.next_try_at) > Date.now());
    ok(await missing.patch({ autoTopUp: { enabled: true }, confirm: true }));
    await missing.stub.makeDue(480_000);
    await missing.stub.tick();
    assert.equal((await missing.stub.attempts()).length, 1);
    assert.equal((await missing.stub.attempts())[0].status, "pending");
    ok(await missing.patch({ autoTopUp: { enabled: false } }));
    await missing.stub.makeDue(23 * 3600000 - 600_000);
    await missing.stub.tick();
    const [absent] = await missing.stub.attempts();
    assert.equal(absent.status, "needs_review");
    assert.equal(absent.failure_code, null);
    assert.equal((await calls("/v1/payment_intents")).filter((r: Json) => r.params["metadata[order]"] === absent.id).length, 2);

    // After a stop, adopt an ambiguous create found on the second page without issuing another create.
    const paged = await charge();
    await fake("_outcomes", [{ network: true }]);
    await paged.stub.tick();
    const [sent] = await paged.stub.attempts();
    ok(await paged.patch({ autoTopUp: { enabled: false } }));
    await fake("_newerIntents", { customer: sent.customer_id, count: 100 });
    await paged.stub.makeDue(120_000);
    await paged.stub.tick();
    assert.equal((await paged.get()).balanceUsd, 10);
    const pages = (await state()).requests.filter((r: Json) => r.method === "GET" && r.path.startsWith("/v1/payment_intents?") && r.path.includes(sent.customer_id));
    assert.equal(pages.length, 2);
    const firstPage = new URL("https://stripe-fixture.test" + pages[0].path);
    assert.equal(firstPage.searchParams.get("created[gte]"), String(Math.floor((Number(sent.created_at) - 120_000) / 1000) - 60));
    assert.match(pages[1].path, /starting_after=pi_/);

    // Lost create lookup requires_action persists the SCA pause, even if cancellation fails.
    const awaitingAction = await charge();
    await fake("_outcomes", [{ network: true, status: "requires_action" }]);
    await awaitingAction.stub.tick();
    await awaitingAction.stub.makeDue(22 * 3600000);
    await fake("_outcomes", [{}, { http: 503 }]);
    await awaitingAction.stub.tick();
    await awaitingAction.stub.tick();
    const [adopted] = await awaitingAction.stub.attempts();
    assert.equal((await awaitingAction.stub.attempts()).length, 1);
    assert.equal(adopted.status, "failed");
    assert.equal(adopted.failure_code, "authentication_required");
    assert.equal((await awaitingAction.get()).autoTopUp.pausedReason, "authentication_required");
    assert.equal((await calls(`/v1/payment_intents/${adopted.payment_intent}/cancel`)).length, 1);

    const negative = await account();
    await negative.stub.addCredits({ amountUsd: -20, refId: "negative-opening-credit", kind: "grant" });
    ok(await negative.patch({ monthlyCapUsd: 10 }));
    const negativeSettings = { thresholdUsd: 5, amountUsd: 5 };
    const opening = error(await negative.billing("/card", "POST", { autoTopUp: negativeSettings }), 409, "confirmation_required");
    assert.deepEqual(opening.effect.chargesNow, { topUps: 2, chargeUsd: 10.56, creditUsd: 10 });
    ok(await negative.sync(await negative.setup(negativeSettings)));
    assert.equal((await negative.get()).autoTopUp.remainingThisMonth.topUps, 1);
    for (let i = 0; i < 4; i++) await negative.stub.tick();
    const ending = await negative.get();
    assert.equal(ending.monthSpendUsd, 0);
    assert.equal(ending.balanceUsd, -10);
    assert.equal(ending.autoTopUp.status, "capped");
    assert.equal(ending.autoTopUp.remainingThisMonth.topUps, 0);
    assert.deepEqual((await negative.stub.attempts()).map(a => a.status), ["succeeded", "succeeded"]);
    const raised = error(await negative.patch({ monthlyCapUsd: 15 }), 409, "confirmation_required");
    assert.deepEqual(raised.effect.autoTopUp, { maxTopUps: 1, maxChargeUsd: 5.28 });
    assert.deepEqual(raised.effect.chargesNow, { topUps: 1, chargeUsd: 5.28, creditUsd: 5 });

    ok(await negative.patch({ monthlyCapUsd: 15, confirm: true }));
    assert.equal((await negative.get()).autoTopUp.status, "charging");
    ok(await negative.patch({ monthlyCapUsd: 10, confirm: true }));
    await negative.stub.tick();
    assert.deepEqual((await negative.stub.attempts()).map(a => a.status), ["succeeded", "succeeded", "cancelled"]);
    assert.equal((await negative.get()).balanceUsd, -10);

    // Spending outruns purchases. Each pending purchase reserves part of the monthly cap.
    const bound = await account();
    await bound.stub.addCredits({ amountUsd: -20, refId: "opening" });
    ok(await bound.patch({ monthlyCapUsd: 23 }));
    ok(await bound.sync(await bound.setup({ thresholdUsd: 10, amountUsd: 10 })));
    for (const remaining of [1, 0]) {
      await Promise.all(Array.from({ length: 4 }, () => bound.settle(1)));
      const info = (await bound.get()).autoTopUp;
      assert.equal(info.monthCreditUsd, (2 - remaining) * 10);
      assert.deepEqual(info.remainingThisMonth, { topUps: remaining, chargeUsd: remaining * 1055 / 100 });
      await bound.stub.tick();
    }
    const capped = (await bound.get()).autoTopUp;
    assert.equal(capped.status, "capped");
    assert.equal(capped.remainingThisMonth.topUps, 0);
    assert.equal(capped.monthCreditUsd, 20);
    const all = await bound.stub.attempts();
    const automatic = all.reduce((sum, row) => sum + Number(row.credit_micros) / 1e6, 0);
    assert.equal(automatic, 20);
    // A reopened object probes the schema once. A capped trigger stops before the card, review and abuse reads.
    const trace = await bound.stub.triggerReads();
    assert.equal(trace.filter(q => q.includes("sqlite_master")).length, 1);
    assert.equal(trace.filter(q => q === "month spend").length, 3);
    assert.equal(trace.some(q => q.includes("stripe_cards") || q.includes("AND status='needs_review' LIMIT")), false);
    await bound.stub.previousBillingSchema();
    await bound.stub.triggerReads();
    assert.deepEqual(await bound.stub.pendingPayments(), []);
    assert.equal((await bound.stub.attempts())[0].lookup_only, 0);
    assert.match(String(await bound.stub.reviewIndex()), /auto_top_up_review/);
    const early = await threshold.stub.triggerReads();
    assert.equal(early.filter(q => q === "month spend").length, 1); // Only the wake checks the month reset.
    await bound.stub.clearDeadline();
    await bound.stub.noteFundingBlocked({ tenantId: bound.id, code: "monthly_cap_exceeded", message: "fixture", billing: "platform", surface: "run" });
    const today = new Date();
    assert.equal(await bound.stub.deadline(), Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1));

    // Move the recorded spend into the previous month, as seen by the same alarm on the first.
    await bound.stub.shiftSpend(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0)).toISOString().slice(0, 10));
    await bound.stub.previousMonth(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0));
    await bound.stub.previousReceipts(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0));
    assert.equal((await bound.get()).autoTopUp.monthCreditUsd, 0);
    await bound.stub.tick();
    assert.equal((await bound.get()).autoTopUp.monthCreditUsd, 20); // One paid and one pending in the new month.
    const nextMonth = await bound.stub.attempts();
    assert.equal(nextMonth.filter(row => row.status === "succeeded").length, 3, nextMonth.map(r => r.status).join(", "));

    // $12 spent, $10 cap and -$5 credit. The trigger and an already queued alarm both respect the spend cap.
    for (const queued of [false, true]) {
      const blocked = await account();
      await blocked.stub.addCredits({ amountUsd: 7, refId: "grant" });
      ok(await blocked.patch({ monthlyCapUsd: queued ? 20 : 10 }));
      ok(await blocked.sync(await blocked.setup({ thresholdUsd: queued ? 10 : 2, amountUsd: queued ? 10 : 5 })));
      const before = (await calls("/v1/payment_intents")).length;
      await blocked.settle(12);
      if (queued) ok(await blocked.patch({ monthlyCapUsd: 10, confirm: true }));
      assert.equal((await blocked.get()).autoTopUp.status, "capped");
      await blocked.stub.tick();
      const controls = await blocked.get();
      assert.equal(controls.balanceUsd, -5);
      assert.equal(controls.autoTopUp.status, "capped");
      assert.deepEqual(controls.autoTopUp.remainingThisMonth, { topUps: 0, chargeUsd: 0 });
      assert.equal((await blocked.stub.attempts()).length, queued ? 1 : 0);
      assert.equal((await calls("/v1/payment_intents")).length, before);
    }

    const noCard = await account();
    error(await noCard.patch({ autoTopUp: body, confirm: true }), 409, "card_required");
    await noCard.settle(1);
    assert.equal((await noCard.stub.attempts()).length, 0);
    ok(await noCard.sync(await noCard.setup()));
    await noCard.stub.updateTenantLimits({ monthlyCapUsd: 0 });
    error(await noCard.patch({ autoTopUp: body, confirm: true }), 409, "monthly_cap_required");
    for (const reserve of [false, true]) {
      const managed = reserve ? await account("reserve") : noCard;
      if (!reserve) await managed.stub.updateTenantLimits({ billingMode: "internal" });
      const controls = await managed.get();
      assert.equal(controls.monthlyCapControl.selfServe, false);
      assert.equal(controls.autoTopUp.available, false);
      error(await managed.patch({ monthlyCapUsd: 100 }), 409, "cap_managed_by_camelrun");
      await managed.settle(1);
      assert.equal((await managed.stub.attempts()).length, 0);
    }
    const suspended = await charge();
    await suspended.stub.suspendAbuse("fixture", "test");
    await suspended.stub.tick();
    assert.equal((await suspended.stub.getProfile())!.balanceUsd, 0);
    const noCap = await charge();
    await noCap.stub.updateTenantLimits({ monthlyCapUsd: 0, audit: { actor: "operator" } });
    assert.equal((await noCap.get()).autoTopUp.pausedReason, "no_cap");
    await noCap.stub.tick();
    assert.equal((await noCap.get()).balanceUsd, 0);

    const restored = error(await noCap.patch({ monthlyCapUsd: 50 }), 409, "confirmation_required");
    assert.deepEqual(restored.effect.chargesNow, { topUps: 1, chargeUsd: 10.55, creditUsd: 10 });
    assert.equal(ok(await noCap.patch({ monthlyCapUsd: 50, confirm: true })).autoTopUp.status, "charging");
    await noCap.stub.updateTenantLimits({ monthlyCapUsd: 0 });
    await noCap.stub.updateTenantLimits({ monthlyCapUsd: 50 });
    assert.equal((await noCap.get()).autoTopUp.pausedReason, "no_cap");

    // Gate-off and managed accounts continue read-only reconciliation, even on a pending confirm retry.
    for (const [outcome, managed] of [[{ code: "processing_error" }, false], [{ status: "processing" }, true], [{ network: true }, false]] as const) {
      const unpaid = await charge();
      await fake("_outcomes", [outcome]);
      await unpaid.stub.tick();
      if (managed) await unpaid.stub.updateTenantLimits({ billingMode: "internal" });
      else await unpaid.stub.gate(false);
      const pi = (await state()).intents.at(-1);
      await fake("_intent", { intent: pi.id, status: "succeeded" });
      await unpaid.stub.makeDue(120_000);
      const before = (await state()).requests.length;
      await unpaid.stub.tick();
      const reads = (await state()).requests.slice(before);
      assert.equal(reads.length, 1);
      assert.equal(reads[0].method, "GET");
      assert.equal((await unpaid.get()).balanceUsd, 10);
      assert.equal((await unpaid.stub.attempts())[0].status, "succeeded");
    }

    const gated = await charge();
    await gated.stub.gate(false);
    const gateEnv = { ...env, STRIPE_AUTO_TOP_UP: undefined };
    for (const path of ["/card", "/card/sync"]) error(await gated.billing(path, "POST", {}, gated.token, gateEnv), 404, "not_found");
    ok(await gated.billing("/checkout", "POST", { amountUsd: 10, saveCard: true }, gated.token, gateEnv));
    assert.equal((await calls("/v1/checkout/sessions")).at(-1).params.customer, undefined);
    error(await gated.billing("", "PATCH", { autoTopUp: { enabled: true } }, gated.token, gateEnv), 404, "not_found");
    const beforeGate = (await calls("/v1/payment_intents")).length;
    assert.equal((await gated.get()).autoTopUp.available, false);
    ok(await gated.billing("", "PATCH", { monthlyCapUsd: 50 }, gated.token, gateEnv));
    await gated.settle(1);
    await gated.stub.makeDue(24 * 3600000);
    await gated.stub.tick();
    assert.equal((await gated.stub.attempts())[0].status, "cancelled");
    assert.equal((await calls("/v1/payment_intents")).length, beforeGate);
    error(await gated.billing("/card", "DELETE", undefined, gated.token, gateEnv), 404, "not_found");

    const skew = { ...env, TENANT_DO: env.LEGACY } as unknown as Env;
    assert.deepEqual(ok(await route("billing", "GET", "cr_live_skew.fixture", undefined, skew)), { balanceUsd: 42, recent: [] });
    const skewWithControls = { ...env, TENANT_DO: env.LEGACY_WITH_CONTROLS } as unknown as Env;
    const legacyBilling = (query: string) => route(`billing${query}`, "GET", "cr_live_skew.fixture", undefined, skewWithControls);
    const legacyPage = ok(await legacyBilling("?limit=1"));
    assert.equal(legacyPage.balanceUsd, 42);
    assert.equal(legacyPage.nextCursor, undefined);
    assert.equal(legacyPage.monthlyCapControl.selfServe, true);
    assert.equal(legacyPage.autoTopUp.status, "off");
    error(await legacyBilling("?limit=0"), 400, "invalid_request");
    error(await legacyBilling("?cursor=bad"), 400, "invalid_cursor");
    error(await legacyBilling(`?cursor=${encodeBillingCursor(1)}`), 503, "billing_paging_unavailable");
    const beforeSkew = (await state()).requests.length;
    for (const [path, method, input] of [["billing", "PATCH", { monthlyCapUsd: 10 }], ["billing/card", "POST", {}],
      ["billing/card/sync", "POST", { session: session.id }], ["billing/card", "DELETE", undefined],
      ["billing/checkout", "POST", { saveCard: true, amountUsd: 10 }]] as const) {
      error(await route(path, method, "cr_live_skew.fixture", input, skew), 503, "billing_settings_unavailable");
    }
    assert.equal((await state()).requests.length, beforeSkew);
  },
};
