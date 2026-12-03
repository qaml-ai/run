import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

type ObjectData = Record<string, any>;
const signingSecret = "whsec_stripe_billing_fixture";
const origin = "https://stripe-billing.test";
const webhookPath = "/v2/billing/stripe/webhook";
const signature = (raw: string, timestamp = Math.floor(Date.now() / 1000)) =>
  `t=${timestamp},v1=${createHmac("sha256", signingSecret).update(`${timestamp}.${raw}`).digest("hex")}`;

test("Stripe checkout and signed webhook settle through TenantDO", { timeout: 90_000 }, async (t) => {
  const intents = new Map<string, ObjectData>();
  const refunds = new Map<string, ObjectData[]>();
  const requests: Array<{ method: string; path: string; params: URLSearchParams; idempotencyKey?: string }> = [];
  let failNextCheckout = false;
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    requests.push({ method: req.method ?? "GET", path: url.pathname, params, idempotencyKey: req.headers["idempotency-key"] as string | undefined });
    let data: ObjectData | undefined;
    if (url.pathname === "/v1/checkout/sessions" && req.method === "POST") {
      if (failNextCheckout) {
        failNextCheckout = false;
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Synthetic checkout failure" } }));
        return;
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
    res.writeHead(data ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data ?? { error: { message: "No fixture for request" } }));
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const mockOrigin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const dir = mkdtempSync(join(tmpdir(), "camelrun-stripe-billing-"));
  const indexEntry = fileURLToPath(new URL("../worker/src/index.ts", import.meta.url));
  const wrapperPath = join(dir, "wrapper.ts");
  writeFileSync(wrapperPath, `
import app, { AgentDO, VoiceCallDO, TenantDO as BaseTenantDO } from ${JSON.stringify(indexEntry)};
export { AgentDO, VoiceCallDO };
const nativeFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.hostname === "api.stripe.com") return nativeFetch(new Request(${JSON.stringify(mockOrigin)} + url.pathname + url.search, request));
  return nativeFetch(request);
}) as typeof fetch;
export class TenantDO extends BaseTenantDO {
  private creditFailures = 0;
  private reversalFailures = 0;
  failNextCredits(count: number): void { this.creditFailures = count; }
  failNextReversals(count: number): void { this.reversalFailures = count; }
  override async addCredits(input: Parameters<BaseTenantDO["addCredits"]>[0]) {
    if (this.creditFailures-- > 0) throw new Error("Synthetic credit storage failure");
    return super.addCredits(input);
  }
  override async reverseStripeCredit(input: Parameters<BaseTenantDO["reverseStripeCredit"]>[0]) {
    if (this.reversalFailures-- > 0) throw new Error("Synthetic reversal storage failure");
    return super.reverseStripeCredit(input);
  }
}
export default {
  ...app,
  async fetch(request: Request, env: Record<string, any>, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/_test/fail-credit" || url.pathname === "/_test/fail-reversal") {
      const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(url.searchParams.get("tenant")));
      if (url.pathname.endsWith("fail-credit")) await stub.failNextCredits(1);
      else await stub.failNextReversals(1);
      return new Response(null, { status: 204 });
    }
    if (request.headers.get("x-test-wrong-key") === "1") env = { ...env, STRIPE_SECRET_KEY: "sk_live_fixture_wrong_mode" };
    if (request.headers.get("x-test-no-webhook") === "1") env = { ...env, STRIPE_WEBHOOK_SECRET: undefined };
    return app.fetch(request, env, ctx);
  },
};
`);
  const config = join(dir, "wrangler.json");
  const adminKey = "stripe-fixture-admin";
  writeFileSync(config, JSON.stringify({
    name: "stripe-billing-test", main: wrapperPath, compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: adminKey, VAULT_SECRET: "stripe-fixture-vault-secret-32b!!", STRIPE_MODE: "test",
      STRIPE_SECRET_KEY: "sk_test_stripe_billing_fixture", STRIPE_WEBHOOK_SECRET: signingSecret,
      STRIPE_BILLING_URL: `${origin}/console/billing` },
    r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "stripe-test-bucket" }],
    durable_objects: { code_update_strategy: { mode: "deferred", max_delay: 86400 }, bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" },
      { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
    ] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const tenant = async (initialCreditsUsd = 0) => {
    const res = await worker.fetch(`${origin}/v2/tenants`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Key": adminKey },
      body: JSON.stringify({ name: "Stripe fixture", initialCreditsUsd }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    const { tenantId, apiKey } = await res.json() as { tenantId: string; apiKey: string };
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    return {
      tenantId, headers,
      checkout: (body: ObjectData, extra: Record<string, string> = {}) => worker.fetch(`${origin}/v2/billing/checkout`, {
        method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body),
      }),
      billing: async () => {
        const response = await worker.fetch(`${origin}/v2/billing`, { headers });
        assert.equal(response.status, 200);
        return response.json() as Promise<{ balanceUsd: number; recent: Array<{ refId: string; kind: string; amountUsd: number }> }>;
      },
    };
  };
  const post = async (type: string, object: ObjectData, customSignature?: (raw: string) => string, live = false) => {
    const raw = JSON.stringify({ id: `evt_${randomUUID().replaceAll("-", "")}`, type, livemode: live, data: { object } });
    return worker.fetch(`${origin}${webhookPath}`, {
      method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": customSignature?.(raw) ?? signature(raw) }, body: raw,
    });
  };
  const paid = (tenantId: string, order: string = randomUUID()) => {
    const id = `pi_${randomUUID().replaceAll("-", "")}`;
    const intent = { id, livemode: false, amount: 1055, amount_received: 1055, currency: "usd", status: "succeeded",
      metadata: { purpose: "agent-runtime-credit", tenant: tenantId, order, credit: "10000000" } };
    intents.set(id, intent);
    return intent;
  };
  const chargeFor = (intent: ObjectData, items: ObjectData[]) => {
    const charge = { id: `ch_${randomUUID().replaceAll("-", "")}`, livemode: false, payment_intent: intent.id };
    for (const item of items) Object.assign(item, { charge: charge.id, payment_intent: intent.id, currency: "usd", status: "succeeded" });
    refunds.set(charge.id, items);
    return charge;
  };
  const ok = async (response: Awaited<ReturnType<typeof worker.fetch>>) => assert.equal(response.status, 200, await response.clone().text());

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

  await t.test("a redelivered refund cannot debit another tenant after the payment metadata changes", async () => {
    const account = await tenant();
    const other = await tenant(10);
    await ok(await other.checkout({ amountUsd: 10 }));
    await ok(await account.checkout({ amountUsd: 10 }));
    const intent = paid(account.tenantId, requests.at(-1)!.params.get("metadata[order]")!);
    await ok(await post("payment_intent.succeeded", intent));
    const charge = chargeFor(intent, [{ id: "re_rerouted", amount: 1055 }]);
    await ok(await post("charge.refunded", charge));
    assert.equal((await account.billing()).balanceUsd, 0);

    intent.metadata.tenant = other.tenantId;
    const redelivery = await post("charge.refunded", charge);
    assert.equal((await other.billing()).balanceUsd, 10);
    assert.equal(redelivery.status, 503);
  });

  await t.test("an early refund preserves existing credit and settles once with its top-up", async () => {
    const account = await tenant(5);
    await ok(await account.checkout({ amountUsd: 10 }));
    const intent = paid(account.tenantId, requests.at(-1)!.params.get("metadata[order]")!);
    const charge = chargeFor(intent, [{ id: "re_early", amount: 1055 }]);
    await ok(await post("charge.refunded", charge));
    const pending = await account.billing();
    assert.equal(pending.balanceUsd, 5);
    assert.equal(pending.recent.filter(row => row.kind === "refund").length, 0);

    await ok(await post("payment_intent.succeeded", intent));
    const settled = await account.billing();
    assert.equal(settled.balanceUsd, 5);
    assert.deepEqual(settled.recent.filter(row => row.kind === "refund").map(row => [row.refId, row.amountUsd]), [["stripe:refund:re_early", -10]]);
    await ok(await post("charge.refunded", charge));
    await ok(await post("payment_intent.succeeded", intent));
    assert.equal((await account.billing()).balanceUsd, 5);
  });

  await t.test("credit and reversal storage failures remain retryable without lost or duplicate money", async () => {
    const account = await tenant();
    const intent = paid(account.tenantId);
    await worker.fetch(`${origin}/_test/fail-credit?tenant=${account.tenantId}`, { method: "POST" });
    assert.equal((await post("payment_intent.succeeded", intent)).status, 500);
    assert.equal((await account.billing()).balanceUsd, 0);
    await ok(await post("payment_intent.succeeded", intent));
    assert.equal((await account.billing()).balanceUsd, 10);
    const charge = chargeFor(intent, [{ id: "re_retry", amount: 1055 }]);
    await worker.fetch(`${origin}/_test/fail-reversal?tenant=${account.tenantId}`, { method: "POST" });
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
