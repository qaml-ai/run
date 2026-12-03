import assert from "node:assert/strict";
import { test } from "node:test";
import { start } from "./fixtures/auto-top-up-harness.ts";
import { outcomes } from "./fixtures/stripe-fake.ts";

const base = "/v2/billing/auto-top-up";
const routes = [["GET", ""], ["PATCH", ""], ["POST", "/card"], ["DELETE", "/card"], ["POST", "/card/complete"]];
const workerOff = { "x-worker-flag": "off" };
const unlockRoute = "/v2/admin/ops/account/auto-top-up/unlock";

test("a flag-off Worker returns main's 404s on an account without the table", async t => {
  const h = await start(t, false), a = await h.account();
  for (const [headers, expectedChecks] of [[{}, 0], [{ Authorization: "Bearer invalid" }, 0], [a.headers(), 2]] as const) {
    const checks = (await a.snapshot()).authChecks;
    for (const [method, path, body] of [
      ["GET", base], ["PATCH", base, '{"enabled":false}'], ["PATCH", base, '{"enabled":true}'],
      ["PATCH", base, '{"enabled":false,"amountUsd":5}'], ["PATCH", base, "{"], ["HEAD", base],
      ["POST", base + "/card"], ["DELETE", base + "/card"], ["POST", base + "/card/complete"], ["POST", unlockRoute],
    ]) {
      const response = await fetch(new URL(path, h.local), { method, headers, body });
      assert.equal(response.status, 404);
      const miss = await fetch(new URL("/fixture-missing", h.local), { method });
      assert.equal(await response.text(), (await miss.text()).replace("/fixture-missing", path));
    }
    assert.equal((await a.snapshot()).authChecks - checks, expectedChecks);
  }
  for (const flag of ["off", "on"]) {
    const headers = { ...a.headers(), "x-worker-flag": flag };
    for (const [method, suffix] of routes) {
      await h.call(base + suffix, method, method === "GET" ? undefined : {}, headers, 404);
    }
    const ops = await a.unlock(undefined, headers, 404);
    assert.equal(ops.error.code, "not_found");
    assert.equal("autoTopUp" in await h.call("/v2/billing", "GET", undefined, headers), false);
    assert.deepEqual(await h.webhook("charge.dispute.created", { payment_intent: null }, headers), { received: true });
  }
  await a.hook("forbid-check");
  await a.hook("settle", { cost: 1 });
  await a.hook("settle", { cost: 0, skipLedger: true });
  await a.hook("credit", { amount: 2 });
  await a.hook("cap", { cap: 0 });
  assert.equal((await a.snapshot()).row, null);
  assert.equal((await a.snapshot()).due, null);
  const dispute = { payment_intent: h.manual(a.id).id };
  assert.deepEqual(await h.webhook("charge.dispute.created", dispute), { received: true });
  // A flag-on Worker reaching a flag-off DO (propagation) has the dispute recorded too, with nothing visible yet.
  assert.deepEqual(await h.webhook("charge.dispute.created", dispute, { "x-worker-flag": "on" }), { received: true });
  assert.equal((await a.snapshot()).hasTable, false);
  assert.equal("autoTopUp" in await a.billing(), false);
  await a.hook("flag", { on: true });
  const { locked, revision } = (await a.billing()).autoTopUp;
  assert.equal(locked, true);
  const result = await h.call(base, "PATCH", { enabled: true, revision }, { ...a.headers(), "x-worker-flag": "on" }, 409);
  assert.equal(result.error.code, "auto_top_up_locked");
});

