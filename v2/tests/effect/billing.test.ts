import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer, Logger, Redacted, Schema } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { BillingActivityService, decodeBillingCursor, encodeBillingCursor } from "../../worker/src/billing-activity.ts";
import { BillingControlsService, billingError, billingPatch } from "../../worker/src/billing-controls.ts";
import { StripeBillingService } from "../../worker/src/billing-stripe.ts";
import { BillingConfig } from "../../worker/src/effect/config-billing.ts";
import { workerConfigProvider } from "../../worker/src/effect/config.ts";
import { EgressHttpClient } from "../../worker/src/effect/egress.ts";
import { InsufficientCreditsError, MonthlyCapExceededError, ValidationError } from "../../worker/src/effect/errors.ts";
import { FundingGuardService } from "../../worker/src/funding-guard.ts";
import { STARTER_CREDIT_MODEL, StarterCreditService } from "../../worker/src/starter-credit.ts";
import type { Env } from "../../worker/src/types.ts";

const stripeEnv = {
  STRIPE_MODE: "test",
  STRIPE_BILLING_URL: "https://run.example/console/billing",
  STRIPE_SECRET_KEY: "sk_test_synthetic_billing_key",
  STRIPE_WEBHOOK_SECRET: "whsec_synthetic_billing_secret",
} as const;

it.effect("loads the existing Stripe settings and keeps both secrets redacted", () =>
  Effect.gen(function*() {
    const config = yield* BillingConfig;
    expect(config.stripeMode).toBe("test");
    expect(config.stripeBillingUrl).toBe(stripeEnv.STRIPE_BILLING_URL);
    expect(Redacted.isRedacted(config.stripeSecretKey)).toBe(true);
    expect(Redacted.isRedacted(config.stripeWebhookSecret)).toBe(true);
    yield* Effect.logInfo(config.stripeSecretKey, config.stripeWebhookSecret);
    const log = (yield* TestConsole.logLines).join("\n");
    expect(log).toContain("<redacted>");
    expect(log).not.toContain(stripeEnv.STRIPE_SECRET_KEY);
    expect(log).not.toContain(stripeEnv.STRIPE_WEBHOOK_SECRET);
  }).pipe(
    Effect.provide(BillingConfig.layer.pipe(Layer.provide(ConfigProvider.layer(workerConfigProvider(stripeEnv as Env))))),
    Effect.provide(Logger.layer([Logger.consoleJson])),
  ));

it.effect("allocates starter credit to Luna and prioritizes an enforced cap", () =>
  Effect.gen(function*() {
    const { assertPlatformFunds } = yield* StarterCreditService;
    const billing = { balanceUsd: 0, starterCreditUsd: 1, monthlyCapUsd: 10, monthSpendUsd: 9.5 };
    expect(yield* assertPlatformFunds(billing, STARTER_CREDIT_MODEL)).toBe(0.5);
    const noCash = yield* Effect.flip(assertPlatformFunds(billing));
    expect(noCash).toBeInstanceOf(InsufficientCreditsError);
    expect(noCash.message).toContain(`Starter credit covers only ${STARTER_CREDIT_MODEL}.`);

    const spent = { ...billing, monthSpendUsd: 10 };
    expect(yield* Effect.flip(assertPlatformFunds(spent))).toBeInstanceOf(MonthlyCapExceededError);
    expect(yield* assertPlatformFunds(spent, undefined, true)).toBe(Infinity);
    expect(yield* Effect.flip(assertPlatformFunds({ ...spent, hardMonthlyCap: true }, undefined, true)))
      .toBeInstanceOf(MonthlyCapExceededError);
  }).pipe(Effect.provide(StarterCreditService.layer)));

