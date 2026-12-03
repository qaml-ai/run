### Stripe credit follows refunds and dispute outcomes

Paid events apply earlier refunds and lost disputes when Stripe can read them.
A won dispute or partial reinstatement restores purchased credit after
accounting for other refunds and losses on the payment. Subscribe the
billing webhook to `charge.dispute.funds_reinstated`.
See V2-L28 in `v2/docs/LIMITATIONS.md`.
