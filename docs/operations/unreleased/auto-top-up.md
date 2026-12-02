Prepaid accounts can change their monthly cap from $1 to $10,000. Raising it requires console sign-in and confirmation. With saved cards enabled, accounts can opt into automatic purchases of credit below a threshold. Refunds of automatic charges and disputes turn auto top-up off.

In a calendar month (UTC), auto top-up adds at most your monthly cap in credit, plus the 5.5% fee on each top-up. A top-up counts in the month its credit lands, and one still in progress counts against the current month. It charges only while the cap leaves spend room that your credit doesn't cover. One exception: if you lower the cap while a charge is already with Stripe, that charge can't be recalled. It still lands and counts toward the month, even if that takes the month past the lower cap.

Config changes: `STRIPE_AUTO_TOP_UP=on` enables saved cards and auto top-up. It defaults to off.

Operator actions: the Stripe checklist in docs/operations/billing.md before turning it on
