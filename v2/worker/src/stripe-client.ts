import { ApiError, type Env } from "./types.ts";

const STRIPE_VERSION = "2026-08-26.dahlia";
export type StripeObject = Record<string, any>;
type StripeEnv = Pick<Env, "STRIPE_MODE" | "STRIPE_SECRET_KEY" | "STRIPE_WEBHOOK_SECRET">;

export function configured(env: StripeEnv): { key: string; live: boolean } {
  const key = env.STRIPE_SECRET_KEY;
  if (!key || !["test", "live"].includes(env.STRIPE_MODE ?? "") ||
      !new RegExp(`^(sk|rk)_${env.STRIPE_MODE}_`).test(key) || !env.STRIPE_WEBHOOK_SECRET?.startsWith("whsec_")) {
    throw new ApiError(503, "stripe_unavailable", "Stripe billing is not configured for this environment");
  }
  return { key, live: env.STRIPE_MODE === "live" };
}

export function stripeId(value: unknown, prefix: string): string {
  const id = typeof value === "string" ? value : (value as StripeObject | null)?.id;
  if (typeof id !== "string" || !new RegExp(`^${prefix}_[A-Za-z0-9]+$`).test(id)) {
    throw new ApiError(502, "invalid_stripe_event", "Stripe event has an invalid object id");
  }
  return id;
}

export function disputeId(value: unknown): string {
  return stripeId(value, "(?:dp|du)");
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

// Only evidence returned for the failed payment can distinguish a replacement from the card that declined.
export function failedCardFingerprint(pi?: StripeObject, method?: StripeObject): string | null {
  const value = pi?.latest_charge?.payment_method_details?.card?.fingerprint ?? pi?.last_payment_error?.payment_method?.card?.fingerprint ??
    method?.card?.fingerprint ?? pi?.payment_method?.card?.fingerprint;
  return typeof value === "string" && value ? value : null;
}

export async function stripeRequest(env: StripeEnv, path: string, body?: URLSearchParams, idempotencyKey?: string, returnCardErrors = false,
  onServerError?: (requestId: string) => void): Promise<StripeObject> {
  const { key } = configured(env);
  // Never include Stripe's response body in an error: it can contain customer/card data.
  try {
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
    if (!response.ok) {
      const requestId = response.headers.get("Request-Id");
      if (response.status >= 500 && requestId) onServerError?.(requestId);
      if (returnCardErrors && response.status >= 400 && response.status < 500 && response.status !== 403 && response.status !== 429) {
        const { error } = await response.json() as StripeObject;
        const missingCard = error?.code === "resource_missing" && (path.startsWith("checkout/sessions/") || path.startsWith("customers/") ||
          error.param === "customer" || error.param === "payment_method" || (!error.param && path === "payment_intents"));
        if (path === "checkout/sessions") {
          const expiry = body?.get("expires_at");
          if (response.status === 400 && error?.type === "invalid_request_error" && error.param === "expires_at" &&
              expiry && Number(expiry) < Math.floor(Date.now() / 1000) + 1800) return { staleExpiry: true };
          if (error?.code === "resource_missing" && error.param === "customer") return { missingCustomer: true };
          throw new Error("Stripe request failed");
        }
        if (error?.type === "idempotency_error") throw new Error("Stripe request failed");
        if (error?.type === "card_error" || missingCard) {
          const code = (v: unknown) => typeof v === "string" && /^[a-z0-9_]{1,80}$/.test(v) ? v : null;
          return { ok: false, httpStatus: response.status, type: code(error.type), code: code(error.code),
            missingParam: missingCard && (error.param === "payment_method" || error.param === "customer") ? error.param : null,
            declineCode: code(error.decline_code), failedFingerprint: failedCardFingerprint(error.payment_intent, error.payment_method),
            latest_charge: error.payment_intent?.latest_charge?.id ?? error.payment_intent?.latest_charge, paymentIntentId: /^pi_[A-Za-z0-9]+$/.test(error.payment_intent?.id ?? "")
              ? error.payment_intent.id : null };
        }
      }
      throw new Error("Stripe request failed");
    }
    const value: unknown = await response.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Stripe response");
    return value;
  } catch {
    throw new ApiError(502, "stripe_unavailable", "Stripe request failed; retry later");
  }
}

