# Workload authorization grants (`wag`)

A `wag` credential lets an agent reach an MCP server without any stored secret. camelRun signs a short-lived grant
that says which agent is calling, the MCP server's authorization server checks it against the issuer you registered
there, and it hands back an access token for that one MCP server. Nothing is stored in a vault, and nothing enters
the sandbox.

camelRun follows [draft-carleton-workload-authz-grant-02](https://www.ietf.org/archive/id/draft-carleton-workload-authz-grant-02.txt)
and the shape of Claude Managed Agents' `wag` credentials, so an authorization server that accepts Anthropic's grants
accepts camelRun's once it trusts camelRun's issuer.

## 1. Create the credential

```ts
const cred = await client.beta.vaults.credentials.create(vault.id, {
  display_name: "Tickets",
  auth: { type: "wag", mcp_server_url: "https://mcp.example.com/mcp", scope: "tickets:read", aud_tenant: "acme" },
} as never); // the published SDK types don't list wag yet
cred.auth.issuer; // "https://run.camelai.com/v2/issuers/iss_…"
```

- `mcp_server_url`: https, at most 2047 characters, no username or password. `scope` (optional): at most 512
  characters and 16 space-separated values. `aud_tenant` (optional): your account's id at the authorization server,
  1 to 256 printable ASCII characters without spaces. These are the limits Anthropic's API documents.
- The `auth` fields can't change. To change one, archive the credential and create a new one. An archived `wag`
  credential has no `scope`, `aud_tenant` or `issuer`.
- **The issuer.** On run.camelai.com every `wag` credential of your account names the same issuer,
  `https://run.camelai.com/v2/issuers/iss_<id>`. It is random and stays the same for the account's life. Another account has another issuer. On a self-hosted deployment there is one issuer,
  `https://<host>/v2/issuers/deployment`.

## 2. Register the issuer with the authorization server

Give the MCP server's authorization server (AS) your issuer URL. It reads
`<issuer>/.well-known/openid-configuration`, checks that `issuer` equals the URL, and fetches the keys at `jwks_uri`
(`<issuer>/jwks.json`). The same document is also at the RFC 8414 §3 locations,
`https://<host>/.well-known/openid-configuration/v2/issuers/<id>` and
`https://<host>/.well-known/oauth-authorization-server/v2/issuers/<id>`.

## What a grant holds

Header: `alg: ES256`, `typ: oauth-wag+jwt`, `kid`. Claims:

| Claim | Value |
| --- | --- |
| `iss` | Your issuer |
| `sub` | The agent's stable identity: `wimse://<host>/v2/issuers/<id>/agent/<agent id>` |
| `aud` | The AS's issuer identifier (one string) |
| `iat`, `nbf`, `exp` | `nbf` is 15 s before `iat` for clock skew; `exp` is 30 s after `iat` |
| `jti` | Unique per grant: reject a replay |
| `tenant` | Your issuer's id (`iss_…`, or `deployment`) |
| `workspace`, `agent_id` | The workspace and agent the call comes from |
| `scope`, `aud_tenant` | Present only when the credential sets them |

An AS should check `iss` against the registered issuer, the signature with the key `kid` names (ES256 only), `typ`,
`aud`, `nbf`/`exp`, that `resource` is an MCP server this customer may use, `aud_tenant` if it uses one, `scope`, and
`jti` replay. Identify the caller only by `iss` together with `sub` (never `sub` alone, `agent_id` or display
metadata), and decide what it may do from that identity together with `resource`, `scope` and `aud_tenant`.

All tenants' issuers on run.camelai.com share the deployment's signing key. What separates tenants is `iss`: camelRun
signs a grant only for the issuer of the account whose agent connects, so an AS that checks `iss` (as the draft
requires) never accepts another account's grant.

## Status

camelRun issues and publishes the issuer and its keys. The token exchange at MCP connect time (discovering the AS,
`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`, caching the token per agent and credential) lands in the
next change. Until then, an MCP server bound to a `wag` credential connects without a token.

## Operators

The signing key is the `WAG_SIGNING_PRIVATE_JWK` Worker secret (EC P-256, with a `kid`), separate from the tool
identity key. `WAG_ISSUER_BASE_URL` (`https://<host>/v2`) and `WAG_ISSUER_MODE` (`tenant` or `deployment`) are plain
vars. The BYO installer (`v2/scripts/byo-deploy.ts`) generates the key once into the state directory's `secrets.json`
and sets `deployment` mode. Rotation: [Rotating the WAG signing key](../operations/deploy-your-own-cloudflare.md#rotating-the-wag-signing-key).
