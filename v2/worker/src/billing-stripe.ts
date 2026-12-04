import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { recordCamelRunAnalytics, type AnalyticsTarget } from "./analytics.ts";
import type { AutoTopUpAction } from "./auto-top-up.ts";
import { BillingConfig } from "./effect/config-billing.ts";
import { EgressHttpClient } from "./effect/egress.ts";
import {
  domainFailure, InternalDefectError, ProviderError, ServiceUnavailableError, toApiError, ValidationError, type DomainError,
} from "./effect/errors.ts";
import { stripeLedgerRef } from "./stripe-ledger.ts";
import type { TenantDO } from "./tenant-do.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import { ApiError, extractApiError, type Env } from "./types.ts";

export const PURPOSE = "agent-runtime-credit";
const STRIPE_VERSION = "2026-08-26.dahlia";
export type StripeObject = Record<string, any>;
const StripeRecord = Schema.Record(Schema.String, Schema.Unknown);
type StripeEnv = Pick<Env, "STRIPE_MODE" | "STRIPE_SECRET_KEY" | "STRIPE_WEBHOOK_SECRET" | "STRIPE_BILLING_URL">;
const decodeObject = Schema.decodeUnknownOption(StripeRecord);
const readObject = (value: unknown) => Option.getOrUndefined(decodeObject(value));
const stripeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(StripeRecord));
const uuid = Schema.String.check(Schema.isPattern(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i));
const amount = Schema.Finite.check(
  Schema.isBetween({ minimum: 5, maximum: 1000 }),
  Schema.makeFilter((usd) => Math.abs(usd * 100 - Math.round(usd * 100)) <= 1e-8),
);
const readCheckoutBody = Schema.decodeUnknownEffect(Schema.Struct({
  amountUsd: Schema.optionalKey(Schema.Unknown), requestId: Schema.optionalKey(Schema.Unknown),
}));
const CheckoutSession = Schema.Struct({
  url: Schema.String,
  livemode: Schema.Boolean,
  mode: Schema.Literal("payment"),
  currency: Schema.Literal("usd"),
  amount_total: Schema.Number,
  client_reference_id: Schema.String,
  metadata: Schema.Struct({ order: Schema.String }),
});
const StripeEvent = Schema.fromJsonString(Schema.Struct({
  id: Schema.optionalKey(Schema.Unknown),
  type: Schema.String,
  livemode: Schema.optionalKey(Schema.Unknown),
  data: Schema.optionalKey(Schema.Unknown),
}));
const PurchaseMetadata = Schema.Struct({
  tenant: Schema.String.check(Schema.makeFilter((tenant) => tenant.trim().length > 0)),
  order: uuid,
  credit: Schema.String.check(Schema.isPattern(/^\d+$/), Schema.makeFilter((credit) => Number.isSafeInteger(Number(credit)))),
  auto_top_up: Schema.optionalKey(Schema.Unknown),
});
const Refunds = Schema.Struct({ data: Schema.Array(Schema.Unknown), has_more: Schema.optionalKey(Schema.Unknown) });
const timestampSchema = Schema.String.check(Schema.isPattern(/^\d+$/));
const readSignature = Schema.decodeUnknownOption(
  Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/i)).pipe(Schema.decodeTo(Schema.Uint8ArrayFromHex)),
);

const invalidRequest = (message: string) => new ValidationError({ code: "invalid_request", message });
const invalidAmount = () => invalidRequest("Credit purchases must be $5–$1,000 in whole cents");
const unavailable = (message = "Stripe billing is not configured for this environment") =>
  new ServiceUnavailableError({ code: "stripe_unavailable", message });
const requestFailed = () => new ProviderError({ code: "stripe_unavailable", message: "Stripe request failed; retry later" });
const autoTopUpUnavailable = () => new ServiceUnavailableError({
  code: "auto_top_up_unavailable", message: "Auto top-up isn't available on this account yet. Try again later.",
});
const invalidEvent = (message: string) => new ProviderError({ code: "invalid_stripe_event", message });
const internalError = (cause: unknown) => new InternalDefectError({
  code: "internal_error", message: "Stripe billing operation failed", cause,
});
const tenantCall = <A>(run: () => Promise<A>) => Effect.tryPromise({
  try: run,
  catch: (cause) => {
    const api = extractApiError(cause);
    return api ? domainFailure(cause) : internalError(cause);
  },
});

