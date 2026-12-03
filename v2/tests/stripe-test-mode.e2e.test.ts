// From v2, with STRIPE_MODE=test and a Stripe test key in STRIPE_SECRET_KEY:
// node --experimental-strip-types --test tests/stripe-test-mode.e2e.test.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fixtureStripeKey, startStripeBilling } from "./helpers/stripe-billing.ts";

const key = process.env.STRIPE_SECRET_KEY;
const testKey = process.env.STRIPE_MODE === "test" && /^(rk|sk)_test_/.test(key ?? "") ? key : undefined;
const skip = testKey ? false : "Requires STRIPE_MODE=test and a Stripe test secret or restricted key";
const stripeOrigin = "https://api.stripe.com";
const stripeVersion = "2026-08-26.dahlia"; // Match billing-stripe.ts.
const creditUsd = 10;
const totalCents = 1055; // $10 of credit plus the 5.5% Checkout fee.

interface PaymentIntent { id: string; created: number; latest_charge: string; status: string; livemode: boolean }
interface StripeEvent {
  id: string;
  type: string;
  livemode: boolean;
  data: { object: { id: string; payment_intent?: string; status?: string } };
}

async function fetchStripe(url: URL, options: { body?: URLSearchParams; signal?: AbortSignal; version?: string }) {
  if (!testKey || url.origin !== stripeOrigin) throw new Error("Refusing Stripe request");
  const { body, signal = AbortSignal.timeout(20_000), version = stripeVersion } = options;
  const method = body ? "POST" : "GET";
  const response = await fetch(url.toString(), {
    method, body, signal, redirect: "manual",
    headers: { Authorization: `Bearer ${testKey}`, "Stripe-Version": version },
  }).catch(() => { throw new Error(`Stripe ${method} ${url.pathname} failed before receiving a response`); });
  if (!response.ok) {
    // The production webhook sanitizes upstream failures. Capture the body here, including for its lookups.
    const raw = await response.text();
    process.stderr.write(raw.replaceAll(testKey, "[redacted]") + "\n");
    throw new Error(`Stripe ${method} ${url.pathname} returned HTTP ${response.status}`);
  }
  return response;
}

async function stripe<T>(path: string, body?: URLSearchParams, signal?: AbortSignal): Promise<T> {
  const response = await fetchStripe(new URL(`/v1/${path}`, stripeOrigin), { body, signal });
  return await response.json() as T;
}

async function pollEvents(intent: PaymentIntent, type: string, matches: (object: StripeEvent["data"]["object"]) => boolean,
  timeoutMs: number, optional = false): Promise<StripeEvent[]> {
  const signal = AbortSignal.timeout(timeoutMs);
  let searched = false;
  try {
    for (;;) {
      const query = new URLSearchParams({ type, "created[gte]": String(intent.created), limit: "100" });
      const events: StripeEvent[] = [];
      for (;;) {
        const page = await stripe<{ data: StripeEvent[]; has_more: boolean }>(`events?${query}`, undefined, signal);
        for (const event of page.data.filter(item => item.type === type && matches(item.data.object))) {
          assert.equal(event.livemode, false);
          events.push(event);
        }
        if (!page.has_more) break;
        const last = page.data.at(-1);
        assert.ok(last && last.id !== query.get("starting_after"), "Stripe event cursor did not advance");
        query.set("starting_after", last.id);
      }
      if (events.length) return events;
      searched = true;
      await delay(2_000, undefined, { signal });
    }
  } catch (error) {
    if (signal.aborted && optional && searched) return [];
    if (signal.aborted) throw new Error(`Timed out after ${timeoutMs / 1000}s waiting for ${type} for ${intent.id}`);
    throw error;
  }
}

async function waitForEvent(intent: PaymentIntent, type: string, matches: (object: StripeEvent["data"]["object"]) => boolean, timeoutMs = 60_000) {
  return (await pollEvents(intent, type, matches, timeoutMs))[0];
}

type Settlement = (intent: PaymentIntent) => Promise<{ events: StripeEvent[]; refId?: string }>;

