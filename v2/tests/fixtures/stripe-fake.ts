import assert from "node:assert/strict";
import { createServer } from "node:http";

export type Data = Record<string, any>;
export const outcomes = ["succeed", "decline", "authentication", "expired", "500-after", "500-before",
  "drop-success", "drop-failure", "drop-before", "500-late", "processing", "cancel-fails"] as const;
type Outcome = typeof outcomes[number];
type Reply = { status: number; body: Data };
const ok = (body: Data): Reply => ({ status: 200, body });

class SetupGate {
  private gate?: { arrived(): void; release: Promise<void> };
  /** Holds the next card setup page's creation until released. */
  holdSetup() {
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    this.gate = { arrived: arrived.resolve, release: release.promise };
    return { arrived: arrived.promise, release: release.resolve };
  }
  async waitForSetupRelease() {
    const gate = this.gate;
    this.gate = undefined;
    gate?.arrived();
    await gate?.release;
  }
}

class ChargeScenario {
  outcome: Outcome = "succeed";
  onCreate?: (p: URLSearchParams, replay: boolean) => Promise<void>;
  private gate?: { arrived(): void; release: Promise<void> };
  hold() {
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    this.gate = { arrived: arrived.resolve, release: release.promise };
    return { arrived: arrived.promise, release: release.resolve };
  }
  async waitForRelease() {
    const gate = this.gate;
    this.gate = undefined;
    gate?.arrived();
    await gate?.release;
  }
}

export class StripeFake extends ChargeScenario {
  readonly intents = new Map<string, Data>();
  readonly sessions = new Map<string, Data>();
  readonly customers = new Set<string>();
  readonly refunds = new Map<string, Data[]>();
  readonly creates: URLSearchParams[] = [];
  readonly cache = new Map<string, { request: string; reply: Reply }>();
  listError = false;
  private readonly hiddenOnce = new Set<string>();
  private readonly failedCancel = new Set<string>();
  cancelReply?: Reply;
  changeCreateReply?: (reply: Reply) => Reply;
  private sequence = 0;
  private lastError?: unknown;
  private scenarios = new Map<string, ChargeScenario>();
  readonly setupGate = new SetupGate();

  scenario(tenant: string) {
    const controls = new ChargeScenario();
    this.scenarios.set(tenant, controls);
    return controls;
  }

  check() { if (this.lastError) throw this.lastError; }

  complete(id: string, last4 = "4242") {
    const session = this.sessions.get(id)!;
    session.status = "complete";
    session.setup_intent = { status: "succeeded", payment_method: {
      id: `pm_${++this.sequence}`, type: "card", card: { brand: "visa", last4 },
    } };
  }

  private create(p: URLSearchParams, outcome: Outcome): Reply {
    const error = { status: 500, body: { error: { type: "api_error" } } };
    if (outcome === "500-before" || outcome === "drop-before") return error;
    const fail = ["decline", "expired", "authentication", "drop-failure", "cancel-fails"].includes(outcome);
    const metadata = Object.fromEntries(["order", "tenant", "purpose", "credit", "auto_top_up"].map(k => [k, p.get(`metadata[${k}]`)]));
    const pi = { id: `pi_${++this.sequence}`, status: fail ? "requires_payment_method" : outcome === "processing" ? "processing" : "succeeded", livemode: false,
      customer: p.get("customer"), payment_method: p.get("payment_method"), metadata, created: Math.floor(Date.now() / 1000),
      currency: p.get("currency"), amount: Number(p.get("amount")), amount_received: fail || outcome === "processing" ? 0 : Number(p.get("amount")) };
    this.intents.set(pi.id, pi);
    if (outcome === "500-late") this.hiddenOnce.add(pi.id);
    if (outcome === "cancel-fails") this.failedCancel.add(pi.id);
    if (outcome === "500-after" || outcome === "500-late") return error;
    if (!fail) return ok(pi);
    return { status: 402, body: { error: { type: "card_error", payment_intent: pi,
      code: outcome === "expired" ? "expired_card" : outcome === "authentication" ? "authentication_required" : "card_declined" } } };
  }