it.effect("decodes a billing patch with the existing validation precedence and messages", () =>
  Effect.gen(function*() {
    const service = yield* BillingControlsService;
    for (const [body, code, message] of [
      [[], "invalid_request", "Expected a JSON object."],
      [{ other: true }, "invalid_request", "`PATCH /v2/billing` takes only `monthlyCapUsd` and `confirm`."],
      [{ confirm: false }, "invalid_request", "Send `monthlyCapUsd`."],
      [{ monthlyCapUsd: 1.5, confirm: null }, "invalid_request", "`monthlyCapUsd` must be whole dollars from $1 to $10,000."],
      [{ monthlyCapUsd: 10001, confirm: null }, "cap_above_self_serve_max", "Monthly caps above $10,000 are set by camelRun support: email support@camelai.com."],
      [{ monthlyCapUsd: 10, confirm: "true" }, "invalid_request", "`confirm` must be true or false."],
    ] as const) {
      const failure = yield* Effect.flip(service.billingPatch(body));
      expect(failure).toBeInstanceOf(ValidationError);
      expect(failure).toMatchObject({ code, message });
      expect(() => billingPatch(body)).toThrow(message);
    }
    expect(yield* service.billingPatch({ monthlyCapUsd: 10000, confirm: false })).toEqual({ monthlyCapUsd: 10000, confirm: false });
    expect(service.billingError("cap_managed_by_camelrun")._tag).toBe("ConflictError");
    expect(billingError("billing_settings_unavailable")).toMatchObject({ status: 503, code: "billing_settings_unavailable" });
  }).pipe(Effect.provide(BillingControlsService.layer)));

it.effect("checks billing page limits and canonical cursors before looking up the tenant", () =>
  Effect.gen(function*() {
    const { readBillingView } = yield* BillingActivityService;
    const env = {} as Env;
    expect(yield* Effect.flip(readBillingView(env, "tenant", { limit: 201 }))).toMatchObject({ code: "invalid_request" });
    const cursor = encodeBillingCursor(42);
    expect(decodeBillingCursor(cursor)).toBe(42);
    expect(yield* Effect.flip(readBillingView(env, "tenant", { limit: 50, cursor: `${cursor}=` })))
      .toMatchObject({ code: "invalid_cursor" });
  }).pipe(Effect.provide(BillingActivityService.layer)));

it.effect("uses the clock for funding warning keys and cap resets across UTC months", () =>
  Effect.gen(function*() {
    const guard = yield* FundingGuardService;
    const snapshot = {
      tenantId: "ops", billingMode: "internal", configuredFirstParty: false, operator: true, hardMonthlyCap: true,
      balanceUsd: 0, monthlyCapUsd: 100, monthSpendUsd: 90, todaySpendUsd: 32, trailingDailyUsd: 10,
    };
    const headroom = yield* guard.computeFundingHeadroomEffect(snapshot);
    expect(headroom).toMatchObject({ status: "warn", capEnforced: true, capHeadroomDays: 1 });
    expect(yield* Effect.flip(guard.computeFundingHeadroomEffect({ ...snapshot, balanceUsd: "0" })))
      .toBeInstanceOf(Schema.SchemaError);

    yield* TestClock.setTime(Date.UTC(2026, 10, 30, 23, 59, 59, 999));
    expect((yield* guard.fundingWarningsEffect(headroom)).map(({ key }) => key))
      .toEqual(["cap_80:2026-11:100", "spend_spike:2026-11-30"]);
    yield* TestClock.adjust(1);
    expect((yield* guard.fundingWarningsEffect(headroom)).map(({ key }) => key))
      .toEqual(["cap_80:2026-12:100", "spend_spike:2026-12-01"]);
    const change = yield* guard.previewCapChangeEffect(headroom, { monthlyCapUsd: 90 }, false, true);
    expect(change).toMatchObject({ blocksNow: true, requiresConfirmation: true });
    expect(change.message).toContain("until 2027-01-01 UTC");
  }).pipe(Effect.provide(FundingGuardService.layer)));

