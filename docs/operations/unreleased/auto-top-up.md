### Auto top-up, built and switched off

When an account's credit falls below an amount it chooses, camelRun can charge its saved card once to add more, with
the same 5.5% fee as adding credit by hand (V2-L28). The monthly cap is the only spending limit: at the cap it waits
until next month. A decline, an expired card, a bank that wants to approve the charge, a refund, a dispute or a suspension turns it
off with the reason; only a person turns it back on. A charge Stripe doesn't answer turns it off too, and the
account's object looks the charge up until it knows. A dispute also locks it until ops clears the lock.

The card is saved on its own Stripe page, never while buying credit. Settings › Billing has an Auto top-up section, and
a notice shows on other pages while it's off after a failure. Both appear only where the API reports `autoTopUp`.

Any API key can read it (`GET /v2/billing/auto-top-up`) and turn it off (`PATCH` with `{"enabled":false}`). Who may
turn it on, change its amounts or manage its card is one rule, `TenantDO.canEnableCharges`, which refuses everyone
until the founder decides. Ops clear a dispute lock, or one unconfirmed charge by its `attemptId`, with
`POST /v2/admin/ops/account/auto-top-up/unlock`.

Config changes: `STRIPE_AUTO_TOP_UP` gates new enrollment and new charges; leave it unset until the enable rule lands.
To turn it on: deploy with it unset, wait 24 hours for deferred objects to update, subscribe the Stripe webhook to
`charge.dispute.created`, then set it to `on`. To stop new charges, unset it; they stop as each object updates, within
24 hours. Enrolled accounts keep their off switch, dispute lock, refund and cap protections and lookups either way.
Keep the dispute subscription while any account might be enrolled, and after the first account enrolls, don't roll
the code back below this release: stop it with the flag. Runbook and Stripe test-mode checklist:
`docs/operations/billing.md`.
