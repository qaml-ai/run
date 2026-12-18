V3 agent create, replace and update now accept `secretsFrom` to copy matching
redacted values from an agent by ID or slug. Hosted MCP and both SDKs support it.
Use `--secrets-from` with `camelrun v3 agents`. OAuth requires `agents` and `credential:write`.
