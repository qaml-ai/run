### Stripe credit follows refunds and dispute outcomes

Paid events apply earlier refunds and lost disputes when Stripe can read them.
When Stripe reinstates funds or closes a dispute as won, ops receives the
previously debited credit amount for manual restoration if the account has a
reversal receipt. Subscribe the billing webhook to `charge.dispute.funds_reinstated`.
See V2-L28 in `v2/docs/LIMITATIONS.md`.
