import { authenticateRequest, assertTenantScope } from "./auth.ts";
import { recordCamelRunAnalytics } from "./analytics.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import { ApiError, extractApiError, type Env } from "./types.ts";

const PURPOSE = "agent-runtime-credit";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const STRIPE_VERSION = "2026-08-26.dahlia";
type StripeObject = Record<string, any>;
type StripeEnv = Pick<Env, "STRIPE_MODE" | "STRIPE_SECRET_KEY" | "STRIPE_WEBHOOK_SECRET">;

function configured(env: StripeEnv): { key: string; live: boolean } {
  const key = env.STRIPE_SECRET_KEY;
  if (!key || !["test", "live"].includes(env.STRIPE_MODE ?? "") ||
      !new RegExp(`^(sk|rk)_${env.STRIPE_MODE}_`).test(key) || !env.STRIPE_WEBHOOK_SECRET?.startsWith("whsec_")) {
    throw new ApiError(503, "stripe_unavailable", "Stripe billing is not configured for this environment");
  }
  return { key, live: env.STRIPE_MODE === "live" };
}

export function creditPrice(amountUsd: unknown): { creditMicros: number; totalCents: number; feeCents: number } {
  if (typeof amountUsd !== "number" || !Number.isFinite(amountUsd) || amountUsd < 5 || amountUsd > 1000 ||
      Math.abs(amountUsd * 100 - Math.round(amountUsd * 100)) > 1e-8) {
    throw new ApiError(400, "invalid_request", "Credit purchases must be $5–$1,000 in whole cents");
  }
  const cents = Math.round(amountUsd * 100);
  const feeCents = Math.round(cents * 550 / 10_000);
  return { creditMicros: cents * 10_000, totalCents: cents + feeCents, feeCents };
}

async function stripeRequest(env: StripeEnv, path: string, { body, idempotencyKey, version = STRIPE_VERSION }: {
  body?: URLSearchParams; idempotencyKey?: string; version?: string;
} = {}): Promise<StripeObject> {
  const { key } = configured(env);
  // Never include Stripe's response body in an error: it can contain customer/card data.
  try {
    const response = await fetch(`https://api.stripe.com/v1/${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${key}`,
        "Stripe-Version": version,
        ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error("Stripe request failed");
    const value: unknown = await response.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Stripe response");
    return value;
  } catch {
    throw new ApiError(502, "stripe_unavailable", "Stripe request failed; retry later");
  }
}

export async function createStripeCheckout(env: Env, request: Request): Promise<StripeObject> {
  const auth = await authenticateRequest(env, request);
  assertTenantScope(auth, "billing:write", { disallowOAuth: true });
  const { live } = configured(env);
  let body: { amountUsd?: unknown; requestId?: unknown };
  try {
    const value: unknown = await request.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid shape");
    body = value;
  } catch {
    throw new ApiError(400, "invalid_request", "Expected a JSON object");
  }
  const { creditMicros, totalCents, feeCents } = creditPrice(body.amountUsd);
  const requestId = body.requestId ?? crypto.randomUUID();
  if (typeof requestId !== "string" || !UUID.test(requestId)) {
    throw new ApiError(400, "invalid_request", "requestId must be a UUID");
  }
  let page: URL;
  try { page = new URL(env.STRIPE_BILLING_URL ?? new URL("/console/billing", env.VOICE_PUBLIC_URL ?? request.url)); }
  catch { throw new ApiError(503, "stripe_unavailable", "The billing return URL is invalid"); }
  if (page.username || page.password || (page.protocol !== "https:" &&
      !(page.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(page.hostname)))) {
    throw new ApiError(503, "stripe_unavailable", "The billing return URL must use HTTPS");
  }
  // MONEY: persist the request identity before external I/O. Retries reuse Stripe's key and exact parameters.
  const order = await getTenantStub(env, auth.tenantId).prepareStripeCheckout({
    requestId, creditMicros, live, billingUrl: page.toString(),
  });
  const success = new URL(order.billingUrl);
  success.searchParams.set("checkout", "success");
  const cancel = new URL(order.billingUrl);
  cancel.searchParams.set("checkout", "cancelled");
  const params = new URLSearchParams({
    mode: "payment",
    "payment_method_types[0]": "card",
    client_reference_id: order.orderId,
    success_url: success.toString(),
    cancel_url: cancel.toString(),
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][product_data][name]": "camelRun credit",
    "line_items[0][price_data][unit_amount]": String(creditMicros / 10_000),
    "line_items[0][quantity]": "1",
    "line_items[1][price_data][currency]": "usd",
    "line_items[1][price_data][product_data][name]": "Processing fee (5.5%)",
    "line_items[1][price_data][unit_amount]": String(feeCents),
    "line_items[1][quantity]": "1",
  });
  const metadata = { purpose: PURPOSE, credit: String(creditMicros), order: order.orderId, tenant: auth.tenantId };
  for (const [key, value] of Object.entries(metadata)) {
    params.set(`metadata[${key}]`, value);
    params.set(`payment_intent_data[metadata][${key}]`, value);
  }
  const session = await stripeRequest(env, "checkout/sessions", { body: params, idempotencyKey: `camelrun:checkout:${order.orderId}` });
  let checkoutUrl: URL | undefined;
  try { if (typeof session.url === "string") checkoutUrl = new URL(session.url); } catch { /* Rejected below. */ }
  if (session.livemode !== live || session.mode !== "payment" || session.currency !== "usd" ||
      session.amount_total !== totalCents || session.client_reference_id !== order.orderId ||
      session.metadata?.order !== order.orderId || checkoutUrl?.origin !== "https://checkout.stripe.com" ||
      checkoutUrl.username || checkoutUrl.password) {
    throw new ApiError(502, "stripe_unavailable", "Unexpected Stripe Checkout response");
  }
  return { url: session.url, amountUsd: creditMicros / 1e6, feeUsd: feeCents / 100, totalUsd: totalCents / 100 };
}

