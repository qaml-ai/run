import { recordCamelRunAnalytics } from "./analytics.ts";
import { authenticateRequest, assertTenantScope } from "./auth.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import type { AutoTopUpAction } from "./auto-top-up.ts";
import { teamsEnabled } from "./teams.ts";
import { ApiError, extractApiError, type AuthContext, type Env } from "./types.ts";
import { verifyStripeSignature } from "./stripe-signature.ts";

export const PURPOSE = "agent-runtime-credit";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const STRIPE_VERSION = "2026-08-26.dahlia";
export type StripeObject = Record<string, any>;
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

export async function stripeFetch(env: StripeEnv, path: string, body?: URLSearchParams, idempotencyKey?: string) {
  // Never include Stripe's response body in an error: it can contain customer/card data.
  try {
    const { key } = configured(env);
    const response = await fetch(`https://api.stripe.com/v1/${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${key}`,
        "Stripe-Version": STRIPE_VERSION,
        ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    const value: unknown = await response.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Stripe response");
    return { status: response.status, body: value as StripeObject };
  } catch { return null; }
}

export async function stripeRequest(env: StripeEnv, path: string, body?: URLSearchParams, idempotencyKey?: string): Promise<StripeObject> {
  const result = await stripeFetch(env, path, body, idempotencyKey);
  if (!result || result.status < 200 || result.status >= 300) {
    configured(env); // Preserve the configuration error for Checkout and webhook callers.
    throw new ApiError(502, "stripe_unavailable", "Stripe request failed; retry later");
  }
  return result.body;
}

export function billingPage(env: Env, requestUrl: string): URL {
  let page: URL;
  try { page = new URL(env.STRIPE_BILLING_URL ?? new URL("/console/billing", env.VOICE_PUBLIC_URL ?? requestUrl)); }
  catch { throw new ApiError(503, "stripe_unavailable", "The billing return URL is invalid"); }
  if (page.username || page.password || (page.protocol !== "https:" &&
      !(page.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(page.hostname)))) {
    throw new ApiError(503, "stripe_unavailable", "The billing return URL must use HTTPS");
  }
  return page;
}

export function isAutoTopUpReadOrOff(action: AutoTopUpAction, body: unknown) {
  return action === "read" || (action === "settings" && body !== null && typeof body === "object" &&
    "enabled" in body && body.enabled === false && Object.keys(body).length === 1);
}

export function readAutoTopUp(
  env: Env,
  auth: Pick<AuthContext, "tenantId" | "kind" | "keyId" | "scopes">,
  requestUrl: string,
) {
  return getTenantStub(env, auth.tenantId).changeAutoTopUp(
    { kind: auth.kind, keyId: auth.keyId, scopes: auth.scopes },
    "read",
    {},
    requestUrl,
  );
}

export async function changeAutoTopUpForAuth(
  env: Env,
  auth: { kind: string; tenantId: string; keyId?: string; scopes?: readonly string[] },
  action: AutoTopUpAction,
  body: unknown,
  requestUrl: string,
) {
  const on = env.STRIPE_AUTO_TOP_UP === "on";
  if (action !== "read" && teamsEnabled(env)) {
    assertTenantScope(auth as Parameters<typeof assertTenantScope>[0], "billing:write", { disallowOAuth: true });
  }
  if (!on && !isAutoTopUpReadOrOff(action, body)) return null;
  if (!on && auth.kind !== "tenant") return null;
  if (auth.kind !== "tenant") {
    throw new ApiError(
      403,
      "forbidden",
      auth.kind === "oauth"
        ? "OAuth tokens cannot access this endpoint"
        : auth.kind === "repo"
          ? "Repository-scoped tokens cannot access this endpoint"
          : "Agent-scoped tokens cannot access tenant management routes",
    );
  }
  return getTenantStub(env, auth.tenantId).changeAutoTopUp(
    { kind: auth.kind, keyId: auth.keyId, scopes: auth.scopes ? [...auth.scopes] : [] },
    action,
    body,
    requestUrl,
  );
}

export async function changeAutoTopUp(env: Env, request: Request, action: AutoTopUpAction) {
  const on = env.STRIPE_AUTO_TOP_UP === "on";
  const checksWrite = action !== "read" && teamsEnabled(env);
  const writer = checksWrite ? await authenticateRequest(env, request) : null;
  if (writer) assertTenantScope(writer, "billing:write", { disallowOAuth: true });
  const readBody = () => request.json().catch(() => null);
  let body: unknown = {};
  if (!on) {
    if (request.method !== "GET" && request.method !== "PATCH") return null;
    if (action === "settings") body = await readBody();
    if (!isAutoTopUpReadOrOff(action, body)) return null;
  }
  const credentials = writer ? Promise.resolve(writer) : authenticateRequest(env, request);
  const auth = on ? await credentials : await credentials.catch(() => null);
  if (!auth || (!on && auth.kind !== "tenant")) return null;
  if (auth.kind !== "tenant") throw new ApiError(403, "forbidden", auth.kind === "oauth"
    ? "OAuth tokens cannot access this endpoint"
    : auth.kind === "repo"
      ? "Repository-scoped tokens cannot access this endpoint"
      : "Agent-scoped tokens cannot access tenant management routes");
  if (action === "read") return readAutoTopUp(env, auth, request.url);
  if (on && (action === "settings" || action === "complete")) body = await readBody();
  return changeAutoTopUpForAuth(env, auth, action, body, request.url);
}

export async function createStripeCheckoutForAuth(
  env: Env,
  auth: { kind: string; tenantId: string },
  body: { amountUsd?: unknown; requestId?: unknown },
  requestUrl: string,
): Promise<StripeObject> {
  assertTenantScope(auth as Parameters<typeof assertTenantScope>[0], "billing:write", { disallowOAuth: true });
  const { live } = configured(env);
  const { creditMicros, totalCents, feeCents } = creditPrice(body.amountUsd);
  const requestId = body.requestId ?? crypto.randomUUID();
  if (typeof requestId !== "string" || !UUID.test(requestId)) {
    throw new ApiError(400, "invalid_request", "requestId must be a UUID");
  }
  const page = billingPage(env, requestUrl);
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
  const session = await stripeRequest(env, "checkout/sessions", params, `camelrun:checkout:${order.orderId}`);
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

export async function createStripeCheckout(env: Env, request: Request): Promise<StripeObject> {
  const auth = await authenticateRequest(env, request);
  assertTenantScope(auth, "billing:write", { disallowOAuth: true });
  let body: { amountUsd?: unknown; requestId?: unknown };
  try {
    const value: unknown = await request.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid shape");
    body = value;
  } catch {
    throw new ApiError(400, "invalid_request", "Expected a JSON object");
  }
  return createStripeCheckoutForAuth(env, auth, body, request.url);
}

function stripeObjectId(value: unknown): string | undefined {
  const id = typeof value === "string" ? value : (value as StripeObject | null)?.id;
  return typeof id === "string" ? id : undefined;
}

function stripeId(value: unknown, prefix: string): string {
  const id = stripeObjectId(value);
  if (!id || !new RegExp(`^${prefix}_[A-Za-z0-9]+$`).test(id)) {
    throw new ApiError(502, "invalid_stripe_event", "Stripe event has an invalid object id");
  }
  return id;
}

function purchase(object: StripeObject, live: boolean): { tenant: string; creditMicros: number; totalCents: number } | null {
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
    // MONEY: the signed body only names the payment. Credit is granted from Stripe's own record of it, fetched with our
    // key, so a leaked webhook secret cannot mint credit: a forged event names either no real payment (the lookup
    // fails) or a real, paid one whose tenant, amount and order Stripe already holds.
    const intent = await paymentIntent(env, checkout ? object.payment_intent : object.id);
    const paid = purchase(intent, live);
    const automatic = intent.metadata?.auto_top_up === "1";
    const customer = stripeObjectId(intent.customer) ?? null;
    if (!paid || intent.status !== "succeeded" || intent.currency !== "usd" ||
        intent.amount !== paid.totalCents || intent.amount_received !== paid.totalCents ||
        paid.tenant !== info.tenant || paid.creditMicros !== info.creditMicros ||
        intent.metadata.order !== object.metadata.order || automatic !== (object.metadata.auto_top_up === "1") ||
        (automatic && !checkout && (stripeObjectId(object.customer) ?? null) !== customer)) {
      throw new ApiError(502, "stripe_credit_conflict", "The Stripe event does not match Stripe's record of the payment");
    }
    // MONEY: both paid event types use the same durable ref; retries cannot add the credit twice. The tenant Stripe
    // names must also own the purchase: its Checkout order, or (auto top-up) its saved Stripe customer, so a payment
    // whose metadata was pointed at another tenant (someone with our Stripe key) is not credited there.
    await getTenantStub(env, paid.tenant).addCredits({ amountUsd: paid.creditMicros / 1e6, refId: `stripe:${intent.id}`, kind: "topup",
      ...(automatic ? { note: "Auto top-up", autoTopUpCustomer: customer }
        : { stripeOrder: { orderId: intent.metadata.order, creditMicros: paid.creditMicros, live } }) });
  } else if (event.type === "charge.dispute.funds_reinstated" || (event.type === "charge.dispute.closed" && object.status === "won")) {
    recordCamelRunAnalytics(env, {
      event: "stripe_dispute_reinstated", tenantId: "", agentId: "",
      stripeWebhook: { eventId: stripeObjectId(event.id), eventType: event.type,
        paymentIntentId: stripeObjectId(object.payment_intent), objectId: stripeObjectId(object.id) },
    });
  } else if (event.type === "charge.refunded" || event.type === "charge.dispute.closed" || event.type === "refund.updated" ||
      event.type === "charge.dispute.created") {
    if (event.type === "charge.dispute.closed" && object.status !== "lost") return { received: true };
    if (event.type === "refund.updated" && object.status !== "succeeded") return { received: true };
    if (event.type === "charge.dispute.created" && object.payment_intent == null) return { received: true };
    const intent = await paymentIntent(env, object.payment_intent);
    const info = purchase(intent, live);
    if (!info) return { received: true };
    if (event.type === "charge.dispute.created") {
      await getTenantStub(env, info.tenant).disputeAutoTopUp();
      return { received: true };
    }
    if (intent.currency !== "usd" || intent.amount !== info.totalCents || intent.amount_received !== info.totalCents || intent.status !== "succeeded") {
      throw new ApiError(502, "invalid_stripe_event", "Stripe reversal payment does not match the purchase");
    }
    const tenant = getTenantStub(env, info.tenant);
    const automatic = intent.metadata.auto_top_up === "1";
    const reverse = async (item: StripeObject, kind: "refund" | "dispute") => {
      if (item.currency !== "usd" || (item.livemode !== undefined && item.livemode !== live) || !Number.isSafeInteger(item.amount) || item.amount <= 0 || item.amount > info.totalCents) {
        throw new ApiError(502, "invalid_stripe_event", "Stripe reversal amount is invalid");
      }
      const paymentIntentId = stripeId(intent.id, "pi");
      const objectId = stripeId(item.id, kind === "refund" ? "re" : "d[pu]");
      await tenant.reverseStripeCredit({
        paymentIntent: paymentIntentId, refId: `stripe:${kind}:${objectId}`,
        creditMicros: info.creditMicros, totalCents: info.totalCents, amountCents: item.amount, automatic,
      }).catch(error => {
        if (extractApiError(error)?.code === "stripe_payment_pending") {
          recordCamelRunAnalytics(env, {
            event: "stripe_reversal_unmatched", tenantId: info.tenant, agentId: "",
            stripeWebhook: { eventId: stripeObjectId(event.id), eventType: event.type, paymentIntentId, objectId },
          });
        }
        throw error;
      });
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
