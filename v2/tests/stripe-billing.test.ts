import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { adminKey, origin, startStripeBilling, webhookPath } from "./helpers/stripe-billing.ts";

type ObjectData = Record<string, any>;

test("Stripe checkout and signed webhook settle through TenantDO", { timeout: 90_000 }, async (t) => {
  const intents = new Map<string, ObjectData>();
  const refunds = new Map<string, ObjectData[]>();
  const disputes = new Map<string, ObjectData>();
  const deniedIntents = new Set<string>();
  let onPaidLookup: (() => Promise<void>) | undefined;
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
      if (data && url.searchParams.has("expand[]")) {
        if (deniedIntents.has(data.id)) return new Response(null, { status: 403 });
        assert.equal(req.headers.get("Stripe-Version"), "2022-11-15");
        assert.deepEqual(url.searchParams.getAll("expand[]").sort(), ["latest_charge.dispute", "latest_charge.refunds"]);
        const charge = data.latest_charge;
        data = { ...data, latest_charge: { id: charge, payment_intent: data.id,
          refunds: { data: refunds.get(charge) ?? [], has_more: false }, dispute: disputes.get(charge) ?? null } };
        await onPaidLookup?.();
      }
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
  const paid = (tenantId: string) => {
    const id = `pi_${randomUUID().replaceAll("-", "")}`;
    const intent = { id, livemode: false, amount: 1055, amount_received: 1055, currency: "usd", status: "succeeded",
      latest_charge: `ch_${randomUUID().replaceAll("-", "")}`,
      metadata: { purpose: "agent-runtime-credit", tenant: tenantId, order: randomUUID(), credit: "10000000" } };
    intents.set(id, intent);
    return intent;
  };
  const chargeFor = (intent: ObjectData, items: ObjectData[]) => {
    const charge = { id: intent.latest_charge, livemode: false, payment_intent: intent.id };
    for (const item of items) Object.assign(item, { charge: charge.id, payment_intent: intent.id, currency: "usd", status: item.status ?? "succeeded" });
    refunds.set(charge.id, items);
    return charge;
  };
  const ok = async (response: Awaited<ReturnType<typeof worker.fetch>>) => assert.equal(response.status, 200, await response.clone().text());
  const loss = (intent: ObjectData, amount = 1055) => ({
    id: "dp_review", status: "lost", payment_intent: intent.id, currency: "usd", amount,
  });
  const pausePaidLookup = () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    onPaidLookup = () => { started.resolve(); return release.promise; };
    return { started: started.promise, finish() { onPaidLookup = undefined; release.resolve(); } };
  };

  await t.test("valid, rotated, invalid and stale signatures; unknown events are no-ops", async () => {
    await ok(await post("future.unknown", {}));
    await ok(await post("future.unknown", {}, raw => `${signature(raw)},v1=${"0".repeat(64)}`));
    await ok(await post("future.unknown", {}, raw => `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)},${signature(raw).split(",")[1]}`));
    assert.equal((await post("future.unknown", {}, () => "t=1,v1=bad")).status, 400);
    assert.equal((await post("future.unknown", {}, raw => signature(raw, Math.floor(Date.now() / 1000) - 301))).status, 400);
    assert.equal((await post("future.unknown", {}, raw => signature(raw, Math.floor(Date.now() / 1000) + 301))).status, 400);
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
    const intent = paid(account.tenantId);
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
    const intent = paid(account.tenantId);
    await ok(await post("payment_intent.succeeded", { ...intent, metadata: { ...intent.metadata, purpose: "other-product" } }));
    await ok(await post("payment_intent.payment_failed", intent));
    assert.equal((await post("payment_intent.succeeded", { ...intent, amount_received: 1000 })).status, 502);
    assert.equal((await post("payment_intent.succeeded", { ...intent, metadata: { ...intent.metadata, credit: "10000000.1" } })).status, 502);
    assert.equal((await account.billing()).balanceUsd, 0);
  });

  await t.test("full refund debits once even across charge and refund deliveries", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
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
    const intent = paid(account.tenantId);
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
    const intent = paid(account.tenantId);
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
    const intent = paid(account.tenantId);
    await ok(await post("payment_intent.succeeded", intent));
    const dispute = { id: "du_lost", amount: 1055, currency: "usd", payment_intent: intent.id, status: "lost" };
    await ok(await post("charge.dispute.closed", dispute));
    const state = await account.billing();
    assert.equal(state.balanceUsd, 0);
    assert.deepEqual(state.recent.filter(row => row.refId === "stripe:dispute:du_lost").map(row => row.amountUsd), [-10]);
  });

  await t.test("two lost disputes on one charge each debit their share once", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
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

  await t.test("paid Checkout nets early succeeded refunds before their redelivery", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
    const charge = chargeFor(intent, [{ id: "re_early", amount: 211 }, { id: "re_second", amount: 211 },
      { id: "re_pending", amount: 211, status: "pending" }]);
    const early = await post("charge.refunded", charge);
    assert.equal(early.status, 503);
    assert.equal((await account.billing()).balanceUsd, 0);
    const before = requests.length;
    await ok(await post("checkout.session.completed", { livemode: false, mode: "payment", payment_status: "paid",
      currency: "usd", amount_total: 1055, payment_intent: intent.id, metadata: intent.metadata }));
    assert.equal((await account.billing()).balanceUsd, 6);
    assert.equal(requests.length - before, 1);
    const points = JSON.parse(early.headers.get("x-test-analytics")!);
    assert.equal(points.length, 1);
    assert.equal(points[0].blobs[0], "stripe_reversal_unmatched");
    for (const id of ["charge.refunded", intent.id, "stripe:refund:re_early"]) assert.ok(points[0].blobs.includes(id));
    await ok(await post("charge.refunded", charge));
    const { balanceUsd, recent } = await account.billing();
    assert.equal(balanceUsd, 6);
    assert.deepEqual(recent.filter(row => row.kind === "refund").map(row => row.refId).sort(),
      ["stripe:refund:re_early", "stripe:refund:re_second"]);
  });

  await t.test("paid PaymentIntent nets an earlier lost dispute before its redelivery", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
    const dispute = { id: "du_early", status: "lost", amount: 1055, currency: "usd",
      payment_intent: intent.id, charge: intent.latest_charge };
    disputes.set(intent.latest_charge, dispute);
    const early = await post("charge.dispute.closed", dispute);
    assert.equal(early.status, 503);
    await ok(await post("payment_intent.succeeded", intent));
    assert.equal((await account.billing()).balanceUsd, 0);
    const points = JSON.parse(early.headers.get("x-test-analytics")!);
    assert.equal(points.length, 1);
    for (const id of ["stripe_reversal_unmatched", "charge.dispute.closed", intent.id, "stripe:dispute:du_early"]) {
      assert.ok(points[0].blobs.includes(id));
    }
    await ok(await post("charge.dispute.closed", dispute));
    const { balanceUsd, recent } = await account.billing();
    assert.equal(balanceUsd, 0);
    assert.deepEqual(recent.map(row => row.refId).sort(), [`stripe:${intent.id}`, "stripe:dispute:du_early"].sort());
  });

  await t.test("failed credit-time reversal retries the debit without a second topup", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
    chargeFor(intent, [{ id: "re_creditretry", amount: 1055 }]);
    await account.failNext("reversal");
    assert.equal((await post("payment_intent.succeeded", intent)).status, 503);
    assert.equal((await account.billing()).balanceUsd, 10);
    await ok(await post("payment_intent.succeeded", intent));
    const { balanceUsd, recent } = await account.billing();
    assert.equal(balanceUsd, 0);
    assert.deepEqual(recent.map(row => row.refId).sort(), [`stripe:${intent.id}`, "stripe:refund:re_creditretry"].sort());
  });

  for (const event of ["charge.dispute.funds_reinstated", "charge.dispute.closed"]) {
    await t.test(`${event} restores the actual dispute debit once`, async () => {
      const account = await tenant();
      const intent = paid(account.tenantId);
      await ok(await post("payment_intent.succeeded", intent));
      await ok(await post("charge.refunded", chargeFor(intent, [{ id: "re_prior", amount: 211 }])));
      const dispute = { id: "dp_restore", status: "lost", amount: 1055, payment_intent: intent.id, currency: "usd" };
      await ok(await post("charge.dispute.closed", dispute));
      assert.equal((await account.billing()).balanceUsd, 0);
      if (event === "charge.dispute.closed") {
        dispute.status = "won";
        await account.failNext("receipt");
        assert.equal((await post(event, dispute)).status, 503);
      }
      const restored = { ...dispute, balance_transactions: [{ amount: 1055, currency: "usd" }] };
      await ok(await post(event, restored));
      await ok(await post(event, restored));
      await ok(await post("charge.dispute.closed", { ...dispute, status: "won" }));
      const { balanceUsd, recent } = await account.billing();
      assert.equal(balanceUsd, 8);
      assert.deepEqual(recent.filter(row => row.refId === "stripe:restore:dp_restore").map(row => row.amountUsd), [8]);
    });
  }

  await t.test("won dispute without a loss receipt leaves the ledger alone", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
    const dispute = { id: "du_won", status: "won", payment_intent: intent.id, amount: 1055, currency: "usd" };
    disputes.set(intent.latest_charge, dispute);
    await ok(await post("payment_intent.succeeded", intent));
    await ok(await post("charge.dispute.closed", dispute));
    await ok(await post("charge.dispute.funds_reinstated", dispute));
    const { balanceUsd, recent } = await account.billing();
    assert.equal(balanceUsd, 10);
    assert.deepEqual(recent.map(row => row.refId), [`stripe:${intent.id}`]);
  });

  await t.test("a refund after reinstatement can reverse the restored credit", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
    await ok(await post("payment_intent.succeeded", intent));
    const dispute = { id: "dp_reinstated", status: "lost", payment_intent: intent.id, amount: 1055, currency: "usd" };
    await ok(await post("charge.dispute.closed", dispute));
    await ok(await post("charge.dispute.funds_reinstated", { ...dispute, status: "won" }));
    assert.equal((await account.billing()).balanceUsd, 10);
    const charge = chargeFor(intent, [{ id: "re_afterrestore", amount: 1055 }]);
    await ok(await post("charge.refunded", charge));
    await ok(await post("charge.dispute.closed", dispute));
    assert.equal((await account.billing()).balanceUsd, 0);
  });

  await t.test("a still-lost dispute returns only reinstated principal after overlapping refunds", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
    const dispute = loss(intent);
    await ok(await post("payment_intent.succeeded", intent));
    await ok(await post("charge.refunded", chargeFor(intent, [{ id: "re_partial", amount: 211 }])));
    await ok(await post("charge.dispute.closed", dispute));
    const reinstate = (cents: number) => post("charge.dispute.funds_reinstated", { ...dispute, balance_transactions: [
      { amount: -1055, currency: "usd" }, { amount: cents, currency: "usd", net: cents + 1500 },
    ] });
    for (const [cents, balance] of [[211, 0], [422, 2], [422, 2], [211, 2]]) {
      await ok(await reinstate(cents));
      assert.equal((await account.billing()).balanceUsd, balance);
    }
    await ok(await post("charge.dispute.closed", { ...dispute, status: "won" }));
    await ok(await reinstate(211));
    assert.equal((await account.billing()).balanceUsd, 8);
  });

  await t.test("a refund capped by a lost dispute remains effective after the win", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
    const dispute = loss(intent);
    await ok(await post("payment_intent.succeeded", intent));
    await ok(await post("charge.dispute.closed", dispute));
    const charge = chargeFor(intent, [{ id: "re_capped", amount: 1055 }]);
    for (let delivery = 0; delivery < 2; delivery++) {
      await ok(await post("charge.refunded", charge));
      await ok(await post("charge.dispute.closed", { ...dispute, status: "won" }));
      assert.equal((await account.billing()).balanceUsd, 0);
    }
  });

  await t.test("a rolled-back TenantDO can refund a restored purchase", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
    const dispute = loss(intent);
    await ok(await post("payment_intent.succeeded", intent));
    await ok(await post("charge.dispute.closed", dispute));
    await ok(await post("charge.dispute.closed", { ...dispute, status: "won" }));
    const refund = { id: "re_legacy", amount: 1055 };
    chargeFor(intent, [refund]);
    await ok(await worker.fetch(`${origin}/_test/legacy-refund?tenant=${account.tenantId}&intent=${intent.id}`, { method: "POST" }));
    await ok(await post("refund.updated", refund));
    assert.equal((await account.billing()).balanceUsd, 0);
  });

  await t.test("a delayed paid lookup cannot debit a loss after both win notifications", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
    const dispute = loss(intent, 844);
    disputes.set(intent.latest_charge, dispute);
    assert.equal((await post("charge.dispute.closed", dispute)).status, 503);
    const pause = pausePaidLookup();
    const delivery = post("payment_intent.succeeded", intent);
    try {
      await pause.started;
      const won = { ...dispute, status: "won" };
      disputes.set(intent.latest_charge, won);
      await ok(await post("charge.dispute.closed", won));
      await ok(await post("charge.dispute.funds_reinstated", won));
    } finally { pause.finish(); }
    const response = await delivery;
    assert.ok([200, 503].includes(response.status));
    await ok(await post("payment_intent.succeeded", intent));
    assert.equal((await account.billing()).balanceUsd, 10);
  });

  await t.test("the purchase is durable while its optional Stripe lookup is pending", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
    const pause = pausePaidLookup();
    const delivery = post("payment_intent.succeeded", intent);
    try {
      await pause.started;
      assert.equal((await account.billing()).balanceUsd, 10);
    } finally {
      pause.finish();
      await ok(await delivery);
    }
  });

  await t.test("Ops counts reinstated funds as purchased credit and offsets dated refunds", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
    const dispute = loss(intent);
    await ok(await post("payment_intent.succeeded", intent));
    await ok(await post("charge.dispute.closed", dispute));
    await ok(await post("charge.dispute.closed", { ...dispute, status: "won" }));
    const response = await worker.fetch(`${origin}/_test/revenue?tenant=${account.tenantId}`);
    await ok(response);
    const report = await response.json() as import("../../shared/ops-types.ts").AdminRevenue;
    assert.equal(report.tiles.outstanding_free, 0);
    assert.equal(report.tiles.outstanding_purchased, 10_000_000);
    assert.equal(report.tiles.paying_accounts, 1);
    assert.equal(report.tiles.revenue.current, 10_000_000);
    assert.equal(report.tiles.refunds.current, 0);
    assert.equal(report.daily.reduce((n, day) => n + day.purchases, 0), 1);
    assert.equal(report.daily.reduce((n, day) => n + day.refunds, 0), 0);
    assert.equal(report.monthly.at(-1)!.refunds, 0);
  });

  await t.test("Stripe permission failure at credit time still grants the original purchase once", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
    chargeFor(intent, [{ id: "re_denied", amount: 1055 }]);
    deniedIntents.add(intent.id);
    const before = requests.length;
    await ok(await post("payment_intent.succeeded", intent));
    await ok(await post("payment_intent.succeeded", intent));
    assert.equal(requests.length - before, 2);
    const { balanceUsd, recent } = await account.billing();
    assert.equal(balanceUsd, 10);
    assert.deepEqual(recent.map(row => row.refId), [`stripe:${intent.id}`]);
  });

  await t.test("credit and reversal storage failures remain retryable without lost or duplicate money", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
    await account.failNext("credit");
    assert.equal((await post("payment_intent.succeeded", intent)).status, 500);
    assert.equal((await account.billing()).balanceUsd, 0);
    await ok(await post("payment_intent.succeeded", intent));
    assert.equal((await account.billing()).balanceUsd, 10);
    const charge = chargeFor(intent, [{ id: "re_retry", amount: 1055 }]);
    await account.failNext("reversal");
    assert.equal((await post("charge.refunded", charge)).status, 500);
    assert.equal((await account.billing()).balanceUsd, 10);
    await ok(await post("charge.refunded", charge));
    await ok(await post("payment_intent.succeeded", intent));
    const state = await account.billing();
    assert.equal(state.balanceUsd, 0);
    assert.equal(state.recent.filter(row => row.kind === "topup").length, 1);
    assert.equal(state.recent.filter(row => row.kind === "refund").length, 1);
  });
});
