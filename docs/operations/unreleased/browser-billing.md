### Browser billing: $0.12 per Chromium hour, shorter idle timeout, a 4-hour cap

An open browser is billed until it closes; it closes after 5 idle minutes (configurable up to 20) or 4 hours.

- **Price.** Chromium on Cloudflare Browser Run is now $0.12 per browser-hour (it was $0.09), still metered to the
  millisecond with no minimum, for one-shot calls and interactive sessions. Kitesurf stays $0 until Cloudflare
  publishes a price, and your own CDP browser stays $0. The new price applies to sessions opened after the deploy: a
  session keeps the rate it opened at, so one open across the deploy finishes at $0.09.
- **Idle timeout.** A browser session now closes after 5 minutes unused by default (it was 10). The range is unchanged:
  `idleTimeoutSeconds` from 30 to 1200, per session or with the agent's `browser.idleTimeoutSeconds`.
  `browser_live_view` raises it to the link's lifetime, up to 20 minutes, while a person uses the browser.
- **Maximum lifetime.** Every session closes 4 hours after it opened, however busy. The close is `closedBy:
  "max_lifetime"`, and the next call on that session fails with `410 browser_session_expired` (it is never silently
  reopened). `browser_sessions` shows an open session's `expiresAt`.
- **Account cap.** An account may hold 20 open Chromium sessions across all its agents. One more `browser_open` fails
  with `429 browser_session_limit`, naming the limit. Kitesurf and CDP sessions are not counted. Operators can change it
  per account with `browserSessionLimit` on `PATCH /v2/admin/ops/account` (`null` restores the default).
- **Kitesurf metering.** A Kitesurf session is metered only while its browser is connected (each connection, from
  connect to teardown), not for the wall time between turns when its browser does not exist. It is still $0.
- **Visibility.** A session's `usage.tool_recorded` browser event now carries `idleMs`, its open time with no browser
  call in flight, beside `closedBy`, which can now also be `max_lifetime`. The new price and `closedBy` value replace
  the $0.09 and the four `closedBy` values in the earlier browser notes in this release. See `docs/pricing.md` and
  `docs/guides/browser.md`.
