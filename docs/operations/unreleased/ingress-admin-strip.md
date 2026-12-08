### Admin headers stop at the ingress; /ops trusts the account, not the cookie

The ingress now drops `X-Admin-Key`, `X-Tenant-Id`, `X-OAuth-Session`, `X-Ops-Viewer` and any `X-Internal-*` header
from every request it forwards to the API Worker: `/v2`, the Claude, OpenAI and AgentCore compatibility APIs,
`/channels/webhook/*`, `/mcp`, OAuth discovery and `/health`, not only `/oauth`. The production API Worker has no public
route of its own any more (`run.camelai.com/v2*` is served by the ingress), so the admin key and tenant impersonation
are unreachable from the public internet: admin access exists only where the ingress injects it after its own checks
(the console, `/ops`, OAuth consent). Operator scripts that called `https://run.camelai.com/v2/admin/*` or
`/v2/billing/credits` with `X-Admin-Key` no longer reach the Worker that way; `/ops/api/*` and the ops MCP remain.

A console cookie now authorizes `/ops` (and ops OAuth grants) only through the account behind its API key, looked up
by the API Worker (`POST /v2/admin/ops/console-identity`): the key must be live and bound to the account, the session
newer than the account's last sign-out-everywhere, and the allowlisted email or GitHub login must be one the account's
own Google or GitHub identity proved. Identity fields sealed inside the cookie are no longer trusted, so a cookie forged
with the session secret alone authorizes nothing.