/** Verify the raw payload, including all v1 signatures during signing-secret rotation. */
export async function verifyStripeSignature(raw: string, signature: string | null, secret: string, now = Date.now()): Promise<boolean> {
  const parts = (signature ?? "").split(",").map((part) => part.trim().split("="));
  const timestamps = parts.filter(([key]) => key === "t");
  const timestamp = timestamps[0]?.[1] ?? "";
  if (timestamps.length !== 1 || !/^\d+$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const data = new TextEncoder().encode(`${timestamp}.${raw}`);
  for (const [kind, hex] of parts) {
    if (kind !== "v1" || !/^[a-f0-9]{64}$/i.test(hex ?? "")) continue;
    const bytes = Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));
    // Web Crypto's HMAC verifier performs the constant-time comparison.
    if (await crypto.subtle.verify("HMAC", key, bytes, data)) return true;
  }
  return false;
}

function stripeId(value: unknown, prefix: string): string {
  const id = typeof value === "string" ? value : (value as StripeObject | null)?.id;
  if (typeof id !== "string" || !new RegExp(`^${prefix}_[A-Za-z0-9]+$`).test(id)) {
    throw new ApiError(502, "invalid_stripe_event", "Stripe event has an invalid object id");
  }
  return id;
}

type Purchase = { tenant: string; creditMicros: number; totalCents: number };
export type StripeReversal = { paymentIntent: string; refId: string; creditMicros: number; totalCents: number; amountCents: number };

function purchase(object: StripeObject, live: boolean): Purchase | null {
  if (object.metadata?.purpose !== PURPOSE) return null;
  const metadata = object.metadata;
  const credit = metadata.credit;
  if (object.livemode !== live || typeof metadata.tenant !== "string" || !metadata.tenant.trim() ||
      typeof metadata.order !== "string" || !UUID.test(metadata.order) ||
      typeof credit !== "string" || !/^\d+$/.test(credit) || !Number.isSafeInteger(Number(credit))) {
    throw new ApiError(502, "invalid_stripe_event", "Stripe purchase metadata is invalid");
  }
  let price: ReturnType<typeof creditPrice>;
  try { price = creditPrice(Number(credit) / 1e6); }
  catch { throw new ApiError(502, "invalid_stripe_event", "Stripe purchase credit amount is invalid"); }
  return { tenant: metadata.tenant, creditMicros: price.creditMicros, totalCents: price.totalCents };
}

async function paymentIntent(env: Env, value: unknown): Promise<StripeObject> {
  const id = stripeId(value, "pi");
  const object = await stripeRequest(env, `payment_intents/${encodeURIComponent(id)}`);
  if (object.id !== id) throw new ApiError(502, "invalid_stripe_event", "Stripe payment lookup mismatch");
  return object;
}

