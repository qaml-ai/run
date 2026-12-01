### Funding: internal billing for our own products, confirmed cap changes, an audit trail and funding alerts

On 2026-12-01 the first enforcement of `monthlyCapUsd` met a $5 cap that had been saved by accident on camelAI's
tenant, and every platform-billed camelAI run was refused for about two hours. Nothing alerted. Now:

- Operator tenants (camelAI, Camel Bots and its canary and cohorts) are billed as **internal**: usage is metered and
  settled as before, but funding never refuses their work (no balance check, no `insufficient_credits`), and their
  monthly cap only alerts unless an operator makes it hard with confirmation. The mode is explicit: kind `operator`
  at creation or registration, `PATCH /v2/admin/ops/account` `billingMode`, or the configured first-party reserve
  tenants. Self-serve and `operator_made` tenants keep strict prepaid billing. Internal usage counts as operator
  cost in the ops reports, never as revenue.
- `PATCH /v2/admin/ops/account` changes only the fields sent and answers 409 `confirmation_required` with what a change
  would refuse (a cap at or below month-to-date spend or under a day of headroom, a hard cap, leaving internal billing)
  unless it has `confirm: true` and a `reason`. `dryRun: true` previews.
- Every operator change to billing, cap, limits and credit is audited in the tenant (`ops_audit`: who, when, old, new,
  why) and listed in the ops account view.
- Every 402 `monthly_cap_exceeded` or `insufficient_credits`, including refusals at admission before any run row
  exists, writes a `funding_blocked` Analytics Engine point. An operator tenant's 402 sends `ops.funding_blocked` at
  once (at most once an hour). The 15-minute cron sends `ops.funding_warning` at 80% and 100% of an operator tenant's
  cap and on a day's spend above 3x its trailing rate.
- `/v2/health/deep` has `funding` (headroom per operator tenant). The ops Health tab shows it, plus every tenant at or
  near its cap. The ops account dialog shows month-to-date spend and the cap's effect next to the cap field, says the
  cap is tenant-wide (not per end user), and asks for confirmation.

Details: `docs/operations/billing.md` (v2 funding) and `v2/docs/MONITORING.md` (Funding).

Config changes: none. After deploying, run `POST /v2/admin/ops/internal-billing/backfill` (admin) to see which
operator tenants are still stored as prepaid, then again with `{"apply": true}`; subscribe the ops alert receiver to
`ops.funding_blocked` and `ops.funding_warning`.
