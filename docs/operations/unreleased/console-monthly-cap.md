### Billing: change the monthly cap in the console

Settings › Billing has a Spending section with the monthly cap. An account can raise or lower its own cap, from $1 to
$10,000 a month.
- Before you save, the dialog says what the new cap does: how much more your agents can spend this month, when they
  reach it at the recent spend, and whether your credit runs out first. A cap at or below this month's spend says it
  stops new runs now; a raise that is still under it says runs stay stopped.
- When this month's spend reaches the cap, the row and the Credit card say so, new runs can't start until the 1st
  (UTC), and Raise cap is the page's main button. The dialog suggests a cap that lasts to the end of the month.
- The row says who last changed the cap: you, an API key (by the end of its prefix), or camelRun support.
- Accounts whose billing camelRun manages see the cap without a way to change it. Caps above $10,000 are still set by
  email.
- The section appears once the API reports `monthlyCapControl` (`PATCH /v2/billing`). Until then, the Credit card
  shows the cap as before.
