import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import type { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import { Auth } from "../../auth.ts";
import type { AutoTopUpAction } from "../../auto-top-up.ts";
import { parseBillingLimit, readBillingViewEffect } from "../../billing-activity.ts";
import { BillingControlsService } from "../../billing-controls.ts";
import { changeAutoTopUp, StripeBillingService, withStripeBilling } from "../../billing-stripe.ts";
import { WorkerEnv } from "../../effect/config.ts";
import { BadRequestError, domainFailure, fromPromise, fromSync, NotFoundError, type DomainError } from "../../effect/errors.ts";
import { getTenantStub, isMissingRpcMethod } from "../../tenant-rpc.ts";
import type { CamelRunApi } from "../contract.ts";
import { AdminAuthMiddleware, AdminFailure, CamelRunAuthMiddleware, tenantRequest, tenantRpc, TenantScope } from "../middleware.ts";
import { apiErrors, decodeRequest, json, optionalQuery, readBoundedRequestText, readJson, requestQuery, webRequest } from "../support.ts";

const capControl = Schema.Struct({ selfServe: Schema.Boolean, minUsd: Schema.Number, maxUsd: Schema.Number });
const balanceUsd = Schema.Number;
const amountUsd = Schema.Number;
const autoTopUp = Schema.Struct({
  revision: Schema.Int,
  enabled: Schema.Boolean,
  thresholdUsd: Schema.Number,
  amountUsd,
  card: Schema.NullOr(Schema.Struct({ brand: Schema.String, last4: Schema.String })),
  offReason: Schema.NullOr(Schema.Literals([
    "turned_off", "declined", "authentication_required", "expired_card", "charge_failed", "unconfirmed",
    "card_removed", "cap_removed", "refunded", "disputed", "suspended",
  ])),
  locked: Schema.Boolean,
  pending: Schema.NullOr(Schema.Literals(["charging", "unconfirmed"])),
  capReached: Schema.Boolean,
});
const billingView = Schema.Struct({
  balanceUsd,
  monthlyCapUsd: Schema.Number, monthSpendUsd: Schema.Number, monthlyCapControl: Schema.optionalKey(capControl),
  autoTopUp: Schema.optionalKey(autoTopUp),
  starterCreditUsd: Schema.Number, starterCreditModel: Schema.String, infraCreditUsd: Schema.optionalKey(Schema.Number),
  defaultModel: Schema.String, accountDefaultModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  platformDefaultModel: Schema.optionalKey(Schema.String), tier: Schema.String, rateLimitRpm: Schema.Number,
  busyAgents: Schema.Struct({ busy: Schema.Number, limit: Schema.NullOr(Schema.Number) }),
  usage: Schema.Array(Schema.Struct({
    day: Schema.String, model: Schema.String, runsCount: Schema.Number, inputTokens: Schema.Number,
    outputTokens: Schema.Number, cacheReadTokens: Schema.Number, vmMs: Schema.Number, agentMs: Schema.Number, costUsd: Schema.Number,
  })),
  recent: Schema.Array(Schema.Struct({
    id: Schema.String, refId: Schema.String, amountUsd, kind: Schema.String, note: Schema.NullOr(Schema.String),
    createdAt: Schema.Number, agentId: Schema.optionalKey(Schema.String), agentKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
  })),
  nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const capUpdated = Schema.Struct({ monthlyCapUsd: Schema.Number, monthlyCapControl: capControl });
const capPreview = Schema.Struct({
  error: Schema.Struct({ code: Schema.Literal("confirmation_required"), message: Schema.String }),
  effect: Schema.Struct({
    message: Schema.String,
    monthlyCap: Schema.Struct({
      fromUsd: Schema.Number, toUsd: Schema.Number, direction: Schema.Literals(["raise", "lower"]),
      roomUsd: Schema.Number, monthSpendUsd: Schema.Number, blocksNow: Schema.Boolean, resetsAt: Schema.String,
    }),
  }),
}).pipe(HttpApiSchema.status(409));

const autoTopUpPath = "/v2/billing/auto-top-up";
const bearerSecurity = { security: [{ bearer: [] }] };

export const BillingGroup = HttpApiGroup.make("billing").add(
  HttpApiEndpoint.get("billing", "/v2/billing", {
    query: optionalQuery("limit", "cursor"), success: billingView, error: apiErrors(400, 500, 503),
  }).annotate(TenantScope, { scope: "billing:read", disallowOAuth: true }).middleware(CamelRunAuthMiddleware),
  HttpApiEndpoint.patch("update", "/v2/billing", {
    payload: Schema.Struct({ monthlyCapUsd: Schema.Number, confirm: Schema.optionalKey(Schema.Boolean) }),
    success: capUpdated, error: [...apiErrors(400, 409, 413, 500, 503), capPreview],
  }).annotate(TenantScope, { scope: "billing:write", disallowOAuth: true }).middleware(CamelRunAuthMiddleware),
  HttpApiEndpoint.get("autoTopUp", autoTopUpPath, {
    success: autoTopUp, error: apiErrors(401, 403, 404, 500, 503),
  }).annotate(OpenApi.Override, bearerSecurity),
  HttpApiEndpoint.patch("updateAutoTopUp", autoTopUpPath, {
    payload: Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean), thresholdUsd: Schema.optionalKey(Schema.Number),
      amountUsd: Schema.optionalKey(amountUsd), revision: Schema.optionalKey(Schema.Int),
    }),
    success: autoTopUp, error: apiErrors(400, 401, 403, 404, 409, 500, 503),
  }).annotate(OpenApi.Override, bearerSecurity),
  HttpApiEndpoint.post("setupAutoTopUpCard", `${autoTopUpPath}/card`, {
    success: Schema.Struct({ url: Schema.String }), error: apiErrors(401, 403, 404, 409, 500, 502, 503),
  }).annotate(OpenApi.Override, bearerSecurity),
  HttpApiEndpoint.post("completeAutoTopUpCard", `${autoTopUpPath}/card/complete`, {
    payload: Schema.Struct({ sessionId: Schema.String }),
    success: autoTopUp, error: apiErrors(400, 401, 403, 404, 409, 500, 502, 503),
  }).annotate(OpenApi.Override, bearerSecurity),
  HttpApiEndpoint.delete("removeAutoTopUpCard", `${autoTopUpPath}/card`, {
    success: autoTopUp, error: apiErrors(401, 403, 404, 500, 503),
  }).annotate(OpenApi.Override, bearerSecurity),
  HttpApiEndpoint.post("checkout", "/v2/billing/checkout", {
    payload: Schema.Struct({ amountUsd, requestId: Schema.optionalKey(Schema.String) }),
    success: Schema.Struct({ url: Schema.String, amountUsd, feeUsd: Schema.Number, totalUsd: Schema.Number }),
    error: apiErrors(400, 401, 403, 409, 500, 502, 503),
  }).annotate(OpenApi.Description, "Requires a Bearer token with billing:write. OAuth tokens cannot use checkout.")
    .annotate(OpenApi.Override, { security: [{ bearer: [] }] }),
  HttpApiEndpoint.post("stripeWebhook", "/v2/billing/stripe/webhook", {
    headers: { "stripe-signature": Schema.optionalKey(Schema.String) },
    payload: Schema.Struct({
      type: Schema.String, livemode: Schema.Boolean,
      data: Schema.optionalKey(Schema.Struct({ object: Schema.Unknown })),
    }),
    success: Schema.Struct({ received: Schema.Literal(true) }), error: apiErrors(400, 500, 502, 503),
  }),
  HttpApiEndpoint.post("credits", "/v2/billing/credits", {
    payload: Schema.Struct({
      tenantId: Schema.optionalKey(Schema.String), amountUsd: Schema.Union([Schema.Number, Schema.String]),
      refId: Schema.String, note: Schema.optionalKey(Schema.String),
    }),
    success: Schema.Struct({ balanceUsd }), error: apiErrors(400, 404, 409, 500),
  }).annotate(AdminFailure, { status: 403, code: "forbidden", message: "Only an admin can add credits" })
    .middleware(AdminAuthMiddleware),
);

