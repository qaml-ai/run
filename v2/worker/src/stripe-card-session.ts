import { billingError } from "./billing-controls.ts";
import { configured, stripeId, stripeRequest, type StripeObject } from "./stripe-client.ts";
import type { SavedCardInput } from "./tenant-billing.ts";
import type { Env } from "./types.ts";

export const PURPOSE = "agent-runtime-credit";
export const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function fetchCardSession(env: Env, id: string, mode?: string) {
  const expand = new URLSearchParams();
  if (mode !== "payment") expand.append("expand[]", "setup_intent.payment_method");
  if (mode !== "setup") expand.append("expand[]", "payment_intent.payment_method");
  return stripeRequest(env, `checkout/sessions/${id}?${expand}`, undefined, undefined, true);
}

export function verifiedCard(env: Env, tenantId: string, id: string, s: StripeObject): SavedCardInput {
  const live = configured(env).live, m = s.metadata;
  const setup = s.mode === "setup" && m?.purpose === "agent-runtime-card";
  const payment = s.mode === "payment" && m?.purpose === PURPOSE && m.save_card === "1";
  if (s.id !== id || s.livemode !== live || (!setup && !payment) || m.tenant !== tenantId ||
      !UUID.test(m.order) || s.client_reference_id !== m.order || typeof s.customer !== "string") throw billingError("card_session_not_found");
  if (s.status !== "complete" || (payment && s.payment_status !== "paid")) throw billingError("card_session_incomplete");
  const pm = (setup ? s.setup_intent : s.payment_intent)?.payment_method;
  if (pm?.type !== "card" || !/^pm_[A-Za-z0-9]+$/.test(pm.id ?? "") ||
      !pm.card || typeof pm.card.brand !== "string" || !/^\d{4}$/.test(pm.card.last4) || !Number.isInteger(pm.card.exp_month) ||
      !Number.isInteger(pm.card.exp_year)) throw billingError("card_session_incomplete");
  const methodAttached = pm.customer === s.customer;
  const fingerprint = methodAttached ? pm.card.fingerprint ?? null : null;
  if (fingerprint === null ? !payment : typeof fingerprint !== "string" || !fingerprint) throw billingError("card_session_incomplete");
  return { live, order: m.order, sessionId: id, customerId: s.customer,
    paymentMethodId: pm.id, ...(!methodAttached && { methodAttached }), fingerprint, brand: pm.card.brand, last4: pm.card.last4, expMonth: pm.card.exp_month, expYear: pm.card.exp_year,
    email: s.customer_details?.email ?? null, ...(setup ? { source: "setup" } : { source: "checkout", paymentIntentId: stripeId(s.payment_intent, "pi") }) };
}

export async function detachCard(env: Env, id: string | undefined, tenantId: string, order: string | undefined) {
  if (id) await stripeRequest(env, `payment_methods/${encodeURIComponent(id)}/detach`, new URLSearchParams(), `camelrun:detach:${id}`)
    .catch(() => console.warn({ event: "auto_top_up_detach_failed", tenantId, order }));
}
