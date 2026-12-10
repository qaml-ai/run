### Channels and webhooks on Hosted MCP (`channels_read`, `channels_write`, `webhooks_read`, `webhooks_write`)

Hosted MCP (`/mcp` and `/v2/mcp`) now exposes all 13 native `/v2/channels*` and `/v2/webhooks*` endpoints through four resource-grouped tools implemented in `v2/worker/src/hosted-mcp-integrations.ts`:

- `channels_read` (`list`, `get`, `events`): offset-paged channel listing (compact by default, `detail: true` for `setup.manifestJson`), single-channel detail with `summary`, and cursor-paged channel events (`limit`, `cursor`/`before`).
- `channels_write` (`create`, `update`, `delete`, `pair`, `test`): full Telegram, Slack, Email, and HTTP channel management without plaintext secrets. Pass `credentialRefs` or `secretCredential` naming stored credentials from `PUT /v2/credentials/:key` (checked with `assertMayUseStoredCredentials` before lookup); raw `credentials` and `secret` arguments are rejected. Requires `confirm: true` for `delete`, `access.mode: "anyone"`, and `outboundUrl`.
- `webhooks_read` (`list`): offset-paged list of configured webhooks without secrets.
- `webhooks_write` (`create`, `update`, `delete`, `test`): create, update, pause/resume, test (`webhook.test`), and delete webhooks using `assertSafeWebhookUrl` SSRF checks and optional `secretCredential`. Plaintext `secret` inputs are refused, generated secrets are redacted from MCP replies, and `create`, `delete`, and URL/event updates require `confirm: true`.

All replies are bounded to 40 KB of valid JSON via `boundJsonReply` with metadata keys (`limit`, `cursor`, `nextCursor`, `total`, `truncated`) placed before data arrays. `GET /v2/webhooks/notify-secret` and `POST /v2/webhooks/notify-secret/rotate` remain held back from MCP (REST and console-only).

Shared core cleanup: `v2/worker/src/channels.ts` now accepts `Request | string` in `channelPublicOrigin` and checks `assertSafeWebhookUrl` for adapter `http` `outboundUrl` values; `createWebhookRecord` in `v2/worker/src/webhooks.ts` runs `parseWebhookEvents` directly so `POST /v2/webhooks` and MCP share identical validation.