function scenario(name: string, paymentMethod: string, settle?: Settlement, refundFirst = false) {
  test(name, { skip }, async t => {
    try {
      // Only this process holds the real key. The Worker's refund and dispute lookups use the same Stripe API.
      const fixture = await startStripeBilling(t, req => {
        assert.equal(req.method, "GET");
        assert.ok(req.headers.get("Authorization") === `Bearer ${fixtureStripeKey}`, "Webhook sent the wrong Stripe credential");
        const version = req.headers.get("Stripe-Version");
        assert.ok(version, "Webhook omitted Stripe-Version");
        return fetchStripe(new URL(req.url), { version });
      });
      const account = await fixture.tenant();
      assert.equal((await account.billing()).balanceUsd, 0);
      const intent = await stripe<PaymentIntent>("payment_intents", new URLSearchParams({
        amount: String(totalCents), currency: "usd", confirm: "true", payment_method: paymentMethod,
        "automatic_payment_methods[enabled]": "true", "automatic_payment_methods[allow_redirects]": "never",
        "metadata[purpose]": "agent-runtime-credit", "metadata[credit]": String(creditUsd * 1e6),
        "metadata[order]": randomUUID(), "metadata[tenant]": account.tenantId,
      }));
      assert.equal(intent.livemode, false);
      assert.equal(intent.status, "succeeded");
      const topup = { refId: `stripe:${intent.id}`, kind: "topup", amountUsd: creditUsd };

      async function deliverAndCheck(event: StripeEvent, reversalRef?: string) {
        const raw = JSON.stringify(event);
        const expected = reversalRef ? [topup, { refId: reversalRef, kind: "refund", amountUsd: -creditUsd }] : [topup];
        const response = await fixture.deliver(raw);
        assert.equal(response.status, 200, await response.text());
        const { balanceUsd, recent } = await account.billing();
        assert.equal(balanceUsd, reversalRef ? 0 : creditUsd);
        const rows = recent.map(({ refId, kind, amountUsd }) => ({ refId, kind, amountUsd }));
        assert.deepEqual(rows.sort((a, b) => a.refId.localeCompare(b.refId)), expected.sort((a, b) => a.refId.localeCompare(b.refId)));
        return recent;
      }

      const paid = await waitForEvent(intent, "payment_intent.succeeded", object => object.id === intent.id);
      if (!refundFirst) {
        await deliverAndCheck(paid);
        await deliverAndCheck(paid);
      }
      if (settle) {
        const { events, refId } = await settle(intent);
        if (refundFirst) {
          const early = await fixture.deliver(JSON.stringify(events[0]));
          assert.equal(early.status, 503);
          await deliverAndCheck(paid, refId);
        }
        // DISPUTE_WON keeps every original ledger row through both notifications and their retries.
        const originalLedger = refId ? undefined : (await account.billing()).recent;
        for (const event of events) {
          for (let delivery = 0; delivery < 2; delivery++) {
            const ledger = await deliverAndCheck(event, refId);
            if (originalLedger) assert.deepEqual(ledger, originalLedger);
          }
        }
      }
      console.log(`PASS ${name}`);
    } catch (error) {
      console.error(`FAIL ${name}`);
      throw error;
    }
  });
}

scenario("PAID", "pm_card_visa");

const refund: Settlement = async intent => {
  const refund = await stripe<{ id: string; charge: string; amount: number }>("refunds", new URLSearchParams({ payment_intent: intent.id }));
  assert.equal(refund.charge, intent.latest_charge);
  assert.equal(refund.amount, totalCents);
  const event = await waitForEvent(intent, "charge.refunded", object => object.id === refund.charge && object.payment_intent === intent.id);
  return { events: [event], refId: `stripe:refund:${refund.id}` };
};

scenario("REFUND", "pm_card_visa", refund);
scenario("REFUND_FIRST", "pm_card_visa", refund, true);

const dispute = (outcome: "lost" | "won"): Settlement => async intent => {
  const opened = await waitForEvent(intent, "charge.dispute.created", object => object.payment_intent === intent.id, 300_000);
  const disputeId = opened.data.object.id;
  await stripe(`disputes/${encodeURIComponent(disputeId)}`, new URLSearchParams({
    "evidence[uncategorized_text]": outcome === "won" ? "winning_evidence" : "losing_evidence", submit: "true",
  }));
  const matches = (object: StripeEvent["data"]["object"]) => object.id === disputeId && object.payment_intent === intent.id;
  const event = await waitForEvent(intent, "charge.dispute.closed", matches, 300_000);
  assert.equal(event.data.object.status, outcome);
  if (outcome === "lost") return { events: [event], refId: `stripe:dispute:${disputeId}` };
  const reinstated = await pollEvents(intent, "charge.dispute.funds_reinstated", matches, 60_000, true);
  return { events: [opened, event, ...reinstated] };
};

scenario("DISPUTE", "pm_card_createDispute", dispute("lost"));
scenario("DISPUTE_WON", "pm_card_createDispute", dispute("won"));
