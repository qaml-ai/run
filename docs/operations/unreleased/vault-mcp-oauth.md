### `mcp_oauth` vault credentials, refreshed by camelRun

Both compatibility facades now take `mcp_oauth` vault credentials in their vendor's shape: an OAuth access token for
one MCP server URL, with an optional `refresh` block (`client_id`, `refresh_token`, `token_endpoint`,
`token_endpoint_auth` `none`, `client_secret_basic` or `client_secret_post`, `scope`, `resource`). They were a 400.

camelRun refreshes the access token before a turn when it expires within 5 minutes, and when the MCP server answers 401
(the request is retried once with the new token). A returned refresh token replaces the stored one. Refreshes of one
credential run one at a time in the account's object, so concurrent 401s share one exchange. The token endpoint passes
the same SSRF guard as webhooks on every call, and no redirect is followed.

A refused refresh fails the MCP call with `mcp_oauth_reauth_required` and marks the credential: camelRun makes no
further exchange until the access token, refresh token or client secret is updated. A transient failure is
`mcp_oauth_refresh_failed` and is retried by the next call. The Managed Agents facade also serves
`POST /v1/vaults/:id/credentials/:id/mcp_oauth_validate` with Anthropic's `valid`, `invalid` and `unknown` verdicts.

Reads never return the access token, refresh token or client secret. Each is sealed with `VAULT_SECRET`. See
`v2/docs/compat/anthropic-managed-agents.md` (Vaults, OAuth refresh) and `v2/docs/compat/openai-agents.md` (Vaults).

#### Rollout

While an account's object still runs code from before this change (Durable Object updates are deferred up to 24
hours), creating or updating an `mcp_oauth` credential is a 503 and nothing is stored. An agent object on older code
sends the stored token without the 401 refresh. The refresh before a turn still runs.
