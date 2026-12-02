import { WorkerEntrypoint } from "cloudflare:workers";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import app from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

type Json = Record<string, any>;
const sessions = new Map<string, Json>(), intents = new Map<string, Json>();
const charges = new Map<string, Json>();
const customers = new Map<string, string>(), intentKeys = new Map<string, string>();
const requests: { path: string; key: string | null; params: Record<string,string>; method: string }[] = [];
const events: Json[] = [];
let outcomes: Json[] = [];
const id = (prefix: string) => prefix + "_" + crypto.randomUUID().replaceAll("-", "");

export function signedEvent(type: string, object: Json) {
  const body = JSON.stringify({ type, livemode: false, data: { object } });
  const time = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", "whsec_auto_top_up_fixture").update(`${time}.${body}`).digest("hex");
  return new Request("https://billing.test/v2/billing/stripe/webhook", { method: "POST",
    headers: { "stripe-signature": `t=${time},v1=${sig}` }, body });
}

export class StripeServer extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const url = new URL(request.url), path = url.pathname;
    assert.equal(url.hostname, "stripe-fixture.test");
    if (path === "/_state") return Response.json({ requests, events, sessions: [...sessions.values()], intents: [...intents.values()] });
    if (path === "/_outcomes") { outcomes = await request.json(); return Response.json({}); }
    if (path === "/_event") { events.push(await request.json()); return Response.json({}); }
    if (path === "/_newerIntents") {
      const { customer, count } = await request.json() as Json;
      for (let i = 0; i < count; i++) {
        const pi = id("pi");
        intents.set(pi, { id: pi, customer, created: Math.floor(Date.now() / 1000), metadata: { order: id("unrelated") } });
      }
      return Response.json({});
    }
    if (path === "/_session") {
      const { session, status, fingerprint } = await request.json() as Json;
      const saved = sessions.get(session)!;
      if (status) saved.status = status;
      if (fingerprint) (saved.setup_intent ?? saved.payment_intent).payment_method.card.fingerprint = fingerprint;
      return Response.json({});
    }
    if (path === "/_intent") {
      const { intent, status, error } = await request.json() as Json;
      Object.assign(intents.get(intent)!, { status, last_payment_error: error });
      return Response.json({});
    }
    if (path === "/_chargeSnapshot") {
      const { intent } = await request.json() as Json;
      const pi = intents.get(intent)!;
      const charge = { id: id("ch"), payment_intent: pi.id, payment_method_details: { card: pi.payment_method.card } };
      charges.set(charge.id, charge);
      pi.payment_method = null;
      return Response.json(charge);
    }
    const params = Object.fromEntries(new URLSearchParams(new TextDecoder().decode(await request.arrayBuffer()))), key = request.headers.get("idempotency-key");
    requests.push({ path: path + url.search, method: request.method, params, key });
    const metadata = Object.fromEntries(Object.entries(params).filter(([k]) => k.startsWith("metadata[")).map(([k,v]) => [k.slice(9,-1),v]));
    if (path.startsWith("/v1/charges/")) {
      const charge = charges.get(path.split("/").at(-1)!);
      return charge ? Response.json(charge) : Response.json({}, { status: 503 });
    }
    if (path === "/v1/customers") {
      assert.ok(key);
      if (!customers.has(key)) customers.set(key, id("cus"));
      return Response.json({ id: customers.get(key), livemode: false });
    }
    if (path.startsWith("/v1/customers/")) return Response.json({ id: path.split("/").at(-1), deleted: true });
    if (path === "/v1/checkout/sessions") {
      const sessionId = id("cs_test"), pmId = id("pm");
      const pm = { id: pmId, type: "card", customer: params.customer, card: { fingerprint: id("fp"), brand: "visa", last4: "4242", exp_month: 7, exp_year: 2032 } };
      const common = { id: sessionId, livemode: false, mode: params.mode, status: "complete", currency: "usd",
        client_reference_id: params.client_reference_id, customer: params.customer, customer_details: { email: "fixture@example.test" },
        url: `https://checkout.stripe.com/c/pay/${sessionId}`, metadata };
      const total = Number(params["line_items[0][price_data][unit_amount]"]) + Number(params["line_items[1][price_data][unit_amount]"]);
      const session = params.mode === "setup" ? { ...common, setup_intent: { payment_method: pm } } :
        { ...common, payment_status: "paid", amount_total: total, payment_intent: { id: id("pi"), payment_method: pm } };
      if ("payment_intent" in session) intents.set(session.payment_intent.id, { ...session.payment_intent, created: Math.floor(Date.now() / 1000),
        metadata, customer: params.customer, livemode: false, status: "succeeded", amount: total, amount_received: total, currency: "usd" });
      sessions.set(sessionId, session);
      return Response.json(session);
    }
    if (path.startsWith("/v1/checkout/sessions/")) {
      const session = sessions.get(path.split("/").at(-1)!);
      if (session) {
        assert.ok(url.searchParams.getAll("expand[]").includes(`${session.mode === "setup" ? "setup" : "payment"}_intent.payment_method`));
        return Response.json(session);
      }
      return Response.json({ error: { type: "invalid_request_error", code: "resource_missing" } }, { status: 404 });
    }
    if (path.endsWith("/detach")) return Response.json({});
    if (path.endsWith("/cancel")) {
      const pi = intents.get(path.split("/")[3])!;
      const outcome = outcomes.shift() ?? {};
      if (outcome.http) return Response.json({}, { status: outcome.http });
      pi.status = outcome.status ?? "canceled";
      return Response.json(pi);
    }
    if (path === "/v1/payment_intents" && request.method === "GET") {
      const outcome = outcomes.shift() ?? {};
      if (outcome.http) return Response.json({}, { status: outcome.http });
      if (outcome.network) throw new Error("Fixture connection closed");
      const query = url.searchParams;
      assert.equal(query.get("limit"), "100");
      assert.ok(query.get("created[gte]"));
      const matches = [...intents.values()].reverse().filter(pi => pi.customer === query.get("customer") && pi.created >= Number(query.get("created[gte]")));
      const after = query.get("starting_after");
      const start = after ? matches.findIndex(pi => pi.id === after) + 1 : 0;
      if (after) assert.ok(start > 0);
      const data = matches.slice(start, start + 100);
      return Response.json({ data, has_more: start + data.length < matches.length });
    }
    if (path.startsWith("/v1/payment_intents")) {
      const create = path === "/v1/payment_intents";
      const piId = create ? intentKeys.get(key!) ?? id("pi") : path.split("/")[3];
      const outcome = outcomes.shift() ?? {};
      if (outcome.notCreated) return Response.json({}, { status: 503 });
      if (create) {
        const card = [...sessions.values()].map(s => (s.setup_intent ?? s.payment_intent).payment_method)
          .find(pm => pm.id === params.payment_method).card;
        intentKeys.set(key!, piId);
        if (!intents.has(piId)) intents.set(piId, { id: piId, created: Math.floor(Date.now() / 1000), livemode: false, amount: Number(params.amount), amount_received: Number(params.amount),
          customer: params.customer, currency: params.currency, metadata, status: outcome.status ?? "succeeded",
          payment_method: { type: "card", id: params.payment_method, card: { ...card, exp_month: 10, exp_year: 2033 } } });
      }
      const pi = intents.get(piId)!;
      if (outcome.network) throw new Error("Fixture connection closed");
      if (outcome.http) return Response.json({}, { status: outcome.http });
      if (outcome.code || outcome.decline_code) return Response.json({ error: { type: outcome.code === "resource_missing" ? "invalid_request_error" : "card_error",
        code: outcome.code ?? "card_declined", decline_code: outcome.decline_code, payment_intent: { id: piId, status: "requires_payment_method" } } }, { status: 402 });
      pi.status = outcome.status ?? "succeeded";
      if (outcome.race === "webhook") {
        const r = await app.fetch(signedEvent("payment_intent.succeeded", pi), this.env, this.ctx);
        assert.equal(r.status, 200);
      } else if (outcome.race === "old") {
        const stub = this.env.TENANT_DO.get(this.env.TENANT_DO.idFromName(pi.metadata.tenant));
        await stub.addCredits({ amountUsd: Number(pi.metadata.credit) / 1e6, refId: `stripe:${piId}`, kind: "topup" });
      }
      return Response.json(pi);
    }
    throw new Error("Unexpected fixture request");
  }
}
