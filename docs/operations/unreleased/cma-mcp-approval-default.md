### Claude Managed Agents: an MCP `always_ask` default now covers every tool but its `always_allow` exceptions

Security fix in the Managed Agents compatibility API (`/anthropic/v1`). An `mcp_toolset` whose default is
`always_ask` (the Managed Agents default) and that set one or more tools to `always_allow` used to ask only before
the tools explicitly listed as `always_ask`. Every other tool of that server, including tools the server reports
later, ran without approval. camelRun now asks for every tool of the server except the `always_allow` ones, as
Managed Agents does. A tool set to `enabled: false` under an enabled default is no longer registered at all (it was
callable before).

Sessions created before the fix get the corrected rules before their next event (`POST /v1/sessions/{id}/events`) is
processed. The import report now lists these MCP policies as honoured instead of changed.

The native `/v2` `approvalRequired` list accepts `!name` to exempt one exact tool from a `*` entry, and MCP servers
take `denyTools` (remote tool names never registered). See `v2/docs/API_V2.md` and
`v2/docs/compat/anthropic-managed-agents.md`.
