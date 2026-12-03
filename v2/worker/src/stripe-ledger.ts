/** Revenue is credit funded by Stripe, not operator or migration adjustments. */
export interface FundingEntry {
  refId: string;
  kind: string;
  amountUsd: number;
  createdAt: number;
}

export interface FundingSummary {
  purchasedUsd: number;
  grantedUsd: number;
  refundedUsd: number;
  usageUsd: number;
  firstTopupAt: number | null;
  /** Set by snapshots whose complete funding history has already been classified. */
  stripePurchasesOnly?: true;
}

export function isStripePurchase(entry: FundingEntry): boolean {
  return (entry.kind === "topup" || entry.kind === "purchase") && entry.amountUsd > 0 && entry.refId.startsWith("stripe:");
}

export function isStripeRefund(entry: FundingEntry): boolean {
  return entry.kind === "refund" && entry.refId.startsWith("stripe:") &&
    (entry.amountUsd < 0 || entry.refId.startsWith("stripe:restore:"));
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
      refundedUsd -= entry.amountUsd;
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
