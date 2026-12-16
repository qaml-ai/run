### Runtime MCP access tokens (V2-L79)

MCP servers can opt into RFC 9068 with `auth: { type: "runtime", tokenFormat: "rfc9068" }`.
The new tokens use `at+jwt`, identify the agent in `client_id` and place the run actor in `act.sub`.
Discover the issuer and public key URL at `/v2/.well-known/openid-configuration`.
Existing configurations keep the original JWT and string actor.

Config changes — `TOOL_IDENTITY_RS256_JWKS` optionally selects RS256 for the new format.
The existing Ed25519 key works without changes.
