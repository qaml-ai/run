# Proxied credentials

Give an agent an API key without giving it the key. In the sandbox, the variable holds a placeholder
(`camelrun_ph_…`). The egress gateway puts the real value in its place only on HTTPS requests to the hosts you
allow. A prompt-injected agent can print, upload or post the placeholder anywhere it likes: it is worthless outside
that VM's gateway.

Reference: [`v2/docs/API_V2.md`](../../v2/docs/API_V2.md) ("Proxied credentials").

## Store a credential

```sh
curl -X PUT https://run.camelai.com/v2/credentials/stripe \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H 'Content-Type: application/json' \
  -d '{ "value": "sk_live_…", "envName": "STRIPE_API_KEY", "allowedHosts": ["api.stripe.com"] }'
```

- **Write-only.** No read returns the value, a sealed form of it or a placeholder.
- **Who can manage credentials.** Only tenant API keys can. OAuth tokens (connected apps, Hosted MCP) and
  agent-scoped tokens (the ones handed to browsers) are refused. A team admin's key holds the credential scopes; a
  team member's session key does not. A scoped key needs `credential:write` (and `credential:read` to list).
  Attaching a credential to an agent or definition needs one of them as well.
- **`allowedHosts`** is required: there are no unrestricted credentials.
  - `*.example.com` covers subdomains, not the apex.
  - Wildcards over a public or platform suffix are refused: `*.com`, `*.co.uk`, `*.workers.dev`, `*.github.io`,
    `*.amazonaws.com`.
  - Exact platform hosts such as `httpbin.org` are fine.
- **`inject`** defaults to `["header"]`.
  - Add `"query"` only for APIs that insist on `?api_key=`. The query string ends up in upstream access logs.
  - Add `"body"` for form or JSON bodies.
  - Add `"basic"` for `Authorization: Basic`.
- **Rotate** with `PUT` and a new `value`. Change hosts or `inject` with a `PUT` without `value`. Both take effect on
  running sandboxes at their next request, with no restart.
- **Delete** with `DELETE`. On an allowed host, the next request that carries the placeholder fails with a 502 naming
  the variable (never silently sent without it). A later `PUT` of the same key is a new credential: agents still bound
  to the old one keep failing until you upsert them again.

## Attach it

On a definition (every agent made from it), or on an agent:

```json
PUT /v2/agents/billing-bot
{
  "network": { "allowedHosts": ["api.stripe.com"] },
  "credentials": [
    { "credential": "stripe" },
    { "credential": "stripe-test", "env": "STRIPE_TEST_KEY" }
  ]
}
```

- **Merging.** An agent's list is merged over its definition's by variable name. `{ "env": "STRIPE_API_KEY",
  "credential": null }` removes an inherited one.
- **Upsert checks.** Attachments are resolved when the agent is upserted:
  - an unknown key is `404 credential_not_found`;
  - under an allowlist `network`, a credential none of whose hosts is reachable is `400 credential_hosts_unreachable`.
- **Changing attachments** replaces the agent's VM. The workspace is kept; running processes are not.
- **Delegation:**
  - an inline child inherits its parent's credentials;
  - a definition child gets its definition's;
  - every child and fork gets placeholders of its own.

In the sandbox:

```sh
$ echo $STRIPE_API_KEY
camelrun_ph_q3J…
$ curl -s https://api.stripe.com/v1/balance -u "$STRIPE_API_KEY:"   # needs inject: ["basic"]
$ curl -s https://api.stripe.com/v1/balance -H "Authorization: Bearer $STRIPE_API_KEY"   # header (default)
```

## git over HTTPS

```json
{ "credential": "gitlab", "git": { "username": "oauth2" } }
```

- **What it sets up.** A credential helper for each exact allowed host (up to 16), through git's environment
  configuration (`GIT_CONFIG_*`, no file written). It turns on Basic substitution for that binding.
- **Clone and push** with plain URLs: `git clone https://gitlab.example.com/team/repo.git`.
- **`http.extraHeader`** works without the helper for hosts that accept Bearer:
  `git -c http.extraHeader="Authorization: Bearer $GITLAB_TOKEN" clone …`.
