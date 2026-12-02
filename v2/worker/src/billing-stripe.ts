import { configured, creditPrice, stripeRequest, type StripeObject } from "./stripe-client.ts";
export { creditPrice, stripeRequest } from "./stripe-client.ts";
import { authenticateRequest, assertTenantScope, parseRequestCredentials } from "./auth.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import { billingError, billingPatch, billingRpcError, invalidBillingInput, objectInput, readBillingControls, validateConfirm, type BillingActor } from "./billing-controls.ts";
import { CONSOLE_ACCOUNTS_DO_NAME, type TenantDO } from "./tenant-do.ts";
import { ApiError, type AuthContext, type Env } from "./types.ts";

const PURPOSE = "agent-runtime-credit";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function billingUrl(env: Env, request: Request) {
  let page: URL;
  try { page = new URL(env.STRIPE_BILLING_URL ?? new URL("/console/billing", env.VOICE_PUBLIC_URL ?? request.url)); }
  catch { throw new ApiError(503, "stripe_unavailable", "The billing return URL is invalid"); }
  if (page.username || page.password || (page.protocol !== "https:" &&
      !(page.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(page.hostname)))) {
    throw new ApiError(503, "stripe_unavailable", "The billing return URL must use HTTPS");
  }
  return page;
}

export async function createStripeCheckout(env: Env, request: Request): Promise<StripeObject> {
  const auth = await authenticateRequest(env, request);
  assertTenantScope(auth, "billing:write", { disallowOAuth: true });
  const { live } = configured(env);
  let body: Record<string, unknown>;
  try {
    const value: unknown = await request.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    body = value as Record<string, unknown>;
  } catch { invalidBillingInput("Expected a JSON object"); }
  const { creditMicros, totalCents, feeCents } = creditPrice(body.amountUsd);
  const requestId = body.requestId ?? crypto.randomUUID();
  if (typeof requestId !== "string" || !UUID.test(requestId)) {
    throw new ApiError(400, "invalid_request", "requestId must be a UUID");
  }
  const gated = env.STRIPE_AUTO_TOP_UP === "on";
  if (gated && body.saveCard !== undefined && typeof body.saveCard !== "boolean") invalidBillingInput("`saveCard` must be true or false.");
  const save = gated && body.saveCard === true;
  const tenant = getTenantStub(env, auth.tenantId);
  const page = billingUrl(env, request);
  const input = { requestId, creditMicros, live, billingUrl: page.toString() };
  if (save) {
    await requireCardAccess(env, request, auth, true);
    await resolveUnknownDisputes(env, auth.tenantId, live);
    const order = await tenant.reserveStripePaymentCheckout(input).catch(error => billingRpcError(error, "reserveStripePaymentCheckout"));
    return createCardSession(env, auth.tenantId, order, async (bound, customer) => paymentSession(bound, order.billingUrl, customer));
  }
  const order = await tenant.prepareStripeCheckout(input);
  return paymentSession(order, order.billingUrl);

  async function paymentSession(order: { orderId: string; expiresAt?: number }, billingUrl: string, customer?: string) {
    const success = new URL(billingUrl);
    success.searchParams.set("checkout", "success");
    if (customer) {
      success.hash = "";
      success.searchParams.delete("session");
      success.searchParams.set("card", "saved");
    }
    const cancel = new URL(billingUrl);
    cancel.searchParams.set("checkout", "cancelled");
    const params = new URLSearchParams({
      mode: "payment",
      "payment_method_types[0]": "card",
      client_reference_id: order.orderId,
      success_url: customer ? `${success}&session={CHECKOUT_SESSION_ID}` : success.toString(),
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
    if (customer) {
      if (order.expiresAt) params.set("expires_at", String(Math.floor(order.expiresAt / 1000)));
      params.set("customer", customer);
      params.set("payment_intent_data[setup_future_usage]", "off_session");
    }
    const metadata = { ...(customer ? { save_card: "1" } : {}), purpose: PURPOSE, credit: String(creditMicros), order: order.orderId, tenant: auth.tenantId };
    for (const [key, value] of Object.entries(metadata)) {
      params.set(`metadata[${key}]`, value);
      params.set(`payment_intent_data[metadata][${key}]`, value);
    }
    const session = await stripeRequest(env, "checkout/sessions", params, `camelrun:checkout:${order.orderId}`, !!customer);
    if (customer && session.missingCustomer) return { missingCustomer: true };
    if (session.livemode !== live || session.mode !== "payment" || session.currency !== "usd" ||
        session.amount_total !== totalCents || session.client_reference_id !== order.orderId ||
        session.metadata?.order !== order.orderId || (customer && (session.customer !== customer || session.metadata.save_card !== "1")) ||
        !validCheckoutUrl(session.url)) {
      throw new ApiError(502, "stripe_unavailable", "Unexpected Stripe Checkout response");
    }
    if (customer) {
      if (!/^cs_[A-Za-z0-9_]+$/.test(session.id)) throw new ApiError(502, "stripe_unavailable", "Unexpected Stripe Checkout response");
      await tenant.recordStripeCheckoutSession(order.orderId, session.id).catch(error => billingRpcError(error, "recordStripeCheckoutSession"));
    }
    return { url: session.url, amountUsd: creditMicros / 1e6, feeUsd: feeCents / 100, totalUsd: totalCents / 100 };
  }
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

async function paymentIntent(env: Env, value: unknown, expandCard: boolean): Promise<StripeObject> {
  const id = stripeId(value, "pi");
  const object = await stripeRequest(env, `payment_intents/${encodeURIComponent(id)}${expandCard ? "?expand[]=payment_method" : ""}`);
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
  const protect = env.STRIPE_AUTO_TOP_UP === "on";
  if (protect && event.type === "checkout.session.completed" && object.mode === "setup" && object.metadata?.purpose === "agent-runtime-card") {
    await recordCard(env, object.metadata.tenant, object.id, "setup");
    return { received: true };
  }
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
    await getTenantStub(env, info.tenant).addCredits({ amountUsd: info.creditMicros / 1e6, refId: `stripe:${intent}`, kind: "topup",
      ...(protect && object.metadata.save_card === "1" && { savedCardOrder: object.metadata.order }),
      ...(protect && object.metadata.source === "auto_top_up" && { note: "Auto top-up", autoTopUpAttemptId: object.metadata.order,
        autoTopUpCustomerId: stripeId(object.customer, "cus"), autoTopUpLive: live }) });
    if (env.STRIPE_AUTO_TOP_UP === "on" && event.type === "checkout.session.completed" && object.metadata.save_card === "1") {
      await recordCard(env, info.tenant, object.id, "payment");
    }
  } else if ((protect && event.type === "charge.dispute.created") || event.type === "charge.refunded" || event.type === "charge.dispute.closed" || event.type === "refund.updated") {
    if (event.type === "charge.dispute.closed" && object.status !== "lost") return { received: true };
    if (event.type === "refund.updated" && object.status !== "succeeded") return { received: true };
    const dispute = event.type.startsWith("charge.dispute.");
    const intent = await paymentIntent(env, object.payment_intent, false);
    const info = purchase(intent, live);
    if (!info) return { received: true };
    if (intent.currency !== "usd" || intent.amount !== info.totalCents || intent.amount_received !== info.totalCents || intent.status !== "succeeded") {
      throw new ApiError(502, "invalid_stripe_event", "Stripe reversal payment does not match the purchase");
    }
    const tenant = getTenantStub(env, info.tenant);
    const reverse = async (item: StripeObject, kind: "refund" | "dispute") => {
      if (item.currency !== "usd" || (item.livemode !== undefined && item.livemode !== live) || !Number.isSafeInteger(item.amount) || item.amount <= 0 || item.amount > info.totalCents) {
        throw new ApiError(502, "invalid_stripe_event", "Stripe reversal amount is invalid");
      }
      const refId = `stripe:${kind}:${stripeId(item.id, kind === "refund" ? "re" : "dp")}`;
      await tenant.reverseStripeCredit({
        paymentIntent: stripeId(intent.id, "pi"), refId,
        ...(protect && !dispute && intent.metadata.source === "auto_top_up" && { autoTopUpAttemptId: intent.metadata.order }),
        creditMicros: info.creditMicros, totalCents: info.totalCents, amountCents: item.amount,
      });
      if (protect && kind === "refund" && intent.metadata.source === "auto_top_up") {
        await tenant.recordAutoTopUpRefund(intent.id, refId, intent.metadata.order)
          .catch(error => billingRpcError(error, "recordAutoTopUpRefund"));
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
    } else if (event.type !== "charge.dispute.created") {
      await reverse(object, event.type === "refund.updated" ? "refund" : "dispute");
    }
    if (dispute && protect) {
      const input = { id: stripeId(object.id, "dp"), live, intent: intent.id as string,
        charge: object.charge ? stripeId(object.charge, "ch") : null };
      const record = (fingerprint?: string) => tenant.recordStripeDispute({ ...input, fingerprint })
        .catch(error => billingRpcError(error, "recordStripeDispute"));
      if ((await record()).needsFingerprint) await record(await disputedFingerprint(env, input.intent, input.charge));
    }
  }
  return { received: true };
}
async function writeAuth(env: Env, request: Request) {
  const auth = await authenticateRequest(env, request);
  assertTenantScope(auth, "billing:write", { disallowOAuth: true });
  return auth;
}

async function actorFor(env: Env, request: Request, auth: AuthContext): Promise<{ actor: BillingActor; lookupUnavailable: boolean }> {
  const credentials = await parseRequestCredentials(env, request);
  if (auth.kind !== "tenant" || credentials.kind !== "tenant") throw billingError("console_required");
  const consoleKey = await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).isConsoleSessionToken(credentials)
    .catch(() => undefined);
  const keyId = auth.keyId!;
  if (consoleKey) return { actor: { kind: "console", keyId, keyPrefix: "" }, lookupUnavailable: false };
  const key = (await getTenantStub(env, auth.tenantId).listApiKeys()).find(k => k.id === keyId);
  if (!key) throw new ApiError(401, "unauthorized", "Invalid API key");
  return { actor: { kind: "api_key", keyId, keyPrefix: key.prefix }, lookupUnavailable: consoleKey === undefined };
}

async function requireCardAccess(env: Env, request: Request, auth: AuthContext, consoleOnly: boolean) {
  const controls = await readBillingControls(env, auth.tenantId, false);
  if (env.STRIPE_AUTO_TOP_UP !== "on" || !controls?.autoTopUp.available) throw billingError("auto_top_up_unavailable");
  if (consoleOnly) {
    const { actor, lookupUnavailable } = await actorFor(env, request, auth);
    if (actor.kind !== "console") throw billingError(lookupUnavailable ? "billing_settings_unavailable" : "console_required");
    return actor;
  }
}

async function disputedFingerprint(env: Env, intent: string | null, chargeId: string | null, chargeFirst = false) {
  // Lost reversals written by the original billing code have only the PaymentIntent.
  if (chargeFirst && intent && !chargeId) {
    const pi = await paymentIntent(env, intent, false);
    if (pi.latest_charge) chargeId = stripeId(pi.latest_charge, "ch");
  }
  if (intent && !(chargeFirst && chargeId)) {
    const pi = await paymentIntent(env, intent, true).catch(() => undefined);
    const fingerprint = pi?.payment_method?.card?.fingerprint;
    if (typeof fingerprint === "string" && fingerprint) return fingerprint;
    chargeId ??= pi?.latest_charge ? stripeId(pi.latest_charge, "ch") : null;
  }
  if (chargeId && intent) {
    const charge = await stripeRequest(env, `charges/${chargeId}`);
    const fingerprint = charge.payment_method_details?.card?.fingerprint;
    if (charge.id === chargeId && stripeId(charge.payment_intent, "pi") === intent && typeof fingerprint === "string" && fingerprint) return fingerprint;
  }
  throw new ApiError(502, "stripe_unavailable", "Stripe request failed; retry later");
}

async function resolveUnknownDisputes(env: Env, tenantId: string, live: boolean) {
  const tenant = getTenantStub(env, tenantId);
  const unknown = await tenant.unresolvedStripeDisputes(live).catch(error => billingRpcError(error, "unresolvedStripeDisputes"));
  for (const d of unknown) {
    const fingerprint = await disputedFingerprint(env, d.intent, d.charge, true).catch(() => {
      throw new ApiError(503, "stripe_unavailable", "Stripe request failed; retry later");
    });
    await tenant.recordStripeDispute({ ...d, intent: d.intent!, live, fingerprint }).catch(error => billingRpcError(error, "recordStripeDispute"));
  }
}

type CardOrder = Awaited<ReturnType<TenantDO["replaceMissingStripeCustomer"]>>;
async function createCardSession(env: Env, tenantId: string, initial: CardOrder,
  create: (order: CardOrder, customer: string) => Promise<StripeObject>) {
  const tenant = getTenantStub(env, tenantId);
  let order = initial;
  for (let attempt = 0; attempt < 2; attempt++) {
    let customer = order.customerId;
    if (!customer) {
      const params = new URLSearchParams({ "metadata[tenant]": tenantId, "metadata[purpose]": PURPOSE });
      const result = await stripeRequest(env, "customers", params, order.createKey!);
      if (!/^cus_[A-Za-z0-9]+$/.test(result.id ?? "") || (result.livemode !== undefined && result.livemode !== configured(env).live)) {
        throw new ApiError(502, "stripe_unavailable", "Unexpected Stripe customer response.");
      }
      customer = await tenant.bindStripeOrderCustomer(order.orderId, order.createKey!, result.id)
        .catch(error => billingRpcError(error, "bindStripeOrderCustomer"));
    }
    const result = await create(order, customer);
    if (!result.missingCustomer) return result;
    if (!attempt) order = await tenant.replaceMissingStripeCustomer(order.orderId, customer)
      .catch(error => billingRpcError(error, "replaceMissingStripeCustomer"));
  }
  throw new ApiError(502, "stripe_unavailable", "Stripe request failed; retry later");
}

async function readBillingObject(request: Request) {
  return objectInput(await request.json().catch(() => invalidBillingInput("Expected a JSON object.")));
}

export async function patchBilling(env: Env, request: Request) {
  const auth = await writeAuth(env, request);
  const patch = billingPatch(await readBillingObject(request));
  await readBillingControls(env, auth.tenantId, false);
  if (patch.autoTopUp?.enabled && env.STRIPE_AUTO_TOP_UP !== "on") throw billingError("auto_top_up_unavailable");
  const { actor, lookupUnavailable } = await actorFor(env, request, auth);
  const result = await getTenantStub(env, auth.tenantId).applyBillingPatch({ ...patch, actor })
    .catch(error => billingRpcError(error, "applyBillingPatch"));
  if (!result.ok && result.code === "console_required" && lookupUnavailable) throw billingError("billing_settings_unavailable");
  if (result.ok) return Response.json(result.controls);
  return Response.json({ error: { code: result.code, message: result.message }, effect: result.effect }, { status: result.status });
}

function confirmationResponse(result: { code: string; message: string; effect: unknown; status: number }) {
  return Response.json({ error: { code: result.code, message: result.message }, effect: result.effect }, { status: result.status });
}

export async function createCardSetup(env: Env, request: Request) {
  const auth = await writeAuth(env, request);
  const actor = await requireCardAccess(env, request, auth, true);
  const body = await readBillingObject(request);
  const confirm = validateConfirm(body.confirm);
  const autoTopUp = body.autoTopUp === undefined ? undefined : objectInput(body.autoTopUp);
  if (autoTopUp && ((autoTopUp.thresholdUsd === undefined && autoTopUp.amountUsd === undefined) || autoTopUp.enabled !== undefined)) {
    invalidBillingInput("Auto top-up needs `thresholdUsd` and `amountUsd`.");
  }
  const settings = autoTopUp && billingPatch({ autoTopUp }).autoTopUp;
  const page = billingUrl(env, request);
  const { live } = configured(env), tenant = getTenantStub(env, auth.tenantId);
  await resolveUnknownDisputes(env, auth.tenantId, live);
  const prepared = await tenant.reserveStripeCardSetup({ ...settings, confirm, actor: actor!, live })
    .catch(error => billingRpcError(error, "reserveStripeCardSetup"));
  if (!prepared.ok) return confirmationResponse(prepared);
  const result = await createCardSession(env, auth.tenantId, prepared.order, async ({ orderId: order }, customer) => {
    page.hash = "";
    const join = page.search ? "&" : "?";
    const params = new URLSearchParams({ mode: "setup", customer, currency: "usd", "payment_method_types[0]": "card",
      client_reference_id: order, success_url: `${page}${join}card=saved&session={CHECKOUT_SESSION_ID}`, cancel_url: `${page}${join}card=cancelled` });
    for (const [key, value] of Object.entries({ purpose: "agent-runtime-card", order, tenant: auth.tenantId })) {
      params.set(`metadata[${key}]`, value);
      params.set(`setup_intent_data[metadata][${key}]`, value);
    }
    const session = await stripeRequest(env, "checkout/sessions", params, `camelrun:card-setup:${order}`, true);
    if (customer && session.missingCustomer) return { missingCustomer: true };
    if (!validCheckoutUrl(session.url) || session.mode !== "setup" || session.livemode !== live ||
        session.client_reference_id !== order || session.metadata?.order !== order || session.customer !== customer) {
      throw new ApiError(502, "stripe_unavailable", "Unexpected Stripe Checkout response");
    }
    return { url: session.url as string };
  });
  return Response.json(result);
}

function validCheckoutUrl(url: unknown) {
  try {
    const checkout = new URL(typeof url === "string" ? url : "");
    return checkout.origin === "https://checkout.stripe.com" && !checkout.username && !checkout.password;
  } catch { return false; }
}

async function detach(env: Env, id: string | undefined, tenantId: string, order: string | undefined) {
  if (id) await stripeRequest(env, `payment_methods/${encodeURIComponent(id)}/detach`, new URLSearchParams(), `camelrun:detach:${id}`)
    .catch(() => console.warn({ event: "auto_top_up_detach_failed", tenantId, order }));
}

async function recordCard(env: Env, tenantId: string, id: unknown, mode?: string) {
  if (typeof id !== "string" || !/^cs_[A-Za-z0-9_]+$/.test(id)) throw billingError("card_session_not_found");
  const tenant = getTenantStub(env, tenantId);
  const sync = mode === undefined;
  if (await tenant.hasCompletedCardOrder(id, sync).catch(error => billingRpcError(error, "hasCompletedCardOrder"))) return tenant.getBillingControls();
  const expand = new URLSearchParams();
  if (mode !== "payment") expand.append("expand[]", "setup_intent.payment_method");
  if (mode !== "setup") expand.append("expand[]", "payment_intent.payment_method");
  const s = await stripeRequest(env, `checkout/sessions/${id}?${expand}`, undefined, undefined, true);
  const live = configured(env).live, m = s.metadata;
  const setup = s.mode === "setup" && m?.purpose === "agent-runtime-card";
  const payment = s.mode === "payment" && m?.purpose === PURPOSE && m.save_card === "1";
  if (s.id !== id || s.livemode !== live || (!setup && !payment) || m.tenant !== tenantId ||
      !UUID.test(m.order) || s.client_reference_id !== m.order || typeof s.customer !== "string") throw billingError("card_session_not_found");
  if (s.status !== "complete" || (payment && s.payment_status !== "paid")) throw billingError("card_session_incomplete");
  const pm = (setup ? s.setup_intent : s.payment_intent)?.payment_method;
  if (pm?.type !== "card" || !/^pm_[A-Za-z0-9]+$/.test(pm.id ?? "") || (pm.customer && pm.customer !== s.customer) ||
      !pm.card || typeof pm.card.brand !== "string" || !/^\d{4}$/.test(pm.card.last4) || !Number.isInteger(pm.card.exp_month) ||
      !Number.isInteger(pm.card.exp_year) || typeof pm.card.fingerprint !== "string" || !pm.card.fingerprint) throw billingError("card_session_incomplete");
  const result = await tenant.completeStripeCardOrder({ live, order: m.order, sessionId: id, customerId: s.customer,
    paymentMethodId: pm.id, fingerprint: pm.card.fingerprint, brand: pm.card.brand, last4: pm.card.last4, expMonth: pm.card.exp_month, expYear: pm.card.exp_year,
    email: s.customer_details?.email ?? null, ...(setup ? { source: "setup" } : { source: "checkout", paymentIntentId: stripeId(s.payment_intent, "pi") }) })
    .catch(error => billingRpcError(error, "completeStripeCardOrder"));
  await detach(env, result.detachPaymentMethodId, tenantId, m.order);
  if (result.superseded && sync) throw billingError("card_setup_superseded");
  if (result.cardDisputed && sync) throw billingError("card_disputed");
  return result.controls;
}

export async function syncCard(env: Env, request: Request) {
  const auth = await writeAuth(env, request);
  await requireCardAccess(env, request, auth, false);
  const body = await readBillingObject(request);
  if (typeof body.session !== "string" || !/^cs_[A-Za-z0-9_]+$/.test(body.session)) invalidBillingInput("`session` must be a Stripe Checkout session id.");
  return recordCard(env, auth.tenantId, body.session);
}

export async function removeCard(env: Env, request: Request) {
  const auth = await writeAuth(env, request);
  await readBillingControls(env, auth.tenantId, false);
  const { actor } = await actorFor(env, request, auth);
  const result = await getTenantStub(env, auth.tenantId).removeSavedStripeCard({ live: env.STRIPE_MODE === "live", actor })
    .catch(error => billingRpcError(error, "removeSavedStripeCard"));
  await detach(env, result.detachPaymentMethodId, auth.tenantId, result.order);
  return result.controls;
}
