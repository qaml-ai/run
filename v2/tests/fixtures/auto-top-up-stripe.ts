import { WorkerEntrypoint } from "cloudflare:workers";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import app from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

type Json = Record<string, any>;
const sessions = new Map<string, Json>(), intents = new Map<string, Json>();
const lateIntents = new Map<string, Json>();
const charges = new Map<string, Json>();
let disputes: Json[] = [];
const customers = new Set<string>();
const cache = new Map<string, { signature: string; response: Promise<{ status: number; body: string; headers: Record<string, string> }> }>();
const faults = new Map<string, Json[]>();
const networkFailure = () => new Response(null, { headers: { "x-fixture-network-error": "1" } });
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
    if (path === "/_faults") {
      const { path, outcomes } = await request.json() as Json;
      faults.set(path, outcomes);
      return Response.json({});
    }
    if (path === "/_deleteCustomer") {
      customers.delete((await request.json() as Json).customer);
      return Response.json({});
    }
    if (path === "/_outcomes") { outcomes = await request.json(); return Response.json({}); }
    if (path === "/_disputes") { disputes = await request.json(); return Response.json({}); }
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
      const { session, status, fingerprint, expYear, last4, methodCustomer } = await request.json() as Json;
      const saved = sessions.get(session)!;
      if (status) {
        saved.status = status;
        if (saved.payment_intent) {
          saved.payment_status = status === "complete" ? "paid" : "unpaid";
          const pi = intents.get(saved.payment_intent.id)!;
          pi.status = status === "complete" ? "succeeded" : "requires_payment_method";
          pi.amount_received = status === "complete" ? pi.amount : 0;
        }
      }
      const method = (saved.setup_intent ?? saved.payment_intent).payment_method;
      if (methodCustomer !== undefined) method.customer = methodCustomer;
      const card = method.card;
      if (fingerprint !== undefined) card.fingerprint = fingerprint;
      if (expYear) card.exp_year = expYear;
      if (last4) card.last4 = last4;
      return Response.json({});
    }
    if (path === "/_lateIntent") {
      const { order } = await request.json() as Json;
      const pi = lateIntents.get(order)!;
      intents.set(pi.id, pi);
      lateIntents.delete(order);
      return Response.json(pi);
    }
    if (path === "/_intent") {
      const { intent, status, error } = await request.json() as Json;
      const pi = intents.get(intent)!;
      Object.assign(pi, { status, amount_received: status === "succeeded" ? pi.amount : 0, last_payment_error: error });
      return Response.json({});
    }
    if (path === "/_chargeSnapshot") {
      const { intent, replacementFingerprint, missingFingerprint } = await request.json() as Json;
      const pi = intents.get(intent)!;
      const charge = { id: id("ch"), payment_intent: pi.id, payment_method_details: { card: { ...pi.payment_method.card } } };
      charges.set(charge.id, charge);
      pi.latest_charge = charge.id;
      if (missingFingerprint) charge.payment_method_details.card.fingerprint = null;
      if (replacementFingerprint) pi.payment_method.card.fingerprint = replacementFingerprint;
      else pi.payment_method = null;
      return Response.json(charge);
    }
    const form = new URLSearchParams(await request.text());
    form.sort();
    const params = Object.fromEntries(form), key = request.headers.get("idempotency-key");
    requests.push({ path: path + url.search, method: request.method, params, key });
    const signature = JSON.stringify([request.method, path + url.search, form.toString()]);
    const cached = key && cache.get(key);
    if (cached) {
      if (cached.signature !== signature) return Response.json({ error: { type: "idempotency_error" } }, { status: 400 });
      const { body, status, headers } = await cached.response;
      return new Response(body, { status, headers });
    }
    const outcome = faults.get(path + url.search)?.shift() ??
      ((path.startsWith("/v1/payment_intents")) ? outcomes.shift() : undefined) ?? {};
    if (outcome.networkBefore) return networkFailure();
    if (outcome.http === 403) return Response.json({ error: { type: "invalid_request_error", code: "permission_denied" } }, { status: 403 });
    if (outcome.http === 429) return Response.json({}, { status: 429 });
    if (path === "/v1/checkout/sessions" && params.expires_at &&
        Number(params.expires_at) < Math.floor((Date.now() + (outcome.elapsedMs ?? 0)) / 1000) + 1800) {
      return Response.json({ error: { type: "invalid_request_error", param: "expires_at",
        message: "The `expires_at` timestamp must be at least 30 minutes from now." } }, { status: 400 });
    }
    const execute = async () => {
      if (path === "/v1/disputes" && request.method === "GET") {
        const since = Number(url.searchParams.get("created[gte]"));
        const matches = disputes.filter(d => d.created >= since);
        const cursor = url.searchParams.get("starting_after");
        const start = cursor ? matches.findIndex(d => d.id === cursor) + 1 : 0;
        if (cursor) assert.ok(start > 0);
        const limit = Number(url.searchParams.get("limit"));
        assert.ok(Number.isInteger(limit) && limit >= 1 && limit <= 100);
        return Response.json({ data: matches.slice(start, start + limit), has_more: start + limit < matches.length });
      }
      const metadata = Object.fromEntries(Object.entries(params).filter(([k]) => k.startsWith("metadata[")).map(([k,v]) => [k.slice(9,-1),v]));
      if (outcome.assertHold) {
        const stub = this.env.TENANT_DO.getByName(metadata.tenant) as unknown as { holds(): Promise<Json[]> };
        assert.ok((await stub.holds()).some(h => !h.session_id && (!metadata.order || metadata.order === h.order_id)));
      }
      if (path.startsWith("/v1/charges/")) {
        if (outcome.http) return Response.json({}, { status: outcome.http });
        const charge = charges.get(path.split("/").at(-1)!);
        return charge ? Response.json(charge) : Response.json({}, { status: 503 });
      }
      if (path === "/v1/customers" && request.method === "POST") {
        assert.ok(key);
        const customer = id("cus");
        customers.add(customer);
        return Response.json({ id: customer, livemode: false });
      }
      if (path.startsWith("/v1/customers/")) return Response.json({ id: path.split("/").at(-1), deleted: !customers.has(path.split("/").at(-1)!) });
      if (path === "/v1/checkout/sessions" && request.method === "POST") {
        if (params.customer && (!customers.has(params.customer) || outcome.missingCustomer)) {
          return Response.json({ error: { type: "invalid_request_error", code: "resource_missing", param: "customer" } }, { status: 400 });
        }
        if (outcome.http) return Response.json({}, { status: outcome.http });
        const sessionId = id("cs_test"), pmId = id("pm");
        const pm = { id: pmId, type: "card", customer: params.customer, card: { fingerprint: id("fp"), brand: "visa", last4: "4242", exp_month: 7, exp_year: 2032 } };
        const common = { id: sessionId, livemode: false, mode: params.mode, status: "open", currency: "usd",
          client_reference_id: params.client_reference_id, customer: params.customer, customer_details: { email: "fixture@example.test" },
          url: `https://checkout.stripe.com/c/pay/${sessionId}`, metadata };
        const total = Number(params["line_items[0][price_data][unit_amount]"]) + Number(params["line_items[1][price_data][unit_amount]"]);
        const session = params.mode === "setup" ? { ...common, setup_intent: { payment_method: pm } } :
          { ...common, payment_status: "unpaid", amount_total: total, payment_intent: { id: id("pi"), payment_method: pm } };
        if ("payment_intent" in session) intents.set(session.payment_intent.id, { ...session.payment_intent, created: Math.floor(Date.now() / 1000),
          metadata, customer: params.customer, livemode: false, status: "requires_payment_method", amount: total, amount_received: 0, currency: "usd" });
        sessions.set(sessionId, session);
        return Response.json(session);
      }
      if (path.startsWith("/v1/checkout/sessions/")) {
        const session = sessions.get(path.split("/").at(-1)!);
        if (session) {
          if (outcome.http) return Response.json({}, { status: outcome.http });
          if (!url.search) return Response.json({ ...session, payment_intent: session.payment_intent?.id });
          assert.ok(url.searchParams.getAll("expand[]").includes(`${session.mode === "setup" ? "setup" : "payment"}_intent.payment_method`));
          return Response.json(session);
        }
        return Response.json({ error: { type: "invalid_request_error", code: "resource_missing" } }, { status: 404 });
      }
      if (path.endsWith("/detach")) return Response.json({}, { status: outcome.http ?? 200 });
      if (path.endsWith("/cancel") && request.method === "POST") {
        const pi = intents.get(path.split("/")[3])!;
        if (outcome.http) return Response.json({}, { status: outcome.http });
        pi.status = outcome.status ?? "canceled";
        return Response.json(pi);
      }
      if (path === "/v1/payment_intents" && request.method === "GET") {
        if (outcome.http) return Response.json({}, { status: outcome.http });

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
        const piId = create ? id("pi") : path.split("/")[3];
        if (outcome.missingParam) {
          if (outcome.completeSetup) {
            const completed = await app.fetch(signedEvent("checkout.session.completed", sessions.get(outcome.completeSetup)!), this.env, this.ctx);
            assert.equal(completed.status, 200);
          }
          return Response.json({ error: { type: "invalid_request_error", code: "resource_missing", param: outcome.missingParam } }, { status: 400 });
        }
        if (outcome.notCreated) return Response.json({}, { status: 503 });
        if (create) {
          const card = [...sessions.values()].map(s => (s.setup_intent ?? s.payment_intent).payment_method)
            .find(pm => pm.id === params.payment_method).card;
          if (!intents.has(piId)) intents.set(piId, { id: piId, created: Math.floor(Date.now() / 1000), livemode: false, amount: Number(params.amount), amount_received: (!outcome.status || outcome.status === "succeeded") ? Number(params.amount) : 0,
            customer: params.customer, currency: params.currency, metadata, status: outcome.status ?? "succeeded",
            payment_method: { type: "card", id: params.payment_method, card: { ...card, exp_month: 10, exp_year: 2033 } } });
        }
        const pi = intents.get(piId)!;
        if (create && outcome.late) {
          lateIntents.set(metadata.order, pi);
          intents.delete(pi.id);
          return Response.json({}, { status: 500 });
        }

        if (outcome.http) return Response.json({}, { status: outcome.http });
        if (request.method === "GET") {
          const response = Response.json(url.search ? pi : { ...pi, payment_method: pi.payment_method?.id ?? null });
          if (outcome.race === "reviewAlarm") {
            const tenant = this.env.TENANT_DO.getByName(pi.metadata.tenant) as unknown as { tick(): Promise<void> };
            await tenant.tick();
          }
          return response;
        }
        if (outcome.code || outcome.decline_code) {
          pi.status = "requires_payment_method";
          pi.amount_received = 0;
          pi.last_payment_error = { code: outcome.code, decline_code: outcome.decline_code };
          return Response.json({ error: { type: outcome.code === "resource_missing" ? "invalid_request_error" : "card_error",
          code: outcome.code ?? "card_declined", decline_code: outcome.decline_code, payment_intent: pi } }, { status: 402 });
        }
        pi.status = outcome.status ?? "succeeded";
        pi.amount_received = pi.status === "succeeded" ? pi.amount : 0;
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
    };
    const response = execute().then(async r => {
      const headers = new Headers(r.headers);
      if (r.status >= 500) headers.set("Request-Id", outcome.requestId ?? id("req"));
      return { status: r.status, body: await r.text(), headers: Object.fromEntries(headers) };
    });
    if (key && request.method === "POST") cache.set(key, { signature, response });
    const result = await response;
    return outcome.network ? networkFailure() : new Response(result.body, { status: result.status, headers: result.headers });
  }
}
