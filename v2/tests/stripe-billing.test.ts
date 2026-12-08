import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { adminKey, origin, startStripeBilling, webhookPath } from "./helpers/stripe-billing.ts";

type ObjectData = Record<string, any>;

test("Stripe checkout and signed webhook settle through TenantDO", { timeout: 90_000 }, async (t) => {
  const intents = new Map<string, ObjectData>();
  const refunds = new Map<string, ObjectData[]>();
  const requests: Array<{ method: string; path: string; params: URLSearchParams; idempotencyKey?: string }> = [];
  let failNextCheckout = false;
  const { worker, tenant, signature, deliver } = await startStripeBilling(t, async req => {
    const url = new URL(req.url);
    assert.equal(url.origin, "https://api.stripe.com");
    const params = new URLSearchParams(await req.text());
    requests.push({ method: req.method, path: url.pathname, params, idempotencyKey: req.headers.get("idempotency-key") ?? undefined });
    let data: ObjectData | undefined;
    if (url.pathname === "/v1/checkout/sessions" && req.method === "POST") {
      if (failNextCheckout) {
        failNextCheckout = false;
        return Response.json({ error: { message: "Synthetic checkout failure" } }, { status: 500 });
      }
      const metadata = Object.fromEntries(["purpose", "credit", "order", "tenant"].map(key => [key, params.get(`metadata[${key}]`)]));
      data = { id: "cs_fixture", livemode: false, mode: params.get("mode"), currency: params.get("line_items[0][price_data][currency]"),
        amount_total: Number(params.get("line_items[0][price_data][unit_amount]")) + Number(params.get("line_items[1][price_data][unit_amount]")), client_reference_id: params.get("client_reference_id"),
        metadata, url: "https://checkout.stripe.com/c/pay/cs_fixture" };
    } else if (url.pathname.startsWith("/v1/payment_intents/")) {
      data = intents.get(url.pathname.slice("/v1/payment_intents/".length));
    } else if (url.pathname === "/v1/refunds") {
      const items = refunds.get(url.searchParams.get("charge") ?? "") ?? [];
      const after = url.searchParams.get("starting_after");
      const start = after ? items.findIndex(item => item.id === after) + 1 : 0;
      // Small pages exercise the production pagination even with a tiny fixture.
      data = { data: items.slice(start, start + 2), has_more: start + 2 < items.length };
    }
    return Response.json(data ?? { error: { message: "No fixture for request" } }, { status: data ? 200 : 404 });
  });
  const post = async (type: string, object: ObjectData, customSignature?: (raw: string) => string, live = false) => {
    const raw = JSON.stringify({ id: `evt_${randomUUID().replaceAll("-", "")}`, type, livemode: live, data: { object } });
    return deliver(raw, customSignature);
  };
  // A paid Checkout purchase: the PaymentIntent at Stripe, and the order the tenant wrote when it started Checkout.
  const paid = async (tenantId: string, orderOwner: string | null = tenantId) => {
    const id = `pi_${randomUUID().replaceAll("-", "")}`;
    const intent = { id, livemode: false, amount: 1055, amount_received: 1055, currency: "usd", status: "succeeded",
      metadata: { purpose: "agent-runtime-credit", tenant: tenantId, order: randomUUID(), credit: "10000000" } };
    intents.set(id, intent);
    if (orderOwner) {
      const res = await worker.fetch(`${origin}/_test/checkout-order?tenant=${orderOwner}&order=${intent.metadata.order}&credit=10000000`, { method: "POST" });
      assert.equal(res.status, 204);
    }
    return intent;
  };
  const chargeFor = (intent: ObjectData, items: ObjectData[]) => {
    const charge = { id: `ch_${randomUUID().replaceAll("-", "")}`, livemode: false, payment_intent: intent.id };
    for (const item of items) Object.assign(item, { charge: charge.id, payment_intent: intent.id, currency: "usd", status: "succeeded" });
    refunds.set(charge.id, items);
    return charge;
  };
  const ok = async (response: Awaited<ReturnType<typeof worker.fetch>>) => assert.equal(response.status, 200, await response.clone().text());
  const deliverEvent = (id: string, type: string, object: ObjectData) =>
    deliver(JSON.stringify({ id, type, livemode: false, data: { object } }));
  const points = (response: Awaited<ReturnType<typeof worker.fetch>>) =>
    (JSON.parse(response.headers.get("x-test-analytics")!) as string[][]).map(blobs => [blobs[0], ...blobs.slice(10)]);

  await t.test("valid, rotated, invalid and stale signatures; unknown events are no-ops", async () => {
    await ok(await post("future.unknown", {}));
    await ok(await post("future.unknown", {}, raw => `${signature(raw)},v1=${"0".repeat(64)}`));
    await ok(await post("future.unknown", {}, raw => `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)},${signature(raw).split(",")[1]}`));
    assert.equal((await post("future.unknown", {}, () => "t=1,v1=bad")).status, 400);
    // An hour stale either way: the Worker reads its own clock, so the exact edge of the 300 s window is checked
    // against a fixed clock in stripe-signature.test.ts (here, +301 s became 300 s whenever the request crossed a second).
    assert.equal((await post("future.unknown", {}, raw => signature(raw, Math.floor(Date.now() / 1000) - 3600))).status, 400);
    assert.equal((await post("future.unknown", {}, raw => signature(raw, Math.floor(Date.now() / 1000) + 3600))).status, 400);
    assert.equal((await post("future.unknown", {}, raw => `${signature(raw)}0`)).status, 400);
    assert.equal((await post("future.unknown", {}, undefined, true)).status, 400);
    const raw = "{bad-json";
    assert.equal((await worker.fetch(`${origin}${webhookPath}`, { method: "POST", headers: { "Stripe-Signature": signature(raw) }, body: raw })).status, 400);
  });

  await t.test("checkout requires tenant auth, stores retry identity, and sets both metadata copies", async () => {
    const account = await tenant();
    const requestId = randomUUID();
    assert.equal((await worker.fetch(`${origin}/v2/billing/checkout`, { method: "POST", body: JSON.stringify({ amountUsd: 10 }) })).status, 401);
    const before = requests.length;
    failNextCheckout = true;
    assert.equal((await account.checkout({ amountUsd: 10, requestId })).status, 502);
    const res = await account.checkout({ amountUsd: 10, requestId });
    await ok(res);
    assert.deepEqual(await res.json(), { url: "https://checkout.stripe.com/c/pay/cs_fixture", amountUsd: 10, feeUsd: 0.55, totalUsd: 10.55 });
    const attempts = requests.slice(before);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0]!.idempotencyKey, attempts[1]!.idempotencyKey);
    assert.equal(attempts[0]!.params.toString(), attempts[1]!.params.toString());
    const params = attempts[1]!.params;
    assert.equal(params.get("metadata[purpose]"), "agent-runtime-credit");
    assert.equal(params.get("metadata[credit]"), "10000000");
    assert.equal(params.get("metadata[tenant]"), account.tenantId);
    assert.match(params.get("metadata[order]")!, /^[0-9a-f-]{36}$/);
    for (const key of ["purpose", "credit", "order", "tenant"]) assert.equal(params.get(`metadata[${key}]`), params.get(`payment_intent_data[metadata][${key}]`));
    assert.equal(params.get("payment_method_types[0]"), "card");
    assert.equal(params.get("line_items[0][price_data][unit_amount]"), "1000");
    assert.equal(params.get("line_items[1][price_data][unit_amount]"), "55");
    assert.equal(params.get("success_url"), `${origin}/console/billing?checkout=success`);
    assert.equal(params.get("cancel_url"), `${origin}/console/billing?checkout=cancelled`);
    assert.equal((await account.checkout({ amountUsd: 25, requestId })).status, 409);
    for (const amountUsd of [4.99, 1000.01, 10.001, "10"]) assert.equal((await account.checkout({ amountUsd })).status, 400);
    const count = requests.length;
    assert.equal((await account.checkout({ amountUsd: 10 }, { "x-test-wrong-key": "1" })).status, 503);
    assert.equal((await account.checkout({ amountUsd: 10 }, { "x-test-no-webhook": "1" })).status, 503);
    assert.equal(requests.length, count);
    for (const raw of ["null", "[]", "{"]) {
      assert.equal((await worker.fetch(`${origin}/v2/billing/checkout`, { method: "POST", headers: account.headers, body: raw })).status, 400);
    }
    assert.equal((await worker.fetch(`${origin}/v2/billing/credits`, {
      method: "POST", headers: { "X-Admin-Key": adminKey, "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId: account.tenantId, amountUsd: 10, refId: "stripe:pi_forged" }),
    })).status, 400);
    assert.equal((await account.billing()).balanceUsd, 0);
  });

  await t.test("paid PI and Checkout deliveries share one durable credit receipt", async () => {
    const account = await tenant();
    const intent = await paid(account.tenantId);
    const session = { id: "cs_paid", livemode: false, mode: "payment", currency: "usd", payment_status: "unpaid", amount_total: 1055, payment_intent: intent.id, metadata: intent.metadata };
    await ok(await post("checkout.session.completed", session));
    assert.equal((await account.billing()).balanceUsd, 0);
    session.payment_status = "paid";
    await ok(await post("checkout.session.completed", session));
    assert.equal((await account.billing()).balanceUsd, 10);
    await ok(await post("payment_intent.succeeded", intent));
    await ok(await post("payment_intent.succeeded", intent));
    await ok(await post("checkout.session.completed", session));
    await ok(await post("checkout.session.async_payment_succeeded", session));
    const state = await account.billing();
    assert.equal(state.balanceUsd, 10);
    assert.deepEqual(state.recent.filter(row => row.refId.startsWith("stripe:" )).map(row => [row.refId, row.kind, row.amountUsd]), [[`stripe:${intent.id}`, "topup", 10]]);
  });

  await t.test("wrong purpose and failed payments do not grant credit; wrong amounts fail", async () => {
    const account = await tenant();
    const intent = await paid(account.tenantId);
    await ok(await post("payment_intent.succeeded", { ...intent, metadata: { ...intent.metadata, purpose: "other-product" } }));
    await ok(await post("payment_intent.payment_failed", intent));
    assert.equal((await post("payment_intent.succeeded", { ...intent, amount_received: 1000 })).status, 502);
    assert.equal((await post("payment_intent.succeeded", { ...intent, metadata: { ...intent.metadata, credit: "10000000.1" } })).status, 502);
    assert.equal((await account.billing()).balanceUsd, 0);
  });

  await t.test("a correctly signed event grants only what Stripe's own record of the payment says", async () => {
    // Holding the webhook secret alone must not mint credit: every grant re-reads the PaymentIntent from Stripe.
    const victim = await tenant();
    const attacker = await tenant();
    const conflict = async (response: Awaited<ReturnType<typeof worker.fetch>>) => {
      assert.equal(response.status, 502, await response.clone().text());
      assert.equal((await response.json() as ObjectData).error.code, "stripe_credit_conflict");
    };
    // 1. A payment Stripe has never seen: the lookup fails and nothing is credited.
    const forged = { id: `pi_${randomUUID().replaceAll("-", "")}`, livemode: false, amount: 1055, amount_received: 1055, currency: "usd",
      status: "succeeded", metadata: { purpose: "agent-runtime-credit", tenant: attacker.tenantId, order: randomUUID(), credit: "10000000" } };
    const lookups = requests.length;
    assert.equal((await post("payment_intent.succeeded", forged)).status, 502);
    assert.deepEqual(requests.slice(lookups).map(req => [req.method, req.path]), [["GET", `/v1/payment_intents/${forged.id}`]]);
    assert.equal((await post("checkout.session.completed", { id: "cs_forged", livemode: false, mode: "payment", currency: "usd",
      payment_status: "paid", amount_total: 1055, payment_intent: forged.id, metadata: forged.metadata })).status, 502);
    // 2. A real payment of another tenant, re-addressed: Stripe's metadata names the payer.
    const real = await paid(victim.tenantId);
    await conflict(await post("payment_intent.succeeded", { ...real, metadata: { ...real.metadata, tenant: attacker.tenantId } }));
    await conflict(await post("checkout.session.completed", { id: "cs_readdressed", livemode: false, mode: "payment", currency: "usd",
      payment_status: "paid", amount_total: 1055, payment_intent: real.id, metadata: { ...real.metadata, tenant: attacker.tenantId } }));
    // 3. A bigger credit claimed for a real payment, with the amounts in the body to match.
    const bigger = { ...real, amount: 105_500, amount_received: 105_500, metadata: { ...real.metadata, credit: "1000000000" } };
    await conflict(await post("payment_intent.succeeded", bigger));
    // 4. A payment Stripe has not collected yet.
    const pending = await paid(attacker.tenantId);
    Object.assign(pending, { status: "processing", amount_received: 0 });
    await conflict(await post("payment_intent.succeeded", { ...pending, status: "succeeded", amount_received: 1055 }));
    await conflict(await post("checkout.session.completed", { id: "cs_pending", livemode: false, mode: "payment", currency: "usd",
      payment_status: "paid", amount_total: 1055, payment_intent: pending.id, metadata: pending.metadata }));
    assert.equal((await attacker.billing()).balanceUsd, 0);
    assert.equal((await victim.billing()).balanceUsd, 0);
    // The genuine events still settle, once.
    await ok(await post("payment_intent.succeeded", real));
    await ok(await post("payment_intent.succeeded", real));
    assert.equal((await victim.billing()).balanceUsd, 10);
    Object.assign(pending, { status: "succeeded", amount_received: 1055 });
    await ok(await post("payment_intent.succeeded", pending));
    assert.equal((await attacker.billing()).balanceUsd, 10);
  });

  await t.test("a payment is credited only to the tenant that started its Checkout order", async () => {
    // Someone holding our Stripe key can create a real, paid PaymentIntent and set its metadata. The tenant it names
    // is credited only if that tenant holds the order, for the same credit.
    const victim = await tenant();
    const attacker = await tenant();
    const conflict = async (response: Awaited<ReturnType<typeof worker.fetch>>) => {
      assert.equal(response.status, 502, await response.clone().text());
      assert.equal((await response.json() as ObjectData).error.code, "stripe_credit_conflict");
    };
    // No order anywhere, and the victim's order re-addressed to the attacker.
    await conflict(await post("payment_intent.succeeded", await paid(attacker.tenantId, null)));
    await conflict(await post("payment_intent.succeeded", await paid(attacker.tenantId, victim.tenantId)));
    const session = async (intent: ObjectData) => ({ id: "cs_x", livemode: false, mode: "payment", currency: "usd", payment_status: "paid",
      amount_total: 1055, payment_intent: intent.id, metadata: intent.metadata });
    await conflict(await post("checkout.session.completed", await session(await paid(attacker.tenantId, null))));
    // The attacker's own order, but for less credit than the payment claims.
    const smaller = await paid(attacker.tenantId, null);
    await worker.fetch(`${origin}/_test/checkout-order?tenant=${attacker.tenantId}&order=${smaller.metadata.order}&credit=5000000`, { method: "POST" });
    await conflict(await post("payment_intent.succeeded", smaller));
    assert.equal((await attacker.billing()).balanceUsd, 0);
    assert.equal((await victim.billing()).balanceUsd, 0);
    // The owner's own purchase settles.
    await ok(await post("payment_intent.succeeded", await paid(victim.tenantId)));
    assert.equal((await victim.billing()).balanceUsd, 10);
  });

  await t.test("full refund debits once even across charge and refund deliveries", async () => {
    const account = await tenant();
    const intent = await paid(account.tenantId);
    await ok(await post("payment_intent.succeeded", intent));
    const refund = { id: "re_full", amount: 1055 };
    const charge = chargeFor(intent, [refund]);
    await ok(await post("charge.refunded", charge));
    await ok(await post("charge.refunded", charge));
    await ok(await post("refund.updated", refund));
    const state = await account.billing();
    assert.equal(state.balanceUsd, 0);
    const rows = state.recent.filter(row => row.kind === "refund");
    assert.deepEqual(rows.map(row => [row.refId, row.amountUsd]), [["stripe:refund:re_full", -10]]);
  });

  await t.test("partial refunds use cumulative rounding, pagination and stable refund IDs", async () => {
    const account = await tenant();
    const intent = await paid(account.tenantId);
    await ok(await post("payment_intent.succeeded", intent));
    const items = [{ id: "re_part1", amount: 211 }, { id: "re_part2", amount: 317 }, { id: "re_part3", amount: 527 }];
    const charge = chargeFor(intent, items);
    refunds.set(charge.id, items.slice(0, 1));
    await ok(await post("charge.refunded", charge));
    assert.equal((await account.billing()).balanceUsd, 8);
    refunds.set(charge.id, items.slice(0, 2));
    await ok(await post("charge.refunded", charge));
    const midway = await account.billing();
    assert.equal(Math.round(midway.balanceUsd * 1e6), 10_000_000 - Math.round(10_000_000 * 528 / 1055));
    refunds.set(charge.id, items);
    const before = requests.length;
    await ok(await post("charge.refunded", charge));
    assert.equal(requests.slice(before).filter(req => req.path === "/v1/refunds").length, 2);
    await ok(await post("charge.refunded", charge));
    const state = await account.billing();
    assert.equal(Math.round(state.balanceUsd * 1e6), 0);
    assert.equal(state.recent.filter(row => row.kind === "refund").length, 3);
    assert.equal(Math.round(state.recent.filter(row => row.kind === "refund").reduce((sum, row) => sum + row.amountUsd, 0) * 1e6), -10_000_000);
  });

  await t.test("lost disputes debit once and do not overlap prior refund credit", async () => {
    const account = await tenant();
    const intent = await paid(account.tenantId);
    await ok(await post("payment_intent.succeeded", intent));
    const refund = { id: "re_overlap", amount: 211 };
    await ok(await post("charge.refunded", chargeFor(intent, [refund])));
    const dispute = { id: "dp_lost", amount: 1055, currency: "usd", payment_intent: intent.id, livemode: false, status: "won" };
    await ok(await post("charge.dispute.closed", dispute));
    assert.equal((await account.billing()).balanceUsd, 8);
    dispute.status = "lost";
    await ok(await post("charge.dispute.closed", dispute));
    await ok(await post("charge.dispute.closed", dispute));
    const state = await account.billing();
    assert.equal(state.balanceUsd, 0);
    assert.deepEqual(state.recent.filter(row => row.refId === "stripe:dispute:dp_lost").map(row => row.amountUsd), [-8]);
  });

  await t.test("a lost du_ dispute reverses the purchase", async () => {
    const account = await tenant();
    const intent = await paid(account.tenantId);
    await ok(await post("payment_intent.succeeded", intent));
    const dispute = { id: "du_lost", amount: 1055, currency: "usd", payment_intent: intent.id, status: "lost" };
    await ok(await post("charge.dispute.closed", dispute));
    const state = await account.billing();
    assert.equal(state.balanceUsd, 0);
    assert.deepEqual(state.recent.filter(row => row.refId === "stripe:dispute:du_lost").map(row => row.amountUsd), [-10]);
  });

  await t.test("two lost disputes on one charge each debit their share once", async () => {
    const account = await tenant();
    const intent = await paid(account.tenantId);
    await ok(await post("payment_intent.succeeded", intent));
    const charge = chargeFor(intent, []);
    const first = { id: "dp_first", charge: charge.id, amount: 211, currency: "usd", payment_intent: intent.id, status: "lost" };
    const second = { ...first, id: "du_second", amount: 422 };
    await ok(await post("charge.dispute.closed", first));
    assert.equal((await account.billing()).balanceUsd, 8);
    await ok(await post("charge.dispute.closed", second));
    await ok(await post("charge.dispute.closed", second));
    await ok(await post("charge.dispute.closed", first));
    const state = await account.billing();
    assert.equal(state.balanceUsd, 4);
    assert.deepEqual(state.recent.filter(row => row.kind === "refund").map(row => [row.refId, row.amountUsd]).sort(),
      [["stripe:dispute:dp_first", -2], ["stripe:dispute:du_second", -4]]);
  });

  await t.test("an unmatched reversal records the Stripe IDs and retries until the credit arrives", async () => {
    const account = await tenant();
    const intent = await paid(account.tenantId);
    const refund = { id: "re_early", amount: 1055 };
    const charge = chargeFor(intent, [refund]);
    const dispute = { id: "du_early", payment_intent: intent.id, currency: "usd", amount: 1055, status: "lost" };
    for (const [type, object, objectId] of [
      ["charge.refunded", charge, refund.id], ["refund.updated", refund, refund.id], ["charge.dispute.closed", dispute, dispute.id],
    ] as const) {
      const eventId = `evt_${type.replaceAll(".", "")}`;
      const response = await deliverEvent(eventId, type, object);
      assert.equal(response.status, 503);
      assert.equal((await response.json() as ObjectData).error.code, "stripe_payment_pending");
      assert.deepEqual(points(response), [["stripe_reversal_unmatched", eventId, type, intent.id, objectId]]);
    }
    assert.equal((await account.billing()).balanceUsd, 0);
    await ok(await post("payment_intent.succeeded", intent));
    const retry = await post("charge.refunded", charge);
    await ok(retry);
    assert.deepEqual(points(retry), []);
    assert.equal((await account.billing()).balanceUsd, 0);
  });

  await t.test("reinstated funds and a won dispute each record one point and acknowledge the event", async () => {
    const account = await tenant();
    const intent = await paid(account.tenantId);
    const dispute = { id: "dp_reinstated", payment_intent: intent.id, amount: 1055, currency: "usd", status: "lost" };
    await ok(await post("payment_intent.succeeded", intent));
    await ok(await post("charge.dispute.closed", dispute));
    const before = await account.billing();
    const requestCount = requests.length;
    for (const [type, object] of [
      ["charge.dispute.funds_reinstated", dispute],
      ["charge.dispute.closed", { ...dispute, status: "won", payment_intent: { id: intent.id } }],
    ] as const) {
      const eventId = `evt_${type.replaceAll(".", "")}`;
      const response = await deliverEvent(eventId, type, object);
      await ok(response);
      assert.deepEqual(await response.json(), { received: true });
      assert.deepEqual(points(response), [["stripe_dispute_reinstated", eventId, type, intent.id, dispute.id]]);
    }
    assert.equal(requests.length, requestCount);
    assert.deepEqual(await account.billing(), before);
  });

  await t.test("credit and reversal storage failures remain retryable without lost or duplicate money", async () => {
    const account = await tenant();
    const intent = await paid(account.tenantId);
    await worker.fetch(`${origin}/_test/fail-credit?tenant=${account.tenantId}`, { method: "POST" });
    assert.equal((await post("payment_intent.succeeded", intent)).status, 500);
    assert.equal((await account.billing()).balanceUsd, 0);
    await ok(await post("payment_intent.succeeded", intent));
    assert.equal((await account.billing()).balanceUsd, 10);
    const charge = chargeFor(intent, [{ id: "re_retry", amount: 1055 }]);
    await worker.fetch(`${origin}/_test/fail-reversal?tenant=${account.tenantId}`, { method: "POST" });
    const failure = await post("charge.refunded", charge);
    assert.equal(failure.status, 500);
    assert.deepEqual(points(failure), []);
    assert.equal((await account.billing()).balanceUsd, 10);
    await ok(await post("charge.refunded", charge));
    await ok(await post("payment_intent.succeeded", intent));
    const state = await account.billing();
    assert.equal(state.balanceUsd, 0);
    assert.equal(state.recent.filter(row => row.kind === "topup").length, 1);
    assert.equal(state.recent.filter(row => row.kind === "refund").length, 1);
  });
});
