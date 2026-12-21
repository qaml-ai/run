### Channels: Telegram, Slack, email and HTTP on one channel core

People can now talk to agents from Telegram, Slack and email, and products can send their own users' messages to
agents over HTTP. See `docs/guides/channels.md` and the Channels section of `v2/docs/API_V2.md`.

- **The core.** A new Durable Object, `ChannelDO`, one per channel. It verifies each inbound request on the raw body,
  records it durably, acknowledges within the platform's deadline, and only then runs the turn (Slack's 3-second
  acknowledgement is no longer at risk). Platform events are deduplicated for 7 days, and each run carries an
  idempotency key. Access is "only me" by default, set by a pairing link or code. The other modes are allowlists,
  "my workspace", and "anyone", which needs confirming. Inbound limits apply per sender and per channel. Typing is
  refreshed while a turn runs. Replies stream natively where the platform can, and otherwise by posting and editing
  about once a second. Questions and approvals show as buttons that only the asker or an approver can answer.
  Replies go through an ordered outbox with token buckets that honour `retry_after`. A send whose outcome is unknown
  is marked `uncertain` and is not sent again. A 14-day event log keeps ids and outcomes, never message bodies.
- **Adapters** implement the new `camelrun.channel/1` interface (`v2/worker/src/channels/contract.ts`).
  - **Telegram:** paste a bot token and the webhook registers itself with a `secret_token`. Pairing is
    `t.me/<bot>?start=<code>`. Replies stream with `sendMessageDraft` in DMs and by editing in groups. Inline
    buttons, files in and out, the 4,096-character split, and per-chat rate limits.
  - **Slack (your own app, one workspace):** a manifest link with the scopes, events and request URLs filled in,
    then you paste the bot token and signing secret. v0 signatures. A mention opens a thread that stays with one
    agent. Progress shows with `assistant.threads.setStatus`, replies stream with `chat.startStream`, approvals are
    Block Kit buttons, and file downloads are authenticated.
  - **Email (Cloudflare Email Service):** an address per channel receives mail through Email Routing. Senders are
    verified from Cloudflare's own `Authentication-Results` (DMARC, or SPF and DKIM aligned with the From). Replies
    are threaded with `In-Reply-To` and `References`, and attachments go both ways. Access defaults to an allowlist,
    and stricter per-sender limits apply.
  - **HTTP/SDK:** your own end-user ids (`endUser`, one agent each with `scope: "user"`), a reply in the response, an
    SSE stream with `?stream=1`, or a signed webhook reply.
- **Unchanged:** v2's `http` channels with `webhookSettings`, the legacy `/channels/webhook/:id` URL, their agent keys
  (`ch_<channel>_<thread>`), their dedupe and their responses all behave as before. A bare `kind: "slack"` or
  `"email"` still creates the legacy JSON channel; the response now says so (`legacy: true`, `deprecation`).
  `slack-webhook` and `email-webhook` name those kinds explicitly. Legacy Slack rows still run inline, as before; the
  Slack app channel is the one that acknowledges within Slack's 3 seconds.
- **New API:** `GET|PATCH /v2/channels/:id`, `POST /v2/channels/:id/pair`, `GET /v2/channels/:id/events`,
  `POST /v2/channels/:id/test`. Channel responses carry `webhookUrl`, `installUrl` or `pairUrl`, and masked
  credentials.
- **Agents:**
  - **`send_channel_message`.** Channel agents get this tool for proactive and scheduled messages. It is not named
    `send_message` because the delegate suite already has a tool by that name.
  - **`origin`.** Tool calls carry the channel turn's `origin`, including `from.verified`. MCP servers with
    `auth: runtime` get it as a signed claim; webhook tools get it as a body field.
- **SDK:** `camel.channels.create | list | get | update | delete | pair | events | test` and
  `camel.channels.http(id).send | stream`.
- **Console:** open **Integrations → Channels** and choose **Add channel** to add a Telegram, Slack, Email or HTTP
  channel, pick a definition (shown as an agent) under **Answers with**, set the scope under **Conversations** and
  set access under **Who can use it**. It also has a live test panel (**Send a test message**) and the event log
  (**Activity**).

#### Config changes

| What | Where | Needed for | Notes |
| --- | --- | --- | --- |
| `CHANNEL_DO` Durable Object binding (class `ChannelDO`) and migration tag `channels-v1` (`new_sqlite_classes: ["ChannelDO"]`) | every Worker config (added to `worker/wrangler*.jsonc`, `self-host/wrangler*.jsonc`, `self-host/workerd/build.mjs`) | every adapter channel; http channels use it when present | Without it, adapter channels answer `503 channels_unavailable`. http and legacy channels keep today's path, with dedupe in TenantDO. |
| `send_email` binding `CHANNEL_EMAIL` | Worker config (`"send_email": [{ "name": "CHANNEL_EMAIL" }]`, in the dev config only) | email replies | Needs Cloudflare Email Service: Workers Paid, with the sending domain onboarded (Compute > Email Service > Email Sending > Onboard Domain; it adds `cf-bounce` MX/SPF/DKIM records and a DMARC record if none exists). Without the binding, creating an email channel answers `503 channel_email_not_configured`. |
| `CHANNEL_EMAIL_DOMAIN` var | Worker vars | email channels | The domains mail is received on, comma separated; new addresses use the first. Production and pilot configs don't set it yet: that is the operator's decision. |
| Email Routing to the Worker | the mail domain's zone | email inbound | Enable Email Routing, then route the domain to this Worker: a catch-all "Send to a Worker" rule (apex only), literal addresses, or Wrangler's `"addresses"` field (Wrangler 4.113+). A subdomain needs literal rules. |
| `MEDIA_BUCKET` R2 binding | already bound in production | email (the raw message is stored under `channels/<id>/mail/`) and outbound files | Without it, received mail gets a temporary failure (the sender retries), and file sends answer `503 media_unavailable`. Consider an R2 lifecycle rule to expire `channels/` after 14 days. |
| `CHANNEL_PUBLIC_URL` var (optional) | Worker vars | webhook URLs in responses and Slack manifests | Default: `VOICE_PUBLIC_URL`, else the request's origin. |
| `CHANNEL_TELEGRAM_API_URL`, `CHANNEL_SLACK_API_URL` | tests only | stub platform APIs | Honoured only off production and only for a loopback URL. Anywhere else they are an error, not ignored. |
| Secrets | none new | | Bot tokens and signing secrets are sealed per channel with the existing `VAULT_SECRET`. |
