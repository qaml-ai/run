### Stripe credit follows refunds and dispute outcomes

Paid events apply earlier refunds and lost disputes when the Stripe lookup
succeeds within three seconds. Subscribe the billing webhook to
`charge.dispute.funds_reinstated`. For a reinstatement or win with a PaymentIntent,
ops can find the event, dispute and payment IDs in `stripe_dispute_reinstated`.
See V2-L28 in `v2/docs/LIMITATIONS.md`.
