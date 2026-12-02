### Ops account view: `repos` count, and the browser session cap in the dialog

- `GET /v2/admin/ops/account` (and the ops MCP `account` tool) report the account's repo count as `counts.repos`.
  `counts.volumes` is the same number, deprecated: it stays for one release and is then removed. Read `repos`.
- The ops account dialog sets the per-account browser session cap (`browserSessionLimit`), next to the sessions open
  now (`account.browser_sessions_open`, new). Like the funding fields, it sends only what changed and is audited.
- `PATCH /v2/admin/ops/account` now asks for confirmation (409 `confirmation_required`, `browserEffect`) before a
  browser session cap of 0, which refuses every `browser_open`, or one under the sessions open now; send
  `confirm: true` with a `reason`. `dryRun: true` returns `browserEffect` too. See `docs/operations/billing.md`.
