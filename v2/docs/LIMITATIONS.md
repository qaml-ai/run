# v2 limitations and fixes

This ledger records v2 limitations before their fixes. The retired AWS camelFS
ledger remains in `docs/design/camel-fs-v0-limitations.md`.

| ID | Recorded | Limitation | Fix |
| --- | --- | --- | --- |
| V2-L1 | 2026-11-29 | The v1 deletion removed Stripe checkout and webhook handling. The v2 console could not sell credit, and only administrative grants could fund tenants. | Restore authenticated checkout, signature-verified payment events and idempotent reversals in `v2/worker/src/billing-stripe.ts`. Deployment and Stripe endpoint registration remain operator work. |
| V2-L2 | 2026-11-29 | Ops revenue classified every `topup` ledger row as a purchase, including migrated v1 balances and administrative adjustments. First-party reserve replenishment already uses `grant`. | Count purchase revenue only for positive `topup` rows whose `ref_id` starts with `stripe:`. Historical balances and ledger rows are unchanged. |
| V2-L4 | 2026-11-29 | Ops OAuth reauthentication cleared only some legacy console cookies. A signed-in visit to `/console/sign-in` rendered Agents and lost the OAuth return path. Password and non-allowlisted accounts could approve unusable ops grants. | Clear both session cookie paths on every authorize sign-in redirect, keep the explicit SPA sign-in route reachable, and check the existing operator policy before consent. |
| V2-L5 | 2026-11-29 | Open signup grants sandbox access without shared authentication rate limits, new-account resource quotas or operator suspension controls. VM statistics do not expose egress bytes. There is no transactional email sender in v2. | Keep password signup open by default with optional OAuth-only or invite modes, Turnstile, shared counters, disposable-domain filtering, metered quotas and reversible suspension. Leave email verification delivery behind an explicit sender interface. See `v2/docs/SIGNUP_ABUSE.md`. |
