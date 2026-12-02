### v2: vaults in the Claude Managed Agents and OpenAI Agents compatibility APIs

`client.beta.vaults` (Anthropic SDK, `/anthropic/v1/vaults`) and `client.beta.agents.vaults` (OpenAI SDK,
`/openai/v1/vaults`) now store `static_bearer` credentials: a token bound to one MCP server URL. A session created with
`vault_ids` sends each credential to the MCP server whose URL it is bound to, as `Authorization: Bearer <token>`
(OpenAI: also the credential an MCP tool's `credential_id` names). Tokens are sealed with `VAULT_SECRET` in the
caller's TenantDO and never returned on a read. A rotated, archived or deleted credential takes effect at the
session's next turn. `vault_ids` stays create-only on the Claude API, as at Anthropic; the OpenAI API replaces it on a
session update.

`mcp_oauth` credentials (camelRun does not run the OAuth refresh flow) and `environment_variable` credentials (no
secret-substituting egress proxy in the sandbox) are refused with a 400. The importers still cannot copy vault
secrets; their reports now say to recreate the vault in camelRun and re-enter each `static_bearer` credential.
Details: `v2/docs/compat/anthropic-managed-agents.md` (Vaults) and `v2/docs/compat/openai-agents.md` (Vaults).