test("auto top-up through the Worker, TenantDO alarm and signed webhook", { timeout: 140_000 }, async t => {
  const h = await start(t);
  await t.test("reads and settlement checks use defaults without enrolling the account", async () => {
    const a = await h.account();
    const defaults = { revision: 0, enabled: false, thresholdUsd: 5, amountUsd: 20, card: null,
      offReason: null, locked: false, pending: null, capReached: false };
    assert.deepEqual((await a.billing()).autoTopUp, defaults);
    assert.deepEqual(await a.state(), defaults);
    await a.hook("settle", { cost: 1 });
    await a.hook("cap", { cap: 0 });
    assert.equal((await a.snapshot()).hasTable, false);
    await a.settings({ thresholdUsd: 2 });
    await a.hook("empty-table");
    assert.deepEqual(await a.state(), defaults);
    await a.hook("flag", { on: false });
    await h.webhook("charge.dispute.created", { payment_intent: h.manual(a.id).id }, workerOff);
    assert.equal((await a.snapshot()).row, null);
    assert.equal("autoTopUp" in await a.billing(), false);
  });

  await t.test("a legacy row starts at revision zero and keeps its card and settings on migration", async () => {
    const a = await h.account(50);
    await a.save();
    const prior = await a.settings({ amountUsd: 35 });
    await a.hook("legacy-schema");
    assert.deepEqual(await a.state(), { ...prior, revision: 0 });
    const on = await a.settings({ enabled: true, revision: 0 });
    assert.deepEqual(on, { ...prior, enabled: true, revision: 1 });
  });

  await t.test("the enabling key can change settings and cards", async () => {
    const a = await h.account();
    assert.equal((await a.settings({ enabled: true }, "api", 403)).error.code, "auto_top_up_forbidden");
    assert.equal((await a.turnOn({}, 409)).error.code, "card_required");
    for (const patch of [{ amountUsd: 4.99 }, { amountUsd: 1000.01 }, { thresholdUsd: 0.99 }, { thresholdUsd: 20.01 },
      { amountUsd: 5.001 }, { thresholdUsd: 1.001 }, { enabled: 1 }, {}, { foo: true }]) {
      assert.equal((await a.settings(patch, "enabling", 400)).error.code, "invalid_request");
    }
  });

  await t.test("the production rule refuses every key, including the console key, while each can read and turn off", async () => {
    const forbidden = { code: "auto_top_up_forbidden",
      message: "This sign-in can't turn on auto top-up, change it or add a card. Any API key can read it or turn it off." };
    for (const key of ["api", "console", "enabling", "reader", "runner"]) {
      const a = await h.account(50);
      await a.save();
      await a.turnOn();
      const session = (await a.card("POST")).url.split("/").at(-1);
      const active = await a.state();
      h.fake.complete(session, "9999");
      await a.hook("production-rule");

      const headers = a.headers(key);
      assert.deepEqual(await h.call(base, "GET", undefined, headers), active);
      if (key === "runner") {
        assert.equal((await h.call("/v2/billing", "GET", undefined, headers, 403)).error.code, "forbidden");
      } else {
        assert.deepEqual((await h.call("/v2/billing", "GET", undefined, headers)).autoTopUp, active);
      }
      for (const patch of [{ thresholdUsd: 7 }, { amountUsd: 30 }, { enabled: false, thresholdUsd: 7 }]) {
        assert.deepEqual((await a.settings(patch, key, 403)).error, forbidden);
      }
      assert.deepEqual((await a.card("POST", key, 403)).error, forbidden);
      assert.deepEqual((await a.complete(session, key, 403)).error, forbidden);
      assert.deepEqual((await a.card("DELETE", key, 403)).error, forbidden);
      assert.deepEqual(await h.call(base, "GET", undefined, headers), active);

      const off = await a.settings({ enabled: false }, key);
      assert.deepEqual(off, { ...active, enabled: false, offReason: "turned_off", revision: active.revision + 1 });
      assert.deepEqual((await a.settings({ enabled: true }, key, 403)).error, forbidden);
      assert.deepEqual(await h.call(base, "GET", undefined, headers), off);
    }
  });

  await t.test("setup and replacement accept only the latest completed Checkout page", async () => {
    const a = await h.account(50);
    const first = (await a.card("POST")).url.split("/").at(-1);
    const second = (await a.card("POST")).url.split("/").at(-1);
    const session = h.fake.sessions.get(second)!;
    assert.equal(session.customer, h.fake.sessions.get(first)!.customer);
    assert.equal(session.success, "https://auto-top-up.test/console/billing?card=saved&session_id={CHECKOUT_SESSION_ID}");
    assert.equal(session.cancel, "https://auto-top-up.test/console/billing?card=cancelled");
    h.fake.complete(first);
    assert.equal((await a.complete(first, "enabling", 409)).error.code, "card_setup_mismatch");
    await a.complete(second, "enabling", 502);
    h.fake.complete(second);
    const beforeSave = await a.state();
    assert.deepEqual(await a.complete(second), { revision: beforeSave.revision + 1, enabled: false, thresholdUsd: 5, amountUsd: 20, card: { brand: "visa", last4: "4242" },
      offReason: null, locked: false, pending: null, capReached: false });
    await a.complete(second, "enabling", 409);
    await a.turnOn({ amountUsd: 30 });
    const replaced = await a.save("1111");
    assert.equal(replaced.enabled, true);
    assert.equal(replaced.amountUsd, 30);
    assert.equal(replaced.card.last4, "1111");
    const third = (await a.card("POST")).url.split("/").at(-1);
    const removed = await a.card("DELETE");
    assert.deepEqual([removed.enabled, removed.card, removed.offReason], [false, null, "card_removed"]);
    await a.complete(third, "enabling", 409);
    assert.equal((await a.snapshot()).row.customer_id, session.customer);
    assert.equal((await a.save()).offReason, null);
  });

  for (const [outcome, reason] of [["decline","declined"], ["authentication","authentication_required"], ["expired","expired_card"]] as const) {
    await t.test(`${outcome} cancels the intent and turns off with ${reason}`, async () => {
      const a = await h.account();
      await a.save();
      h.fake.outcome = outcome;
      await a.turnOn();
      await a.hook("alarm");
      const state = (await a.billing()).autoTopUp;
      assert.deepEqual([state.enabled, state.offReason, state.pending], [false, reason, null]);
      const [pi] = a.intents();
      assert.equal(pi.status, "canceled");
      assert.ok(h.fake.cache.has("camelrun:auto-top-up:cancel:" + pi.id));
      const saved = await a.save();
      assert.deepEqual([saved.enabled, saved.offReason], [false, null]);
      assert.equal((await a.settings({ enabled: false }, "api")).offReason, "turned_off");
    });
  }

  await t.test("saving a card clears charge_failed and preserves the purchase settings", async () => {
    const a = await h.account();
    await a.save();
    await a.turnOn({ amountUsd: 35, thresholdUsd: 7 });
    h.fake.outcome = "500-before";
    h.fake.changeCreateReply = () => ({ status: 400, body: { error: { type: "invalid_request_error" } } });
    await a.hook("alarm");
    assert.equal((await a.billing()).autoTopUp.offReason, "charge_failed");
    const saved = await a.save();
    assert.deepEqual([saved.enabled, saved.offReason, saved.amountUsd, saved.thresholdUsd], [false, null, 35, 7]);
  });

  for (const outcome of outcomes.filter(o => o.startsWith("500") || o.startsWith("drop"))) {
    await t.test(`${outcome} blocks turn-on until the lookup finishes`, async () => {
      const a = await h.account();
      await a.save();
      h.fake.outcome = outcome;
      await a.turnOn();
      await a.hook("alarm");
      const waiting = await a.snapshot();
      assert.equal(waiting.row.attempt_state, "unknown");
      assert.ok(waiting.due >= Date.now() + 9 * 60_000);
      assert.equal((await a.billing()).autoTopUp.offReason, "unconfirmed");
      assert.equal((await a.turnOn({}, 409)).error.code, "charge_unconfirmed");
      await a.hook("alarm");
      assert.equal((await a.snapshot()).row.attempt_state, "unknown");
      await a.hook("advance", { ms: 610_000 });
      h.fake.listError = true;
      await a.hook("alarm");
      h.fake.listError = false;
      assert.equal((await a.snapshot()).row.attempt_state, "unknown");
      const [pi] = a.intents();
      if (!pi || outcome === "500-late") {
        await a.hook("advance", { ms: 610_000 });
        await a.hook("alarm");
        assert.equal((await a.snapshot()).row.attempt_id, waiting.row.attempt_id);
        assert.equal((await a.turnOn({}, 409)).error.code, "charge_unconfirmed");
        if (!pi) {
          await h.webhook("charge.dispute.created", { payment_intent: h.manual(a.id).id });
          for (const attemptId of [undefined, crypto.randomUUID()]) {
            const unlocked = await a.unlock(attemptId);
            assert.deepEqual([unlocked.locked, unlocked.pending], [false, "unconfirmed"]);
            const kept = await a.snapshot();
            assert.equal(kept.row.attempt_id, waiting.row.attempt_id);
            assert.ok(kept.due);
            assert.ok(kept.unlocks.every((u: { field: string }) => u.field === "locked"));
          }
          const state = await a.unlock(waiting.row.attempt_id);
          assert.deepEqual([state.enabled, state.pending], [false, null]);
          assert.equal((await a.snapshot()).due, null);
          assert.ok((await a.snapshot()).unlocks.some((u: { old_value: string; field: string }) =>
            u.field === "unknown_attempt" && u.old_value === waiting.row.attempt_id));
          return;
        }
        assert.equal(h.fake.cache.get("camelrun:auto-top-up:" + waiting.row.attempt_id)?.reply.status, 500);
      }
      if (pi?.status === "succeeded") {
        pi.status = "processing";
        await a.hook("advance", { ms: 610_000 });
        await a.hook("alarm");
        assert.equal((await a.snapshot()).row.attempt_state, "unknown");
        pi.status = "succeeded";
      }
      await a.hook("advance", { ms: 610_000 });
      await a.hook("alarm");
      const end = await a.snapshot();
      assert.equal(end.row.attempt_id, null);
      assert.equal(end.row.enabled, 0);
      assert.equal(end.credits.length, pi?.status === "succeeded" ? 1 : 0);
      if (outcome === "drop-failure") assert.equal(pi.status, "canceled");
    });
  }

  await t.test("one activation or settlement charges once even when each credit leaves a deficit", async () => {
    const a = await h.account(-100);
    await a.save();
    await a.turnOn();
    for (let expected = 1; expected <= 2; expected++) {
      if (expected === 2) await a.hook("settle", { cost: 1, refId: "usage-1" });
      await a.hook("alarm");
      if (expected === 2) await a.hook("settle", { cost: 1, refId: "usage-1" });
      await a.hook("settle", { cost: 0, skipLedger: true, refId: "free-1" });
      await a.hook("settle", { cost: 0, skipLedger: true, refId: "free-1" });
      assert.equal((await a.snapshot()).due, null);
      const pi = a.intents().at(-1)!;
      await h.webhook("payment_intent.succeeded", pi);
      await h.webhook("payment_intent.succeeded", pi);
      await a.hook("credit", { amount: 1 });
      await a.turnOn();
      await a.settings({ thresholdUsd: 6, amountUsd: 25 });
      await a.hook("alarm");
      assert.equal(a.intents().length, expected);
      assert.equal((await a.snapshot()).due, null);
    }
  });

  await t.test("replaying a turn-on after turn-off preserves the off decision and never charges again", async () => {
    const a = await h.account(-100);
    const { revision } = await a.save();
    const request = { enabled: true, revision };
    await a.settings(request);
    await a.hook("alarm");
    assert.equal(a.intents().length, 1);
    const off = await a.settings({ enabled: false }, "reader");
    for (const patch of [request, { enabled: true }, { ...request, thresholdUsd: 2, amountUsd: 50 }]) {
      const response = await a.settings(patch, "enabling", 409);
      assert.deepEqual(response.error, { code: "auto_top_up_changed", message: "Auto top-up changed since this page loaded. Reload it and try again." });
    }
    assert.deepEqual(await a.state(), off);
    assert.equal((await a.snapshot()).due, null);
    await a.hook("alarm");
    assert.equal(a.intents().length, 1);
  });

  await t.test("a replayed turn-on with settings while already on is refused and changes nothing", async () => {
    const a = await h.account(100);
    const { revision } = await a.save();
    const request = { enabled: true, revision, thresholdUsd: 2, amountUsd: 50 };
    await a.settings(request);
    const newer = await a.settings({ thresholdUsd: 10, amountUsd: 30, revision: revision + 1 }, "enabling");
    assert.equal(newer.enabled, true);
    for (const patch of [request, { enabled: true }, { thresholdUsd: 3, revision }]) {
      const response = await a.settings(patch, "enabling", 409);
      assert.equal(response.error.code, "auto_top_up_changed");
    }
    assert.deepEqual(await a.state(), newer);
  });

  await t.test("a slow card page answer can't replace a newer card page or the card it saved", async () => {
    const a = await h.account(100);
    await a.save("1111");
    const gate = h.fake.setupGate.holdSetup();
    const slow = a.card("POST", "enabling", 409);
    await gate.arrived;
    const newer = await a.save("2222");
    assert.deepEqual(newer.card, { brand: "visa", last4: "2222" });
    gate.release();
    assert.equal((await slow).error.code, "card_setup_mismatch");
    const state = await a.state();
    assert.deepEqual(state.card, { brand: "visa", last4: "2222" });
    assert.equal((await a.snapshot()).row.setup_session_id, null);
    // The page that did open can't be completed into the row either.
    const stale = [...h.fake.sessions.keys()].at(-1)!;
    h.fake.complete(stale, "1111");
    assert.equal((await a.complete(stale, "enabling", 409)).error.code, "card_setup_mismatch");
    assert.deepEqual((await a.state()).card, { brand: "visa", last4: "2222" });
  });

  await t.test("a dispute delivered while the flag is still off locks auto top-up once the flag is on", async () => {
    const a = await h.account(100);
    await a.hook("flag", { on: false });
    assert.deepEqual(await h.webhook("charge.dispute.created", { payment_intent: h.manual(a.id).id }, workerOff), { received: true });
    // Flag off: nothing visible changes and no table is created.
    assert.equal("autoTopUp" in await h.call("/v2/billing", "GET", undefined, { ...a.headers("api"), ...workerOff }), false);
    assert.equal((await a.snapshot()).hasTable, false);
    await a.hook("flag", { on: true });
    assert.equal((await a.state()).locked, true);
    const saved = await a.save();
    assert.deepEqual([saved.locked, saved.offReason], [true, "disputed"]);
    assert.equal((await a.turnOn({}, 409)).error.code, "auto_top_up_locked");
    const unlocked = await a.unlock();
    assert.equal(unlocked.locked, false);
    assert.equal((await a.turnOn()).enabled, true);
  });

  await t.test("a dispute on an account with no row waits for one, and its unlock checks the revision too", async () => {
    const a = await h.account(100);
    await h.webhook("charge.dispute.created", { payment_intent: h.manual(a.id).id });
    assert.equal((await a.snapshot()).hasTable, false);
    assert.equal((await a.state()).locked, true);
    const { revision } = await a.state();
    assert.equal((await a.unlock(undefined, {}, 200, revision)).locked, false);
    await h.webhook("charge.dispute.created", { payment_intent: h.manual(a.id).id });
    assert.equal((await a.unlock(undefined, {}, 409, revision)).error.code, "auto_top_up_changed");
    assert.equal((await a.snapshot()).hasTable, false);
    // The row starts from the pending lock and its revision.
    const saved = await a.save();
    assert.deepEqual([saved.locked, saved.offReason], [true, "disputed"]);
    assert.ok(saved.revision > revision + 1);
  });

  await t.test("a replayed ops unlock can't clear a lock from a newer dispute", async () => {
    const a = await h.account(100);
    await a.save();
    await h.webhook("charge.dispute.created", { payment_intent: h.manual(a.id).id });
    const { revision } = await a.state();
    assert.equal((await a.unlock(undefined, {}, 200, revision)).locked, false);
    await h.webhook("charge.dispute.created", { payment_intent: h.manual(a.id).id });
    const replay = await a.unlock(undefined, {}, 409, revision);
    assert.equal(replay.error.code, "auto_top_up_changed");
    assert.equal((await a.state()).locked, true);
    const missing = await h.call(unlockRoute, "POST", { tenantId: a.id, reason: "reviewed" }, { "x-admin-key": h.admin, "x-ops-viewer": "test ops" }, 400);
    assert.equal(missing.error.code, "invalid_request");
    assert.equal((await a.state()).locked, true);
  });

  await t.test("an operator suspension turns auto top-up off and keeps an earlier reason", async () => {
    const on = await h.account(100);
    await on.save();
    await on.turnOn();
    await on.hook("suspend");
    const state = (await on.snapshot()).row;
    assert.deepEqual([state.enabled, state.off_reason], [0, "suspended"]);
    const off = await h.account(100);
    await off.save();
    await off.turnOn();
    await off.settings({ enabled: false });
    await off.hook("suspend");
    assert.equal((await off.snapshot()).row.off_reason, "turned_off");
  });

  await t.test("a turn-off on an account with no row creates none, during a flag shutdown or not", async () => {
    const a = await h.account(100);
    for (const headers of [a.headers("runner"), { ...a.headers("runner"), ...workerOff }]) {
      const off = await h.call(base, "PATCH", { enabled: false }, headers);
      assert.deepEqual([off.enabled, off.revision, off.offReason], [false, 0, null]);
      assert.equal((await a.snapshot()).hasTable, false);
    }
    await a.hook("flag", { on: false });
    await h.call(base, "PATCH", { enabled: false }, { ...a.headers("runner"), ...workerOff }, 404);
    assert.equal((await a.snapshot()).hasTable, false);
  });

  await t.test("two settlements landing exactly on the threshold leave the card alone", async () => {
    const a = await h.account(5.06);
    await a.save();
    await a.turnOn();
    for (const cost of [0.03, 0.03]) await a.hook("settle", { cost });
    assert.equal((await a.snapshot()).due, null);
    await a.hook("settle", { cost: 0.000001 });
    await a.hook("alarm");
    assert.equal(a.intents().length, 1);
  });

  await t.test("a 200 processing waits through lookup until it succeeds", async () => {
    const a = await h.account();
    await a.save();
    h.fake.outcome = "processing";
    await a.turnOn();
    await a.hook("alarm");
    const [pi] = a.intents();
    assert.equal(pi.status, "processing");
    await a.hook("advance", { ms: 610_000 });
    await a.hook("alarm");
    assert.equal((await a.billing()).autoTopUp.pending, "unconfirmed");
    assert.equal(pi.status, "processing");
    Object.assign(pi, { status: "succeeded", amount_received: pi.amount });
    await a.hook("advance", { ms: 610_000 });
    await a.hook("alarm");
    assert.equal((await a.snapshot()).credits.length, 1);
    assert.equal(a.intents().length, 1);
  });

  await t.test("only the tenant that owns the Stripe customer can receive an automatic payment", async () => {
    const a = await h.account(), other = await h.account(), fresh = await h.account();
    await other.save();
    await fresh.hook("flag", { on: false });
    await a.save();
    await a.turnOn();
    h.fake.outcome = "500-after";
    await a.hook("alarm");
    const [pi] = a.intents();
    for (const recipient of [other, fresh]) {
      const metadata = { ...pi.metadata, tenant: recipient.id };
      const wrong = await h.webhook("payment_intent.succeeded", { ...pi, metadata }, workerOff, 502);
      assert.equal(wrong.error.code, "stripe_credit_conflict");
      const checkout = { ...pi, metadata, mode: "payment", payment_status: "paid", amount_total: pi.amount, payment_intent: pi.id };
      assert.equal((await h.webhook("checkout.session.completed", checkout, workerOff, 502)).error.code, "stripe_credit_conflict");
      assert.deepEqual((await recipient.snapshot()).credits, []);
    }
    assert.equal((await fresh.snapshot()).row, null);
    assert.equal((await h.webhook("payment_intent.succeeded", { ...pi, customer: null }, {}, 502)).error.code, "stripe_credit_conflict");
    assert.deepEqual((await a.snapshot()).credits, []);
    await a.hook("advance", { ms: 610_000 });
    await a.hook("alarm");
    await h.webhook("payment_intent.succeeded", pi);
    assert.equal((await a.snapshot()).credits.length, 1);
  });

  await t.test("a definite decline keeps its reason and attempt until cancellation is confirmed", async () => {
    const a = await h.account();
    await a.save();
    h.fake.outcome = "cancel-fails";
    await a.turnOn();
    await a.hook("alarm");
    const state = (await a.billing()).autoTopUp, [pi] = a.intents();
    assert.deepEqual([state.offReason, state.pending, state.enabled], ["declined", "unconfirmed", false]);
    h.fake.cancelReply = { status: 200, body: { status: "requires_payment_method" } };
    try {
      await a.hook("advance", { ms: 610_000 });
      await a.hook("alarm");
      assert.equal((await a.billing()).autoTopUp.pending, "unconfirmed");
    } finally { h.fake.cancelReply = undefined; }
    await a.hook("advance", { ms: 610_000 });
    await a.hook("alarm");
    assert.equal(pi.status, "canceled");
    assert.equal((await a.billing()).autoTopUp.pending, null);
  });

  await t.test("lookup credits the matching intent on the third Stripe page", async () => {
    const a = await h.account();
    await a.save();
    h.fake.outcome = "500-after";
    await a.turnOn();
    await a.hook("alarm");
    const [pi] = a.intents();
    for (let i = 0; i < 200; i++) Object.assign(h.manual(a.id), { customer: pi.customer, created: pi.created });
    await a.hook("advance", { ms: 610_000 });
    await a.hook("alarm");
    const end = await a.snapshot();
    assert.equal(end.row.attempt_id, null);
    assert.deepEqual(end.credits.map((row: { ref_id: string }) => row.ref_id), ["stripe:" + pi.id]);
  });

  await t.test("a pre-send crash never charges the saved card on recovery", async () => {
    const a = await h.account();
    await a.save();
    await a.turnOn();
    await a.hook("orphan");
    await a.card("DELETE");
    assert.equal((await a.unlock()).pending, "charging");
    assert.equal((await a.turnOn({}, 409)).error.code, "charge_unconfirmed");
    assert.ok((await a.snapshot()).due);
    await a.hook("alarm");
    const state = (await a.billing()).autoTopUp;
    assert.deepEqual([state.enabled, state.offReason, state.pending], [false, "unconfirmed", "unconfirmed"]);
    assert.equal((await a.save()).offReason, "unconfirmed");
    await a.hook("advance", { ms: 610_000 });
    await a.hook("alarm");
    assert.equal((await a.billing()).autoTopUp.pending, "unconfirmed");
    assert.equal(a.intents().length, 0);
  });

  await t.test("a mismatched paid amount or a Stripe 409 waits for lookup", async () => {
    for (const conflict of [false, true]) {
      const a = await h.account();
      await a.save();
      await a.turnOn();
      h.fake.changeCreateReply = reply => conflict ? { status: 409, body: {} }
        : { ...reply, body: { ...reply.body, amount_received: 1 } };
      await a.hook("alarm");
      const pending = await a.snapshot();
      assert.equal(pending.row.attempt_state, "unknown");
      assert.equal(pending.credits.length, 0);
      await a.hook("advance", { ms: 610_000 });
      await a.hook("alarm");
      assert.equal((await a.snapshot()).credits.length, 1);
    }
  });

  await t.test("a purchase dispute locks the account until an audited ops unlock", async () => {
    const a = await h.account(30), pi = h.manual(a.id);
    await a.save();
    await a.turnOn();
    await h.webhook("charge.dispute.created", { payment_intent: pi.id });
    assert.equal((await a.turnOn({}, 409)).error.code, "auto_top_up_locked");
    // Turning it off on purpose ends the failure notice; the lock stays until ops clear it.
    const kept = await a.settings({ enabled: false }, "api");
    assert.deepEqual([kept.offReason, kept.locked], ["turned_off", true]);
    const removed = await a.card("DELETE");
    assert.deepEqual([removed.offReason, removed.locked], ["card_removed", true]);
    assert.equal((await a.turnOn({}, 409)).error.code, "auto_top_up_locked");
    await h.call("/v2/admin/ops/account/auto-top-up/unlock", "POST", { tenantId: a.id, reason: "reviewed" }, a.headers(), 401);
    const unlocked = await a.unlock();
    assert.deepEqual([unlocked.locked, unlocked.enabled], [false, false]);
    assert.deepEqual((await a.snapshot()).unlocks, [{ actor: "test ops", reason: "reviewed", field: "locked", old_value: "1", new_value: "0" }]);
  });

  await t.test("only an automatic purchase reversal turns it off", async () => {
    for (const automatic of [false, true]) {
      const a = await h.account(automatic ? 0 : 30);
      await a.save();
      await a.turnOn();
      await a.hook("alarm");
      const pi = automatic ? a.intents()[0] : h.manual(a.id);
      await h.webhook("payment_intent.succeeded", pi);
      await a.hook("flag", { on: false });
      const refund = { id: "re_fixture", payment_intent: pi.id, charge: "ch_fixture", status: "succeeded", currency: "usd", amount: pi.amount };
      h.fake.refunds.set(refund.charge, [refund]);
      await h.webhook("charge.refunded", { id: refund.charge, payment_intent: pi.id });
      const state = (await a.billing()).autoTopUp;
      assert.equal(state.enabled, !automatic);
      assert.equal(state.offReason, automatic ? "refunded" : null);
    }
  });

  for (const dispute of [false, true]) {
    const type = dispute ? "charge.dispute.closed" : "refund.updated";
    await t.test(`${type} before the automatic credit turns charging off and retries the debit`, async () => {
      const a = await h.account(-60);
      await a.save();
      await a.turnOn();
      const gate = h.fake.hold(), alarm = a.hook("alarm");
      try {
        await gate.arrived;
        const [pi] = a.intents();
        const event = { id: dispute ? "du_early" : "re_early", payment_intent: pi.id, currency: "usd",
          status: dispute ? "lost" : "succeeded", amount: pi.amount };
        assert.equal((await h.webhook(type, event, {}, 503)).error.code, "stripe_payment_pending");
        const off = (await a.billing()).autoTopUp;
        assert.deepEqual([off.enabled, off.offReason], [false, "refunded"]);
        assert.equal((await a.snapshot()).credits.length, 0);
        gate.release();
        await alarm;
        assert.equal((await a.billing()).balanceUsd, -40);
        await h.webhook(type, event);
        await h.webhook(type, event);
        const billing = await a.billing();
        assert.equal(billing.balanceUsd, -60);
        assert.deepEqual(billing.recent.filter((entry: { kind: string }) => entry.kind === "refund").map((entry: { refId: string }) => entry.refId),
          [`stripe:${dispute ? "dispute" : "refund"}:${event.id}`]);
        await a.hook("settle", { cost: 1 });
        await a.hook("alarm");
        assert.equal(a.intents().length, 1);
      } finally { gate.release(); await alarm; }
    });
  }

  await t.test("manual suspension blocks the month-boundary job and new settlement triggers", async () => {
    const a = await h.account(10);
    await a.save();
    await a.hook("cap", { cap: 8 });
    await a.turnOn();
    const { due } = await a.hook("settle", { cost: 8 });
    assert.ok(due > Date.now());
    await a.hook("suspend");
    await a.hook("old-month");
    await a.hook("advance", { ms: due - Date.now() + 1 });
    await a.hook("alarm");
    const after = await a.hook("settle", { cost: 1 });
    assert.deepEqual([after.row.enabled, after.row.off_reason], [0, "suspended"]);
    assert.equal(after.due, null);
    assert.equal(a.intents().length, 0);
  });

  await t.test("cap zero disables, reached cap suppresses a purchase until the UTC month boundary", async () => {
    const a = await h.account(10);
    await a.save();
    await a.hook("cap", { cap: 8 });
    await a.turnOn();
    const queued = await a.hook("settle", { cost: 6 });
    assert.ok(queued.due !== null && queued.due <= Date.now());
    await a.hook("settle", { cost: 2 });
    assert.equal((await a.billing()).autoTopUp.capReached, true);
    await a.hook("alarm");
    assert.equal(a.intents().length, 0);
    const now = new Date(), boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    assert.equal((await a.snapshot()).due, boundary);
    await a.hook("old-month");
    await a.hook("advance", { ms: boundary - Date.now() + 1 });
    await a.hook("alarm");
    assert.equal(a.intents().length, 1);
    await a.hook("cap", { cap: 0 });
    assert.equal((await a.billing()).autoTopUp.offReason, "cap_removed");
    assert.equal((await a.turnOn({}, 409)).error.code, "monthly_cap_required");
  });

  await t.test("new Worker with old TenantDO hides the field, returns 503 and fails dispute delivery", async () => {
    const headers = { authorization: "Bearer cr_live_tnt_legacy.fixture", "x-old-do": "1" };
    const old = await h.call("/v2/billing", "GET", undefined, headers);
    assert.equal("autoTopUp" in old, false);
    for (const [method, path] of routes) {
      assert.equal((await h.call("/v2/billing/auto-top-up" + path, method, method === "GET" ? undefined : {}, headers, 503)).error.code, "auto_top_up_unavailable");
    }
    const pi = h.manual("tnt_legacy");
    await h.webhook("charge.dispute.created", { payment_intent: pi.id }, headers, 503);
    assert.deepEqual(await h.webhook("charge.dispute.created", { payment_intent: pi.id }, { ...headers, ...workerOff }), { received: true });
    const a = await h.account();
    assert.equal((await a.unlock(undefined, headers, 503)).error.code, "auto_top_up_unavailable");
    for (const method of ["GET", "PATCH"]) {
      await h.call(base, method, method === "GET" ? undefined : { enabled: false }, { ...headers, ...workerOff }, 404);
    }
  });

  await t.test("the flag-off Worker forwards state, turn-off, disputes and automatic refunds to an enrolled DO", async () => {
    const a = await h.account(0), headers = { ...a.headers("reader"), ...workerOff };
    await a.save();
    await a.turnOn();
    const state = await h.call(base, "GET", undefined, headers);
    assert.equal(state.enabled, true);
    assert.deepEqual((await h.call("/v2/billing", "GET", undefined, headers)).autoTopUp, state);
    assert.equal((await h.call(base, "PATCH", { enabled: false }, headers)).offReason, "turned_off");
    for (const [method, suffix] of routes.slice(1)) {
      await h.call(base + suffix, method, method === "PATCH" ? { enabled: true } : {}, { ...a.headers(), ...workerOff }, 404);
    }
    h.fake.outcome = "500-after";
    await a.turnOn();
    await a.hook("alarm");
    await a.hook("advance", { ms: 610_000 });
    await a.hook("alarm");
    assert.equal((await a.snapshot()).credits.length, 1);
    await a.turnOn();
    const [pi] = a.intents();
    await h.webhook("refund.updated", { id: "re_window", currency: "usd", status: "succeeded", payment_intent: pi.id, amount: pi.amount }, workerOff);
    assert.equal((await h.call(base, "GET", undefined, headers)).offReason, "refunded");
    await h.webhook("charge.dispute.created", { payment_intent: pi.id }, workerOff);
    assert.equal((await h.call(base, "GET", undefined, headers)).locked, true);
    assert.equal((await a.unlock(undefined, workerOff, 404)).error.code, "not_found");
    assert.equal((await a.snapshot()).row.locked, 1);
  });

  await t.test("a flag-off DO settles existing attempts, skips new charges and remembers disputes", async () => {
    for (const pending of [true, false]) {
      const a = await h.account();
      await a.save();
      await a.turnOn();
      if (pending) {
        h.fake.outcome = "500-after";
        await a.hook("alarm");
        await a.hook("advance", { ms: 610_000 });
      }
      await a.hook("flag", { on: false });
      await a.hook("alarm");
      const end = await a.snapshot();
      assert.equal(end.row.attempt_id, null);
      assert.equal(end.credits.length, pending ? 1 : 0);
      assert.equal(a.intents().length, pending ? 1 : 0);
      for (const flag of ["on", "off"]) {
        const headers = { ...a.headers(), "x-worker-flag": flag };
        const state = await h.call(base, "GET", undefined, headers);
        assert.deepEqual((await h.call("/v2/billing", "GET", undefined, headers)).autoTopUp, state);
        for (const [method, suffix] of routes.slice(1)) {
          await h.call(base + suffix, method, method === "PATCH" ? { enabled: false, amountUsd: 25 } : {}, headers, 404);
        }
        await a.unlock(undefined, headers, 404);
      }
      if (pending) {
        const [pi] = a.intents();
        await h.webhook("refund.updated", { id: "re_off", currency: "usd", status: "succeeded", payment_intent: pi.id, amount: pi.amount }, workerOff);
        assert.equal((await a.billing()).autoTopUp.offReason, "refunded");
      } else {
        await a.hook("cap", { cap: 0 });
        await a.hook("cap", { cap: 100 });
        const off = (await a.billing()).autoTopUp;
        assert.deepEqual([off.enabled, off.offReason], [false, "cap_removed"]);
      }
      await h.webhook("charge.dispute.created", { payment_intent: h.manual(a.id).id }, workerOff);
      const off = await h.call(base, "PATCH", { enabled: false }, { ...a.headers("reader"), ...workerOff });
      assert.deepEqual([off.enabled, off.offReason, off.locked], [false, "turned_off", true]);
    }
  });

  await t.test("a tenant key turns off an enabled account after both flags are unset", async () => {
    const a = await h.account();
    await a.save();
    await a.turnOn();
    await a.hook("flag", { on: false });
    const headers = { ...a.headers("runner"), ...workerOff };
    const state = await h.call(base, "GET", undefined, headers);
    assert.equal(state.enabled, true);
    assert.deepEqual(await h.call(base, "PATCH", { enabled: false }, headers), { ...state, enabled: false, offReason: "turned_off", revision: state.revision + 1 });
    await a.hook("flag", { on: true });
    await a.hook("alarm");
    assert.equal(a.intents().length, 0);
  });

  await t.test("an unsent charge uses the card and amount saved when the alarm sends it", async () => {
    const a = await h.account();
    await a.save();
    await a.turnOn();
    await a.save("9999");
    await a.settings({ amountUsd: 30 });
    const saved = (await a.snapshot()).row.payment_method_id;
    await a.hook("alarm");
    assert.equal(a.intents()[0].payment_method, saved);
    assert.equal(a.intents()[0].amount, 3165);
  });

  await t.test("a flag-off Worker can credit first while the held attempt keeps its original amount and card", async () => {
    const a = await h.account();
    await a.save();
    await a.turnOn();
    const gate = h.fake.hold(), alarm = a.hook("alarm");
    try {
      await gate.arrived;
      const [pi] = a.intents();
      const before = (await a.snapshot()).row;
      await a.save("9999");
      await a.settings({ amountUsd: 35 });
      await a.settings({ enabled: false }, "api");
      await a.hook("alarm");
      const during = (await a.snapshot()).row;
      assert.equal(during.attempt_id, before.attempt_id);
      assert.equal(during.attempt_amount_cents, 2000);
      assert.equal(during.attempt_payment_method_id, pi.payment_method);
      assert.notEqual(during.payment_method_id, pi.payment_method);
      await h.webhook("payment_intent.succeeded", pi, workerOff);
      await h.webhook("payment_intent.succeeded", pi);
    } finally { gate.release(); await alarm; }
    const after = await a.snapshot();
    assert.equal(after.credits.length, 1);
    assert.equal(after.credits[0].note, "Auto top-up");
    assert.equal(after.row.enabled, 0);
    assert.equal(after.row.attempt_id, null);
    assert.equal(a.intents().length, 1);
  });

  await t.test("an open attempt aged 23 hours is looked up without a second send", async () => {
    const a = await h.account();
    await a.save();
    await a.turnOn();
    await a.hook("crash", { on: true });
    await a.hook("alarm");
    await a.hook("crash", { on: false });
    const count = h.fake.creates.length;
    await a.hook("advance", { ms: 23 * 3600_000 });
    await a.hook("alarm");
    assert.equal((await a.snapshot()).row.attempt_state, null);
    assert.equal((await a.snapshot()).credits.length, 1);
    assert.equal(h.fake.creates.length, count);
  });

  for (const state of ["open", "unknown"]) {
    await t.test(`old Worker and rollback mid-${state} attempt share a receipt with the restored job`, async () => {
      const a = await h.account(10);
      await a.save();
      await a.turnOn();
      // The unchanged settlement RPC is exactly what the previous Worker calls.
      await a.hook("settle", { cost: 7 });
      if (state === "open") await a.hook("crash", { on: true });
      else h.fake.outcome = "500-after";
      await a.hook("alarm");
      if (state === "open") await a.hook("crash", { on: false });
      const before = await a.snapshot();
      assert.equal(before.row.attempt_state, state);
      const [pi] = a.intents();
      assert.equal(pi.status, "succeeded");
      // The prior alarm dispatcher drops the unknown job. Its webhook uses the original addCredits shape.
      await a.hook("rollback", { on: true });
      await a.hook("old-credit", { refId: "stripe:" + pi.id, amount: Number(pi.metadata.credit) / 1e6 });
      await h.webhook("payment_intent.succeeded", pi, workerOff);
      assert.equal((await a.snapshot()).credits.length, 1);
      assert.equal((await a.snapshot()).due, null);
      await a.hook("rollback", { on: false });
      await a.hook("settle", { cost: 0.01 });
      await a.hook("advance", { ms: 610_000 });
      await a.hook("alarm");
      const after = await a.snapshot();
      assert.equal(after.row.attempt_id, null);
      assert.equal(after.credits.length, 1);
      assert.equal(a.intents().length, 1);
    });
  }
});