function reversalInput(info: Purchase, live: boolean, intent: string, item: StripeObject, kind: "refund" | "dispute"): StripeReversal {
  if (item.currency !== "usd" || (item.livemode !== undefined && item.livemode !== live) ||
      !Number.isSafeInteger(item.amount) || item.amount <= 0 || item.amount > info.totalCents) {
    throw new ApiError(502, "invalid_stripe_event", "Stripe reversal amount is invalid");
  }
  if (stripeId(item.payment_intent, "pi") !== intent) {
    throw new ApiError(502, "invalid_stripe_event", "Stripe reversal payment mismatch");
  }
  return { paymentIntent: intent, refId: `stripe:${kind}:${stripeId(item.id, kind === "refund" ? "re" : "d[pu]")}`,
    creditMicros: info.creditMicros, totalCents: info.totalCents, amountCents: item.amount };
}

function reinstatedCents(dispute: StripeObject): number {
  if (dispute.status === "won") return dispute.amount;
  // Stripe reports a partial win as lost. Balance transaction amounts exclude fees.
  let cents = 0;
  for (const tx of dispute.balance_transactions ?? []) {
    if (tx.amount <= 0) continue;
    const rate = tx.currency === dispute.currency ? 1 : tx.exchange_rate;
    if (!Number.isSafeInteger(tx.amount) || !Number.isFinite(rate) || rate <= 0) {
      throw new ApiError(502, "invalid_stripe_event", "Invalid reinstated principal");
    }
    cents += Math.round(tx.amount / rate);
  }
  return Math.min(cents, dispute.amount);
}

// V2-L28. This read uses the Stripe version that exposes the expandable Charge.dispute alongside refunds.
async function paidReversals(env: Env, info: Purchase, live: boolean, intent: string) {
  try {
    const payment = await stripeRequest(env, `payment_intents/${intent}?expand[]=latest_charge.refunds&expand[]=latest_charge.dispute`,
      { version: "2022-11-15" });
    const charge = payment.latest_charge;
    const refunds = charge?.refunds?.data ?? [];
    if (payment.id !== intent || payment.livemode !== live || charge?.payment_intent !== intent ||
        !Array.isArray(refunds) || (charge.amount_refunded > 0 && !refunds.length) ||
        (charge.dispute == null ? charge.disputed : typeof charge.dispute !== "object")) {
      throw new Error("Invalid expanded charge");
    }
    const refundsToReverse = refunds.filter(item => item.status === "succeeded")
      .map(item => reversalInput(info, live, intent, item, "refund"));
    const dispute = charge.dispute?.status === "lost" ? reversalInput(info, live, intent, charge.dispute, "dispute") : null;
    // The charge.refunded webhook pages through any refunds outside Stripe's embedded list.
    if (charge.refunds?.has_more) console.warn({ event: "stripe_refunds_truncated", paymentIntent: intent });
    return { refunds: refundsToReverse, dispute, reinstated: dispute ? reinstatedCents(charge.dispute) : 0 };
  } catch {
    console.warn({ event: "stripe_reversal_lookup_failed", paymentIntent: intent });
    return { refunds: [], dispute: null, reinstated: 0 };
  }
}