type BillingRequest = { request: HttpServerRequest.HttpServerRequest };

const jsonBody = Schema.fromJsonString(Schema.Unknown);
const creditAmount = Schema.Number.check(Schema.isFinite(), Schema.makeFilter((amount) => amount !== 0));

const stripeResponse = (error: DomainError) => error._tag === "InternalDefectError" ? domainFailure(error.cause) : error;

function autoTopUpHandler(action: AutoTopUpAction) {
  return Effect.fn("Billing.autoTopUp")(function*({ request }: BillingRequest) {
    const env = yield* WorkerEnv;
    const raw = webRequest(request);
    const state = yield* fromPromise(() => changeAutoTopUp(env, raw, action));
    if (state === null) {
      const path = new URL(request.url, raw.url).pathname;
      return yield* new NotFoundError({ code: "not_found", message: `Route not found: ${raw.method} ${path}` });
    }
    return json(state);
  });
}

export function billingHandlers(api: typeof CamelRunApi) {
  return HttpApiBuilder.group(api, "billing", (handlers) => handlers
    .handleRaw("billing", Effect.fn("Billing.get")(function*({ request }: BillingRequest) {
      const { env, auth } = yield* tenantRequest;
      const query = requestQuery(request);
      const limit = yield* fromSync(() => parseBillingLimit(query.get("limit") ?? undefined));
      const page = yield* readBillingViewEffect(env, auth.tenantId, {
        limit, cursor: query.get("cursor") ?? undefined,
      });
      return yield* tenantRpc((tenant) => tenant.getBillingControls()).pipe(
        Effect.map(({ monthlyCapControl }) => json({ ...page, monthlyCapControl })),
        Effect.catch(() => Effect.as(Effect.logWarning("Billing controls unavailable"), json(page))),
      );
    }))
    .handleRaw("update", Effect.fn("Billing.update")(function*({ request }: BillingRequest) {
      const { env, auth } = yield* tenantRequest;
      const controls = yield* BillingControlsService;
      const raw = yield* fromPromise(() => readBoundedRequestText(webRequest(request), 16 * 1024));
      const decoded = yield* decodeRequest(jsonBody, raw, "Expected a JSON object.");
      const body = yield* controls.billingPatch(decoded);
      const result = yield* Effect.tryPromise({
        try: () => getTenantStub(env, auth.tenantId).applyBillingPatch(body, auth.keyId ?? ""),
        catch: (error) => isMissingRpcMethod(error, "applyBillingPatch")
          ? controls.billingError("billing_settings_unavailable") : domainFailure(error),
      });
      return json(result, "effect" in result ? 409 : 200);
    }))
    .handleRaw("autoTopUp", autoTopUpHandler("read"))
    .handleRaw("updateAutoTopUp", autoTopUpHandler("settings"))
    .handleRaw("setupAutoTopUpCard", autoTopUpHandler("card"))
    .handleRaw("completeAutoTopUpCard", autoTopUpHandler("complete"))
    .handleRaw("removeAutoTopUpCard", autoTopUpHandler("remove"))
    .handleRaw("checkout", Effect.fn("Billing.checkout")(function*({ request }: BillingRequest) {
      const env = yield* WorkerEnv;
      const auth = yield* Auth;
      const raw = webRequest(request);
      const caller = yield* auth.authenticate(env, raw);
      yield* auth.assertTenantScope(caller, "billing:write", { disallowOAuth: true });
      return json(yield* withStripeBilling(env, StripeBillingService.use((stripe) => stripe.createStripeCheckout(raw, {
        tenantId: caller.tenantId, publicUrl: env.VOICE_PUBLIC_URL,
        prepareStripeCheckout: (input) => getTenantStub(env, caller.tenantId).prepareStripeCheckout(input),
      })).pipe(Effect.mapError(stripeResponse))));
    }))
    .handleRaw("stripeWebhook", Effect.fn("Billing.stripeWebhook")(function*({ request }: BillingRequest) {
      const env = yield* WorkerEnv;
      return json(yield* withStripeBilling(env, StripeBillingService.use((stripe) => stripe.handleStripeWebhook(
        webRequest(request), (tenantId) => getTenantStub(env, tenantId), env.STRIPE_AUTO_TOP_UP === "on",
      )).pipe(Effect.mapError(stripeResponse))));
    }))
    .handleRaw("credits", Effect.fn("Billing.credits")(function*({ request }: BillingRequest) {
      const env = yield* WorkerEnv;
      const body = yield* fromPromise(() =>
        readJson<{ tenantId?: string; amountUsd: number; refId: string; note?: string }>(request));
      let targetTenantId = yield* fromSync(() => body.tenantId?.trim());
      if (!targetTenantId) {
        const caller = yield* Auth.use((auth) => auth.authenticate(env, webRequest(request))).pipe(Effect.orElseSucceed(() => null));
        if (!caller) return yield* new BadRequestError({ code: "invalid_request", message: "`tenantId` is required with X-Admin-Key" });
        targetTenantId = caller.tenantId;
      }
      const amount = yield* fromSync(() => Number(body.amountUsd));
      const amountUsd = yield* decodeRequest(creditAmount, amount, "`amountUsd` must be a non-zero number");
      const refId = yield* fromSync(() => body.refId?.trim());
      if (!refId) return yield* new BadRequestError({ code: "invalid_request", message: "`refId` is required" });
      if (refId.startsWith("stripe:")) {
        return yield* new BadRequestError({ code: "invalid_credit_ref", message: "Stripe references are reserved for verified payment events" });
      }
      const tenantId = targetTenantId;
      return json(yield* fromPromise(() => getTenantStub(env, tenantId).addCredits({ amountUsd, refId, note: body.note })));
    }))).pipe(Layer.provide([Auth.layer, BillingControlsService.layer]));
}
