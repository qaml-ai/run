# Scan login for camelRun v2

An authorized scanner that follows redirects and keeps cookies can start at
`https://run.camelai.com/__scan/login?t=<token>`. A successful request sets the
normal `cr_console` cookie and redirects to `/console/`. The session lasts 30
days. The door is disabled by default and only signs in the provisioned scan
tenant named in runtime configuration.

## Enable an engagement

A human operator deploys and configures the Workers. Use a fresh,
dedicated tenant for each engagement. Create its ID with
`printf 'tnt_scan_%s\n' "$(openssl rand -hex 16)"`. Set the following bindings
on the runtime Worker.

| Runtime binding | Value |
| --- | --- |
| `SCAN_LOGIN_USER` | The dedicated `tnt_scan_<32 lowercase hex>` tenant ID. |
| `SCAN_LOGIN_ADMIN_TOKEN` | A fresh, high-entropy bearer secret for the scan admin MCP. Set the same secret on ingress. |
| `CONSOLE_SESSION_SECRET` | The existing console session secret from ingress. Put the same value in the runtime Worker secret store. |
| `SCAN_LOGIN_IPS` | Comma-separated exact scanner egress addresses. IPv4 `/32` and IPv6 `/128` are accepted. For the current scanner use `50.112.220.127` after confirming the engagement's egress IP. |
| `SCAN_LOGIN_SECRET` | A fresh random secret of at least 32 bytes. Set the same secret on the dedicated scan edge Worker. |

Use the secret store for the three secrets. Keep the scan admin bearer
distinct from the general admin, console and scan signing secrets.
Set `SCAN_LOGIN_USER` and the admin bearer first. At
`https://run.camelai.com/ops/scan-login/mcp`, connect a private stateless
Streamable HTTP MCP client with `Authorization: Bearer <SCAN_LOGIN_ADMIN_TOKEN>`.
Call `scan_account_create` and confirm the ID with `scan_account_list`, which
shows the configured account if it exists. The
account starts with no credits, a $1 monthly spend cap, one concurrent agent
and no password or OAuth identities. It remains subject to the runtime's
nonstaff tenant quota and abuse policy. Only the reserved scan tenant can
be provisioned here. An existing console or ops account, staff identity
or first-party reserve tenant is ineligible.

Deploy `v2/scan-login-edge/wrangler.jsonc` on the more-specific
`run.camelai.com/__scan/login*` Workers Route with its `V2` service binding.
Scan login answers only on the primary of `PUBLIC_HOSTNAMES`, which the edge
Worker, the API Worker and the ingress each set (`run.camelai.com` first).
Keep edge invocation logging, traces, issues, Tail Workers and Worker Logpush
off. Before providing a token to the scanner, verify that zone and external
request logging exclude this path or omit its query string. For zone HTTP
Logpush, exclude requests whose `ClientRequestPath` starts with
`/__scan/login`. Omit or redact `ClientRequestReferer` too, including on
`/console/` requests from clients that ignore the redirect's referrer policy.
Use a dummy invalid value when checking the route and telemetry settings.
Set the signing secret and IP allowlist to enable redemption. [Workers Routes](https://developers.cloudflare.com/workers/configuration/routing/routes/#matching-behavior), [HTTP request Logpush fields](https://developers.cloudflare.com/logs/logpush/logpush-job/datasets/zone/http_requests/), [Logpush filters](https://developers.cloudflare.com/logs/logpush/logpush-job/filters/).

## Mint and revoke

Run from the repository root with `SCAN_LOGIN_ADMIN_TOKEN` already loaded
into your environment from the secret store.

```sh
SCAN_LOGIN_OPS_URL=https://run.camelai.com node v2/scripts/scan-login-mint.mjs /private/path/scan-token
```

The command uses `scan_login_mint` and writes the token to a new file with mode
`0600`. It prints the opaque token ID and expiration. Use the private scanner
configuration to supply the launch URL, then remove the local token file.
Avoid copying the URL into a shell command, support ticket or saved MCP
transcript. The token is returned once, expires after 15 minutes and can be
redeemed once. Call `scan_login_revoke` with `{ "id": "<token ID>" }` to cancel
an unused token. The diagnostic record on successful redemption contains the
tenant ID, client IP, server timestamp and the first 12 hex characters of
the keyed token hash.

## Rotate or remove

1. Disable the door by unsetting the edge signing secret or clearing the
   runtime IP allowlist. Rotating the scan signing secret on both Workers
   invalidates outstanding tokens. Rotate the separate MCP bearer on ingress
   and the runtime together. With `SECRET_SOURCES` naming them as `store`,
   each is one Secrets Store secret bound to every Worker that reads it, and a
   rotation is one `wrangler secrets-store secret update` (deploy guide,
   `docs/operations/deploy-your-own-cloudflare.md#secrets-store`).
2. Existing sessions keep their normal lifetime when tokens are revoked or
   the door is disabled. Remove any scan-created resources using the ordinary
   tenant controls before removing the account.
3. Call `scan_account_remove` with the account ID still configured. This
   disables the tenant, revokes its API keys and deletes unused tokens.
   The tenant data and redemption audit remain stored. Remove
   `SCAN_LOGIN_USER`, `SCAN_LOGIN_IPS`, `SCAN_LOGIN_SECRET` and
   `SCAN_LOGIN_ADMIN_TOKEN` from their scan deployments. Remove the dedicated
   edge route if it is no longer needed. Remove the runtime copy of
   `CONSOLE_SESSION_SECRET` if it was added for this door. Regular sign-in
   uses the ingress copy.

## Edge and storage

The dedicated edge Worker receives the query, reads the Cloudflare client IP,
computes a keyed hash of the token and signs the IP and hash. It forwards
only the signed values in a fresh request over the runtime service binding.
The runtime rejects requests with a query string or an invalid proof.
The login response URL is fixed and responses send `Referrer-Policy:
no-referrer` and `Cache-Control: no-store`. The general ingress fallback
returns 404 and redacts query strings in its telemetry. [Cloudflare client IP headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/), [HTTP service bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/http/).

The tenant Durable Object stores the token's HMAC with its expiration.
Removing the token, inserting the API key carried inside the normal
console cookie, and inserting the audit row use one SQLite transaction.
The general operations MCP stays at `/ops/mcp`. Scan account and token tools
are available only through the separately authenticated scan admin MCP.
