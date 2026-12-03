### v2: `environment_variable` vault credentials, substituted at egress

The Claude Managed Agents (`/anthropic/v1/vaults`) and OpenAI Agents (`/openai/v1/vaults`) compatibility APIs now store
`environment_variable` credentials (`secret_name`, `secret_value`, `networking`, and on the Claude API
`injection_location`), the way both vendors run them. They were a 400 before.

- A session with the credential's vault gets a placeholder in `$<secret_name>` (`camelrun_ph_` and 43 random
  characters, one per credential and session), never the secret.
- The VM's egress gateway (`CamelfsEgressGateway`) replaces the placeholder with the secret only on HTTPS requests to
  the credential's `allowed_hosts`, only in the request parts it allows (headers by default on OpenAI; Claude's
  `injection_location`). To other hosts, over plain HTTP, or in a disabled location the placeholder goes out as it is.
- The secret is decrypted in the gateway for each request, so a rotation reaches a running session's next request.
  It never enters the sandbox, the agent's config, run events, the workspace or logs.
- When the gateway must substitute and cannot (credential archived or deleted, secret does not decrypt, vault
  unreadable), the request is not sent and the sandbox gets `502` with `X-Camelrun-Egress: credential_unavailable`.
- A VM with vault variables sends all its HTTPS through the gateway, under unrestricted networking too, and trusts the
  platform's interception CA (as limited VMs do). Other protocols still leave directly under unrestricted networking.

Rollout: the variables are part of the VM's egress key, confirmed by the agent, lineage and container objects
(`sandbox_policy_unconfirmed` while any of them runs older code), so a VM never boots with them but without its
gateway. No config changes. Details: `v2/docs/compat/anthropic-managed-agents.md` (Environment variable
credentials), `v2/docs/compat/openai-agents.md` (Vaults) and `v2/docs/CAMELFS_SECURITY.md`.
