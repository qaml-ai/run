### Operators can list and remove a tenant's stored provider keys and rotate its API keys

New routes on the Cloudflare Access operator door only (`/ops/v2/admin/ops/tenants/<tenant>/...`; the console-cookie
`/ops/api` proxy and the ops MCP cannot reach them). Each call needs a `reason` and is recorded in the tenant's operator
audit with the Access identity. No stored value is ever returned.

- `GET provider-keys?reason=`: stored provider keys (tenant-level and per key scope): provider, scope, base URL host,
  API style, whether a key and custom headers are set, update time.
- `DELETE provider-keys/<provider>[?scope=]` with `{"reason"}`: removes one. The tenant then uses the platform's key for
  that provider, as if it had never stored one.
- `GET api-keys?reason=`: id, name, prefix, scopes, created and last-used time, and whether operators may revoke it.
- `POST api-keys` with `{"name","reason"}`: mints a full-access key, stored as `ops:<name>` so the tenant's token list
  shows an operator issued it; the token is in this response only.
- `POST api-keys/<id>/revoke` with `{"reason"}`: revokes a plain API key. Console sign-in and team-member keys are
  refused (`409 not_revocable`); they belong to their accounts.

Operators still cannot act as a tenant. See [vault key rotation](vault-key-rotation.md) for calling the Access door with
a service token.
