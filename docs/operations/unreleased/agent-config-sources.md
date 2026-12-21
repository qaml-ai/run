### Agents made from definitions, channels and imports keep their tool, approval, network and workspace settings

An agent made from a definition now gets the definition's `builtinTools`, `approvalRequired`, `network`, `workspace` and
`sandbox`, whichever way it is made: `PUT /v2/agents/:key` with `definition`, a channel's conversation agent (with the
channel's `agentConfig` over the definition) and the Hosted MCP `upsert_agent`. Before, `PUT /v2/agents/:key` took
`workspace` and `sandbox` only from the request, and channel and Hosted MCP agents took none of the five. A field the
request or channel sets still wins, `null` and an empty list included. A channel applies its definition's fields on
every delivery, as it does its other fields.

A Managed Agents session copied by `POST /anthropic/v1/_camelrun/import` now gets its environment's workspace policy
(`camelrun.workspace`, `camelrun.read_only_paths`) and session directory, as a new session in that environment does.

In the console, **Start from a session** under **Agents → New agent** copies a session's tool list, approvals,
network, workspace and sandbox settings into the new definition (shipped separately).

#### Config changes

No new environment variable, secret or binding.

| Item | Kind | Required | Default | How to set it |
|---|---|---|---|---|
| Definition policy fields | `/v2/definitions` config | Optional | Unset | `PUT /v2/definitions/:slug` with `builtinTools`, `approvalRequired`, `network`, `workspace` or `sandbox`. A definition with a `sandbox` on a deployment without Cloudflare Containers now refuses agents made from it with `501 environment_unsupported` |
