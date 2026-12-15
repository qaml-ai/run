`delegate` and `spawn_agent` now inherit the parent's sandbox and thinking level alongside the model.
A named definition takes precedence over the parent. Both tools accept explicit overrides and ignore blank
options. Children skip speculative VM boots unless the definition or call requests `prewarm: "always"`.
An empty collection list no longer conflicts with `collectTo: "."` on a fork.
Read a run with `?include=children` or Hosted MCP `get_run` with
`include: "children"` to find its delegates and their combined cost with the parent (`treeCostUsd`). Each run keeps its own charges.
