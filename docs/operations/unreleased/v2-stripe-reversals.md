### Stripe credit follows refunds and dispute outcomes

Paid events apply earlier refunds and lost disputes when Stripe can read them.
A won dispute or reinstatement restores the credit previously debited for that
dispute. Subscribe the billing webhook to `charge.dispute.funds_reinstated`.
See V2-L28 in `v2/docs/LIMITATIONS.md`.
