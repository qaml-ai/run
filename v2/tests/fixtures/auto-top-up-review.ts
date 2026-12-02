import assert from "node:assert/strict";
import type { BillingFixture } from "./auto-top-up-worker.ts";
import type { Env } from "../../worker/src/types.ts";

function midnight() {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
}
const hour = 3600000;
const settings = { amountUsd: 10, thresholdUsd: 10 };
const faults = (f: BillingFixture, path: string, ...outcomes: object[]) => f.fake("_faults", { path, outcomes });
const creates = async (f: BillingFixture, tenant: string) =>
  (await f.calls("/v1/payment_intents")).filter((r: { params: Record<string,string> }) => r.params["metadata[tenant]"] === tenant);

export const reviewCases: Record<string, (fixture: BillingFixture) => Promise<void>> = {
  async "Midnight rollover"(f) {
    const a = await f.account();
    await a.stub.addCredits({ amountUsd: 11, refId: "opening", kind: "grant" });
    f.ok(await a.patch({ monthlyCapUsd: 25 }));
    f.ok(await a.sync(await a.setup(settings)));
    await a.stub.atTime(midnight() - 60000, 2);
    await f.fake("_outcomes", [{ status: "processing" }]);
    await a.stub.atTime(midnight() - 60000);
    const [sent] = await a.stub.attempts();
    assert.equal(sent.last_create_at, midnight() - 60000);
    const outstanding = (await a.get()).autoTopUp;
    assert.equal(outstanding.monthCreditUsd, 10);
    assert.equal(outstanding.remainingThisMonth.topUps, 1);
    await f.fake("_intent", { intent: sent.payment_intent, status: "succeeded" });
    await a.stub.atTime(midnight() + 300000);
    assert.equal((await a.get()).autoTopUp.monthCreditUsd, 10);
    await a.settle(10);
    await a.stub.tick();
    await a.settle(10);
    await a.stub.tick();
    const billing = await a.get();
    assert.equal(billing.autoTopUp.monthCreditUsd, 20);
    assert.equal(billing.autoTopUp.remainingThisMonth.topUps, 0);
    assert.equal(billing.recent.filter((r: { kind: string; createdAt: number }) => r.kind === "topup" && r.createdAt >= midnight())
      .reduce((sum: number, r: { amountUsd: number }) => sum + r.amountUsd, 0), 20);
    assert.equal((await creates(f, a.id)).length, 2);
  },

  async "Cap lowered mid-charge"(f) {
    const setup = { amountUsd: 50, thresholdUsd: 10 };
    const a = await f.charge(setup);
    await f.fake("_outcomes", [{ status: "processing" }]);
    await a.stub.tick();
    assert.equal((await a.get()).autoTopUp.charging.sentToStripe, true);
    const effect = f.error(await a.patch({ monthlyCapUsd: 5 }), 409, "confirmation_required").effect;
    assert.deepEqual(effect.inProgressTopUp, { amountUsd: 50, chargeUsd: 52.75 });
    assert.equal(effect.message, "A top-up already in progress will still add $50.00 (a $52.75 charge).");
    f.ok(await a.patch({ monthlyCapUsd: 5, confirm: true }));
    assert.equal((await a.get()).monthlyCapUsd, 5);
    const [sent] = await a.stub.attempts();
    await f.fake("_intent", { intent: sent.payment_intent, status: "succeeded" });
    await a.stub.makeDue();
    await a.stub.tick();
    await a.stub.tick();
    const paid = await a.get();
    assert.equal(paid.balanceUsd, 50);
    assert.equal(paid.autoTopUp.monthCreditUsd, 50);
    assert.equal(paid.autoTopUp.remainingThisMonth.topUps, 0);
    assert.equal((await creates(f, a.id)).length, 1);

    // A confirmed retry stays on its original PI after lowering. A lost create keeps its original key.
    for (const outcome of [{ code: "processing_error" }, { networkBefore: true }]) {
      const sent = await f.charge(setup);
      await f.fake("_outcomes", [outcome]);
      await sent.stub.tick();
      f.ok(await sent.patch({ monthlyCapUsd: 5, confirm: true }));
      await sent.stub.makeDue();
      await sent.stub.tick();
      assert.equal((await sent.get()).balanceUsd, 50);
      assert.equal((await sent.stub.attempts()).length, 1);
    }

    for (const cap of [5, 60]) {
      const b = await f.charge(setup);
      assert.equal((await b.get()).autoTopUp.charging.sentToStripe, false);
      f.ok(await b.patch({ monthlyCapUsd: cap }));
      const [old, replacement] = await b.stub.attempts();
      assert.equal(old.status, "cancelled");
      assert.equal(old.failure_code, "cap_lowered");
      assert.equal(!!replacement, cap === 60);
      await b.stub.tick();
      const sent = await creates(f, b.id);
      assert.equal(sent.length, cap === 60 ? 1 : 0);
      assert.ok(sent.every((r: { params: Record<string,string> }) => r.params["metadata[order]"] !== old.id));
    }
    const operator = await f.charge(setup);
    await operator.stub.updateTenantLimits({ monthlyCapUsd: 5 });
    await operator.stub.tick();
    assert.equal((await operator.stub.attempts())[0].failure_code, "cap_lowered");
    assert.equal((await creates(f, operator.id)).length, 0);
  },

  async "Chaining and effective partial settings"(f) {
    const a = await f.account();
    await a.stub.addCredits({ amountUsd: 11, refId: "opening", kind: "grant" });
    f.ok(await a.sync(await a.setup(settings)));
    for (const [path, method] of [["", "PATCH"], ["/card", "POST"]]) {
      for (const autoTopUp of [{ amountUsd: 5 }, { thresholdUsd: 11 }, { thresholdUsd: 20, amountUsd: 10 }]) {
        const res = f.error(await a.billing(path, method, { autoTopUp }), 400, "invalid_request");
        assert.equal(res.error.message, "`autoTopUp.amountUsd` must be at least `autoTopUp.thresholdUsd`, so one top-up lifts credit back over the threshold.");
      }
    }
    await a.settle(2);
    await a.stub.tick();
    await a.stub.tick();
    assert.equal((await creates(f, a.id)).length, 1);
    assert.equal((await a.get()).balanceUsd, 19);
    const b = await f.account();
    await b.stub.addCredits({ amountUsd: 11, refId: "opening", kind: "grant" });
    f.ok(await b.patch({ monthlyCapUsd: 25 }));
    f.ok(await b.sync(await b.setup(settings)));
    await b.stub.atTime(midnight() - 60000, 32);
    for (let alarm = 0; alarm < 4; alarm++) await b.stub.tick();
    const end = await b.get();
    assert.equal(end.balanceUsd, -1);
    assert.equal(end.autoTopUp.monthCreditUsd, 20);
    assert.equal((await creates(f, b.id)).length, 2);
    const legacy = await f.charge();
    await legacy.stub.legacySettings();
    for (let i = 0; i < 3; i++) await legacy.stub.tick();
    const stored = (await legacy.get()).autoTopUp;
    assert.equal(stored.thresholdUsd, 25);
    assert.equal(stored.amountUsd, 10);
    assert.equal((await creates(f, legacy.id)).length, 3);
  },

  async "Paid card-saving checkout and hold expiry"(f) {
    for (const outcome of ["paid", "expired", "no session"]) {
      const a = await f.charge();
      await faults(f, "/v1/checkout/sessions", outcome === "no session" ? { networkBefore: true } : { assertHold: true });
      const initial = await f.route("billing/checkout", "POST", a.token, { saveCard: true, amountUsd: 25 });
      const [hold] = await a.stub.holds();
      assert.ok(hold);
      if (outcome === "no session") {
        f.error(initial, 502, "stripe_unavailable");
        assert.equal(hold.session_id, null);
      } else {
        f.ok(initial);
        assert.equal(initial.body.url.split("/").at(-1), hold.session_id);
        const create = (await f.calls("/v1/checkout/sessions")).at(-1);
        assert.equal(Number(create.params.expires_at), Math.floor(Number(hold.expires_at) / 1000));
        await f.fake("_session", { session: hold.session_id, status: outcome === "paid" ? "complete" : "expired" });
      }
      await a.stub.tick();
      assert.equal((await creates(f, a.id)).length, 0);
      await a.stub.expirePurchases();
      if (outcome === "paid") {
        await faults(f, "/v1/checkout/sessions/" + hold.session_id, { http: 503 });
        await a.stub.tick();
        const [backoff] = await a.stub.holds();
        assert.ok(Number(backoff.next_check_at) > Date.now() + 290000 && Number(backoff.next_check_at) <= Date.now() + 300000);
        await a.stub.expirePurchases();
      }
      await a.stub.tick();
      if (outcome === "paid") {
        const [waiting] = await a.stub.holds();
        assert.ok(Number(waiting.next_check_at) > Date.now() + hour - 10000 && Number(waiting.next_check_at) <= Date.now() + hour);
        assert.equal((await creates(f, a.id)).length, 0);
        const session = (await f.state()).sessions.at(-1);
        await f.post("checkout.session.completed", session);
        await a.stub.tick();
        assert.equal((await a.get()).balanceUsd, 25);
      }
      assert.equal((await a.stub.holds()).length, 0);
      assert.equal((await creates(f, a.id)).length, outcome === "paid" ? 0 : 1);
    }
    const retry = await f.account();
    await retry.stub.failSessionRecording();
    const body = { requestId: crypto.randomUUID(), amountUsd: 5, saveCard: true };
    const failed = await retry.billing("/checkout", "POST", body);
    f.error(failed, 503, "stripe_unavailable");
    assert.equal(failed.body.url, undefined);
    assert.equal((await retry.stub.holds())[0].session_id, null);
    const paid = f.ok(await retry.billing("/checkout", "POST", body));
    const session = (await f.state()).sessions.at(-1);
    await f.post("checkout.session.completed", session);
    assert.deepEqual(f.ok(await retry.billing("/checkout", "POST", body)), paid);
    // The first Stripe call can also be Customer creation.
    const fresh = await f.account();
    await faults(f, "/v1/customers", { assertHold: true });
    f.ok(await fresh.billing("/checkout", "POST", { saveCard: true, amountUsd: 5 }));
  },

  async "Superseded setup"(f) {
    for (const balance of [0, 5]) {
      const a = await f.account();
      if (balance) await a.stub.addCredits({ amountUsd: balance, refId: "opening", kind: "grant" });
      const first = await a.setup({ amountUsd: 50, thresholdUsd: 5 });
      const last = await a.setup({ amountUsd: 5, thresholdUsd: 5 });
      await f.post("checkout.session.completed", first);
      const result = f.error(await a.sync(first), 409, "card_setup_superseded");
      assert.equal(result.error.message, "A newer card setup replaced this one, so its card wasn't saved.");
      await a.stub.tick();
      const controls = (await a.get()).autoTopUp;
      assert.equal(controls.card, null);
      assert.equal(controls.amountUsd, null);
      assert.deepEqual(await a.stub.attempts(), []);
      assert.equal((await creates(f, a.id)).length, 0);
      f.ok(await a.sync(last));
      await a.stub.tick();
      assert.equal((await a.get()).autoTopUp.amountUsd, 5);
      const charges = await creates(f, a.id);
      assert.equal(charges.length, balance ? 0 : 1);
      if (!balance) assert.equal(charges[0].params.amount, "528");
    }
  },

  async "Failed detach logs only tenant and order"(f) {
    const a = await f.account();
    const session = await a.setup();
    f.ok(await a.sync(session));
    await faults(f, "/v1/payment_methods/" + session.setup_intent.payment_method.id + "/detach", { http: 503 });
    const warnings: unknown[] = [], warn = console.warn;
    console.warn = (...args) => { warnings.push(...args); };
    try { f.ok(await a.billing("/card", "DELETE")); }
    finally { console.warn = warn; }
    assert.deepEqual(warnings, [{ event: "auto_top_up_detach_failed", tenantId: a.id, order: session.metadata.order }]);
  },

  async "Tenant billing events stay opt-in and unproduced"(f) {
    const a = await f.charge();
    await a.stub.tick();
    await a.settle(10);
    await f.fake("_outcomes", [{ code: "card_declined" }]);
    await a.stub.tick();
    assert.ok((await f.state()).events.every((e: { eventType: string }) => !e.eventType.startsWith("billing.auto_top_up.")));
  },

  async "Disputes with a legacy TenantDO or the flag off"(f) {
    const a = await f.account();
    f.ok(await a.billing("/checkout", "POST", { amountUsd: 10 }));
    const session = (await f.state()).sessions.at(-1);
    const pi = session.payment_intent.id;
    const lost = { id: "dp_skew", currency: "usd", amount: 1055, status: "lost", payment_intent: pi, charge: "ch_skew" };
    const old = { ...f.env, TENANT_DO: f.env.LEGACY } as unknown as Env;
    const off = { ...old, STRIPE_AUTO_TOP_UP: undefined };
    const before = (await f.state()).requests.length;
    assert.equal((await f.deliver("charge.dispute.created", lost, off)).status, 200);
    assert.equal((await f.state()).requests.length, before);
    assert.equal((await f.deliver("charge.dispute.closed", lost, off)).status, 200);
    const legacy = f.env.LEGACY.getByName(a.id) as unknown as { lastReversal(): Promise<unknown> };
    assert.deepEqual(await legacy.lastReversal(), { paymentIntent: pi, refId: "stripe:dispute:dp_skew", creditMicros: 10e6, totalCents: 1055, amountCents: 1055 });
    assert.deepEqual((await f.state()).requests.slice(before).map((r: {path: string}) => r.path), ["/v1/payment_intents/" + pi]);
    for (const type of ["charge.dispute.closed", "charge.dispute.created"]) {
      assert.equal((await f.deliver(type, lost, old)).status, 503);
    }
    await f.post("checkout.session.completed", session);
    await a.stub.gate(false);
    await faults(f, `/v1/payment_intents/${pi}?expand[]=payment_method`, { http: 403 });
    await faults(f, "/v1/charges/ch_skew", { http: 403 });
    const offWorker = { ...f.env, STRIPE_AUTO_TOP_UP: undefined };
    assert.equal((await f.deliver("charge.dispute.closed", lost, offWorker)).status, 200);
    assert.equal((await a.get()).balanceUsd, 0);
    await a.stub.gate(true);
    await f.post("charge.dispute.closed", lost);
    assert.equal((await a.get()).balanceUsd, 0);
    assert.equal((await a.stub.unresolvedStripeDisputes(false)).length, 1);
  },

  async "Fingerprint-unknown disputes block card orders until resolved"(f) {
    const a = await f.account();
    f.ok(await a.billing("/checkout", "POST", { amountUsd: 10 }));
    const session = (await f.state()).sessions.at(-1);
    await f.post("checkout.session.completed", session);
    const pi = session.payment_intent.id;
    const charge = await f.fake("_chargeSnapshot", { intent: pi });
    const event = { id: "dp_unknown", currency: "usd", amount: 1055, payment_intent: pi, charge: charge.id };
    const before = (await f.state()).requests.length;
    await f.post("charge.dispute.created", event);
    assert.deepEqual((await f.state()).requests.slice(before).map((r: { path: string }) => r.path), ["/v1/payment_intents/" + pi]);
    for (const path of ["/card", "/checkout"]) {
      await faults(f, "/v1/charges/" + charge.id, { http: 403 });
      f.error(await a.billing(path, "POST", path === "/card" ? {} : { amountUsd: 10, saveCard: true }), 503, "stripe_unavailable");
      assert.equal((await f.state()).sessions.length, 1);
    }
    await assert.rejects(a.stub.reserveStripePaymentCheckout({ requestId: crypto.randomUUID(), creditMicros: 10e6, live: false, billingUrl: "https://billing.test/" }));
    assert.equal((await a.stub.holds()).length, 0);
    const setup = await a.setup();
    // A dispute arrives between order creation and completion. An older Worker can deliver just the dispute ID.
    await a.stub.recordStripeDispute({ live: false, id: "dp_late", intent: pi, charge: charge.id });
    f.error(await a.sync(setup), 409, "card_session_incomplete");
    await a.stub.recordStripeDispute({ live: false, id: "dp_late", intent: pi, charge: charge.id,
      fingerprint: charge.payment_method_details.card.fingerprint });
    await f.fake("_session", { session: setup.id, fingerprint: charge.payment_method_details.card.fingerprint });
    f.error(await a.sync(setup), 409, "card_disputed");
  },

  async "Wake restores processing and review poll deadlines"(f) {
    for (const review of [false, true]) for (const wake of ["billing", "settlement"]) {
      const a = await f.charge();
      await f.fake("_outcomes", [{ status: "processing" }]);
      await a.stub.tick();
      if (review) { await a.stub.makeDue(23 * hour); await a.stub.tick(); }
      const [attempt] = await a.stub.attempts();
      assert.equal(attempt.status, review ? "needs_review" : "processing");
      await a.stub.clearDeadline();
      await a.stub.reopenBilling();
      if (wake === "billing") await a.get();
      else await a.settle(1);
      assert.equal(await a.stub.job(), Math.max(Number(attempt.next_try_at), Number(attempt.lease_until)));
    }
  },

  async "Lost create requiring authentication waits for Confirm card"(f) {
    const a = await f.charge();
    await f.fake("_outcomes", [{ network: true, status: "requires_action" }]);
    await a.stub.tick();
    await a.stub.makeDue(22 * hour);
    await a.stub.tick();
    const [failed] = await a.stub.attempts();
    assert.equal(failed.status, "failed");
    assert.equal(failed.failure_code, "authentication_required");
    assert.equal((await a.get()).autoTopUp.pausedReason, "authentication_required");
    assert.equal((await f.calls(`/v1/payment_intents/${failed.payment_intent}/cancel`)).length, 1);
    await a.stub.tick();
    assert.equal((await creates(f, a.id)).length, 1);
    f.ok(await a.billing("/checkout", "POST", { amountUsd: 10, saveCard: true }));
    const confirmation = (await f.state()).sessions.at(-1);
    f.ok(await a.sync(confirmation));
    assert.equal((await a.get()).autoTopUp.pausedReason, "authentication_required");
    await f.post("checkout.session.completed", confirmation);
    assert.equal((await a.get()).autoTopUp.pausedReason, undefined);
    assert.equal((await a.get()).balanceUsd, 10);
  },

  async "Processing errors with a decline code pause without confirming"(f) {
    const a = await f.charge();
    await f.fake("_outcomes", [{ code: "processing_error", decline_code: "insufficient_funds" }]);
    await a.stub.tick();
    await a.stub.makeDue();
    await a.stub.tick();
    assert.equal((await a.get()).autoTopUp.pausedReason, "insufficient_funds");
    const [attempt] = await a.stub.attempts();
    assert.equal(attempt.failure_code, "processing_error");
    assert.equal((await f.calls(`/v1/payment_intents/${attempt.payment_intent}/confirm`)).length, 0);
  },

  async "Checkout retry uses its original customer and parameters"(f) {
    const a = await f.account();
    const body = { requestId: crypto.randomUUID(), amountUsd: 10, saveCard: true };
    await faults(f, "/v1/checkout/sessions", { network: true });
    f.error(await a.billing("/checkout", "POST", body), 502, "stripe_unavailable");
    const first = (await f.calls("/v1/checkout/sessions")).at(-1);
    await a.stub.prepareStripeCustomer({ live: false, missingCustomerId: first.params.customer });
    const another = await a.setup();
    assert.notEqual(another.customer, first.params.customer);
    f.ok(await a.billing("/checkout", "POST", body));
    const retry = (await f.calls("/v1/checkout/sessions")).at(-1);
    assert.deepEqual(retry, first);
    assert.equal((await f.state()).sessions.length, 2);
  },

  async "Verified missing customer replaces the order and retries once"(f) {
    for (const path of ["/card", "/checkout"]) for (const failures of [1, 2]) {
      const a = await f.account();
      const original = await a.setup();
      const before = (await f.calls("/v1/checkout/sessions")).length;
      await f.fake("_deleteCustomer", { customer: original.customer });
      await faults(f, "/v1/checkout/sessions", {}, ...(failures === 2 ? [{ missingCustomer: true }] : []));
      const r = await a.billing(path, "POST", path === "/card" ? {} : { amountUsd: 5, saveCard: true });
      if (failures === 1) f.ok(r);
      else f.error(r, 502, "stripe_unavailable");
      const [first, next, ...more] = (await f.calls("/v1/checkout/sessions")).slice(before);
      assert.deepEqual(more, []);
      assert.equal(first.params.customer, original.customer);
      assert.notEqual(next.params.customer, first.params.customer);
      assert.notEqual(next.key, first.key);
      assert.notEqual(next.params.client_reference_id, first.params.client_reference_id);
    }
  },

  async "saveCard false is a plain purchase"(f) {
    const a = await f.account();
    const body = { requestId: crypto.randomUUID(), amountUsd: 10 };
    const first = f.ok(await a.billing("/checkout", "POST", body));
    assert.deepEqual(f.ok(await a.billing("/checkout", "POST", { ...body, saveCard: false })), first);
    const [original, retry] = await f.calls("/v1/checkout/sessions");
    assert.deepEqual(retry, original);
    assert.equal(retry.params.customer, undefined);
    assert.equal(retry.params.expires_at, undefined);
    assert.equal((await f.calls("/v1/customers")).length, 0);
  },

  async "Stripe idempotency and failures before and after execution"(f) {
    const a = await f.charge();
    await f.fake("_outcomes", [{ http: 429 }, { networkBefore: true }, { network: true }]);
    for (let i = 0; i < 3; i++) {
      await a.stub.tick();
      assert.equal((await f.state()).intents.length, i === 2 ? 1 : 0);
      await a.stub.makeDue();
    }
    await a.stub.tick();
    assert.equal((await f.state()).intents.length, 1);
    assert.equal((await a.get()).balanceUsd, 10);
    const b = await f.charge();
    const [pending] = await b.stub.attempts();
    const headers = { "idempotency-key": "camelrun:auto-top-up:" + pending.id };
    const send = (path: string, body: string) => fetch("https://stripe-fixture.test/v1/" + path, { method: "POST", headers, body });
    const original = await send("customers", "a=b");
    assert.equal(original.status, 200);
    for (const [path, body] of [["customers", "a=c"], ["payment_intents", "a=b"]]) {
      const conflict = await send(path, body);
      assert.equal(conflict.status, 400);
      assert.equal((await conflict.json<{error: {type: string}}>()).error.type, "idempotency_error");
    }
    for (let i = 0; i < 2; i++) { await b.stub.tick(); await b.stub.makeDue(); }
    const [unknown] = await b.stub.attempts();
    assert.equal(unknown.status, "pending");
    assert.equal(unknown.id, pending.id);
    assert.equal(unknown.failure_code, null);
    assert.equal((await b.get()).autoTopUp.pausedReason, undefined);
    assert.deepEqual((await creates(f, b.id)).map((r: {key: string}) => r.key), [headers["idempotency-key"], headers["idempotency-key"]]);
  },
};
