### Billing: auto top-up and the monthly cap in the console

**Auto top-up.** Settings › Billing can turn on auto top-up: when credit falls below an amount you choose, your saved
card is charged and credit is added.
- Every step that charges says how much before you click.
- A paused or switched-off auto top-up shows a notice across the console, with the reason and the fix.
- It appears once the API's auto top-up is switched on (`STRIPE_AUTO_TOP_UP`).

**Monthly cap.** You can raise or lower the cap yourself, from $1 to $10,000 a month.
- When this month's spend reaches it, new runs can't start until the 1st (UTC).
- It also bounds auto top-up, which adds at most your monthly cap in credit in a month.

**Activity.** Rows read "Auto top-up" for automatic charges and "Credit added" for purchases.
