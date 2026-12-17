Account webhooks now accept `schemaVersion: "v3"` on create over REST and hosted MCP.
Use `?schema=v3` on event pages, SSE and WebSocket connections to read session and agent names.
Existing subscriptions and streams default to v2. See `v2/docs/API_V2.md`.

Config changes — Leave `WEBHOOK_V3_SENDERS_READY` unset until all senders support both schemas.
Wait at least 24 hours after deploying the readers before enabling v3 creation and resumption.
See `docs/operations/deploy-your-own-cloudflare.md`.
