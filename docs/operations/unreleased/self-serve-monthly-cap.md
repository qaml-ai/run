### API: change the monthly cap with `PATCH /v2/billing`

`PATCH /v2/billing { monthlyCapUsd, confirm? }` sets the account's monthly cap, in whole dollars from $1 to $10,000
(V2-L24).

- Any `billing:write` key can raise or lower the cap. Every raise needs `confirm: true`.
- A lower cap needs confirmation only if it is at or below month-to-date spend. A `409 confirmation_required`
  response describes the effect.
- Accounts whose billing camelRun manages get `409 cap_managed_by_camelrun`. Caps above $10,000 are still set by
  support.
- When available, `monthlyCapControl` on `GET /v2/billing` shows whether the account can change its cap and the
  allowed range. Each change records the key prefix in the account's ops audit.
