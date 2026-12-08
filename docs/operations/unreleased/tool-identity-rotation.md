### Tool identity: two-key JWKS for rotation, and an `aud` another tenant cannot claim

`/v2/.well-known/jwks.json` can publish two keys: the signing key and `TOOL_IDENTITY_NEXT_PUBLIC_JWK` (the key that
signs next) or `TOOL_IDENTITY_PREVIOUS_PUBLIC_JWK` (the key that signed until a planned switch). Webhook-tool
callback tokens verify against the published keys by `kid`, so a key rotated out stops verifying at once. The
procedure is in `docs/operations/deploy-your-own-cloudflare.md` (Rotating the tool identity key).

An MCP server's identity token is no longer aimed wherever its `audience` says. An http(s) `audience` must be on the
server URL's own origin (otherwise the call fails with `400 invalid_mcp_audience`), and any other `audience` is sent
as `<tenant>:<audience>` unless it already starts with `<tenant>:` or `urn:camelrun:<tenant>:`. Before, any tenant
could get a validly signed token aimed at another customer's MCP server. The tools guide now tells verifiers to check
the `tenant` claim. See `docs/guides/tools.md`.

Before enforcing on a deployment with existing MCP servers, `MCP_AUDIENCE_POLICY=observe` keeps the old `aud` and logs
`mcp_runtime_audience_change` for each call the new rule would change or refuse, naming the tenant and server.
