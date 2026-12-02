import assert from "node:assert/strict";
import type { BillingFixture } from "./auto-top-up-worker.ts";
import { CamelRun, CamelRunError } from "../../sdk/src/index.ts";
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
  async "Lost du dispute backfill stops the card and reverses its credit once"(f) {
    const a = await f.charge({ thresholdUsd: 10, amountUsd: 50 });
    await a.stub.tick();
    const pi = (await f.state()).intents.at(-1);
    const charge = await f.fake("_chargeSnapshot", { intent: pi.id });
    const loss = { id: "du_lost", created: Math.floor(Date.now() / 1000), status: "lost", currency: "usd",
      amount: pi.amount, payment_intent: pi.id, charge: charge.id };
    await f.fake("_disputes", [loss]);
    for (const recorded of [1, 0]) {
      const result = f.ok(await f.admin("ops/auto-top-up/disputes/backfill", "POST", { reason: "Review lost disputes" }));
      assert.equal(result.recorded, recorded);
      const page = await a.get();
      assert.equal(page.autoTopUp.offReason, "dispute");
      assert.equal(page.autoTopUp.card, null);
      assert.equal(page.balanceUsd, 0);
    }
    await f.post("charge.dispute.closed", loss);
    assert.equal((await a.get()).balanceUsd, 0);
    assert.equal((await a.get()).recent.filter((r: { kind: string }) => r.kind === "refund").length, 1);
  },

  async "Completed setup with a missing fingerprint or unattached method ends its reconciliation"(f) {
    for (const unusable of [{ fingerprint: null }, { methodCustomer: null }]) {
      const a = await f.account();
      const session = await a.setup(settings);
      await f.fake("_session", { session: session.id, ...unusable });
      await f.post("checkout.session.completed", session);
      assert.equal(await a.stub.setupCheckAt(session.metadata.order), null);
      assert.equal((await a.get()).autoTopUp.card, null);
      const before = (await f.state()).requests.length;
      f.error(await a.sync(session), 409, "card_not_saveable");
      await f.post("checkout.session.completed", session);
      await a.stub.atTime(Date.now() + 2 * hour);
      assert.equal((await f.state()).requests.length, before);
    }
  },

  async "A failed fingerprint lookup pauses until the alarm identifies the declined card"(f) {
    for (const sameCard of [false, true]) {
      const a = await f.charge(settings);
      await f.fake("_outcomes", [{ status: "processing" }]);
      await a.stub.tick();
      const [attempt] = await a.stub.attempts();
      const charge = await f.fake("_chargeSnapshot", { intent: attempt.payment_intent });
      const replacement = await a.setup();
      if (sameCard) await f.fake("_session", { session: replacement.id, fingerprint: charge.payment_method_details.card.fingerprint });
      f.ok(await a.sync(replacement));
      await f.fake("_intent", { intent: attempt.payment_intent, status: "requires_payment_method", error: { code: "expired_card" } });
      await faults(f, `/v1/charges/${charge.id}`, { networkBefore: true });
      await a.stub.makeDue();
      await a.stub.tick();
      const [failed] = await a.stub.attempts();
      assert.equal(failed.status, "failed");
      assert.equal(failed.failure_code, "expired_card");
      assert.equal(failed.failed_fingerprint, null);
      assert.equal((await a.get()).autoTopUp.pausedReason, "card_expired");
      if (sameCard) await a.stub.reopenBilling();
      else await a.stub.legacyDeclinePause(String(attempt.id));
      await a.get();
      const retry = await a.stub.job();
      assert.ok(retry && retry <= Date.now() + 5 * 60_000);
      await faults(f, `/v1/charges/${charge.id}`, { http: 503 });
      const before = (await f.state()).requests.length;
      await a.stub.atTime(retry);
      assert.ok((await f.state()).requests.slice(before).every((r: { method: string }) => r.method === "GET"));
      assert.equal((await a.stub.attempts())[0].tries, failed.tries);
      assert.equal((await a.get()).autoTopUp.pausedReason, "card_expired");
      const identifiedAt = Number(await a.stub.job());
      assert.ok(identifiedAt > retry);
      await a.stub.atTime(identifiedAt);
      assert.equal((await a.stub.attempts())[0].failed_fingerprint, charge.payment_method_details.card.fingerprint);
      assert.equal((await a.get()).autoTopUp.pausedReason, sameCard ? "card_expired" : undefined);
      await a.stub.atTime(identifiedAt + 1);
      assert.equal((await creates(f, a.id)).length, sameCard ? 1 : 2);
      assert.equal((await a.get()).balanceUsd, sameCard ? 0 : 10);
    }
  },

  async "A no-op threshold PATCH preserves the pending setup amount"(f) {
    const a = await f.charge({ thresholdUsd: 5, amountUsd: 25 });
    await a.stub.tick();
    const pending = await a.setup({ amountUsd: 50 });
    f.ok(await a.patch({ autoTopUp: { thresholdUsd: 5 } }));
    f.ok(await a.sync(pending));
    assert.equal((await a.get()).autoTopUp.amountUsd, 50);
    assert.equal((await a.get()).autoTopUp.thresholdUsd, 5);
  },

  async "Wake restores the console requirement for an enabled account left uncapped by an old TenantDO"(f) {
    const a = await f.charge({ thresholdUsd: 5, amountUsd: 50 });
    await a.stub.legacyRemoveCap();
    assert.equal((await a.get()).autoTopUp.pausedReason, "no_cap");
    const actor = { kind: "api_key", keyId: "fixture", keyPrefix: "test" } as const;
    assert.ok((await a.stub.applyBillingPatch({ monthlyCapUsd: 50, actor })).ok);
    await a.stub.tick();
    assert.equal((await creates(f, a.id)).length, 0);
    assert.equal((await a.get()).autoTopUp.pausedReason, "no_cap");
    assert.equal(f.error(await a.patch({ monthlyCapUsd: 50 }), 409, "confirmation_required").effect.chargesNow.chargeUsd, 52.75);
  },

  async "Both dispute ID prefixes stop the card and debit a lost purchase once"(f) {
    for (const prefix of ["dp", "du"]) {
      const a = await f.charge(settings);
      await a.stub.tick();
      const pi = (await f.state()).intents.at(-1);
      const charge = await f.fake("_chargeSnapshot", { intent: pi.id });
      const dispute = { id: prefix + "_purchase", currency: "usd", amount: 211, payment_intent: pi.id, charge: charge.id };
      await f.post("charge.dispute.created", dispute);
      assert.equal((await a.get()).autoTopUp.offReason, "dispute");
      for (let i = 0; i < 2; i++) await f.post("charge.dispute.closed", { ...dispute, status: "lost" });
      assert.equal((await a.get()).balanceUsd, 8);
      assert.equal(await a.stub.disputeCount(), 1);
    }
  },

  async "A billing key changing the cap then lowering the amount preserves the no_cap pause"(f) {
    const a = await f.charge({ thresholdUsd: 5, amountUsd: 50 });
    await a.stub.updateTenantLimits({ monthlyCapUsd: 0 });
    const key = await f.route("tokens", "POST", a.token, { name: "billing", scopes: ["billing:write"] });
    assert.equal(key.status, 201);
    f.ok(await a.patch({ monthlyCapUsd: 20, confirm: true }, key.body.token));
    f.ok(await a.patch({ autoTopUp: { amountUsd: 20 }, confirm: true }, key.body.token));
    await a.stub.tick();
    assert.equal((await a.get()).autoTopUp.pausedReason, "no_cap");
    assert.equal((await creates(f, a.id)).length, 0);
    const resume = { autoTopUp: { enabled: true } };
    const quote = f.error(await a.patch(resume), 409, "confirmation_required");
    assert.equal(quote.effect.chargesNow.chargeUsd, 21.10);
    f.ok(await a.patch({ ...resume, confirm: true }));
    await a.stub.tick();
    assert.equal((await a.get()).balanceUsd, 20);
  },

  async "A purchase receipt consumes a verified early refund after the flag switches off"(f) {
    const a = await f.account();
    f.ok(await a.billing("/checkout", "POST", { amountUsd: 10 }));
    const session = (await f.state()).sessions.at(-1);
    const refund = { id: "re_early", currency: "usd", status: "succeeded", amount: 1055, payment_intent: session.payment_intent.id };
    assert.equal((await f.deliver("refund.updated", refund)).status, 503);
    await a.stub.gate(false);
    await a.stub.reopenBilling();
    const off = { ...f.env, STRIPE_AUTO_TOP_UP: undefined };
    for (let i = 0; i < 2; i++) {
      assert.equal((await f.deliver("checkout.session.completed", session, off)).status, 200);
      assert.equal((await a.get()).balanceUsd, 0);
    }
    assert.equal((await f.deliver("refund.updated", refund, off)).status, 200);
    assert.equal((await a.get()).recent.filter((r: {kind: string}) => r.kind === "refund").length, 1);
  },

  async "A partial foreign dispute uses verified USD principal after reinstatements and excludes fees"(f) {
    const a = await f.charge(settings);
    await a.stub.tick();
    const pi = (await f.state()).intents.at(-1);
    const charge = await f.fake("_chargeSnapshot", { intent: pi.id });
    const dispute = { id: "dp_partial", currency: "eur", amount: 190, status: "lost", payment_intent: pi.id, charge: charge.id,
      balance_transactions: [{ id: "txn_withdrawn", source: "dp_partial", currency: "usd", amount: -422, fee: 1500, net: -1922, reporting_category: "dispute" },
        { id: "txn_reinstated", source: "dp_partial", currency: "usd", amount: 211, reporting_category: "dispute_reversal" }] };
    await f.post("charge.dispute.closed", dispute);
    await f.post("charge.dispute.closed", dispute);
    assert.equal((await a.get()).autoTopUp.offReason, "dispute");
    assert.equal((await a.get()).balanceUsd, 8);
  },

  async "Standalone opened disputes with no PaymentIntent are acknowledged without a Stripe lookup"(f) {
    await f.post("charge.dispute.created", { id: "dp_standalone", charge: "ch_standalone", payment_intent: null });
    assert.deepEqual((await f.state()).requests, []);
  },

  async "A completed superseded setup retrieves its method once and detaches an attached card"(f) {
    for (const first of ["alarm", "webhook", "sync"]) {
      const a = await f.account();
      const old = await a.setup();
      const detached = first === "alarm";
      if (detached) await f.fake("_session", { session: old.id, methodCustomer: null });
      const current = await a.setup();
      f.ok(await a.sync(current));
      const before = (await f.state()).requests.length;
      const expiry = Number((await a.stub.order(old.metadata.order)).created_at) + hour;
      if (first === "alarm") await a.stub.atTime(expiry + 1);
      else if (first === "sync") f.error(await a.sync(old), 409, "card_setup_superseded");
      else await f.post("checkout.session.completed", old);
      assert.equal((await a.stub.order(old.metadata.order)).status, "superseded");
      await a.stub.atTime(expiry + hour);
      f.error(await a.sync(old), 409, "card_setup_superseded");
      await f.post("checkout.session.completed", old);
      const requests = (await f.state()).requests.slice(before);
      assert.equal(requests.filter((r: { method: string }) => r.method === "GET").length, 1);
      assert.equal((await f.calls(`/v1/payment_methods/${old.setup_intent.payment_method.id}/detach`)).length, detached ? 0 : 1);
      assert.equal((await f.calls(`/v1/payment_methods/${current.setup_intent.payment_method.id}/detach`)).length, 0);
      assert.equal(await a.stub.savedCardId(), current.setup_intent.payment_method.id);
    }
  },

  async "Sync of a replaced setup returns superseded ahead of its saved settings error"(f) {
    const a = await f.account();
    const old = await a.setup({ amountUsd: 50, thresholdUsd: 5 });
    f.ok(await a.patch({ monthlyCapUsd: 20, confirm: true }));
    f.error(await a.sync(old), 409, "amount_above_monthly_cap");
    f.ok(await a.sync(await a.setup()));
    f.error(await a.sync(old), 409, "card_setup_superseded");
  },

  async "Immediate charge confirmations name the purchased credit for one and several top-ups"(f) {
    for (const multiple of [false, true]) {
      const a = await f.account();
      if (multiple) await a.settle(75.40);
      f.ok(await a.sync(await a.setup()));
      const thresholdUsd = multiple ? 10 : 5;
      const quote = f.error(await a.patch({ autoTopUp: { enabled: true, amountUsd: 50, thresholdUsd } }), 409, "confirmation_required").effect;
      assert.equal(quote.message, multiple
        ? "Your credit is −$75.40, under $10.00, so this charges $105.50 to your card now: 2 top-ups of $52.75, adding $100.00 of credit."
        : "Your credit is $0.00, under $5.00, so this charges $52.75 to your card now, adding $50.00 of credit.");
      assert.deepEqual(quote.chargesNow, { topUps: multiple ? 2 : 1, chargeUsd: multiple ? 105.50 : 52.75, creditUsd: multiple ? 100 : 50 });
    }
  },

  async "An unpaid fifty dollar hold quotes one or several top-ups before expiry"(f) {
    for (const multiple of [false, true]) {
      const a = await f.account();
      if (multiple) await a.settle(45);
      f.ok(await a.sync(await a.setup()));
      f.ok(await f.route("billing/checkout", "POST", a.token, { amountUsd: 50, saveCard: true }));
      const session = (await f.state()).sessions.at(-1);
      const change = { autoTopUp: { enabled: true, amountUsd: 50, thresholdUsd: 10 } };
      const effect = f.error(await a.patch(change), 409, "confirmation_required").effect;
      const cost = multiple ? "$105.50 to your card: 2 top-ups of $52.75, adding $100.00" : "$52.75 to your card, adding $50.00";
      assert.equal(effect.message, `Auto top-up waits for the pending payment. If it doesn't complete, your credit stays ${multiple ? "−$45.00" : "$0.00"}, under $10.00, so this then charges ${cost} of credit.`);
      f.ok(await a.patch({ ...change, confirm: true }));
      await a.stub.tick();
      assert.equal((await creates(f, a.id)).length, 0);
      await f.fake("_session", { session: session.id, status: "expired" });
      await a.stub.expirePurchases();
      await a.stub.tick();
      await a.stub.tick();
      assert.equal((await creates(f, a.id)).length, multiple ? 2 : 1);
    }
  },

  async "An old Worker receipt with an unlinked hold counts its credit once in the preview"(f) {
    const a = await f.account();
    f.ok(await a.sync(await a.setup()));
    f.ok(await a.billing("/checkout", "POST", { amountUsd: 5, saveCard: true }));
    const purchase = (await f.state()).sessions.at(-1);
    await a.stub.legacyReceipt(purchase.payment_intent.id, 5);
    assert.equal((await a.stub.holds())[0].payment_intent, null);
    const change = { autoTopUp: { enabled: true, amountUsd: 100, thresholdUsd: 10 } };
    const quote = f.error(await a.patch(change), 409, "confirmation_required").effect;
    assert.deepEqual(quote.chargesNow, { topUps: 1, chargeUsd: 105.50, creditUsd: 100 });
    f.ok(await a.patch({ ...change, confirm: true }));
    f.ok(await a.sync(purchase));
    await a.stub.tick();
    assert.equal((await a.get()).balanceUsd, 105);
  },

  async "A missing resource on an old attempt pauses only the matching saved method or customer"(f) {
    for (const [param, newCustomer] of [["payment_method", false], ["customer", true], ["customer", false]] as const) {
      const a = await f.charge(settings);
      const first = (await f.state()).sessions.at(-1);
      if (newCustomer) await f.fake("_deleteCustomer", { customer: first.customer });
      const replacement = await a.setup();
      assert.equal(replacement.customer !== first.customer, newCustomer);
      await faults(f, "/v1/payment_intents", { missingParam: param, completeSetup: replacement.id });
      await a.stub.tick();
      const shouldPause = param === "customer" && !newCustomer;
      assert.equal(await a.stub.savedCardId(), replacement.setup_intent.payment_method.id);
      assert.equal((await a.stub.attempts())[0].failure_code, "resource_missing");
      assert.equal((await a.get()).autoTopUp.pausedReason, shouldPause ? "card_missing" : undefined);
      await a.stub.tick();
      assert.equal((await a.get()).balanceUsd, shouldPause ? 0 : 10);
    }
  },

  async "Removing the cap during review requires a console resume after resolution and billing-key edits"(f) {
    for (const settled of [false, true]) {
      const a = await f.charge({ amountUsd: 50, thresholdUsd: 5 });
      await f.fake("_outcomes", [settled ? { status: "processing" } : { notCreated: true }]);
      await a.stub.tick();
      await a.stub.makeDue(23 * hour);
      await a.stub.tick();
      const [attempt] = await a.stub.attempts();
      assert.equal(attempt.status, "needs_review");
      await a.stub.updateTenantLimits({ monthlyCapUsd: 0 });
      if (settled) {
        await a.settle(50);
        await f.fake("_intent", { intent: attempt.payment_intent, status: "succeeded" });
      }
      await a.stub.reconcileAutoTopUpAttempt({ attemptId: String(attempt.id), actor: "operator",
        reason: "Fixture verified the outcome", outcome: settled ? undefined : "not_created" });
      const page = await a.get();
      assert.equal(page.balanceUsd, 0);
      assert.equal(page.autoTopUp.enabled, true);
      assert.equal(page.autoTopUp.pausedReason, "no_cap");
      const actor = { kind: "api_key", keyId: "fixture", keyPrefix: "test" } as const;
      assert.ok((await a.stub.applyBillingPatch({ monthlyCapUsd: 20, confirm: true, actor })).ok);
      assert.ok((await a.stub.applyBillingPatch({ autoTopUp: { amountUsd: 20 }, actor })).ok);
      await a.stub.reopenBilling();
      assert.equal((await a.get()).autoTopUp.status, "paused");
      await a.stub.tick();
      assert.equal((await a.stub.attempts()).length, 1);
      if (!settled) {
        const edit = { monthlyCapUsd: 20 };
        assert.equal(f.error(await a.patch(edit), 409, "confirmation_required").effect.chargesNow.chargeUsd, 21.10);
        f.ok(await a.patch({ ...edit, confirm: true }));
        await a.stub.tick();
        assert.equal((await a.get()).balanceUsd, 20);
      }
    }
  },

  ...Object.fromEntries([50, 1000].map(cap => [
    `Setup quotes the full ${cap} dollar replacement for an unsent five dollar attempt`, async (f: BillingFixture) => {
      const a = await f.account();
      f.ok(await a.patch({ monthlyCapUsd: cap, confirm: true }));
      f.ok(await a.sync(await a.setup({ thresholdUsd: 5, amountUsd: 5 })));
      const before = (await f.state()).requests.length;
      const quote = f.error(await a.billing("/card", "POST", { autoTopUp: { amountUsd: cap } }), 409, "confirmation_required");
      assert.deepEqual(quote.effect.chargesNow, { topUps: 1, chargeUsd: cap === 50 ? 52.75 : 1055, creditUsd: cap });
      assert.ok(quote.effect.message.includes(cap === 50 ? "$52.75" : "$1,055.00"));
      assert.equal((await f.state()).requests.length, before);
      assert.equal((await a.get()).autoTopUp.charging.amountUsd, 5);
    },
  ])),

  async "Setup counts a sent ten dollar receipt toward the five dollar threshold"(f) {
    const a = await f.charge({ amountUsd: 10, thresholdUsd: 5 });
    await f.fake("_outcomes", [{ status: "processing" }]);
    await a.stub.tick();
    f.ok(await a.billing("/card", "POST", { autoTopUp: { amountUsd: 25 } }));
  },

  async "A card-saving payment includes the sent charge and the purchase in its projected balance"(f) {
    const a = await f.charge({ amountUsd: 10, thresholdUsd: 5 });
    await f.fake("_outcomes", [{ status: "processing" }]);
    await a.stub.tick();
    await a.settle(15);
    const effect = f.error(await a.billing("/checkout", "POST", { amountUsd: 5, saveCard: true }), 409, "confirmation_required").effect;
    assert.deepEqual(effect.chargesNow, { topUps: 1, chargeUsd: 10.55, creditUsd: 10 });
    assert.match(effect.message, /your credit will be \$0\.00, under \$5\.00/);
    assert.deepEqual(await a.stub.holds(), []);
  },

  async "An in-place fingerprint change on the same PaymentMethod still pauses on decline"(f) {
    const a = await f.charge(settings);
    const session = (await f.state()).sessions.at(-1);
    await f.fake("_session", { session: session.id, fingerprint: "fp_updated_in_place" });
    await f.fake("_outcomes", [{ code: "card_declined" }]);
    await a.stub.tick();
    assert.equal((await a.get()).autoTopUp.pausedReason, "card_declined");
    await a.stub.tick();
    assert.equal((await creates(f, a.id)).length, 1);
  },

  async "A delayed completion for card B saves it without clearing a newer decline on A"(f) {
    const a = await f.charge(settings);
    const pending = await a.setup({ amountUsd: 25 });
    await f.fake("_outcomes", [{ code: "card_declined" }]);
    await a.stub.tick();
    const paused = (await a.get()).autoTopUp;
    assert.equal(paused.pausedReason, "card_declined");
    await f.post("checkout.session.completed", pending);
    assert.equal(await a.stub.savedCardId(), pending.setup_intent.payment_method.id);
    const saved = (await a.get()).autoTopUp;
    assert.equal(saved.pausedReason, paused.pausedReason);
    assert.equal(saved.pausedAt, paused.pausedAt);
    assert.equal(saved.amountUsd, 10);
    await a.stub.tick();
    assert.equal((await creates(f, a.id)).length, 1);
  },

  async "A setup rejected at a twenty dollar cap saves its card and stays rejected after a raise"(f) {
    const a = await f.account();
    const session = await a.setup({ amountUsd: 50, thresholdUsd: 5 });
    f.ok(await a.patch({ monthlyCapUsd: 20, confirm: true }));
    f.error(await a.sync(session), 409, "amount_above_monthly_cap");
    assert.equal(await a.stub.savedCardId(), session.setup_intent.payment_method.id);
    f.ok(await a.patch({ monthlyCapUsd: 50, confirm: true }));
    const before = (await f.state()).requests.length;
    await a.stub.atTime(Date.now() + 2 * hour);
    await f.post("checkout.session.completed", session);
    f.error(await a.sync(session), 409, "amount_above_monthly_cap");
    assert.equal((await f.state()).requests.length, before);
    assert.equal((await a.get()).autoTopUp.enabled, false);
    assert.equal((await creates(f, a.id)).length, 0);
  },

  async "Main TenantDO rejects a card-saving order before retrying Stripe"(f) {
    const a = await f.account();
    const body = { amountUsd: 10, requestId: crypto.randomUUID(), saveCard: true };
    await faults(f, "/v1/checkout/sessions", { network: true });
    f.error(await a.billing("/checkout", "POST", body), 502, "stripe_unavailable");
    const before = (await f.state()).requests.length;
    await a.stub.rollBackCheckout();
    const off = { ...f.env, STRIPE_AUTO_TOP_UP: undefined };
    const result = f.error(await a.billing("/checkout", "POST", body, a.token, off), 409, "checkout_conflict");
    assert.equal(result.error.message, "requestId was already used for another credit amount");
    assert.equal((await f.state()).requests.length, before);
    f.ok(await a.billing("/checkout", "POST", body));
    assert.equal((await f.state()).sessions.length, 1);
  },

  async "Waking migrates an earlier card-saving order and preserves its amount on retry"(f) {
    const a = await f.account();
    const body = { amountUsd: 25, requestId: crypto.randomUUID(), saveCard: true };
    const original = f.ok(await a.billing("/checkout", "POST", body));
    const session = (await f.state()).sessions.at(-1);
    await a.stub.restoreEarlierCheckoutAmount(session.metadata.order, 25e6);
    f.error(await a.billing("/checkout", "POST", { ...body, amountUsd: 50 }), 409, "checkout_conflict");
    assert.deepEqual(f.ok(await a.billing("/checkout", "POST", body)), original);
    await a.stub.rollBackCheckout();
    const off = { ...f.env, STRIPE_AUTO_TOP_UP: undefined };
    const before = (await f.state()).requests.length;
    f.error(await a.billing("/checkout", "POST", body, a.token, off), 409, "checkout_conflict");
    assert.equal((await f.state()).requests.length, before);
  },

  async "GET includes the sent charge while its attempt is paused for review"(f) {
    const a = await f.charge(settings);
    await f.fake("_outcomes", [{ status: "processing" }]);
    await a.stub.tick();
    await a.stub.makeDue(23 * hour);
    await a.stub.tick();
    const [attempt] = await a.stub.attempts();
    const { autoTopUp } = await a.get();
    assert.equal(autoTopUp.status, "paused");
    assert.equal(autoTopUp.pausedReason, "needs_review");
    assert.deepEqual(autoTopUp.charging, { amountUsd: 10, chargeUsd: 10.55, since: attempt.created_at, sentToStripe: true });
  },

  ...Object.fromEntries([["oversized", "usd", 2000], ["foreign currency", "eur", 900]].map(([name, currency, amount]) => [
    `A lost ${name} dispute stops the card and debits only established USD credit`, async (f: BillingFixture) => {
      const a = await f.charge(settings);
      await a.stub.tick();
      const pi = (await f.state()).intents.at(-1);
      const charge = await f.fake("_chargeSnapshot", { intent: pi.id });
      const dispute = { id: "dp_mismatch", currency, amount, status: "lost", payment_intent: pi.id, charge: charge.id };
      await f.post("refund.updated", { id: "re_partial", currency: "usd", amount: 211, status: "succeeded", payment_intent: pi.id });
      assert.equal((await a.get()).balanceUsd, 8);
      f.ok(await a.patch({ autoTopUp: { enabled: true }, confirm: true }));
      assert.equal((await a.get()).autoTopUp.enabled, true);
      const off = { ...f.env, STRIPE_AUTO_TOP_UP: undefined };
      assert.equal((await f.deliver("charge.dispute.closed", dispute, off)).status, 502);
      const env = { ...f.env, OPS_ABUSE_ALERT_TENANT_ID: "ops",
        EVENTS_QUEUE: { send: (event: unknown) => f.fake("_event", event) } as unknown as Queue };
      for (let i = 0; i < 2; i++) assert.equal((await f.deliver("charge.dispute.closed", dispute, env)).status, 200);
      const page = await a.get();
      assert.equal(page.autoTopUp.offReason, "dispute");
      assert.equal(page.autoTopUp.card, null);
      await a.stub.tick();
      assert.equal((await creates(f, a.id)).length, 1);
      assert.equal(page.balanceUsd, currency === "usd" ? 0 : 8);
      assert.equal(page.recent.filter((r: {amountUsd: number}) => r.amountUsd === -8).length, currency === "usd" ? 1 : 0);
      assert.equal(await a.stub.disputeCount(), 1);
      const alerts = (await f.state()).events.filter((e: {eventType: string}) => e.eventType === "ops.auto_top_up_dispute_mismatch");
      assert.ok(alerts.length > 0);
      assert.deepEqual(alerts[0].payload, { tenantId: a.id, disputeId: dispute.id, paymentIntentId: pi.id,
        purchaseAmount: 1055, purchaseCurrency: "usd", disputeAmount: amount, disputeCurrency: currency });
      if (currency !== "usd") {
        const entries = (await a.stub.listOpsAudit()).filter(row => row.action === "auto_top_up_dispute_mismatch");
        assert.equal(entries.length, 1);
        assert.equal(entries[0].field, dispute.id);
        assert.equal(JSON.parse(entries[0].newValue!).disputeAmount, amount);
      }
    },
  ])),

  async "Roll-forward rearm pages through every tenant and audits only the restored deadline"(f) {
    const a = await f.account();
    const b = await f.account();
    const registry = f.stub("__console_accounts__");
    for (const tenantId of [a.id, b.id]) await registry.registerOpsTenant({ tenantId });
    for (let i = 0; i < 82; i++) await registry.registerOpsTenant({ tenantId: "fixture-page-" + i });
    const session = await a.setup(settings);
    const expiry = Number((await a.stub.order(session.metadata.order)).created_at) + hour;
    await a.stub.clearDeadline();
    await a.stub.reopenBilling();
    const path = "ops/auto-top-up/rearm", body = { reason: "Recover rollback window" };
    assert.equal((await f.route("admin/" + path, "POST", b.token, body)).status, 401);
    const oldRegistry = { ...f.env, TENANT_DO: f.env.LEGACY } as unknown as Env;
    f.error(await f.admin(path, "POST", body, oldRegistry), 503, "billing_settings_unavailable");
    f.error(await f.admin(path, "POST", { ...body, cursor: {} }), 400, "invalid_request");
    for (const rearmed of [1, 0]) {
      await b.stub.gate(!rearmed); // One deferred object is still on the old gate during the first sweep.
      const counts = { scanned: 0, rearmed: 0, unchanged: 0, failed: 0 };
      let cursor: string | null = null, pages = 0;
      do {
        const page = f.ok(await f.admin(path, "POST", { ...body, ...(cursor && { cursor }) }));
        assert.ok(page.scanned > 0 && page.scanned <= 40);
        for (const key of Object.keys(counts) as (keyof typeof counts)[]) counts[key] += page[key];
        assert.ok(page.nextCursor === null || typeof page.nextCursor === "string" && page.nextCursor > (cursor ?? ""));
        cursor = page.nextCursor;
        pages++;
      } while (cursor);
      assert.ok(pages >= 3);
      const scanned = (await registry.listOpsTenants()).length;
      assert.ok(scanned > 20);
      assert.deepEqual(counts, { scanned, rearmed, unchanged: scanned - 2 * rearmed, failed: rearmed });
      assert.equal(await a.stub.job(), expiry);
    }
    const audit = (await a.stub.listOpsAudit()).filter(row => row.action === "auto_top_up_rearm");
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor, "billing-operator");
    assert.equal(audit[0].reason, body.reason);
    await a.stub.atTime(expiry + 1);
    assert.equal(await a.stub.savedCardId(), session.setup_intent.payment_method.id);
    assert.equal((await creates(f, a.id)).length, 1);
  },

  async "Early refunds and lost disputes debit the purchase at receipt, once per reversal"(f) {
    for (const kind of ["refund", "dispute"]) {
      const a = await f.account();
      f.ok(await a.billing("/checkout", "POST", { amountUsd: 10 }));
      const purchase = (await f.state()).sessions.at(-1);
      const pi = purchase.payment_intent.id;
      const refund = { id: "re_first", currency: "usd", status: "succeeded", amount: 211, payment_intent: pi };
      const type = kind === "refund" ? "refund.updated" : "charge.dispute.closed";
      const second = { ...refund, id: kind === "refund" ? "re_second" : "dp_second",
        status: kind === "refund" ? "succeeded" : "lost", amount: 844 };
      for (const [event, obj] of [["refund.updated", refund], [type, second], [type, second]] as const) {
        assert.equal((await f.deliver(event, obj)).status, 503);
      }
      await f.post("checkout.session.completed", purchase);
      const received = await a.get();
      assert.equal(received.balanceUsd, 0);
      assert.deepEqual(received.recent.filter((r: {kind: string}) => r.kind === "refund")
        .map((r: {amountUsd: number}) => r.amountUsd).sort((a: number, b: number) => a - b), [-8, -2]);
      await f.post(type, second);
      await f.post("refund.updated", refund);
      await f.post("checkout.session.completed", purchase);
      assert.equal((await a.get()).recent.length, received.recent.length);
      assert.equal((await a.get()).balanceUsd, 0);
    }
    const a = await f.account(), off = { ...f.env, STRIPE_AUTO_TOP_UP: undefined };
    await a.stub.gate(false);
    f.ok(await a.billing("/checkout", "POST", { amountUsd: 10 }, a.token, off));
    const purchase = (await f.state()).sessions.at(-1);
    const refund = { id: "re_off", currency: "usd", status: "succeeded", amount: 1055, payment_intent: purchase.payment_intent.id };
    assert.equal((await f.deliver("refund.updated", refund, off)).status, 503);
    assert.equal((await f.deliver("checkout.session.completed", purchase, off)).status, 200);
    assert.equal((await a.get()).balanceUsd, 10);
    assert.equal((await f.deliver("refund.updated", refund, off)).status, 200);
    assert.equal((await a.get()).balanceUsd, 0);
  },

  async "PATCH quotes the follow-up charge after the in-flight five dollar receipt"(f) {
    for (const spent of [0, 1000]) {
      const a = await f.account();
      f.ok(await a.patch({ monthlyCapUsd: spent ? 4000 : 2000, confirm: true }));
      f.ok(await a.sync(await a.setup({ thresholdUsd: 5, amountUsd: 5 })));
      await f.fake("_outcomes", [{ status: "processing" }]);
      await a.stub.tick();
      if (spent) await a.settle(spent);
      const patch = { autoTopUp: { thresholdUsd: 100, amountUsd: 1000 } };
      const effect = f.error(await a.patch(patch), 409, "confirmation_required").effect;
      const count = spent ? 2 : 1;
      assert.deepEqual(effect.chargesNow, { topUps: count, chargeUsd: 1055 * count, creditUsd: 1000 * count });
      assert.equal(effect.message, spent
        ? "When the top-up already in progress lands, your credit will be $-995.00, under $100.00, so this then charges $2,110.00 to your card: 2 top-ups of $1,055.00, adding $2,000.00 of credit."
        : "When the top-up already in progress lands, your credit will be $5.00, under $100.00, so this then charges $1,055.00 to your card, adding $1,000.00 of credit.");
      assert.equal((await a.get()).autoTopUp.thresholdUsd, 5);
      f.ok(await a.patch({ ...patch, confirm: true }));
      f.ok(await a.patch(patch)); // No additional authority on replay.
      const [sent] = await a.stub.attempts();
      await f.fake("_intent", { intent: sent.payment_intent, status: "succeeded" });
      await a.stub.makeDue();
      await a.stub.tick();
      for (let i = 0; i < count; i++) await a.stub.tick();
      assert.equal((await creates(f, a.id)).length, count + 1);
      assert.equal((await a.get()).balanceUsd, 5 - spent + count * 1000);
    }
  },

  async "An automatic card update from A to B pauses the card Stripe actually declined"(f) {
    for (const evidence of ["method", "charge", "unknown"]) {
      const a = await f.charge(settings);
      const original = (await f.state()).sessions.at(-1);
      // Stripe updates the underlying method before the create. The local attempt still snapshots A.
      await f.fake("_session", { session: original.id, fingerprint: "fp_updated" });
      await f.fake("_outcomes", [{ status: "processing" }]);
      await a.stub.tick();
      const [sent] = await a.stub.attempts();
      const replacement = await a.setup();
      await f.fake("_session", { session: replacement.id, fingerprint: "fp_updated" });
      f.ok(await a.sync(replacement));
      if (evidence !== "method") await f.fake("_chargeSnapshot", { intent: sent.payment_intent, missingFingerprint: evidence === "unknown" });
      await f.fake("_intent", { intent: sent.payment_intent, status: "requires_payment_method", error: { code: "card_declined" } });
      await a.stub.makeDue();
      await a.stub.tick();
      assert.equal((await a.get()).autoTopUp.pausedReason, "card_declined");
      await a.stub.tick();
      assert.equal((await creates(f, a.id)).length, 1);
    }
  },

  async "Retrying a card-saving purchase after flag rollback conflicts before Stripe"(f) {
    const a = await f.account();
    const body = { amountUsd: 10, requestId: crypto.randomUUID(), saveCard: true };
    await faults(f, "/v1/checkout/sessions", { network: true });
    f.error(await a.billing("/checkout", "POST", body), 502, "stripe_unavailable");
    const before = (await f.state()).requests.length;
    await a.stub.gate(false);
    const off = { ...f.env, STRIPE_AUTO_TOP_UP: undefined };
    const result = f.error(await a.billing("/checkout", "POST", body, a.token, off), 409, "checkout_conflict");
    assert.equal(result.error.message, "requestId was already used with different card settings.");
    assert.equal((await f.state()).requests.length, before);
    await a.stub.gate(true);
    f.ok(await a.billing("/checkout", "POST", body));
    assert.equal((await f.state()).sessions.length, 1);
  },

  async "Setup reconciliation saves a completion acknowledged by an old Worker and closes an expired order"(f) {
    const a = await f.account();
    await a.stub.addCredits({ amountUsd: 15, refId: "opening" });
    const session = await a.setup(settings);
    const order = await a.stub.order(session.metadata.order);
    assert.equal(order.session_id, session.id);
    const expiry = Number(order.created_at) + hour;
    assert.equal((await f.calls("/v1/checkout/sessions")).at(-1).params.expires_at, String(Math.floor(expiry / 1000)));
    assert.equal(await a.stub.job(), expiry);
    const rollback = { ...f.env, STRIPE_AUTO_TOP_UP: undefined };
    assert.equal((await f.deliver("checkout.session.completed", session, rollback)).status, 200);
    assert.equal((await a.get()).autoTopUp.card, null);
    await a.stub.atTime(expiry + 1);
    assert.equal(await a.stub.savedCardId(), session.setup_intent.payment_method.id);
    assert.equal((await a.get()).autoTopUp.amountUsd, 10);
    assert.equal((await a.get()).autoTopUp.enabled, true);
    const auditCount = (await a.stub.listOpsAudit()).length;
    await f.post("checkout.session.completed", session);
    assert.equal((await a.stub.listOpsAudit()).length, auditCount);
    const expired = await a.setup({ thresholdUsd: 5, amountUsd: 5 });
    await f.fake("_session", { session: expired.id, status: "expired" });
    await a.stub.atTime(Number((await a.stub.order(expired.metadata.order)).created_at) + hour + 1);
    assert.equal((await a.stub.order(expired.metadata.order)).status, "expired");
    assert.equal((await a.get()).autoTopUp.amountUsd, 10);
    await a.stub.failSessionRecording();
    const failed = f.error(await a.billing("/card", "POST", {}), 503, "stripe_unavailable");
    assert.equal(failed.url, undefined);
  },

  async "Operator dispute backfill resumes across calls including 121-day-old open disputes"(f) {
    const a = await f.charge(settings);
    await a.stub.tick();
    const pi = (await f.state()).intents.at(-1);
    const charge = await f.fake("_chargeSnapshot", { intent: pi.id });
    const day = 86400, now = Math.floor(Date.now() / 1000);
    await f.fake("_newerIntents", { customer: pi.customer, count: 1 });
    const unrelated = (await f.state()).intents.at(-1);
    const dispute = { id: "dp_backfill", created: now - 40 * day, status: "needs_response", charge: charge.id, payment_intent: pi.id };
    const known = { ...dispute, id: "dp_known" };
    await f.post("charge.dispute.created", known);
    f.ok(await a.sync(await a.setup(settings)));
    assert.equal((await a.get()).autoTopUp.enabled, true);
    await f.fake("_disputes", [dispute, known, { ...dispute, id: "dp_won", status: "won" },
      { ...dispute, id: "dp_unrelated", payment_intent: unrelated.id },
      { ...dispute, id: "dp_closed", status: "warning_closed" }, ...Array.from({ length: 18 }, (_, i) => ({ ...dispute, id: "du_pass" + i, status: "won" })), { ...dispute, id: "du_old", created: now - 121 * day }]);
    const path = "ops/auto-top-up/disputes/backfill", body = { reason: "Record disputes before enabling charges" };
    assert.equal((await f.route("admin/" + path, "POST", a.token, body)).status, 401);
    f.error(await f.admin(path, "POST", { ...body, cursor: "pi_unrelated" }), 400, "invalid_request");
    for (const alreadyRecorded of [0, 1]) {
      const totals = { scanned: 0, recorded: 0, alreadyRecorded: 0, skipped: 0 }, cursors = new Set<string>();
      let cursor: string | null = null;
      do {
        const before = (await f.state()).requests.length;
        const page = f.ok(await f.admin(path, "POST", { ...body, ...(cursor && { cursor }) }));
        const reads = (await f.state()).requests.slice(before).filter((r: {path: string}) => r.path.startsWith("/v1/disputes?"));
        assert.ok(reads.length > 0 && reads.length <= 5);
        assert.ok(reads.every((r: {path: string}) => !new URL("https://fixture" + r.path).searchParams.has("created[gte]")));
        for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += page[key];
        cursor = page.nextCursor;
        if (cursor !== null) {
          assert.equal(typeof cursor, "string");
          assert.ok(!cursors.has(cursor));
          cursors.add(cursor);
        }
      } while (cursor);
      assert.ok(cursors.size >= 2);
      assert.deepEqual(totals, { scanned: 24, recorded: 2 - 2 * alreadyRecorded, alreadyRecorded: 1 + 2 * alreadyRecorded, skipped: 21 });
    }
    const audit = (await a.stub.listOpsAudit()).filter(row => row.action === "auto_top_up_dispute_backfill");
    assert.equal(audit.length, 2);
    assert.equal(audit[0].actor, "billing-operator");
    assert.equal(audit[0].reason, body.reason);
    assert.equal((await a.get()).autoTopUp.offReason, "dispute");
    assert.equal(await a.stub.disputeCount(), 3);
    assert.ok((await f.state()).requests.some((r: {path: string}) => r.path.startsWith("/v1/disputes?") && r.path.includes("starting_after=")));
  },

  async "Resuming after manual credit keeps the last decline and its original time"(f) {
    const a = await f.charge(settings);
    await f.fake("_outcomes", [{ code: "card_declined" }]);
    await a.stub.tick();
    const before = (await a.get()).autoTopUp.lastCharge;
    assert.equal(before.status, "failed");
    await a.stub.addCredits({ amountUsd: 20, refId: "manual-credit" });
    f.ok(await a.patch({ autoTopUp: { enabled: true } }));
    assert.deepEqual((await a.get()).autoTopUp.lastCharge, before);
    assert.equal((await a.stub.attempts()).length, 1);
    const [closed] = await a.stub.attempts();
    assert.equal(closed.status, "failed");
    assert.equal(closed.updated_at, before.at);
    assert.ok(Number(closed.closed_at) >= before.at);
  },

  async "A manual refund queues a top-up and a larger PATCH quotes $1,055.00"(f) {
    const a = await f.account();
    f.ok(await a.billing("/checkout", "POST", { amountUsd: 10 }));
    const purchase = (await f.state()).sessions.at(-1);
    await f.post("checkout.session.completed", purchase);
    await a.stub.addCredits({ refId: "opening", amountUsd: 1 });
    f.ok(await a.sync(await a.setup(settings)));
    assert.equal((await a.get()).balanceUsd, 11);
    await f.post("refund.updated", { id: "re_partial", payment_intent: purchase.payment_intent.id,
      status: "succeeded", currency: "usd", amount: 211 });
    assert.equal((await a.get()).balanceUsd, 9);
    const result = f.error(await a.patch({ autoTopUp: { amountUsd: 1000 } }), 409, "confirmation_required");
    assert.deepEqual(result.effect.chargesNow, { topUps: 1, chargeUsd: 1055, creditUsd: 1000 });
    assert.match(result.effect.message, /\$1,055\.00/);
    assert.equal((await a.get()).autoTopUp.charging.amountUsd, 10);
    assert.equal((await creates(f, a.id)).length, 0);

    // Rollback can also leave an eligible balance without an attempt. PATCH still quotes the charge it would queue.
    const rolledBack = await f.account();
    await rolledBack.stub.addCredits({ amountUsd: 11, refId: "opening" });
    f.ok(await rolledBack.sync(await rolledBack.setup(settings)));
    await rolledBack.stub.gate(false);
    await rolledBack.settle(2);
    await rolledBack.stub.gate(true);
    assert.deepEqual(await rolledBack.stub.attempts(), []);
    const preview = f.error(await rolledBack.patch({ autoTopUp: { amountUsd: 1000 } }), 409, "confirmation_required");
    assert.deepEqual(preview.effect.chargesNow, { topUps: 1, chargeUsd: 1055, creditUsd: 1000 });
    assert.deepEqual(await rolledBack.stub.attempts(), []);
  },

  async "An alarm claiming a review during operator lookup prevents a stale cancellation"(f) {
    for (const status of ["requires_action", "requires_payment_method"]) {
      const a = await f.charge();
      await f.fake("_outcomes", [{ status: "processing" }]);
      await a.stub.tick();
      await a.stub.makeDue(23 * hour);
      await a.stub.tick();
      const [attempt] = await a.stub.attempts();
      assert.equal(attempt.status, "needs_review");
      const path = "/v1/payment_intents/" + attempt.payment_intent;
      await f.fake("_intent", { intent: attempt.payment_intent, status, error: { code: "card_declined" } });
      await a.stub.makeDue();
      await faults(f, path, { race: "reviewAlarm" });
      await faults(f, path + "?expand[]=payment_method", { http: 503 });
      const res = f.ok(await f.admin("ops/auto-top-up/resolve", "POST", {
        tenantId: a.id, attemptId: attempt.id, reason: "Check the charge outcome",
      }));
      assert.equal(res.result.status, "needs_review");
      assert.equal((await a.stub.attempts())[0].tries, Number(attempt.tries) + 1);
      assert.equal((await f.calls(path + "/cancel")).length, 0);
      await a.stub.makeDue();
      await a.stub.tick();
      assert.equal((await a.get()).autoTopUp.pausedReason, status === "requires_action" ? "authentication_required" : "card_declined");
      assert.equal((await f.calls(path + "/cancel")).length, 1);
      assert.equal((await creates(f, a.id)).length, 1);
    }
  },

  async "An off-account setup started before a same-card decline cannot enable charging"(f) {
    const a = await f.charge(settings);
    const original = (await f.state()).sessions.at(-1).setup_intent.payment_method;
    await f.fake("_outcomes", [{ status: "processing" }]);
    await a.stub.tick();
    const [attempt] = await a.stub.attempts();
    f.ok(await a.patch({ autoTopUp: { enabled: false } }));
    const pending = await a.setup(settings);
    await f.fake("_session", { session: pending.id, fingerprint: original.card.fingerprint });
    await f.fake("_intent", { intent: attempt.payment_intent, status: "requires_payment_method", error: { code: "card_declined" } });
    await a.stub.makeDue();
    await a.stub.tick();
    f.ok(await a.sync(pending));
    const after = (await a.get()).autoTopUp;
    assert.equal(after.enabled, false);
    assert.equal(after.pausedReason, "card_declined");
    await a.stub.tick();
    assert.equal((await creates(f, a.id)).length, 1);
    f.ok(await a.sync(await a.setup(settings)));
    assert.equal((await a.get()).autoTopUp.charging.amountUsd, 10);
  },

  async "A lost dispute before its receipt stops once across a different-card opt-in"(f) {
    const a = await f.charge(settings);
    await f.fake("_outcomes", [{ network: true }]);
    await a.stub.tick();
    const pi = (await f.state()).intents.at(-1);
    const charge = await f.fake("_chargeSnapshot", { intent: pi.id });
    const lost = { id: "dp_lateReceipt", currency: "usd", status: "lost", amount: 1055, payment_intent: pi.id, charge: charge.id };
    assert.equal((await f.deliver("charge.dispute.closed", lost)).status, 503);
    const stopped = (await a.get()).autoTopUp;
    assert.equal(stopped.enabled, false);
    assert.equal(stopped.offReason, "dispute");
    assert.equal(stopped.card, null);
    const replacement = await a.setup(settings);
    assert.ok((await f.calls("/v1/charges/" + charge.id)).length);
    f.ok(await a.sync(replacement));
    assert.equal((await a.get()).autoTopUp.enabled, true);
    await f.post("payment_intent.succeeded", pi);
    assert.equal((await a.get()).autoTopUp.enabled, true);
    await f.post("charge.dispute.closed", lost);
    await f.post("charge.dispute.closed", lost);
    assert.equal((await a.get()).balanceUsd, 0);
    assert.equal((await a.get()).autoTopUp.enabled, true);
    assert.equal(await a.stub.savedCardId(), replacement.setup_intent.payment_method.id);
    assert.equal(await a.stub.disputeCount(), 1);
  },

  async "A paid Checkout with a detached method releases its hold after the receipt"(f) {
    const a = await f.account();
    const old = await a.setup();
    f.ok(await a.sync(old));
    for (const customer of [null, "cus_different"]) {
      f.ok(await a.billing("/checkout", "POST", { amountUsd: 10, saveCard: true }));
      const session = (await f.state()).sessions.at(-1);
      await f.fake("_session", { session: session.id, methodCustomer: customer });
      f.error(await a.sync(session), 409, "card_not_saveable");
      assert.equal((await a.stub.holds()).length, 1);
      await f.post("checkout.session.completed", session);
      assert.deepEqual(await a.stub.holds(), []);
      assert.equal(await a.stub.savedCardId(), old.setup_intent.payment_method.id);
      assert.equal((await f.calls("/v1/payment_methods/" + session.payment_intent.payment_method.id + "/detach")).length, 0);
    }
    const setup = await a.setup(settings);
    await f.fake("_session", { session: setup.id, methodCustomer: null });
    f.error(await a.sync(setup), 409, "card_not_saveable");
    assert.equal((await a.get()).balanceUsd, 20);
  },

  async "Waking after a rollback settlement queues and arms the missing attempt"(f) {
    const a = await f.account();
    await a.stub.addCredits({ amountUsd: 11, refId: "opening" });
    f.ok(await a.sync(await a.setup(settings)));
    await a.stub.gate(false);
    await a.settle(2);
    await a.stub.clearDeadline();
    assert.deepEqual(await a.stub.attempts(), []);
    await a.stub.gate(true);
    await a.stub.reopenBilling();
    assert.equal((await a.get()).autoTopUp.charging?.amountUsd, 10);
    const [pending] = await a.stub.attempts();
    assert.equal(await a.stub.job(), pending.next_try_at);
    await a.stub.tick();
    assert.equal((await a.get()).balanceUsd, 19);
  },

  async "A billing key may set a positive cap while console resume remains required"(f) {
    for (const enabled of [false, true]) {
      const a = enabled ? await f.charge() : await f.account();
      await a.stub.updateTenantLimits({ monthlyCapUsd: 0 });
      const token = await f.route("tokens", "POST", a.token, { name: "billing", scopes: ["billing:read", "billing:write"] });
      assert.equal(token.status, 201);
      const result = await a.patch({ monthlyCapUsd: 100 }, token.body.token);
      f.ok(result);
      assert.equal((await a.get()).monthlyCapUsd, 100);
      if (enabled) {
        assert.equal((await a.get()).autoTopUp.pausedReason, "no_cap");
      }
    }
  },

  async "A stale card-saving expiry replaces only a Checkout Stripe never executed"(f) {
    for (const executed of [false, true]) {
      const a = await f.account();
      const body = { amountUsd: 10, saveCard: true, requestId: crypto.randomUUID() };
      // 35 minutes elapse between the first request and the retry. Keep both requests byte-identical.
      await a.stub.ageNextCheckout(35 * 60_000);
      await faults(f, "/v1/checkout/sessions", executed ? { network: true, elapsedMs: -35 * 60_000 } : { networkBefore: true });
      f.error(await a.billing("/checkout", "POST", body), 502, "stripe_unavailable");
      const [hold] = await a.stub.holds();
      const first = (await f.calls("/v1/checkout/sessions")).at(-1);
      const retry = f.ok(await a.billing("/checkout", "POST", body));
      const [bound] = await a.stub.holds();
      assert.equal(bound.session_id, retry.url.split("/").at(-1));
      assert.equal(bound.order_id === hold.order_id, executed);
      assert.deepEqual(f.ok(await a.billing("/checkout", "POST", body)), retry);
      const calls = (await f.calls("/v1/checkout/sessions")).filter((r: { params: Record<string, string> }) => r.params.customer === first.params.customer);
      assert.deepEqual(calls[0], calls[1]);
      if (!executed) {
        assert.notEqual(calls[2].key, first.key);
        assert.equal(calls[2].params.client_reference_id, bound.order_id);
        assert.ok(Number(calls[2].params.expires_at) >= Math.floor(Date.now() / 1000) + 3599);
      }
    }
  },

  async "A card-saving payment confirms the projected automatic charge"(f) {
    for (const [opening, count] of [[0, 1], [-1000, 2], [96, 0]] as const) {
      const a = await f.account();
      f.ok(await a.patch({ monthlyCapUsd: count === 2 ? 2000 : 1000, confirm: true }));
      f.ok(await a.sync(await a.setup({ thresholdUsd: 100, amountUsd: 1000 })));
      await f.fake("_outcomes", [{ code: "card_declined" }]);
      await a.stub.tick();
      assert.equal((await a.get()).autoTopUp.pausedReason, "card_declined");
      if (opening) await a.stub.addCredits({ amountUsd: opening, refId: "opening" });
      const body = { amountUsd: 5, requestId: crypto.randomUUID(), saveCard: true };
      if (count) {
        const before = (await f.state()).requests.length;
        const preview = f.error(await a.billing("/checkout", "POST", body), 409, "confirmation_required");
        const message = count === 1
          ? "With this payment's $5.00 of credit, your credit will be $5.00, under $100.00, so auto top-up then charges $1,055.00 to your card, adding $1,000.00 of credit."
          : "With this payment's $5.00 of credit, your credit will be $-995.00, under $100.00, so auto top-up then charges $2,110.00 to your card: 2 top-ups of $1,055.00, adding $2,000.00 of credit.";
        assert.deepEqual(preview.effect.chargesNow, { topUps: count, chargeUsd: count * 1055, creditUsd: count * 1000 });
        assert.equal(preview.effect.chargesNowUsd, count * 1055);
        assert.equal(preview.effect.message, message);
        assert.equal(preview.error.message, message + " Send confirm: true to apply it.");
        assert.equal((await f.state()).requests.length, before);
        // The previous Worker cannot display the quote. Its reservation must also leave no order or hold.
        await assert.rejects(a.stub.reserveStripePaymentCheckout({ requestId: body.requestId, live: false, creditMicros: 5e6,
          billingUrl: "https://billing.test/console/billing" }), { code: "billing_settings_unavailable" });
        assert.deepEqual(await a.stub.holds(), []);
      }
      const order = f.ok(await a.billing("/checkout", "POST", count ? { ...body, confirm: true } : body));
      assert.deepEqual(f.ok(await a.billing("/checkout", "POST", body)), order);
      const purchase = (await f.state()).sessions.at(-1);
      await f.post("checkout.session.completed", purchase);
      assert.equal((await a.get()).autoTopUp.charging?.chargeUsd, count ? 1055 : undefined);
      for (let i = 0; i <= count; i++) await a.stub.tick();
      assert.deepEqual((await creates(f, a.id)).slice(1).map((r: { params: { amount: string } }) => r.params.amount), Array(count).fill("105500"));
      assert.equal((await a.get()).balanceUsd, opening + 5 + 1000 * count);
    }
  },

  async "A sent thousand-dollar attempt goes lookup-only after lowering the amount"(f) {
    const a = await f.account();
    f.ok(await a.patch({ monthlyCapUsd: 1000, confirm: true }));
    f.ok(await a.sync(await a.setup({ thresholdUsd: 5, amountUsd: 1000 })));
    await f.fake("_outcomes", [{ code: "processing_error" }]);
    await a.stub.tick();
    const [sent] = await a.stub.attempts();
    f.ok(await a.patch({ autoTopUp: { amountUsd: 5 } }));
    await a.stub.makeDue();
    await a.stub.tick();
    assert.equal((await f.calls(`/v1/payment_intents/${sent.payment_intent}/confirm`)).length, 0);
    assert.equal((await a.get()).balanceUsd, 0);
    await f.fake("_intent", { intent: sent.payment_intent, status: "succeeded" });
    await a.stub.makeDue();
    await a.stub.tick();
    assert.equal((await a.get()).balanceUsd, 1000);
    assert.deepEqual((await a.stub.attempts()).map(row => row.status), ["succeeded"]);
    assert.equal((await creates(f, a.id)).length, 1);
  },

  async "A late decline pauses the same physical card saved under a new ID"(f) {
    for (const code of ["card_declined", "authentication_required"]) {
      const a = await f.charge(settings);
      const pm = (await f.state()).sessions.at(-1).setup_intent.payment_method;
      await f.fake("_outcomes", [{ status: "processing" }]);
      await a.stub.tick();
      const [sent] = await a.stub.attempts();
      const replacement = await a.setup();
      assert.notEqual(replacement.setup_intent.payment_method.id, pm.id);
      await f.fake("_session", { session: replacement.id, fingerprint: pm.card.fingerprint });
      f.ok(await a.sync(replacement));
      await f.fake("_intent", { intent: sent.payment_intent, status: "requires_payment_method", error: { code } });
      await a.stub.makeDue();
      await a.stub.tick();
      assert.equal((await a.get()).autoTopUp.pausedReason, code);
      await a.stub.tick();
      assert.equal((await creates(f, a.id)).length, 1);
      if (code === "authentication_required") {
        f.ok(await a.patch({ autoTopUp: { enabled: false } }));
        f.error(await a.patch({ autoTopUp: { enabled: true }, confirm: true }), 409, "card_action_required");
      }
    }
  },

  async "A paid card without a fingerprint releases its hold and keeps the pause"(f) {
    for (const order of ["webhook first", "sync first", "alarm first"]) {
      const a = await f.charge(settings);
      await f.fake("_outcomes", [{ code: "card_declined" }]);
      await a.stub.tick();
      const original = await a.stub.savedCardId();
      f.ok(await a.billing("/checkout", "POST", { amountUsd: 5, saveCard: true, confirm: true }));
      const purchase = (await f.state()).sessions.at(-1);
      await f.fake("_session", { session: purchase.id, fingerprint: null });
      const sync = async () => assert.equal(f.error(await a.sync(purchase), 409, "card_not_saveable").error.message,
        "Stripe couldn't identify this card, so auto top-up can't use it. Save a different card.");
      if (order === "sync first") {
        await sync();
        assert.equal((await a.stub.holds()).length, 1);
      }
      if (order === "alarm first") {
        await f.post("payment_intent.succeeded", (await f.state()).intents.at(-1));
        await a.stub.expirePurchases();
        await a.stub.tick();
        assert.deepEqual(await a.stub.holds(), []);
      }
      await f.post("checkout.session.completed", purchase);
      await sync();
      await f.post("checkout.session.completed", purchase);
      assert.equal(await a.stub.savedCardId(), original);
      assert.deepEqual(await a.stub.holds(), []);
      assert.equal((await a.get()).balanceUsd, 5);
      assert.equal((await a.get()).autoTopUp.pausedReason, "card_declined");
      await a.stub.tick();
      assert.equal((await creates(f, a.id)).length, 1);
    }
  },

  async "A dispute identifies only the charged card and a missing charge fingerprint blocks card orders"(f) {
    for (const missingFingerprint of [false, true]) {
      const a = await f.charge();
      await a.stub.tick();
      const pi = (await f.state()).intents.at(-1);
      const original = pi.payment_method.card.fingerprint;
      const replacement = "fp_replacement";
      const charge = await f.fake("_chargeSnapshot", { intent: pi.id, replacementFingerprint: replacement, missingFingerprint });
      const dispute = { id: "dp_purchase", payment_intent: pi.id, charge: charge.id };
      if (missingFingerprint) {
        await f.post("charge.dispute.created", dispute);
        for (const path of ["/card", "/checkout"]) {
          const failure = f.error(await a.billing(path, "POST", path === "/card" ? {} : { amountUsd: 10, saveCard: true }), 409, "dispute_unresolved");
          assert.equal(failure.error.message, "A payment dispute on this account needs camelRun support before a card can be saved: email support@camelai.com.");
        }
        assert.equal((await a.stub.unresolvedStripeDisputes(false)).length, 1);
        assert.equal((await f.calls("/v1/payment_intents/" + pi.id + "?expand[]=payment_method")).length, 0);
        continue;
      }
      await f.post("charge.dispute.created", dispute);
      const blocked = await a.setup();
      await f.fake("_session", { session: blocked.id, fingerprint: original });
      f.error(await a.sync(blocked), 409, "card_disputed");
      const allowed = await a.setup();
      await f.fake("_session", { session: allowed.id, fingerprint: replacement });
      f.ok(await a.sync(allowed));
      assert.equal(await a.stub.savedCardId(), allowed.setup_intent.payment_method.id);
    }
  },

  async "Stripe create permission errors retry the same key after write access is granted"(f) {
    const a = await f.charge();
    await faults(f, "/v1/payment_intents", { http: 403 }, { http: 403 });
    for (let i = 0; i < 2; i++) {
      await a.stub.tick();
      assert.equal((await f.state()).intents.length, 0);
      const [pending] = await a.stub.attempts();
      assert.equal(pending.status, "pending");
      assert.equal(pending.failure_code, null);
      assert.equal((await a.get()).autoTopUp.pausedReason, undefined);
      await a.stub.makeDue();
    }
    await a.stub.tick();
    const calls = await creates(f, a.id);
    assert.equal(calls.length, 3);
    assert.ok(calls[0].key);
    assert.equal(new Set(calls.map((r: { key: string }) => r.key)).size, 1);
    assert.deepEqual((await a.stub.attempts()).map(row => row.status), ["succeeded"]);
    assert.equal((await a.get()).balanceUsd, 10);
  },

  async "A billing GET returns one cap snapshot across a concurrent PATCH"(f) {
    const a = await f.account();
    await a.stub.addCredits({ amountUsd: 10, refId: "opening" });
    f.ok(await a.patch({ monthlyCapUsd: 100, confirm: true }));
    f.ok(await a.sync(await a.setup(settings)));
    await a.stub.changeCapDuringNextBillingGet(30);
    const page = await a.get();
    assert.equal(page.autoTopUp.remainingThisMonth.topUps, (page.monthlyCapUsd - 10) / 10);
    assert.equal((await a.get()).monthlyCapUsd, 30);
  },

  async "Paid purchase waits for its card outcome after the PI receipt"(f) {
    for (const via of ["webhook", "sync", "reconcile"]) {
      const a = await f.charge({ thresholdUsd: 10, amountUsd: 50 });
      f.ok(await a.billing("/checkout", "POST", { saveCard: true, amountUsd: 5, confirm: true }));
      const state = await f.state(), purchase = state.sessions.at(-1);
      if (via === "reconcile") {
        const oldWorker = { ...f.env, STRIPE_AUTO_TOP_UP: undefined };
        assert.equal((await f.deliver("checkout.session.completed", purchase, oldWorker)).status, 200);
      } else {
        await f.post("payment_intent.succeeded", state.intents.at(-1));
      }
      await a.stub.tick();
      assert.equal((await creates(f, a.id)).length, 0);
      assert.equal((await a.stub.holds()).length, 1);
      if (via === "sync") f.ok(await a.sync(purchase));
      if (via === "reconcile") {
        // The rolled-back Worker acknowledged Checkout completion without saving the card.
        await a.stub.reopenBilling();
        await a.stub.expirePurchases();
        await a.stub.tick();
      }
      if (via === "webhook") await f.post("checkout.session.completed", purchase);
      assert.equal((await a.stub.holds()).length, 0);
      await a.stub.tick();
      await a.stub.tick();
      assert.deepEqual((await creates(f, a.id)).map((r: { params: Record<string,string> }) => r.params.payment_method),
        [purchase.payment_intent.payment_method.id]);
      assert.equal((await a.get()).balanceUsd, 55);
    }
  },

  async "A whitespace-separated reserve tenant cannot change billing"(f) {
    const a = await f.account("second");
    await a.stub.updateTenantLimits({ billingMode: "prepaid" });
    await a.stub.reserveTenants("first, second");
    f.error(await a.patch({ monthlyCapUsd: 1000, confirm: true }), 409, "cap_managed_by_camelrun");
    f.error(await a.patch({ autoTopUp: { enabled: true, ...settings }, confirm: true }), 409, "auto_top_up_unavailable");
  },

  async "Replacing an unsent ten-dollar attempt previews the new charge"(f) {
    const a = await f.account();
    f.ok(await a.patch({ monthlyCapUsd: 1000, confirm: true }));
    f.ok(await a.sync(await a.setup(settings)));
    const [old] = await a.stub.attempts();
    const patch = { autoTopUp: { amountUsd: 1000 } };
    const { effect } = f.error(await a.patch(patch), 409, "confirmation_required");
    assert.deepEqual(effect.chargesNow, { topUps: 1, chargeUsd: 1055, creditUsd: 1000 });
    assert.match(effect.message, /\$1,055\.00/);
    assert.equal((await a.stub.attempts())[0].status, "pending");
    f.ok(await a.patch({ ...patch, confirm: true }));
    const [cancelled, replacement] = await a.stub.attempts();
    assert.equal(cancelled.id, old.id);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.tries, 0);
    await a.stub.tick();
    const calls = await creates(f, a.id);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].params["metadata[order]"], replacement.id);
    assert.equal(calls[0].params.amount, "105500");

    const sent = await f.charge(settings);
    await f.fake("_outcomes", [{ status: "processing" }]);
    await sent.stub.tick();
    f.ok(await sent.patch({ autoTopUp: { amountUsd: 50 } }));
    const [attempt] = await sent.stub.attempts();
    await f.fake("_intent", { intent: attempt.payment_intent, status: "succeeded" });
    await sent.stub.makeDue();
    await sent.stub.tick();
    assert.equal((await sent.get()).balanceUsd, 10);
    await sent.settle(1);
    await sent.stub.tick();
    assert.equal((await sent.get()).balanceUsd, 59);
  },

  async "A same-key create retry checks the current threshold and keeps its original amount"(f) {
    for (const thresholdUsd of [5, 7]) {
      const a = await f.account();
      await a.stub.addCredits({ amountUsd: 6, refId: "opening", kind: "grant" });
      f.ok(await a.sync(await a.setup(settings)));
      await f.fake("_outcomes", [{ networkBefore: true }]);
      await a.stub.tick();
      f.ok(await a.patch({ autoTopUp: { thresholdUsd, amountUsd: 25 } }));
      await a.stub.makeDue(120_000);
      await a.stub.tick();
      const calls = await creates(f, a.id);
      if (thresholdUsd === 5) {
        assert.equal(calls.length, 1);
        assert.equal((await a.get()).balanceUsd, 6);
        assert.equal((await a.stub.attempts())[0].lookup_only, 1);
      } else {
        assert.equal(calls.length, 2);
        assert.equal(calls[0].key, calls[1].key);
        assert.equal(calls[1].params.amount, "1055");
        assert.equal((await a.get()).balanceUsd, 16);
      }
      assert.equal((await a.stub.attempts()).length, 1);
    }
  },

  async "Credit crossing the threshold during card setup charges once"(f) {
    const a = await f.account();
    await a.stub.addCredits({ amountUsd: 11, refId: "opening", kind: "grant" });
    f.ok(await f.route("billing/card", "POST", a.token, { autoTopUp: { thresholdUsd: 10, amountUsd: 50 } }));
    await a.settle(2);
    assert.equal((await a.get()).balanceUsd, 9);
    assert.equal((await a.stub.attempts()).length, 0);
    const session = (await f.state()).sessions.at(-1);
    await f.fake("_session", { session: session.id, status: "complete" });
    await f.post("checkout.session.completed", (await f.state()).sessions.at(-1));
    await a.stub.tick();
    await a.stub.tick();
    assert.equal((await creates(f, a.id)).length, 1);
    assert.equal((await a.get()).balanceUsd, 59);
  },

  async "An older same-card setup cannot clear a later decline"(f) {
    const a = await f.charge(settings);
    const fingerprint = (await f.state()).sessions.at(-1).setup_intent.payment_method.card.fingerprint;
    const pending = await a.setup();
    await f.fake("_session", { session: pending.id, fingerprint });
    await f.fake("_outcomes", [{ code: "card_declined" }]);
    await a.stub.tick();
    const pause = (await a.get()).autoTopUp;
    await f.post("checkout.session.completed", pending);
    assert.equal(await a.stub.savedCardId(), pending.setup_intent.payment_method.id);
    const after = (await a.get()).autoTopUp;
    assert.equal(after.pausedReason, "card_declined");
    assert.equal(after.pausedAt, pause.pausedAt);
    await a.stub.tick();
    assert.equal((await creates(f, a.id)).length, 1);
  },

  async "A late failure from the old card leaves the replacement eligible"(f) {
    for (const code of ["card_declined", "expired_card", "authentication_required"]) {
      const a = await f.charge(settings);
      await f.fake("_outcomes", [{ status: "processing" }]);
      await a.stub.tick();
      const [old] = await a.stub.attempts();
      const replacement = await a.setup();
      f.ok(await a.sync(replacement));
      await f.fake("_intent", { intent: old.payment_intent,
        status: code === "authentication_required" ? "requires_action" : "requires_payment_method", error: { code } });
      await a.stub.makeDue();
      await a.stub.tick();
      assert.equal((await a.stub.attempts())[0].status, "failed");
      assert.equal((await a.get()).autoTopUp.pausedReason, undefined);
      await a.stub.tick();
      assert.equal((await creates(f, a.id)).at(-1).params.payment_method, replacement.setup_intent.payment_method.id);
      assert.equal((await a.get()).balanceUsd, 10);
    }
  },

  async "A renewed card expiring in 2032 clears its expiry pause"(f) {
    const a = await f.account();
    const first = await a.setup(settings);
    await f.fake("_session", { session: first.id, expYear: 2025 });
    f.ok(await a.sync(first));
    await f.fake("_outcomes", [{ code: "expired_card" }]);
    await a.stub.tick();
    assert.equal((await a.get()).autoTopUp.pausedReason, "card_expired");
    const renewed = await a.setup();
    await f.fake("_session", { session: renewed.id, expYear: 2032, fingerprint: first.setup_intent.payment_method.card.fingerprint });
    const saved = f.ok(await a.sync(renewed)).autoTopUp;
    assert.equal(saved.card.expYear, 2032);
    assert.equal(saved.pausedReason, undefined);
    await a.stub.tick();
    assert.equal((await a.get()).balanceUsd, 10);
  },

  async "Processing then a second processing error executes confirmation two"(f) {
    for (const lowerCap of [false, true]) {
      const a = await f.charge();
      await f.fake("_outcomes", [{ code: "processing_error" }, { status: "processing" }]);
      await a.stub.tick();
      await a.stub.makeDue();
      await a.stub.tick();
      const [attempt] = await a.stub.attempts();
      await f.fake("_intent", { intent: attempt.payment_intent, status: "requires_payment_method", error: { code: "processing_error" } });
      if (lowerCap) f.ok(await a.patch({ monthlyCapUsd: 5, confirm: true }));
      await a.stub.makeDue();
      await a.stub.tick();
      await a.stub.reopenBilling();
      if (lowerCap) f.ok(await a.patch({ monthlyCapUsd: 100, confirm: true }));
      await a.stub.makeDue();
      await a.stub.tick();
      const confirms = await f.calls(`/v1/payment_intents/${attempt.payment_intent}/confirm`);
      assert.deepEqual(confirms.map((r: { key: string }) => r.key),
        [1, 2].map(n => `camelrun:auto-top-up:${attempt.id}:confirm:${n}`));
      assert.equal((await a.get()).balanceUsd, 10);
      assert.equal((await a.stub.attempts())[0].status, "succeeded");
    }
  },

  async "Wake stops charging once for a rollback refund on the earlier purchase"(f) {
    const a = await f.charge(settings);
    await a.stub.tick();
    await a.settle(1);
    await a.stub.tick();
    const attempts = await a.stub.attempts();
    assert.deepEqual(attempts.map(r => r.status), ["succeeded", "succeeded"]);
    await a.stub.gate(false);
    const refund = { id: "re_earlier", currency: "usd", status: "succeeded", amount: 1055, payment_intent: attempts[0].payment_intent };
    assert.equal((await f.deliver("refund.updated", refund, { ...f.env, STRIPE_AUTO_TOP_UP: undefined })).status, 200);
    await a.stub.gate(true);
    await a.stub.reopenBilling();
    const after = (await a.get()).autoTopUp;
    assert.equal(after.enabled, false);
    assert.equal(after.offReason, "refund");
    await a.stub.tick();
    assert.equal((await creates(f, a.id)).length, 2);
    f.ok(await a.patch({ autoTopUp: { enabled: true }, confirm: true }));
    await a.stub.reopenBilling();
    assert.equal((await a.get()).autoTopUp.enabled, true);
  },

  async "Worker flag masks availability on both GET and cap PATCH"(f) {
    const a = await f.account();
    const off = { ...f.env, STRIPE_AUTO_TOP_UP: undefined };
    assert.equal((await a.stub.getBillingControls()).autoTopUp.available, true);
    assert.equal(f.ok(await f.route("billing", "GET", a.token, undefined, off)).autoTopUp.available, false);
    assert.equal(f.ok(await f.route("billing", "PATCH", a.token, { monthlyCapUsd: 20, confirm: true }, off)).autoTopUp.available, false);
  },

  async "Card replacement and removal audit only the last four digits"(f) {
    const a = await f.account();
    f.ok(await a.sync(await a.setup()));
    const replacement = await a.setup();
    await f.fake("_session", { session: replacement.id, last4: "8888" });
    f.ok(await a.sync(replacement));
    f.ok(await a.sync(replacement));
    f.ok(await a.billing("/card", "DELETE"));
    const rows = (await a.stub.listOpsAudit()).filter(r => r.field === "card_last4").reverse();
    assert.deepEqual(rows.map(r => [r.action, r.actor, r.oldValue, r.newValue]), [
      ["self_serve", "console", null, "4242"], ["self_serve", "console", "4242", "8888"], ["self_serve", "console", "8888", null],
    ]);
    assert.doesNotMatch(JSON.stringify(rows), /pm_|@/);

    const disputed = await f.charge();
    await disputed.stub.tick();
    const pi = (await f.state()).intents.at(-1);
    await f.post("charge.dispute.created", { id: "dp_audit", payment_intent: pi.id });
    const removed = (await disputed.stub.listOpsAudit()).filter(r => r.field === "card_last4" && r.newValue === null);
    assert.deepEqual(removed.map(r => [r.actor, r.oldValue]), [["stripe", "4242"]]);
  },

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
    assert.equal(effect.message, "A $52.75 charge to add $50.00 is already under way and can't be stopped.");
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

  async "Every create and reconfirm retry fits the current cap"(f) {
    for (const outcome of [{ networkBefore: true }, { http: 429 }, { code: "processing_error" }]) {
      const a = await f.charge({ amountUsd: 50, thresholdUsd: 10 });
      await f.fake("_outcomes", [outcome]);
      await a.stub.tick();
      const [original] = await a.stub.attempts();
      const confirmPath = `/v1/payment_intents/${original.payment_intent}/confirm`;
      if (original.payment_intent) {
        await f.fake("_outcomes", [{ networkBefore: true }]);
        await a.stub.makeDue();
        await a.stub.tick();
      }
      f.ok(await a.patch({ monthlyCapUsd: 5, confirm: true }));
      const before = (await f.state()).requests.length;
      await a.stub.makeDue(120_000);
      await a.stub.tick();
      const reads = (await f.state()).requests.slice(before);
      assert.equal(reads.length, 1);
      assert.equal(reads[0].method, "GET");
      assert.equal((await a.get()).balanceUsd, 0);
      assert.equal((await a.stub.attempts())[0].status, "pending");
      f.ok(await a.patch({ monthlyCapUsd: 100, confirm: true }));
      await a.stub.makeDue();
      await a.stub.tick();
      assert.equal((await a.get()).balanceUsd, 50);
      const retries = original.payment_intent ? await f.calls(confirmPath) : await creates(f, a.id);
      assert.equal(retries.length, 2);
      assert.equal(retries[0].key, retries[1].key);
      assert.equal((await a.stub.attempts()).length, 1);
    }
  },

  async "An unknown reconfirm observes both the cap and the 22-hour retry window"(f) {
    const a = await f.charge();
    await f.fake("_outcomes", [{ code: "processing_error" }, { http: 500, requestId: "req_confirm" }]);
    await a.stub.tick();
    await a.stub.makeDue();
    await a.stub.tick();
    const [attempt] = await a.stub.attempts();
    const path = `/v1/payment_intents/${attempt.payment_intent}/confirm`;
    assert.equal(attempt.stripe_request_id, "req_confirm");
    f.ok(await a.patch({ monthlyCapUsd: 5, confirm: true }));
    await a.stub.makeDue();
    await a.stub.tick();
    assert.equal((await f.calls(path)).length, 1);
    f.ok(await a.patch({ monthlyCapUsd: 100, confirm: true }));
    await a.stub.makeDue();
    await a.stub.tick();
    const confirms = await f.calls(path);
    assert.equal(confirms.length, 2);
    assert.equal(confirms[0].key, confirms[1].key);
    await a.stub.makeDue(22 * hour);
    await a.stub.tick();
    assert.equal((await a.stub.attempts())[0].status, "pending");
    await a.stub.makeDue(hour);
    await a.stub.tick();
    assert.equal((await a.get()).autoTopUp.pausedReason, "needs_review");
    assert.equal((await f.calls(path)).length, 2);
    await f.fake("_intent", { intent: attempt.payment_intent, status: "succeeded" });
    await a.stub.makeDue();
    await a.stub.tick();
    assert.equal((await a.get()).balanceUsd, 10);
    assert.equal((await a.stub.attempts()).length, 1);
  },

  async "Cached Stripe 500 stays in review until late settlement"(f) {
    for (const via of ["lookup", "webhook", "operator"]) {
      const a = await f.charge();
      const [attempt] = await a.stub.attempts();
      const requestId = "req_fixture_" + via;
      await f.fake("_outcomes", [{ late: true, requestId }]);
      for (const age of [0, 60_000, 22 * hour, hour, hour]) {
        await a.stub.makeDue(age);
        await a.stub.tick();
      }
      const review = await a.stub.attempts();
      assert.equal(review.length, 1);
      assert.equal(review[0].stripe_request_id, requestId);
      assert.equal(review[0].status, "needs_review");
      assert.equal(review[0].poll_review, 1);
      const page = await a.get();
      assert.equal(page.autoTopUp.pausedReason, "needs_review");
      assert.ok(!JSON.stringify(page).includes(requestId));
      const alerts = (await f.state()).events.filter((e: { payload: { tenantId: string } }) => e.payload.tenantId === a.id);
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0].payload.stripeRequestId, requestId);
      const body = { tenantId: a.id, attemptId: attempt.id, reason: "Stripe incident follow-up" };
      const empty = f.ok(await f.admin("ops/auto-top-up/resolve", "POST", body));
      assert.equal(empty.result.status, "needs_review");
      assert.equal((await a.stub.listOpsAudit()).filter(r => r.action === "auto_top_up_resolve").length, 0);
      const pi = await f.fake("_lateIntent", { order: attempt.id });
      if (via === "lookup") { await a.stub.makeDue(); await a.stub.tick(); }
      if (via === "webhook") await f.post("payment_intent.succeeded", pi);
      if (via === "operator") {
        const found = f.ok(await f.admin("ops/auto-top-up/resolve", "POST", { ...body, outcome: "not_created" }));
        assert.equal(found.result.status, "succeeded");
      }
      await f.post("payment_intent.succeeded", pi);
      assert.equal((await a.get()).balanceUsd, 10);
      assert.equal((await a.get()).autoTopUp.pausedReason, undefined);
      assert.deepEqual((await a.stub.attempts()).map(row => row.status), ["succeeded"]);
      const sent = await creates(f, a.id);
      assert.equal(sent.length, 2);
      assert.equal(sent[0].key, sent[1].key);
      assert.equal((await f.state()).intents.filter((p: {metadata: {tenant: string}}) => p.metadata.tenant === a.id).length, 1);
    }
  },

  async "Operator resolution re-arms an eligible zero-balance account"(f) {
    for (const found of [false, true]) {
      const a = await f.charge();
      await f.fake("_outcomes", [found ? { status: "processing" } : { notCreated: true }]);
      await a.stub.tick();
      await a.stub.makeDue(23 * hour);
      await a.stub.tick();
      const [attempt] = await a.stub.attempts();
      if (found) await f.fake("_intent", { intent: attempt.payment_intent, status: "canceled" });
      const body = { tenantId: a.id, attemptId: attempt.id, reason: "Stripe confirmed the outcome", outcome: "not_created" };
      f.error(await f.admin("ops/auto-top-up/resolve", "POST", { ...body, outcome: "unknown" }), 400, "invalid_request");
      const result = f.ok(await f.admin("ops/auto-top-up/resolve", "POST", body));
      assert.equal(result.result.status, found ? "failed" : "cancelled");
      const [resolved, next] = await a.stub.attempts();
      if (!found) assert.equal(resolved.failure_code, "not_created");
      assert.equal(next.status, "pending");
      assert.ok(Number(await a.stub.job()) <= Date.now());
      assert.equal((await a.get()).balanceUsd, 0);
      assert.deepEqual((await a.stub.listOpsAudit()).filter(r => r.action === "auto_top_up_resolve").map(r => r.reason), [body.reason]);
      await a.stub.tick();
      assert.equal((await a.get()).balanceUsd, 10);
    }
  },

  async "Automatic refund needs a refund-aware TenantDO"(f) {
    const a = await f.charge();
    await a.stub.tick();
    const pi = (await f.state()).intents.at(-1);
    const refund = { id: "re_legacy", currency: "usd", status: "succeeded", amount: 1055, payment_intent: pi.id };
    const old = { ...f.env, TENANT_DO: f.env.LEGACY } as unknown as Env;
    assert.equal((await f.deliver("refund.updated", refund, old)).status, 503);
    assert.equal((await f.deliver("refund.updated", refund, { ...old, STRIPE_AUTO_TOP_UP: undefined })).status, 200);
    const legacy = f.env.LEGACY.getByName(a.id) as unknown as { lastReversal(): Promise<unknown> };
    assert.deepEqual(await legacy.lastReversal(), { paymentIntent: pi.id, refId: "stripe:refund:re_legacy", creditMicros: 10e6, totalCents: 1055, amountCents: 1055 });
    await f.post("refund.updated", refund);
    await f.post("refund.updated", refund);
    assert.equal((await a.get()).balanceUsd, 0);
    assert.equal((await a.get()).autoTopUp.offReason, "refund");
  },

  async "A pre-upgrade lost dispute blocks saving its card"(f) {
    const a = await f.account();
    f.ok(await a.billing("/checkout", "POST", { amountUsd: 10 }));
    const session = (await f.state()).sessions.at(-1);
    await f.post("checkout.session.completed", session);
    const pi = session.payment_intent.id;
    const snapshot = await f.fake("_chargeSnapshot", { intent: pi });
    await a.stub.gate(false);
    await a.stub.reverseStripeCredit({ paymentIntent: pi, refId: "stripe:dispute:dp_preupgrade",
      creditMicros: 10e6, totalCents: 1055, amountCents: 1055 });
    await a.stub.gate(true);
    await assert.rejects(a.stub.reserveStripePaymentCheckout({ requestId: crypto.randomUUID(), creditMicros: 10e6, live: false, billingUrl: "https://billing.test/" }));
    await faults(f, "/v1/charges/" + snapshot.id, { http: 403 });
    f.error(await a.billing("/card", "POST", {}), 503, "stripe_unavailable");
    assert.equal((await f.state()).sessions.length, 1);
    const setup = await a.setup(settings);
    await f.fake("_session", { session: setup.id, fingerprint: snapshot.payment_method_details.card.fingerprint });
    f.error(await a.sync(setup), 409, "card_disputed");
    assert.equal((await a.get()).autoTopUp.card, null);
    assert.equal((await a.stub.attempts()).length, 0);
  },

  async "Cardholder action survives PATCH off and on until a qualifying setup"(f) {
    for (const code of ["authentication_required", "expired_card", "resource_missing"]) {
      const a = await f.charge();
      const original = (await f.state()).sessions.at(-1).setup_intent.payment_method.card.fingerprint;
      await f.fake("_outcomes", [{ code }]);
      await a.stub.tick();
      const enable = () => a.patch({ autoTopUp: { enabled: true }, confirm: true });
      assert.equal(f.error(await enable(), 409, "card_action_required").error.message,
        "Confirm this card or save a new one before turning auto top-up back on (Settings › Billing in the console).");
      f.ok(await a.patch({ autoTopUp: { enabled: false } }));
      f.error(await enable(), 409, "card_action_required");
      const same = await a.setup(settings);
      await f.fake("_session", { session: same.id, fingerprint: original });
      f.ok(await a.sync(same));
      if (code === "authentication_required") {
        f.error(await enable(), 409, "card_action_required");
        await a.stub.tick();
        assert.equal((await creates(f, a.id)).length, 1);
        f.ok(await a.sync(await a.setup(settings)));
      }
      await a.stub.tick();
      assert.equal((await a.get()).balanceUsd, 10);
    }
  },

  async "An early refund stops the account only once"(f) {
    for (const legacy of [false, true]) {
      const a = await f.charge();
      await f.fake("_outcomes", [{ network: true }]);
      await a.stub.tick();
      const pi = (await f.state()).intents.at(-1);
      const refund = { id: "re_beforecredit", currency: "usd", status: "succeeded", amount: 1055, payment_intent: pi.id };
      assert.equal((await f.deliver("refund.updated", refund)).status, 503);
      assert.equal((await a.get()).autoTopUp.enabled, false);
      if (legacy) await a.stub.legacyPendingRefund(pi.id);
      f.ok(await a.patch({ autoTopUp: { enabled: true }, confirm: true }));
      await f.post("payment_intent.succeeded", pi);
      assert.equal((await a.get()).autoTopUp.enabled, true);
      await f.post("refund.updated", refund);
      await f.post("payment_intent.succeeded", pi);
      assert.equal((await a.get()).autoTopUp.enabled, true);
      assert.equal((await a.get()).balanceUsd, 0);
    }
  },

  async "Lowering the cap reports automatic credit already received"(f) {
    const a = await f.charge();
    await a.stub.tick();
    await a.settle(5);
    const effect = f.error(await a.patch({ monthlyCapUsd: 5 }), 409, "confirmation_required").effect;
    assert.equal(effect.monthCreditUsd, (await a.get()).autoTopUp.monthCreditUsd);
    assert.equal(effect.monthCreditUsd, 10);
    assert.equal(effect.inProgressTopUp, undefined);
    f.ok(await a.patch({ monthlyCapUsd: 5, confirm: true }));
    await a.stub.tick();
    assert.equal((await a.get()).autoTopUp.remainingThisMonth.topUps, 0);
    assert.equal((await creates(f, a.id)).length, 1);
  },

  async "GET and cap previews count outstanding credit once"(f) {
    const a = await f.account();
    await a.stub.addCredits({ refId: "opening", kind: "grant", amountUsd: 81 });
    f.ok(await a.patch({ monthlyCapUsd: 99 }));
    f.ok(await a.sync(await a.setup(settings)));
    await a.settle(80);
    await f.fake("_outcomes", [{ status: "processing" }]);
    await a.stub.tick();
    const raise = f.error(await a.patch({ monthlyCapUsd: 100 }), 409, "confirmation_required").effect;
    assert.deepEqual(raise.autoTopUp, { maxTopUps: 1, maxChargeUsd: 10.55 });
    f.ok(await a.patch({ monthlyCapUsd: 100, confirm: true }));
    const get = await a.get();
    assert.equal(get.balanceUsd, 1);
    assert.equal(get.monthSpendUsd, 80);
    assert.equal(get.autoTopUp.monthCreditUsd, 10);
    assert.deepEqual(get.autoTopUp.remainingThisMonth, { topUps: 1, chargeUsd: 10.55 });
  },

  async "The SDK exposes the billing confirmation effect"(f) {
    const a = await f.charge();
    await f.fake("_outcomes", [{ status: "processing" }]);
    await a.stub.tick();
    const sdk = new CamelRun({ apiKey: a.token, baseUrl: "https://billing.test", fetch: async (_url, init) => {
      const r = await a.patch(JSON.parse(String(init?.body)));
      return Response.json(r.body, { status: r.status });
    } });
    await assert.rejects(sdk.billing.update({ monthlyCapUsd: 5 }), (err: unknown) => {
      assert.ok(err instanceof CamelRunError);
      assert.equal(err.code, "confirmation_required");
      assert.deepEqual(err.effect?.inProgressTopUp, { amountUsd: 10, chargeUsd: 10.55 });
      assert.equal(err.effect?.monthCreditUsd, 10);
      return true;
    });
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
        await faults(f, `/v1/checkout/sessions/${hold.session_id}?expand%5B%5D=payment_intent.payment_method`, { http: 503 });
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
    const fingerprint = (await f.state()).sessions.at(-1).setup_intent.payment_method.card.fingerprint;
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
    await f.fake("_session", { session: confirmation.id, fingerprint });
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
