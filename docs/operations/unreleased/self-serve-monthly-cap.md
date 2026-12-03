### API: change the monthly cap with `PATCH /v2/billing`

`PATCH /v2/billing { monthlyCapUsd, confirm? }` sets the account's monthly cap, in whole dollars from $1 to $10,000
(V2-L24).
- Raising it needs `confirm: true` and the console's sign-in key, so every raise is made by a person signed in to the
  console. Any other key gets `403 console_required`, whatever its name.
- Any key with `billing:write` can lower it. A cap at or below this month's spend, or one reached in under about a day
  at the recent rate, needs `confirm: true`; the `409 confirmation_required` answer's `effect` says what it would do.
- Accounts whose billing camelRun manages get `409 cap_managed_by_camelrun`. Caps above $10,000 are still set by
  support.
- `GET /v2/billing` adds `monthlyCapControl`: whether the account can change its cap, the bounds, and who changed it
  last. Each change is recorded in the account's ops audit with the key that made it.
