### `idleTtlSeconds` has no effect

Agents and definitions accept and store `idleTtlSeconds` for compatibility with v1 clients, and it does nothing: v2
never expires or deletes an idle agent (V2-L11). An idle agent costs nothing anyway: its Durable Object hibernates
and its workspace container stops after `CAMELFS_VM_IDLE_TIMEOUT_S`. The API docs and the hosted MCP tool
descriptions now say so. The console's definition editor no longer offers "Sleep after"; saving a definition there
keeps whatever value it had.
