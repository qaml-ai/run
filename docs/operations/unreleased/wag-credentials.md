### Workload authorization grant (`wag`) credentials

Managed Agents vaults (`POST /anthropic/v1/vaults/:id/credentials`) accept `auth.type: "wag"` with `mcp_server_url`,
optional `scope` and optional `aud_tenant`, as Anthropic's API does. No secret is stored. Reads return the credential's
`issuer`: one per account (`<WAG_ISSUER_BASE_URL>/issuers/iss_…`, minted once and stable) or, with
`WAG_ISSUER_MODE=deployment`, one per deployment (`<WAG_ISSUER_BASE_URL>/issuers/deployment`). Auth fields are
immutable; an archived `wag` credential has no `scope`, `aud_tenant` or `issuer`. Input limits match Anthropic's
(URL at most 2047 characters, https, no userinfo, fragment or trailing dot; `scope` at most 512 characters and 16 values; `aud_tenant` at most
256 printable ASCII characters without spaces).

Config changes: `WAG_ISSUER_BASE_URL` (the issuers' base, e.g. `https://run.camelai.com/v2`; unset: `wag` credentials
are refused with a 400 naming it; malformed: `503 wag_unavailable`), `WAG_ISSUER_MODE` (`tenant`, the default, or
`deployment`), secret `WAG_SIGNING_PRIVATE_JWK` (EC P-256 private JWK with a `kid`) and rotation slots
`WAG_SIGNING_NEXT_PUBLIC_JWK` and `WAG_SIGNING_PREVIOUS_PUBLIC_JWK`, set on the API Worker and on the tenant script
(`camelrun-v2-prod-tenant`, which signs the grants), with the same values. The production configs set
`WAG_ISSUER_BASE_URL=https://run.camelai.com/v2` and `WAG_ISSUER_MODE=tenant`. An operator must
provision the same signing key on both scripts before deploying these settings.

camelRun is a grant issuer (draft-carleton-workload-authz-grant-02): grants are ES256 JWTs with `typ: oauth-wag+jwt`,
signed by a new key separate from the tool identity key, living 30 seconds. Each issuer publishes
`<issuer>/.well-known/openid-configuration` (also at the RFC 8414 §3 locations
`/.well-known/openid-configuration/v2/issuers/<id>` and `/.well-known/oauth-authorization-server/v2/issuers/<id>`,
which the ingress forwards) and its JWKS at `<issuer>/jwks.json`. The BYO installer generates the key into
`secrets.json` and sets `WAG_ISSUER_BASE_URL=https://<host>/v2` and `WAG_ISSUER_MODE=deployment`.

At MCP connect time, a session's server bound to a `wag` credential gets an access token: camelRun discovers the
server's authorization server (RFC 9728, then RFC 8414 or OIDC discovery), signs a grant and exchanges it
(`urn:ietf:params:oauth:grant-type:jwt-bearer`, `resource`, `scope`, no client authentication). Tokens are cached in
the account's object per (credential, agent), renewed before expiry or after a 401; a refusal backs off (30 s doubling
to 15 min). Failures are `run_warning`s named `mcp_authentication_failed_error` or `mcp_connection_failed_error`.
