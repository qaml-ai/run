### Managed Agents: an agent toolset's `configs` read back as sent

An `agent_toolset_20260401` on an agent now reads back with the `configs` entries it was sent, in their order, each
resolved (`enabled` and `permission_policy` filled from `default_config`). It used to list all eight tools. A tool
with no entry still takes `default_config`, so what the agent can do is unchanged. Anthropic's Terraform provider
compares the list it sent with the one it reads, so an agent with per-tool configs no longer plans a change after
every apply. Agents saved before this change keep their eight-entry list until their `tools` are next set.
