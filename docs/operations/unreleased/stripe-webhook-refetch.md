### Stripe credit grants come from Stripe, not from the webhook body

A paid Stripe event (`checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`payment_intent.succeeded`) now reads its PaymentIntent back from Stripe before crediting, and credits the tenant,
amount and order Stripe holds. An event whose tenant, credit, order, amount, status or auto top-up customer disagrees
with Stripe's record returns `502 stripe_credit_conflict` and credits nothing. A leaked webhook signing secret can no
longer mint credit for any tenant. Grants keep their `stripe:<payment_intent id>` ledger reference, so a redelivery
still credits once. See `docs/operations/billing.md`.