- **Wildcards.** Do not put `*.githubusercontent.com` in `allowedHosts`: it serves user content.
- **No `inject: ["body"]`.** Do not combine it with git: a pack that happens to contain the placeholder would be
  rewritten.
- **Not with `githubRepos` on github.com.** A git helper for `github.com` would answer every fetch and push in place
  of the repositories' own tokens (git ranks the environment's configuration above a clone's `.git/config`), so an
  agent with `githubRepos` refuses it (`400 credential_git_hosts`). Give the repos their own tokens instead.

## What you get back

The gateway masks the response to every substituted request:
- **What is masked.** The value, its URL-encoded (either hex case, or form-encoded), JSON-escaped, base64 (standard
  or URL-safe, also inside a longer base64 text) and hex (either case) forms, and the exact Basic credentials sent
  (also URL-encoded) all become `[camelrun_masked]`. This covers headers (`Location` too) and every body, whatever
  its content type. A value under 8 characters (possible only for vault credentials) is not masked in any form; the
  Basic credentials carrying it still are.
- **Header.** `X-Camelrun-Egress-Masked: 1` says it fired in the headers or in a body scanned before the headers
  went: one with a known length up to 8 MiB, or one without (chunked or compressed) up to 256 KiB that arrives within
  2 seconds. A longer body, an event stream or NDJSON is masked as it streams, without the header.
- **Binary bodies.** Downloads and git packs are masked as they stream, with no buffering. They arrive byte for byte
  unless they contain a masked form. A git pack that does (say, a repository that stores the value) then fails git's
  checksum instead of handing the value over. Server-sent events keep streaming.
- **WebSockets.** An upgrade on a substituted request is refused with `502` (`X-Camelrun-Egress: mask_failed`): its
  frames cannot be scanned. Upgrades without a placeholder are not affected.

Masking is defense in depth. The boundary is `allowedHosts`: a value you store upstream (in an issue body, say) and
read back later with a request that carries no placeholder is not masked.

## What is and is not covered

| Traffic | Status |
|---|---|
| HTTPS headers, query parameter values, bodies, `Authorization: Basic` | Covered (`inject`) |
| git over HTTPS (GitHub, GitLab, Bitbucket, self-hosted) | Covered (`git` helper or `http.extraHeader`) |
| Plain HTTP, IP addresses, ports other than 443, URLs with userinfo | Never substituted, on any network policy |
| AWS SigV4, HMAC request signing, GCP service-account JWTs, OAuth2 client credentials, mTLS | Not possible: the client signs with the secret itself |
| SSH (`git@…`), Postgres, MySQL, raw TCP | Not covered. These need an SSH agent served from the Worker or a terminating database proxy. The sandbox has no reverse channel for the first, limited egress allows only ports 80 and 443, and Hyperdrive bindings are fixed per deploy. |

## Audit

`GET /v2/credentials/:key/audit` lists admin events (create, update, rotate, delete, attach, detach), with who made
them and which fields changed, never values. Each request that uses a credential is counted in Analytics Engine
(`credential_injection`: key, method, location, result and host; a host the credential does not allow is recorded
as `<disallowed>`).

## Limits

| Limit | Value | Why |
|---|---|---|
| Value | 8–8192 characters | Shorter values cannot be masked safely; it becomes a header value |
| `allowedHosts` | 1–100 | Matched on every request that carries the placeholder |
| Credentials per agent | 64 | Each binding is part of the VM key and the shell environment |
| git helper hosts | 16 | Two environment variables per host |
| Credentials per account | 1000 | The key re-seal sweep and the list scale with it |

## Facades and later work

- **Facades.** Claude Managed Agents and OpenAI Agents `environment_variable` vault credentials run on the same core
  and gateway. Their vaults and session rules are unchanged.
- **Later:**
  - run-scoped credentials and `attachedTo` (both wait for live bindings, which avoid a VM restart per run);
  - the Terraform resource (`camelrun_credential`, in the provider repository).
- **Live check.** `v2/scripts/verify-proxied-credentials.ts` checks a deployment end to end with a random canary.
