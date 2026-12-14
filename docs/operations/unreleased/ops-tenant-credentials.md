### Operators can list and remove a tenant's stored provider keys and API keys, and grant credits, from the ops MCP

New operator routes (`/v2/admin/ops/tenants/<tenant>/...`), reachable through the Cloudflare Access operator door
(`/ops/v2/...`) and the ops MCP's tools; the console-cookie `/ops/api` proxy cannot reach them. Each call needs a
`reason` and is recorded in the tenant's operator audit with the operator identity. No stored value is ever returned.

- `GET provider-keys?reason=` (MCP `list_provider_keys`): stored provider keys (tenant-level and per key scope):
  provider, scope, base URL host, API style, whether a key and custom headers are set, update time.
- `DELETE provider-keys/<provider>[?scope=]` with `{"reason"}` (MCP `delete_provider_key`): removes one. The tenant
  then uses the platform's key for that provider, as if it had never stored one.
- `GET api-keys?reason=` (MCP `list_api_keys`): id, name, prefix, scopes, created and last-used time, and whether
  operators may revoke it.
- `POST api-keys/<id>/revoke` with `{"reason"}` (MCP `revoke_api_key`): revokes a plain API key. Console sign-in and
  team-member keys are refused (`409 not_revocable`); they belong to their accounts.

There is deliberately no operator mint: a tenant creates and rotates its own API keys through the tenant API
(`POST /v2/tokens`, then revoke the old key).

The ops MCP also gains `grant_credits` (`tenantId`, positive `amountUsd`, `kind` `grant` or `topup`, `reason`,
optional idempotent `refId`), which uses the existing `POST /v2/admin/ops/account/credits` path; `stripe:` references
stay refused. All five tools run only for a signed-in operator (OAuth, Access or a console session, not a bare admin key)
allowed to mutate, the same gate as `suspend_account`. See
[the ops MCP](ops-mcp.md).

Operators still cannot act as a tenant. See [vault key rotation](vault-key-rotation.md) for calling the Access door with
a service token.