  private route(method: string, url: URL, p: URLSearchParams, outcome: Outcome): Reply {
    const [, , resource, id, suffix] = url.pathname.split("/");
    if (resource === "customers") {
      const customer = `cus_${++this.sequence}`;
      this.customers.add(customer);
      return ok({ id: customer, livemode: false });
    }
    if (resource === "checkout" && id === "sessions") {
      if (method === "GET") {
        assert.equal(url.searchParams.get("expand[]"), "setup_intent.payment_method");
        if (this.sessions.has(suffix)) return ok(this.sessions.get(suffix)!);
      } else {
        assert.equal(p.get("mode"), "setup");
        assert.equal(p.get("currency"), "usd");
        assert.equal(p.get("payment_method_types[0]"), "card");
        assert.equal(p.get("metadata[purpose]"), "auto-top-up-card");
        assert.ok(this.customers.has(p.get("customer")!));
        const sessionId = `cs_test_${++this.sequence}`;
        const session = { id: sessionId, mode: "setup", status: "open", customer: p.get("customer"), livemode: false,
          url: `https://checkout.stripe.com/c/pay/${sessionId}`, success: p.get("success_url"), cancel: p.get("cancel_url") };
        this.sessions.set(sessionId, session);
        return ok(session);
      }
    }
    if (resource === "payment_intents") {
      if (!id && method === "POST") return this.create(p, outcome);
      if (!id) {
        if (this.listError) return { status: 500, body: {} };
        assert.equal(url.searchParams.get("limit"), "100");
        const data = [...this.intents.values()].reverse().filter(pi => pi.customer === url.searchParams.get("customer") &&
          pi.created >= Number(url.searchParams.get("created[gte]")) && !this.hiddenOnce.delete(pi.id));
        const cursor = url.searchParams.get("starting_after");
        const start = cursor ? data.findIndex(pi => pi.id === cursor) + 1 : 0;
        if (cursor && !start) return { status: 400, body: {} };
        return ok({ data: data.slice(start, start + 100), has_more: start + 100 < data.length });
      }
      const pi = this.intents.get(id);
      if (pi && suffix === "cancel") {
        if (this.cancelReply) return this.cancelReply;
        if (this.failedCancel.delete(id)) return { status: 500, body: {} };
        if (pi.status === "succeeded") return { status: 400, body: {} };
        pi.status = "canceled";
      }
      if (pi) return ok(pi);
    }
    if (resource === "refunds") return ok({ data: this.refunds.get(url.searchParams.get("charge")!) ?? [], has_more: false });
    return { status: 404, body: {} };
  }

  async listen() {
    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url!, "http://localhost");
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const p = new URLSearchParams(Buffer.concat(chunks).toString());
        const key = req.headers["idempotency-key"] as string | undefined;
        const request = [req.method, req.url, p].join(" ");
        const cached = key ? this.cache.get(key) : undefined;
        const create = req.method === "POST" && url.pathname === "/v1/payment_intents";
        const controls = this.scenarios.get(p.get("metadata[tenant]")!) ?? this;
        const outcome = controls.outcome;
        if (create) {
          this.creates.push(p);
          assert.equal(key, `camelrun:auto-top-up:${p.get("metadata[order]")}`);
          assert.equal(p.get("off_session"), "true");
          assert.equal(p.get("confirm"), "true");
          assert.equal(p.get("payment_method_types[0]"), "card");
          await controls.onCreate?.(p, !!cached);
          controls.outcome = "succeed";
        }
        if (cached) assert.equal(request, cached.request, "replay must send the exact same request");
        if (req.method === "POST" && url.pathname === "/v1/checkout/sessions") await this.setupGate.waitForSetupRelease();
        let reply = cached?.reply ?? this.route(req.method!, url, p, outcome);
        if (create && !cached && this.changeCreateReply) {
          reply = this.changeCreateReply(structuredClone(reply));
          this.changeCreateReply = undefined;
        }
        // Snapshot HTTP bytes before later changes to a stored PaymentIntent. Stripe also caches 500s.
        if (key && !cached && !(create && outcome === "drop-before")) this.cache.set(key, { request, reply: structuredClone(reply) });
        if (create) await controls.waitForRelease();
        if (create && !cached && outcome.startsWith("drop")) { res.destroy(); return; }
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body));
      } catch (error) {
        this.lastError = error;
        res.writeHead(500);
        res.end("{}");
      }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      close() { server.closeAllConnections(); server.close(); } };
  }
}
