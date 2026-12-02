### Browser sessions: a reused name opens cleanly, and an interrupted close is still billed

Fixes #1443.

- **Reopening a name.** `browser_open` with the `name` of a session closed in the last 24 hours used to fail after
  Browser Run had started the new browser, which then ran unbilled for up to 20 minutes and held one of the account's
  20 Chromium slots for up to 4 hours 10 minutes. It now opens a new session. The closed one stays in
  `browser_sessions` under its own id (`<name>~<8 hex>`) with its own bill. Any failure after Browser Run gives a
  browser releases the browser and the slot. While the earlier close is still finishing, the open answers
  `409 browser_session_closing`.
- **Interrupted close.** A restart while a Chromium session was closing could leave it unbilled (up to $0.48 for a
  4-hour session) with its slot held. The close now records the release and the bill as owed in the same write that
  marks it closed; the agent's next alarm finishes them and bills the session once, up to that moment, at most 20
  minutes past the close and 4 hours in all. Such a session can be billed up to about 30 seconds more than its browser
  ran.
- **Known limit.** When one run closes a name and opens it again, both sessions are billed, but their
  `usage.tool_recorded` events share the envelope `id`, so a receiver that counts each `id` once sees the first only.
  See `docs/guides/browser.md`.