const stripeLayer = (fetch: typeof globalThis.fetch) => StripeBillingService.layer.pipe(Layer.provideMerge(Layer.mergeAll(
  BillingConfig.testLayer({
    stripeMode: stripeEnv.STRIPE_MODE,
    stripeBillingUrl: stripeEnv.STRIPE_BILLING_URL,
    stripeSecretKey: Redacted.make(stripeEnv.STRIPE_SECRET_KEY),
    stripeWebhookSecret: Redacted.make(stripeEnv.STRIPE_WEBHOOK_SECRET),
  }),
  EgressHttpClient.testLayer(fetch),
)));

const rejectFetch = async () => { throw new Error("Unexpected Stripe request"); };
const rejectTenant = () => { throw new Error("Unexpected Stripe ledger access"); };
const webhook = (body: string, signature: string) => new Request("https://run.example/v2/billing/stripe/webhook", {
  method: "POST", body, headers: { "stripe-signature": signature },
});

async function sign(raw: string, timestamp: number) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(stripeEnv.STRIPE_WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${raw}`));
  const hex = Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `t=${timestamp},v1=${"0".repeat(64)},v1=${hex}`;
}

describe("Stripe billing", () => {
  it.effect("verifies the raw body and rotated signatures before decoding and checking the event mode", () =>
    Effect.gen(function*() {
      const stripe = yield* StripeBillingService;
      const now = Date.UTC(2026, 11, 1);
      yield* TestClock.setTime(now);
      const raw = '{"type":"customer.created","livemode":false}';
      const sig = yield* Effect.promise(() => sign(raw, now / 1000));
      expect(yield* stripe.handleStripeWebhook(webhook(raw, sig), rejectTenant)).toEqual({ received: true });
      expect(yield* Effect.flip(stripe.handleStripeWebhook(webhook(`${raw} `, sig), rejectTenant)))
        .toMatchObject({ code: "invalid_stripe_signature" });
      for (const [body, code] of [["{", "invalid_stripe_event"], ['{"type":"customer.created","livemode":true}', "stripe_mode_mismatch"]]) {
        const signed = yield* Effect.promise(() => sign(body, now / 1000));
        expect(yield* Effect.flip(stripe.handleStripeWebhook(webhook(body, signed), rejectTenant))).toMatchObject({ code });
      }
      yield* TestClock.adjust(300_001);
      expect(yield* Effect.flip(stripe.handleStripeWebhook(webhook(raw, sig), rejectTenant)))
        .toMatchObject({ code: "invalid_stripe_signature" });
    }).pipe(Effect.provide(stripeLayer(rejectFetch))));

  it.effect("validates checkout before persisting an order and keeps upstream response details private", () => {
    const calls: string[] = [];
    const orderId = "00000000-0000-4000-8000-000000000001";
    const context = {
      tenantId: "tenant",
      prepareStripeCheckout: async () => {
        calls.push("prepare");
        return { orderId, billingUrl: stripeEnv.STRIPE_BILLING_URL };
      },
    };
    const checkout = (amountUsd: number, requestId = orderId) => new Request("https://run.example/v2/billing/checkout", {
      method: "POST", body: JSON.stringify({ amountUsd, requestId }),
    });
    return Effect.gen(function*() {
      const stripe = yield* StripeBillingService;
      expect(yield* Effect.flip(stripe.createStripeCheckout(checkout(4.99), context))).toMatchObject({ code: "invalid_request" });
      expect(yield* Effect.flip(stripe.createStripeCheckout(checkout(5, "invalid"), context))).toMatchObject({
        code: "invalid_request", message: "requestId must be a UUID",
      });
      expect(calls).toEqual([]);
      expect(yield* Effect.flip(stripe.createStripeCheckout(checkout(5), context))).toMatchObject({
        _tag: "ProviderError", code: "stripe_unavailable", message: "Stripe request failed; retry later",
      });
      expect(calls).toEqual(["prepare", "fetch"]);
    }).pipe(Effect.provide(stripeLayer(async () => {
      calls.push("fetch");
      return new Response("Synthetic provider detail", { status: 500 });
    })));
  });
});
