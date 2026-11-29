# v2 limitations and fixes

This ledger records v2 limitations before their fixes. The retired AWS camelFS
ledger remains in `docs/design/camel-fs-v0-limitations.md`.

| ID | Recorded | Limitation | Fix |
| --- | --- | --- | --- |
| V2-L1 | 2026-11-29 | The v1 deletion removed Stripe checkout and webhook handling. The v2 console could not sell credit, and only administrative grants could fund tenants. | Restore authenticated checkout, signature-verified payment events and idempotent reversals in `v2/worker/src/billing-stripe.ts`. Deployment and Stripe endpoint registration remain operator work. |
| V2-L2 | 2026-11-29 | Ops revenue classified every `topup` ledger row as a purchase, including migrated v1 balances and administrative adjustments. First-party reserve replenishment already uses `grant`. | Count purchase revenue only for positive `topup` rows whose `ref_id` starts with `stripe:`. Historical balances and ledger rows are unchanged. |
