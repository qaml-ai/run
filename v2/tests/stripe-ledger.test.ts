import assert from "node:assert/strict";
import { test } from "node:test";
import { isStripePurchase, isStripeRefund, stripeFundingSummary } from "../worker/src/stripe-ledger.ts";

const row = (refId: string, amountUsd = 10, kind = "topup", createdAt = 1) => ({ refId, kind, amountUsd, createdAt });

test("revenue requires Stripe references and positive purchase or negative refund amounts", () => {
  assert.equal(isStripePurchase(row("stripe:pi_paid")), true);
  assert.equal(isStripePurchase(row("stripe:pi_paid", 10, "purchase")), true);
  for (const ref of ["ops:adjustment", "migration:balance", "purchase:cs_live_legacy", "starter_grant:signup"]) {
    assert.equal(isStripePurchase(row(ref)), false);
  }
  assert.equal(isStripePurchase(row("stripe:pi_paid", 0)), false);
  assert.equal(isStripePurchase(row("stripe:pi_paid", -10)), false);
  assert.equal(isStripePurchase(row("stripe:pi_paid", 10, "grant")), false);
  assert.equal(isStripeRefund(row("stripe:refund:re_test", -5, "refund")), true);
  assert.equal(isStripeRefund(row("ops:refund", -5, "refund")), false);
});

test("legacy aggregates reclassify adjustments without turning them into buyers", () => {
  const ledger = [row("ops:adjustment", 5), row("migration:balance", 20, "purchase"), row("stripe:pi_paid", 10, "topup", 3)];
  const summary = stripeFundingSummary({ purchasedUsd: 35, grantedUsd: 5, refundedUsd: 0, usageUsd: 4, firstTopupAt: 1 }, ledger);
  assert.deepEqual(summary, { purchasedUsd: 10, grantedUsd: 30, refundedUsd: 0, usageUsd: 4, firstTopupAt: 3, stripePurchasesOnly: true });
  assert.deepEqual(stripeFundingSummary(summary, ledger), summary, "already-classified summaries are not debited twice");
});

test("truncated old snapshots never label unobserved topups as purchases", () => {
  const summary = stripeFundingSummary({ purchasedUsd: 25.1, grantedUsd: 5, refundedUsd: 2, usageUsd: 4, firstTopupAt: 1 }, []);
  assert.deepEqual(summary, { purchasedUsd: 0, grantedUsd: 30.1, refundedUsd: 0, usageUsd: 4, firstTopupAt: null, stripePurchasesOnly: true });
});