export async function handleStripeWebhook(env: Env, request: Request): Promise<{ received: true }> {
  const { live } = configured(env);
  if (!env.STRIPE_WEBHOOK_SECRET) throw new ApiError(503, "stripe_unavailable", "Stripe webhook is not configured");
  const raw = await request.text();
  if (!await verifyStripeSignature(raw, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET)) {
    throw new ApiError(400, "invalid_stripe_signature", "Invalid Stripe signature");
  }
  let event: StripeObject;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        typeof (value as StripeObject).type !== "string") throw new Error("invalid shape");
    event = value;
  } catch { throw new ApiError(400, "invalid_stripe_event", "Invalid Stripe JSON"); }
  if (event.livemode !== live) throw new ApiError(400, "stripe_mode_mismatch", "Stripe event mode mismatch");
  const object: StripeObject = event.data?.object ?? {};
  if (["checkout.session.completed", "checkout.session.async_payment_succeeded", "payment_intent.succeeded"].includes(event.type)) {
    const info = purchase(object, live);
    if (!info) return { received: true };
    const checkout = event.type !== "payment_intent.succeeded";
    if (checkout && object.payment_status !== "paid") return { received: true };
    if ((checkout ? object.mode !== "payment" || object.amount_total !== info.totalCents :
      object.status !== "succeeded" || object.amount_received !== info.totalCents || object.amount !== info.totalCents) || object.currency !== "usd") {
      throw new ApiError(502, "invalid_stripe_event", "Stripe paid amount does not match the credit purchase");
    }
    const intent = stripeId(checkout ? object.payment_intent : object.id, "pi");
    // MONEY: both paid event types use the same durable ref; retries cannot add the credit twice.
    const tenant = getTenantStub(env, info.tenant);
    const { stripeRestoreVersion } = await tenant.addCredits({ amountUsd: info.creditMicros / 1e6, refId: `stripe:${intent}`, kind: "topup" });
    const { refunds, dispute, reinstated } = await paidReversals(env, info, live, intent);
    try {
      for (const refund of refunds) await tenant.reverseStripeCredit(refund);
      if (dispute) await tenant.reversePaidStripeDispute(dispute, stripeRestoreVersion, reinstated);
    } catch { throw new ApiError(503, "stripe_reversal_pending", "Retry the paid event to finish reversing credit"); }
  } else if (["charge.refunded", "refund.updated", "charge.dispute.closed", "charge.dispute.funds_reinstated"].includes(event.type)) {
    if (event.type === "charge.dispute.closed" && !["lost", "won"].includes(object.status)) return { received: true };
    if (event.type === "refund.updated" && object.status !== "succeeded") return { received: true };
    const intent = await paymentIntent(env, object.payment_intent);
    const info = purchase(intent, live);
    if (!info) return { received: true };
    if (intent.currency !== "usd" || intent.amount !== info.totalCents || intent.amount_received !== info.totalCents || intent.status !== "succeeded") {
      throw new ApiError(502, "invalid_stripe_event", "Stripe reversal payment does not match the purchase");
    }
    const tenant = getTenantStub(env, info.tenant);
    if (event.type === "charge.dispute.funds_reinstated" || (event.type === "charge.dispute.closed" && object.status === "won")) {
      const input = reversalInput(info, live, intent.id, object, "dispute");
      try { await tenant.restoreStripeDispute(input, reinstatedCents(object)); }
      catch (error) {
        if (!isMissingRpcMethod(error, "restoreStripeDispute")) throw error;
        throw new ApiError(503, "stripe_restore_pending", "Retry after the account upgrades to restore the dispute");
      }
      return { received: true };
    }
    const reverse = async (item: StripeObject, kind: "refund" | "dispute") => {
      const input = reversalInput(info, live, intent.id, item, kind);
      try { await tenant.reverseStripeCredit(input); }
      catch (error) {
        if (extractApiError(error)?.code === "stripe_payment_pending") {
          recordCamelRunAnalytics(env, { event: "stripe_reversal_unmatched", tenantId: info.tenant, agentId: intent.id,
            runId: event.id, errorCode: event.type, errorSummary: input.refId });
        }
        throw error;
      }
    };
    if (event.type === "charge.refunded") {
      const charge = stripeId(object.id, "ch");
      // The embedded refunds list can be truncated. Walk Stripe's complete list, with durable per-refund receipts.
      let cursor: string | undefined;
      do {
        const query = new URLSearchParams({ charge, limit: "100", ...(cursor ? { starting_after: cursor } : {}) });
        const page = await stripeRequest(env, `refunds?${query}`);
        if (!Array.isArray(page.data) || (page.has_more && page.data.length === 0)) throw new ApiError(502, "invalid_stripe_event", "Invalid Stripe refund list");
        for (const refund of page.data) {
          if (stripeId(refund.charge, "ch") !== charge || stripeId(refund.payment_intent, "pi") !== intent.id) {
            throw new ApiError(502, "invalid_stripe_event", "Stripe refund payment mismatch");
          }
          if (refund.status === "succeeded") await reverse(refund, "refund");
        }
        const nextCursor = page.has_more ? stripeId(page.data.at(-1).id, "re") : undefined;
        if (nextCursor && nextCursor === cursor) throw new ApiError(502, "invalid_stripe_event", "Stripe refund list did not advance");
        cursor = nextCursor;
      } while (cursor);
    } else {
      await reverse(object, event.type === "refund.updated" ? "refund" : "dispute");
    }
  }
  return { received: true };
}
