### Workload authorization grant (`wag`) credentials

Managed Agents vaults (`POST /anthropic/v1/vaults/:id/credentials`) accept `auth.type: "wag"` with `mcp_server_url`,
optional `scope` and optional `aud_tenant`, as Anthropic's API does. No secret is stored. Reads return the credential's
`issuer`: one per account (`<WAG_ISSUER_BASE_URL>/issuers/iss_…`, minted once and stable) or, with
`WAG_ISSUER_MODE=deployment`, one per deployment (`<WAG_ISSUER_BASE_URL>/issuers/deployment`). Auth fields are
immutable; an archived `wag` credential has no `scope`, `aud_tenant` or `issuer`. Input limits match Anthropic's
(URL at most 2047 characters, https, no userinfo, fragment or trailing dot; `scope` at most 512 characters and 16 values; `aud_tenant` at most
256 printable ASCII characters without spaces).

Config changes: `WAG_ISSUER_BASE_URL` (the issuers' base, e.g. `https://run.camelai.com/v2`; unset: `wag` credentials
are refused with a 400 naming it; malformed: `503 wag_unavailable`) and `WAG_ISSUER_MODE` (`tenant`, the default, or
`deployment`).