function price(usd: number) {
  const cents = Math.round(usd * 100);
  const feeCents = Math.round(cents * 550 / 10_000);
  return { creditMicros: cents * 10_000, totalCents: cents + feeCents, feeCents };
}

export function creditPrice(amountUsd: unknown): { creditMicros: number; totalCents: number; feeCents: number } {
  if (!Schema.is(amount)(amountUsd)) throw toApiError(invalidAmount());
  return price(amountUsd);
}

const billingPageEffect = Effect.fn("StripeBillingService.billingPage")(function*(billingUrl: string | undefined, publicUrl: string) {
  const page = yield* Effect.try({
    try: () => new URL(billingUrl ?? new URL("/console/billing", publicUrl)),
    catch: () => unavailable("The billing return URL is invalid"),
  });
  if (page.username || page.password || (page.protocol !== "https:" &&
      !(page.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(page.hostname)))) {
    return yield* unavailable("The billing return URL must use HTTPS");
  }
  return page;
});

export function billingPage(env: Env, requestUrl: string): URL {
  return Effect.runSync(billingPageEffect(env.STRIPE_BILLING_URL, env.VOICE_PUBLIC_URL ?? requestUrl).pipe(Effect.mapError(toApiError)));
}

export function autoTopUpRpcError(error: unknown, method: string, flagOn = true) {
  if (!isMissingRpcMethod(error, method)) throw error;
  if (flagOn) throw toApiError(autoTopUpUnavailable());
  return null;
}

export function isAutoTopUpReadOrOff(action: AutoTopUpAction, body: unknown) {
  return action === "read" || (action === "settings" && body !== null && typeof body === "object" &&
    "enabled" in body && body.enabled === false && Object.keys(body).length === 1);
}

export async function changeAutoTopUp(env: Env, request: Request, action: AutoTopUpAction) {
  const on = env.STRIPE_AUTO_TOP_UP === "on";
  const readBody = () => request.json().catch(() => null);
  let body: unknown = {};
  if (!on) {
    if (request.method !== "GET" && request.method !== "PATCH") return null;
    if (action === "settings") body = await readBody();
    if (!isAutoTopUpReadOrOff(action, body)) return null;
  }
  const { authenticateRequest } = await import("./auth.ts");
  const credentials = authenticateRequest(env, request);
  const auth = on ? await credentials : await credentials.catch(() => null);
  if (!auth || (!on && auth.kind !== "tenant")) return null;
  if (auth.kind !== "tenant") throw new ApiError(403, "forbidden", auth.kind === "oauth"
    ? "OAuth tokens cannot access this endpoint" : "Agent-scoped tokens cannot access tenant management routes");
  const { kind, keyId, scopes } = auth;
  if (on && (action === "settings" || action === "complete")) body = await readBody();
  return getTenantStub(env, auth.tenantId).changeAutoTopUp({ kind, keyId, scopes }, action, body, request.url)
    .catch(error => autoTopUpRpcError(error, "changeAutoTopUp", on));
}

