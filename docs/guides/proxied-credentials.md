# Proxied credentials

Give an agent an API key without giving it the key. In the sandbox, the variable holds a placeholder
(`camelrun_ph_…`). The egress gateway puts the real value in its place only on HTTPS requests to the hosts you
allow. A prompt-injected agent can print, upload or post the placeholder anywhere it likes: it is worthless outside
that VM's gateway.

Reference: [`v2/docs/API_V2.md`](../../v2/docs/API_V2.md) ("Proxied credentials").

## AWS roles

For [AWS monitoring with an IAM role](aws-role-credentials.md), supply `awsRoleArn` instead of `value` and
omit `inject`. The gateway uses OIDC federation and SigV4. Use the same attachment rules below.
The AWS guide includes the IAM trust and permissions policies, CLI commands and supported hosts.

## Store a credential

In the console, open **Integrations → Credentials** and select **camelRun credentials**. You can also
use the API or the [Hosted MCP credential tools](mcp-server.md#credentials-and-vaults).

```sh
curl -X PUT https://run.camelai.com/v2/credentials/stripe \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H 'Content-Type: application/json' \
  -d '{ "value": "sk_live_…", "envName": "STRIPE_API_KEY", "allowedHosts": ["api.stripe.com"] }'
```

- **Write-only.** Create and rotate accept `value`. Responses contain metadata only. Keep secrets out of the
  name, description, metadata and chat. If your client records tool arguments, enter the value in the console.
- **Access.** `credential:read` reads metadata and audit events. `credential:write` also allows creation,
  rotation and deletion. A team admin can grant these scopes to a connected app by checking the credential
  box on the OAuth consent page. Reconnect to add a scope. Team members and agent tokens cannot manage credentials.
- **`allowedHosts`** is required: there are no unrestricted credentials.
  - `*.example.com` covers subdomains, not the apex.
  - Wildcards over a public or platform suffix are refused: `*.com`, `*.co.uk`, `*.workers.dev`, `*.github.io`,
    `*.amazonaws.com`.
  - Exact platform hosts such as `httpbin.org` are fine.
- **`inject`** defaults to `["header"]`.
  - Add `"query"` only for APIs that insist on `?api_key=`. The query string ends up in upstream access logs.
  - Add `"body"` for form or JSON bodies.
  - Add `"basic"` for `Authorization: Basic`.
- **Rotate** with `PUT` and a new `value`. An OAuth app must also supply a replacement value when changing
  `allowedHosts` or `inject`. A tenant API key can change the policy alone. Changes apply on the next request.
- **Delete** with `DELETE`. On an allowed host, the next request that carries the placeholder fails with a 502 naming
  the variable (never silently sent without it). A later `PUT` of the same key is a new credential: agents still bound
  to the old one keep failing until you upsert them again.

## Attach it

To attach a saved key to an agent, open its session in **Sessions**, select its **Settings** tab and
choose **Attach credential** under **Credentials**. For a definition, open it under **Agents** and
choose **Edit**, then **Advanced**, then **Attach credential**. The API accepts the same `credentials` list on
`PUT /v2/definitions/:slug` and `PUT /v2/agents/:key`. A key alone uses the credential's default variable.

```json
PUT /v2/agents/billing-bot
{
  "network": { "allowedHosts": ["api.stripe.com"] },
  "credentials": [
    "stripe",
    { "credential": "stripe-test", "env": "STRIPE_TEST_KEY" }
  ]
}
```

- **Detach.** Send the list of keys to keep, or `"credentials": []` to clear the direct attachments.
  A definition upsert replaces the definition, so include its other settings too.
- **Merging.** An agent's list is merged over its definition's by variable name. `{ "env": "STRIPE_API_KEY",
  "credential": null }` removes an inherited one.
- **Upsert checks.** Attachments are resolved when the agent is upserted:
  - an unknown key is `404 credential_not_found`;
  - under an allowlist `network`, a credential none of whose hosts is reachable is `400 credential_hosts_unreachable`.
- **Changing attachments** replaces the agent's VM. The workspace is kept; running processes are not.
- **Remote MCP.** Use the same key in `mcpServers[].auth` to send a [bearer token](tools.md#bearer-credentials)
  from camelRun during discovery and tool calls. Remove that reference when detaching the key.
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

For stored values the gateway does not mask or rewrite responses, as in Claude Managed Agents. Whatever the upstream sends reaches the
sandbox unchanged: status, headers, and body. If a service echoes the value back (httpbin-style echo endpoints, an API
that returns the key it was called with, a redirect that copies it into `Location`), the sandbox sees the value.
Choose `allowedHosts` accordingly. The boundary is which hosts get the value and where in the request it goes, not
what comes back.

## What is and is not covered

| Traffic | Status |
|---|---|
| HTTPS headers, query parameter values, bodies, `Authorization: Basic` | Covered (`inject`) |
| git over HTTPS (GitHub, GitLab, Bitbucket, self-hosted) | Covered (`git` helper or `http.extraHeader`) |
| Plain HTTP, IP addresses, ports other than 443, URLs with userinfo | Never substituted, on any network policy |
| AWS SigV4 | [AWS role credentials](aws-role-credentials.md) for CloudTrail, GuardDuty, CloudWatch alarms and S3. AWS errors return status only. |
| Other HMAC request signing, GCP service-account JWTs, OAuth2 client credentials, mTLS | Outside the scope of value substitution |
| SSH (`git@…`), Postgres, MySQL, raw TCP | Not covered. These need an SSH agent served from the Worker or a terminating database proxy. The sandbox has no reverse channel for the first, limited egress allows only ports 80 and 443, and Hyperdrive bindings are fixed per deploy. |

## Audit

`GET /v2/credentials/:key/audit` lists admin events (create, update, rotate, delete, attach, detach), with who made
them and which fields changed, never values. Each request that uses a credential is counted in Analytics Engine
(`credential_injection`: key, method, location, result and host; a host the credential does not allow is recorded
as `<disallowed>`).

## Limits

| Limit | Value | Why |
|---|---|---|
| Value | 8–8192 characters | Lower bound avoids trivial values; upper bound fits a header value |
| `allowedHosts` | 1–100 | Matched on every request that carries the placeholder |
| Credentials per agent | 64 | Each binding is part of the VM key and the shell environment |
| git helper hosts | 16 | Two environment variables per host |
| Credentials per account | 1000 | The key re-seal sweep and the list scale with it |

## Facades and later work

- **Facades.** Claude Managed Agents and OpenAI Agents `environment_variable` vault credentials use the same
  gateway. Manage their separate vaults in **Integrations → Credentials** or through the Hosted MCP credential
  tools. The vendor REST endpoints still require API keys.
- **Later:**
  - run-scoped credentials and `attachedTo` (both wait for live bindings, which avoid a VM restart per run);
  - the Terraform resource (`camelrun_credential`, in the provider repository).
- **Live check.** `v2/scripts/verify-proxied-credentials.ts` checks a deployment end to end with a random canary.
