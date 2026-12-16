### Manage credentials and vaults from hosted MCP and the console

Team admins can grant a connected app `credential:read` for metadata or `credential:write` to manage
credentials, vaults and attachments. Reconnect and opt in on the consent screen. Existing grants keep
their permissions. The console now has **Integrations → Credentials**. Created and rotated values are write-only.

Attach a key to an agent or definition with `credentials: ["key"]`. For remote MCP servers, set
`auth: { type: "credential", credential: "key" }` on the server. The runtime sends the current bearer
only to an allowed HTTPS host. See `docs/guides/proxied-credentials.md` and V2-L83.
