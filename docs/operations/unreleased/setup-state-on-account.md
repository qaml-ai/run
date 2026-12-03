### Get started's state is kept on the account

The account now keeps two facts Get started needs (V2-L20). `GET /v2/settings` returns `setup` (`"skipped"`,
`"done"` or `null`) and `firstApiKeyRunAt`, when the account first started a run with an API key or an agent token
(`null` until then). `PATCH /v2/settings` takes `{ "setup": "skipped" | "done" | null }`, so skipping or finishing
setup holds on every browser and device; any other value is `400 invalid_request`.

A run counts when the request starts it and takes its run slot: `POST /v2/agents/:idOrKey/runs`, `PUT
/v2/agents/:key` with a `prompt`, and the Claude Managed Agents API, the OpenAI Agents API and Hosted MCP, called with
an API key or, where the route takes one, an agent token. It counts the request, not the outcome: a run that then fails
still sets it. The console's own sign-in keys, OAuth (MCP clients) and the admin key don't count, nor do
`whileRunning: "steer"`, `POST /v2/runs` and `/v2/runs/text`, `/v2/decisions`, voice calls, and runs an agent starts
on its own (channels, schedules, triggers, workflows, sub-agents). The account writes the time once, and its runs
after that run no statement for it.

The console signs in with a key named `console-session` (or `scan-login-session` for scan login). A self-serve account
made before 2026-12-02 can still sign in with the key made with the account, named `default`; that key doesn't count
either. `POST /v2/tokens` now refuses the names `console-session` and `scan-login-session` (`400 invalid_request`).

This is the same record the ops `customer_health` report (`first_api_run`) and the `ops.new_customer` alert read: one
copy, one rule. An account whose runtime recorded it under the earlier ops-only release keeps that time; it moves into
the account's settings the next time the account's runtime starts.

There is no backfill: runs before this release aren't counted, so an account made before it reads `null` until its
next API-key run.

While a release rolls out, an account whose runtime has not updated answers `GET /v2/settings` without the two fields,
and a `PATCH` with `setup` with `503 settings_unavailable`, storing nothing. The TypeScript SDK's `AccountSettings`
and `settings.update()` carry the new fields.
