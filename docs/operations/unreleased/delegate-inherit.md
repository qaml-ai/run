`delegate` and `spawn_agent` now inherit the parent's sandbox and thinking level alongside the model.
Both tools accept explicit overrides. Read a run with `?include=children` or Hosted MCP `get_run` with
`include: "children"` to find its delegates. Tenant keys also see `treeCostUsd`. Each run keeps its own charges.
