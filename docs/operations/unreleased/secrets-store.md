### Shared secrets can come from Secrets Store

A secret that several camelRun Workers share can now live once in the account's Cloudflare Secrets Store, bound to
each Worker that needs it, so a rotation is one change. `SECRET_SOURCES` says where each comes from: `NAME=worker` (a
Worker secret, the default), `NAME=store` (the Secrets Store binding `STORE_<NAME>`) or `NAME=env` (a self-host
environment variable). It takes `ADMIN_SECRET`, `CONSOLE_SESSION_SECRET`, `SCAN_LOGIN_ADMIN_TOKEN`,
`SCAN_LOGIN_SECRET`, `TURNSTILE_SECRET` and `TURNSTILE_SITE_KEY`. A store value is read on each request, so an update
is used by the next one. Nothing falls back to a Worker secret: a missing binding answers
`503 secret_binding_missing` and a failed read `503 secret_store_unavailable`, on the requests that need that secret.

MCP server and webhook tool headers have a second key, `ss1`, the Secrets Store secret bound as
`STORE_TOOL_HEADER_KEY`. `TOOL_HEADER_KEY_ID=ss1` seals new values with it; values sealed with `vs1` (`VAULT_SECRET`)
keep opening with `vs1`. An `ss1` value with no binding fails by name with `tool_header_key_unavailable`.

`npm run check:config` checks `SECRET_SOURCES`, the bindings and `TOOL_HEADER_KEY_ID`, and the deploy stops before any
Worker ships when a bound store secret does not exist. Nothing changes until a deployment sets `SECRET_SOURCES` or
`TOOL_HEADER_KEY_ID`. See the deploy guide, `docs/operations/deploy-your-own-cloudflare.md#secrets-store`.
