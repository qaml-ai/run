Account webhooks now accept `schemaVersion: "v3"` on create over REST and hosted MCP.
Use `?schema=v3` on event pages, SSE and WebSocket connections to read session and agent names.
Existing subscriptions and streams default to v2. See `v2/docs/API_V2.md`.
