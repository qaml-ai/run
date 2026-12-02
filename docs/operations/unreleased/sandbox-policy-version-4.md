### Sandbox policy version 4: read-only workspaces need agent objects that record them in the lineage

An agent with a read-only workspace (`workspace.readOnly` or `workspace.readOnlyPaths`) now needs its agent object on
code that also records that policy in its workspace lineage, so writes as the agent outside its VM are refused there
too. That is sandbox policy version 4. The Worker checks it before it writes the config, and checks the stored config
after: on `PUT /v2/agents/:key`, on channel and Hosted MCP agents, and on a delegated child (which takes its parent's
network and workspace policy). A delegated child whose object can't confirm the policy is not started; the parent's
`delegate` call fails with the error.

#### Config changes

No new environment variable, secret or binding.

| Item | Kind | Required | Default | How to set it |
|---|---|---|---|---|
| Sandbox policy version 4 | `AgentDO` code | Automatic | n/a | During a rollout, an object still on older code is refused with `503 sandbox_policy_unconfirmed` for a read-only workspace, and the call should be retried. Network policies, environments and `workspace.sessionDir` alone are unchanged |
