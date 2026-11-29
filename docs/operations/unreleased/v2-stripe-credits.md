### Restore credit purchases on v2

The console billing page can buy credit through Stripe Checkout again. Purchases
use the existing $5–$1,000 range and 5.5% processing fee; $10 credit costs $10.55.
Verified Stripe webhooks credit each payment once and apply proportional refunds
and lost disputes once. Ops revenue now counts only Stripe-backed purchases,
excluding grants and first-party credit replenishment.

Operators must configure the Stripe secrets and register
`https://run.camelai.com/v2/billing/stripe/webhook` before enabling purchases.
Setup and event subscriptions are in `docs/operations/billing.md`. This resolves
V2-L1 and V2-L2 in `v2/docs/LIMITATIONS.md`.
