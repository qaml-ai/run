import * as Schema from "effect/Schema";
import type { Mutable } from "effect/Types";

const stripePrefix = "stripe:";

export const FundingEntrySchema = Schema.Struct({
  refId: Schema.String,
  kind: Schema.String,
  amountUsd: Schema.Number,
  createdAt: Schema.Number,
});

export const FundingSummarySchema = Schema.Struct({
  purchasedUsd: Schema.Number,
  grantedUsd: Schema.Number,
  refundedUsd: Schema.Number,
  usageUsd: Schema.Number,
  firstTopupAt: Schema.NullOr(Schema.Number),
  /** Set by snapshots whose complete funding history has already been classified. */
  stripePurchasesOnly: Schema.optionalKey(Schema.Literal(true)),
});

/** Revenue is credit funded by Stripe, not operator or migration adjustments. */
export interface FundingEntry extends Mutable<typeof FundingEntrySchema.Type> {}
export interface FundingSummary extends Mutable<typeof FundingSummarySchema.Type> {}

export function stripeLedgerRef(id: string): string {
  return `${stripePrefix}${id}`;
}

export function isStripePurchase(entry: FundingEntry): boolean {
  return (entry.kind === "topup" || entry.kind === "purchase") && entry.amountUsd > 0 && entry.refId.startsWith(stripePrefix);
}

export function isStripeRefund(entry: FundingEntry): boolean {
  return entry.kind === "refund" && entry.amountUsd < 0 && entry.refId.startsWith(stripePrefix);
}

/** Classify older snapshots and the read-only v1 archive without rewriting their ledger. */
export function stripeFundingSummary(summary: FundingSummary, ledger: FundingEntry[]): FundingSummary {
  if (summary.stripePurchasesOnly) return summary;
  let purchasedUsd = 0;
  let refundedUsd = 0;
  let firstTopupAt: number | null = null;
  for (const entry of ledger) {
    if (isStripePurchase(entry)) {
      purchasedUsd += entry.amountUsd;
      firstTopupAt = Math.min(firstTopupAt ?? Infinity, entry.createdAt);
    } else if (isStripeRefund(entry)) {
      refundedUsd += Math.abs(entry.amountUsd);
    }
  }
  // Old snapshots may contain only the newest 500 funding rows. Without the complete
  // history marker, count only positively identified Stripe rows, never an unseen topup.
  return {
    purchasedUsd: Number(purchasedUsd.toFixed(8)),
    grantedUsd: Math.max(0, Number((summary.grantedUsd + summary.purchasedUsd - purchasedUsd).toFixed(8))),
    refundedUsd: Number(refundedUsd.toFixed(8)),
    usageUsd: summary.usageUsd,
    firstTopupAt,
    stripePurchasesOnly: true,
  };
}
