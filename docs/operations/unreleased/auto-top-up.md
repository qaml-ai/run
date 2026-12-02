Prepaid accounts can change their monthly cap from $1 to $10,000. Raising it requires console sign-in and confirmation. With saved cards enabled, accounts can opt into automatic purchases of credit below a threshold. Refunds of automatic charges and disputes turn auto top-up off.

In a calendar month (UTC), auto top-up adds at most your monthly cap in credit, plus the 5.5% fee on each top-up. A top-up counts in the month its credit lands, and one still in progress counts against the current month. It charges only while the cap leaves spend room that your credit doesn't cover. Lowering the cap never takes back what already happened: credit already added this month stays, and a charge Stripe has already accepted still lands. Either can leave the month above the lower cap; auto top-up then charges nothing more this month.

Config changes: `STRIPE_AUTO_TOP_UP=on` enables saved cards and auto top-up. It defaults to off.

Follow the rollout checklist in `docs/operations/billing.md`. Enable the flag and backfill disputes before granting PaymentIntents write access. The backfill reverses verified losses once, including when Stripe later delivers the close webhook.