const verifySignature = Effect.fn("StripeBillingService.verifyStripeSignature")(function*(
  raw: string, signature: string | null, secret: Redacted.Redacted<string>, now?: number,
) {
  const fields = (signature ?? "").split(",").map((part) => part.trim().split("="));
  const timestamps = fields.filter(([field]) => field === "t");
  const timestamp = timestamps[0]?.[1];
  if (timestamps.length !== 1 || !Schema.is(timestampSchema)(timestamp) ||
      Math.abs((now ?? (yield* Clock.currentTimeMillis)) / 1000 - Number(timestamp)) > 300) return false;

  return yield* Effect.tryPromise({
    try: async () => {
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(Redacted.value(secret)),
        { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
      const data = new TextEncoder().encode(`${timestamp}.${raw}`);
      for (const [field, hex] of fields) {
        if (field !== "v1") continue;
        const bytes = readSignature(hex);
        // Web Crypto's HMAC verifier performs the constant-time comparison.
        if (Option.isSome(bytes) && await crypto.subtle.verify("HMAC", key, Uint8Array.from(bytes.value), data)) return true;
      }
      return false;
    },
    catch: internalError,
  });
});

/** Verify the raw payload, including all v1 signatures during signing-secret rotation. */
export async function verifyStripeSignature(raw: string, signature: string | null, secret: string, now = Date.now()): Promise<boolean> {
  return Effect.runPromise(verifySignature(raw, signature, Redacted.make(secret), now).pipe(Effect.mapError((error) => error.cause)));
}

/** Any Stripe object id (a string or an expanded object's `id`), unchecked: only for ops analytics points. */
function stripeObjectId(value: unknown): string | undefined {
  const id = typeof value === "string" ? value : readObject(value)?.id;
  return typeof id === "string" ? id : undefined;
}

const stripeId = Effect.fn("StripeBillingService.objectId")((value: unknown, prefix: string) =>
  Schema.decodeUnknownEffect(Schema.String.check(Schema.isPattern(new RegExp(`^${prefix}_[A-Za-z0-9]+$`))))(
    typeof value === "string" ? value : readObject(value)?.id,
  ).pipe(Effect.mapError(() => invalidEvent("Stripe event has an invalid object id"))));

const purchase = Effect.fn("StripeBillingService.purchase")(function*(object: typeof StripeRecord.Type, live: boolean) {
  const metadata = readObject(object.metadata);
  if (metadata?.purpose !== PURPOSE) return null;
  const badMetadata = () => invalidEvent("Stripe purchase metadata is invalid");
  if (object.livemode !== live) return yield* badMetadata();
  const { tenant, credit, auto_top_up } = yield* Schema.decodeUnknownEffect(PurchaseMetadata)(metadata).pipe(Effect.mapError(badMetadata));
  const usd = yield* Schema.decodeUnknownEffect(amount)(Number(credit) / 1e6).pipe(
    Effect.mapError(() => invalidEvent("Stripe purchase credit amount is invalid")),
  );
  const { creditMicros, totalCents } = price(usd);
  return { tenant, creditMicros, totalCents, automatic: auto_top_up === "1" };
});

type Checkout = Pick<TenantDO, "prepareStripeCheckout"> & { tenantId: string; publicUrl?: string };
type CreditLedger = Pick<TenantDO, "addCredits" | "reverseStripeCredit" | "disputeAutoTopUp">;

function stripeBilling(config: BillingConfig["Service"], egress: EgressHttpClient["Service"]) {
  const { stripeMode: mode, stripeSecretKey: secretKey, stripeWebhookSecret: secret } = config;
  const connection = mode && secretKey && new RegExp(`^(sk|rk)_${mode}_`).test(Redacted.value(secretKey)) &&
    secret && Redacted.value(secret).startsWith("whsec_")
    ? Effect.succeed({ key: secretKey, webhookSecret: secret, live: mode === "live" })
    : Effect.fail(unavailable());

  const fetchStripe = Effect.fn("StripeBillingService.fetch")(function*(
    key: Redacted.Redacted<string>, path: string, body?: URLSearchParams, idempotencyKey?: string,
  ) {
    const url = `https://api.stripe.com/v1/${path}`;
    const request = body ? HttpClientRequest.post(url).pipe(HttpClientRequest.bodyUrlParams(body)) : HttpClientRequest.get(url);
    const { response, bytes } = yield* egress.fetchWithPolicy(request.pipe(HttpClientRequest.setHeaders({
      Authorization: `Bearer ${Redacted.value(key)}`,
      "Stripe-Version": STRIPE_VERSION,
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    })), {
      attemptTimeoutMs: 20_000, totalTimeoutMs: 20_000, maxResponseBytes: Infinity,
    }).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.mapError(requestFailed),
    );
    // Never include Stripe's response body in an error: it can contain customer/card data.
    const result = yield* stripeJson(new TextDecoder().decode(bytes)).pipe(Effect.mapError(requestFailed));
    return { status: response.status, body: result };
  });

  const requestStripe = Effect.fn("StripeBillingService.request")(function*(
    key: Redacted.Redacted<string>, path: string, body?: URLSearchParams, idempotencyKey?: string,
  ) {
    const result = yield* fetchStripe(key, path, body, idempotencyKey);
    if (result.status < 200 || result.status >= 300) return yield* requestFailed();
    return result.body;
  });

  const paymentIntent = Effect.fn("StripeBillingService.paymentIntent")(function*(key: Redacted.Redacted<string>, id: string) {
    const intent = yield* requestStripe(key, `payment_intents/${encodeURIComponent(id)}`);
    if (intent.id !== id) return yield* invalidEvent("Stripe payment lookup mismatch");
    return intent;
  });

  return {
    verifyStripeSignature: verifySignature,
    stripeFetch: Effect.fn("StripeBillingService.stripeFetch")(function*(path: string, body?: URLSearchParams, idempotencyKey?: string) {
      const { key } = yield* connection;
      return yield* fetchStripe(key, path, body, idempotencyKey);
    }),
    stripeRequest: Effect.fn("StripeBillingService.stripeRequest")(function*(path: string, body?: URLSearchParams, idempotencyKey?: string) {
      const { key } = yield* connection;
      return yield* requestStripe(key, path, body, idempotencyKey);
    }),
    createStripeCheckout: Effect.fn("StripeBillingService.createStripeCheckout")(function*(
      request: Request, { tenantId, prepareStripeCheckout, publicUrl }: Checkout,
    ) {
      const { key, live } = yield* connection;
      const body = yield* Effect.tryPromise(() => request.json()).pipe(
        Effect.flatMap(readCheckoutBody), Effect.mapError(() => invalidRequest("Expected a JSON object")),
      );
      const usd = yield* Schema.decodeUnknownEffect(amount)(body.amountUsd).pipe(Effect.mapError(invalidAmount));
      const { creditMicros, totalCents, feeCents } = price(usd);
      const requestId = yield* Schema.decodeUnknownEffect(uuid)(body.requestId ?? crypto.randomUUID()).pipe(
        Effect.mapError(() => invalidRequest("requestId must be a UUID")),
      );
      const page = yield* billingPageEffect(config.stripeBillingUrl, publicUrl ?? request.url);
      // MONEY: persist the request identity before external I/O. Retries reuse Stripe's key and exact parameters.
      const order = yield* tenantCall(() => prepareStripeCheckout({ requestId, creditMicros, live, billingUrl: page.toString() }));
      const returnUrl = new URL(order.billingUrl);
      returnUrl.searchParams.set("checkout", "success");
      const successUrl = returnUrl.toString();
      returnUrl.searchParams.set("checkout", "cancelled");
      const params = new URLSearchParams({
        mode: "payment",
        "payment_method_types[0]": "card",
        client_reference_id: order.orderId,
        success_url: successUrl,
        cancel_url: returnUrl.toString(),
        "line_items[0][price_data][currency]": "usd",
        "line_items[0][price_data][product_data][name]": "camelRun credit",
        "line_items[0][price_data][unit_amount]": String(creditMicros / 10_000),
        "line_items[0][quantity]": "1",
        "line_items[1][price_data][currency]": "usd",
        "line_items[1][price_data][product_data][name]": "Processing fee (5.5%)",
        "line_items[1][price_data][unit_amount]": String(feeCents),
        "line_items[1][quantity]": "1",
      });
      const metadata = { purpose: PURPOSE, credit: String(creditMicros), order: order.orderId, tenant: tenantId };
      for (const [name, value] of Object.entries(metadata)) {
        params.set(`metadata[${name}]`, value);
        params.set(`payment_intent_data[metadata][${name}]`, value);
      }
      const unexpectedSession = () => new ProviderError({ code: "stripe_unavailable", message: "Unexpected Stripe Checkout response" });
      const result = yield* requestStripe(key, "checkout/sessions", params, `camelrun:checkout:${order.orderId}`);
      const session = yield* Schema.decodeUnknownEffect(CheckoutSession)(result).pipe(Effect.mapError(unexpectedSession));
      const checkoutUrl = yield* Schema.decodeUnknownEffect(Schema.URLFromString)(session.url).pipe(Effect.mapError(unexpectedSession));
      if (session.livemode !== live || session.amount_total !== totalCents || session.client_reference_id !== order.orderId ||
          session.metadata.order !== order.orderId || checkoutUrl.origin !== "https://checkout.stripe.com" ||
          checkoutUrl.username || checkoutUrl.password) return yield* unexpectedSession();
      return { url: session.url, amountUsd: creditMicros / 1e6, feeUsd: feeCents / 100, totalUsd: totalCents / 100 };
    }),

    handleStripeWebhook: Effect.fn("StripeBillingService.handleStripeWebhook")(function*(
      request: Request, tenantFor: (tenantId: string) => CreditLedger, autoTopUpOn = false,
      /** Where reconciliation points go (Analytics Engine and the long-term pipeline); none in unit tests. */
      analytics?: AnalyticsTarget,
    ) {
      const { key, live, webhookSecret } = yield* connection;
      const raw = yield* Effect.tryPromise({ try: () => request.text(), catch: internalError });
      if (!(yield* verifySignature(raw, request.headers.get("stripe-signature"), webhookSecret))) {
        return yield* new ValidationError({ code: "invalid_stripe_signature", message: "Invalid Stripe signature" });
      }
      const { id: eventId, type, livemode, data } = yield* Schema.decodeUnknownEffect(StripeEvent)(raw).pipe(Effect.mapError(
        () => new ValidationError({ code: "invalid_stripe_event", message: "Invalid Stripe JSON" }),
      ));
      if (livemode !== live) return yield* new ValidationError({ code: "stripe_mode_mismatch", message: "Stripe event mode mismatch" });
      const object = readObject(readObject(data)?.object) ?? {};
      const received = { received: true } as const;
      if (type === "checkout.session.completed" || type === "checkout.session.async_payment_succeeded" || type === "payment_intent.succeeded") {
        const info = yield* purchase(object, live);
        const checkout = type !== "payment_intent.succeeded";
        if (!info || (checkout && object.payment_status !== "paid")) return received;
        if (object.currency !== "usd" || (checkout ? object.mode !== "payment" || object.amount_total !== info.totalCents :
          object.status !== "succeeded" || object.amount_received !== info.totalCents || object.amount !== info.totalCents)) {
          return yield* invalidEvent("Stripe paid amount does not match the credit purchase");
        }
        const intent = yield* stripeId(checkout ? object.payment_intent : object.id, "pi");
        const customer = info.automatic && checkout ? (yield* paymentIntent(key, intent)).customer : object.customer;
        const customerId = typeof customer === "string" ? customer : readObject(customer)?.id;
        // MONEY: both paid event types use the same durable ref; retries cannot add the credit twice.
        yield* tenantCall(() => tenantFor(info.tenant).addCredits({
          amountUsd: info.creditMicros / 1e6, refId: stripeLedgerRef(intent), kind: "topup",
          ...(info.automatic ? { note: "Auto top-up", autoTopUpCustomer: typeof customerId === "string" ? customerId : null } : {}),
        }));
      } else if (type === "charge.dispute.funds_reinstated" || (type === "charge.dispute.closed" && object.status === "won")) {
        // Recorded for ops (docs/operations/billing.md): a reversed dispute credit is not restored automatically.
        recordCamelRunAnalytics(analytics, {
          event: "stripe_dispute_reinstated", tenantId: "", agentId: "",
          stripeWebhook: { eventId: stripeObjectId(eventId), eventType: type,
            paymentIntentId: stripeObjectId(object.payment_intent), objectId: stripeObjectId(object.id) },
        });
      } else if (type === "charge.refunded" || type === "charge.dispute.closed" || type === "refund.updated" || type === "charge.dispute.created") {
        if (type === "charge.dispute.closed" && object.status !== "lost") return received;
        if (type === "refund.updated" && object.status !== "succeeded") return received;
        if (type === "charge.dispute.created" && object.payment_intent == null) return received;
        const intentId = yield* stripeId(object.payment_intent, "pi");
        const intent = yield* paymentIntent(key, intentId);
        const info = yield* purchase(intent, live);
        if (!info) return received;
        const tenant = tenantFor(info.tenant);
        if (type === "charge.dispute.created") {
          const recorded = yield* tenantCall(() => tenant.disputeAutoTopUp()
            .catch(error => autoTopUpRpcError(error, "disputeAutoTopUp", false)));
          if (!recorded && autoTopUpOn) return yield* autoTopUpUnavailable();
          return received;
        }
        if (intent.currency !== "usd" || intent.amount !== info.totalCents || intent.amount_received !== info.totalCents || intent.status !== "succeeded") {
          return yield* invalidEvent("Stripe reversal payment does not match the purchase");
        }
        const reverse = Effect.fn("StripeBillingService.reverseCredit")(function*(item: typeof StripeRecord.Type, kind: "refund" | "dispute") {
          const amountCents = item.amount;
          if (item.currency !== "usd" || (item.livemode !== undefined && item.livemode !== live) ||
              !Schema.is(Schema.Int)(amountCents) || amountCents <= 0 || amountCents > info.totalCents) {
            return yield* invalidEvent("Stripe reversal amount is invalid");
          }
          const id = yield* stripeId(item.id, kind === "refund" ? "re" : "d[pu]");
          yield* tenantCall(() => tenant.reverseStripeCredit({
            paymentIntent: intentId, refId: stripeLedgerRef(`${kind}:${id}`), creditMicros: info.creditMicros,
            totalCents: info.totalCents, amountCents, automatic: info.automatic,
          }).catch((error) => {
            // A reversal before its credit arrived (503, retried by Stripe): recorded with the Stripe ids for ops.
            if (extractApiError(error)?.code === "stripe_payment_pending") {
              recordCamelRunAnalytics(analytics, {
                event: "stripe_reversal_unmatched", tenantId: info.tenant, agentId: "",
                stripeWebhook: { eventId: stripeObjectId(eventId), eventType: type, paymentIntentId: intentId, objectId: id },
              });
            }
            throw error;
          }));
        });
        if (type !== "charge.refunded") {
          yield* reverse(object, type === "refund.updated" ? "refund" : "dispute");
          return received;
        }
        const charge = yield* stripeId(object.id, "ch");
        // The embedded refunds list can be truncated. Walk Stripe's complete list, with durable per-refund receipts.
        let cursor: string | undefined;
        do {
          const query: URLSearchParams = new URLSearchParams({ charge, limit: "100", ...(cursor ? { starting_after: cursor } : {}) });
          const result = yield* requestStripe(key, `refunds?${query}`);
          const invalidList = () => invalidEvent("Invalid Stripe refund list");
          const page = yield* Schema.decodeUnknownEffect(Refunds)(result).pipe(Effect.mapError(invalidList));
          if (page.has_more && page.data.length === 0) return yield* invalidList();
          for (const item of page.data) {
            const refund = readObject(item) ?? {};
            if ((yield* stripeId(refund.charge, "ch")) !== charge ||
                (yield* stripeId(refund.payment_intent, "pi")) !== intentId) {
              return yield* invalidEvent("Stripe refund payment mismatch");
            }
            if (refund.status === "succeeded") yield* reverse(refund, "refund");
          }
          const nextCursor: string | undefined = page.has_more ? yield* stripeId(readObject(page.data.at(-1))?.id, "re") : undefined;
          if (nextCursor && nextCursor === cursor) return yield* invalidEvent("Stripe refund list did not advance");
          cursor = nextCursor;
        } while (cursor);
      }
      return received;
    }),
  };
}

export class StripeBillingService extends Context.Service<StripeBillingService, ReturnType<typeof stripeBilling>>()("camelrun/StripeBillingService") {
  static readonly layer = Layer.effect(this, Effect.gen(function*() {
    return stripeBilling(yield* BillingConfig, yield* EgressHttpClient);
  }));
}

export function withStripeBilling<A>(env: StripeEnv, effect: Effect.Effect<A, DomainError, StripeBillingService>) {
  let provider = ConfigProvider.fromUnknown(env);
  if (env.STRIPE_BILLING_URL === "") {
    provider = ConfigProvider.orElse(provider, ConfigProvider.fromUnknown({ STRIPE_BILLING_URL: "" }, { preserveEmptyStrings: true }));
  }
  const config = BillingConfig.layer.pipe(Layer.provide(ConfigProvider.layer(provider)));
  return effect.pipe(
    Effect.provide(StripeBillingService.layer.pipe(Layer.provide(Layer.mergeAll(config, EgressHttpClient.layer)))),
    Effect.mapError((error) => error instanceof Config.ConfigError ? unavailable() : error),
  );
}
