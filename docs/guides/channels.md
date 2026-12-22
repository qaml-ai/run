# Channels

A channel lets people talk to an agent from Telegram, Slack or email, or lets your own product send its users'
messages to agents over HTTP. You choose who may write (access), where the conversation lives (scope) and which agent
answers (a definition). camelRun owns the rest: webhooks, signatures, retries, rate limits, typing, streaming and
splitting replies.

| Kind | You give | Messages arrive | Default conversation (one agent) |
| --- | --- | --- | --- |
| `telegram` | `credentials.botToken` from @BotFather | a webhook camelRun registers for you | a chat, or a forum topic |
| `slack` | a Slack app made from a manifest link, then `credentials.botToken` and `credentials.signingSecret` | the app's Events API and interactivity URL | a thread opened by an @mention, or a DM |
| `email` | nothing (an address is made for you) | Cloudflare Email Routing to camelRun | an email thread |
| `http` | optionally a `secret` and `webhookSettings` | your server POSTs to the channel | a `threadId`, or one agent per end user with `scope: "user"` |

Channels are managed with `/v2/channels` (below), the SDK (`camel.channels`) or **Integrations → Channels** in the console.

## Telegram in two minutes

```sh
curl -H "Authorization: Bearer $CAMELRUN_API_KEY" -H 'Content-Type: application/json' \
  -d '{"kind":"telegram","credentials":{"botToken":"<from @BotFather>"},"definition":"support"}' \
  https://run.camelai.com/v2/channels
```

camelRun checks the token (`getMe`), registers the channel's webhook with a random `secret_token`, and answers with a
masked token, the `webhookUrl` and a `pairUrl` like `https://t.me/<bot>?start=<code>`. Open the link (or scan it as a QR
code) and tap **Start**: you are now the bot's owner, and only your messages reach the agent.

- Replies are Telegram HTML, split at 4,096 characters without breaking code blocks.
- In a DM the reply streams as a draft (`sendMessageDraft`); in a group camelRun posts once and edits about once a
  second. Typing shows while the agent works.
- In a group the bot answers mentions (`@yourbot`) and replies to its own messages. Turn off privacy mode in
  @BotFather if you want it to see other messages as context.
- Photos, documents, voice notes and videos up to 20 MB are saved to the agent's workspace under `channel-files/`.
- Telegram allows about one message a second per chat and 20 a minute per group; camelRun queues to stay under that and
  waits out any `retry_after`.
- A disabled channel (`PATCH {"status": "disabled"}`, a revoked token, or its agent deleted) still answers Telegram's
  webhook with `200`, so Telegram doesn't retry, but drops the updates (event log: `inbound` `dropped`,
  `channel_disabled`) and makes no calls to Telegram, as a disabled Slack channel does (below).

## Slack (your own app, one workspace)

The full guide, with the scopes, reinstalling and troubleshooting: [Slack: bring your own app](slack.md).

1. Create the channel without credentials. The response's `installUrl` opens Slack's "Create app from manifest" with
   the bot scopes, events and both request URLs filled in.

   ```sh
   curl -H "Authorization: Bearer $CAMELRUN_API_KEY" -H 'Content-Type: application/json' \
     -d '{"kind":"slack","definition":"support","access":{"mode":"owner"}}' \
     https://run.camelai.com/v2/channels
   ```

   The channel is `pending_credentials`: it answers Slack's URL check and nothing else.
2. In Slack, create the app from the link and install it to your workspace.
3. Paste the **Bot User OAuth Token** (`xoxb-…`) and the **Signing Secret** (Basic Information):

   ```sh
   curl -X PATCH -H "Authorization: Bearer $CAMELRUN_API_KEY" -H 'Content-Type: application/json' \
     -d '{"credentials":{"botToken":"xoxb-…","signingSecret":"…"}}' \
     https://run.camelai.com/v2/channels/$CHANNEL
   ```

   The response has a `pairingCode`. DM the bot `pair <code>` to become its owner, or set `access.mode` to
   `"workspace"` so everyone in your workspace can use it.

How it behaves:

- Every request is checked with Slack's v0 signature over the raw body (5-minute window) before anything reads it, and
  acknowledged at once; the turn runs after, so Slack's 3-second limit is never hit.
- An @mention in a channel opens a thread, and that thread stays with one agent. Later messages in the thread without a
  mention reach the agent as context, not as turns.
- A message that starts a run gets an :eyes: reaction at once; it comes off when the reply starts.
- Progress shows with `assistant.threads.setStatus` ("is thinking…", "is using <tool>…", set again before Slack's
  two-minute timeout); replies stream with `chat.startStream`, `chat.appendStream` and `chat.stopStream`.
- A run still working after about 5 seconds gets a small "Working on it…" message with a **Stop** button, deleted when the
  run ends. Stop cancels the run like `POST /v2/agents/:id/runs/:runId/cancel`, and the message then says who stopped
  it. The person who asked, the owner and the approvers can press it; anyone else is refused.
- Files people share are downloaded with the bot token, only from `files.slack.com`.
- Uninstalling the app, or a revoked token, disables the channel (`status: "disabled"`, `statusReason` says why).
- A disabled channel (whatever the reason, including `PATCH {"status": "disabled"}`) takes in no work: Slack's requests are
  still verified and answered `200`, but messages and button presses are dropped (the event log shows `inbound`
  `dropped`, `channel_disabled`) and start no runs. A run already working when it was turned off finishes, but stops
  posting progress (no stream, status line or reaction; its :eyes: stays); its reply waits and goes out when the
  channel is turned back on. Messages taken in but not yet started when it was turned off are dropped, not kept.

The scopes: `app_mentions:read`, `chat:write`, `im:history`, `im:read`, `im:write`, `mpim:history`, `mpim:read`,
`channels:history`, `channels:read`, `groups:history`, `groups:read`, `files:read`, `files:write`, `reactions:write`,
`assistant:write`, `users:read`. The events: `app_mention`, `message.im`, `message.mpim`, `message.channels`,
`message.groups`, `app_uninstalled`, `tokens_revoked`.

`users:read`, `channels:read`, `groups:read` and `mpim:read` let the event log name who wrote and in which channel
(Slack's events carry only ids). Apps created from an earlier manifest keep working—new optional features degrade
gracefully until you reinstall. The console shows a reinstall banner with the updated manifest JSON when any scopes
are missing, and `PATCH /v2/channels/:id` with `{"check":true}` re-verifies the bot token and granted scopes via
`auth.test`. Without `reactions:write` an app
works the same, without the :eyes: reaction: the first refusal turns reactions off for the channel until it is saved
again (after adding the scope and reinstalling).

## Email

```sh
curl -H "Authorization: Bearer $CAMELRUN_API_KEY" -H 'Content-Type: application/json' \
  -d '{"kind":"email","definition":"support","access":{"allow":["me@example.com"]},"settings":{"fromName":"Support"}}' \
  https://run.camelai.com/v2/channels
```

The response's `address` (for example `agent-1a2b3c4d@<camelRun mail domain>`; choose one with `settings.address`)
receives mail through Cloudflare Email Routing. Replies go out through Cloudflare Email Service from that address, with
`In-Reply-To` and `References` set, so they thread in the sender's mail client. A reply to any message of the thread
(sent or received) joins the same conversation.

- **Who sent it.** Cloudflare checks SPF, DKIM and DMARC before camelRun sees the message. camelRun reads only the first
  `Authentication-Results` field, and only when Cloudflare (`mx.cloudflare.net`) wrote it. A sender is verified when
  DMARC passed, or when SPF and DKIM both passed for the From domain. Anything else is `verified: false`.
- **Access.** Email is a public source: anyone can write to an address. Access defaults to an allowlist, and an
  unverified sender can only ever reach an `"anyone"` channel. Every email turn carries a warning to the agent that its
  content is untrusted.
- **Limits.** Email channels default to 3 messages a minute and 50 a day per sender.
- **Automatic mail** (auto-replies, bulk and list mail, bounces, mail from camelRun's own domain) is dropped.
- **Attachments** are saved to the agent's workspace; the agent attaches files with `send_channel_message`.
- **Your own domain.** Forward mail from your domain to the channel address (an Email Routing rule "Send to an email",
  or your mail provider's forwarding). Replies come from the channel address. On a camelRun deployment in your own
  Cloudflare account, add your domain to `CHANNEL_EMAIL_DOMAIN` and route it to the Worker instead.
- **Gmail and Google Workspace forwarding.** Gmail forwards only after you enter a code it mails to the new address.
  Add the channel address under Gmail's **Settings › Forwarding and POP/IMAP › Add a forwarding address**, then open
  the channel's **Activity** in the console (or `GET /v2/channels/:id/events`): "Gmail asks to confirm forwarding from
  you@gmail.com", with the code. Enter the code in Gmail, then turn on **Forward a copy of incoming mail to** and save
  the changes. No agent sees that mail, and nothing replies to it. camelRun trusts it only when Cloudflare confirms it
  really came from Google (DMARC for `google.com`), and shows only the numeric code, never a link from the mail. Email
  Routing's "Send to an email" confirms its destination with a link, which camelRun doesn't show: use a "Send to a
  Worker" rule, or your provider's forwarding, instead.

## HTTP and the SDK (embedding)

An `http` channel is for your own product: your server sends your end users' messages, with your own ids.

```ts
// On your server: the SDK sends your API key, which is how this channel knows the request is yours.
const channel = await camel.channels.create({ kind: "http", definition: "support", scope: "user" });
const reply = await camel.channels.http(channel.id).send({ endUser: "user-123", text: "Where is my order?" });
let preview = "";
for await (const event of camel.channels.http(channel.id).stream({ endUser: "user-123", text: "And now?" })) {
  if (event.type === "text_delta") preview += String(event.data.delta);
  if (event.type === "text_reset" || event.type === "run_completed") preview = String(event.data.text);
}
console.log(preview);
```

- With `scope: "user"`, each `endUser` gets an agent of its own, keyed `ch_<channel>_uh_<sha256 hex of endUser>`, so
  you can also reach it with the agents API (the inbound response names it as `agentKey`). An end user whose agent
  was made under the earlier key `ch_<channel>_u_<endUser>` keeps it, when every run on it came from that end user.
- Every request to the channel carries your API key (`Authorization: Bearer`), or, for a channel made with a `secret`,
  its signature. A request with neither is refused `401 channel_auth_required`. Only webhook channels from before
  the channels API (legacy `/channels/webhook/:id` rows without a secret) still take unsigned requests.
- `POST /v2/channels/:id/inbound` with `{ "text", "endUser"?, "threadId"? }` waits for the run and returns
  `{ runId, agentKey, status, reply }`. With `?stream=1` (or `Accept: text/event-stream`) it returns the run's events as
  SSE instead.
- Send `Idempotency-Key` (or your `webhookSettings.idHeader`) and a retry starts no second run for seven days.
- A channel with an `outboundUrl` also POSTs each reply there, signed with `X-CamelRun-Signature`.
- An HTTP channel can't be turned off yet (`status: "disabled"` is refused). To stop one, delete it or stop sending to
  its URL. One that shows `disabled` from before still takes requests; `PATCH` it with `status: "active"`.
- Every existing `webhookSettings` option (custom signatures, tokens, `whsec_` keys, prompt prefixes, delivery-id
  headers, `conversationKey`) works as before, and so does the legacy `/channels/webhook/:id` URL.
- The channel's `hasSecret` says whether requests must be signed (or sent with your API key).
- **A new secret:** `PATCH /v2/channels/:id` with `{ "secret": "<new>" }`. The old one stops working as soon as the
  call returns. There is no grace period, on purpose: the usual reason to replace a secret is that it leaked, and a
  grace period would keep a leaked secret working. Your server is the only sender, so switch it to the new secret
  right after the call, or send with your API key while you switch. Replies to your `outboundUrl` for runs that
  started before the change are still signed with the old secret. A secret can't be removed: make a new channel
  without one.

## Trigger modes: which messages the agent answers

`settings.trigger` sets which group or channel messages start a turn (Slack today; `PATCH /v2/channels/:id` with
`{"settings":{"trigger":"thread"}}`, `null` goes back to the default):

| `trigger` | Starts a turn | Other messages |
| --- | --- | --- |
| `mention` (default) | an @mention, a DM, a button | in a thread the agent is in: context, not turns |
| `thread` | also every message in a thread the agent is already in | elsewhere: ignored |
| `all` | every message in every channel the bot is a member of (and DMs) | none |

Messages from bots (the agent's own, other apps, Slackbot reminders), and edits, deletions and joins never start a
turn. Access still applies: a message from someone access doesn't let in starts nothing (in a thread the agent is in it
stays context). Slack only sends channel messages for channels the bot has been added to (`/invite @yourbot`).

A message without a mention never answers an open question or approval by text and never supersedes it: while the
agent waits on one in a thread, other messages there are dropped (buttons and replies that mention it still answer).
A turn such a message started posts no "slow down" notice and no "Sorry, …" failure notice: on an `all` channel out of
credit, every message would get one.

In `thread` and `all` mode the agent is told, for a message that did not mention it, that it may reply with exactly
`[quiet]`. That reply (trimmed) posts nothing: no message, no stream, and the status line is cleared. Streaming waits
until the text can no longer be `[quiet]`, so the token never shows. A reply to a mention or a DM, or any reply in
`mention` mode, is posted whatever it says. Mentions of other people stay in the text the agent sees (`<@U…>`), so it
can tell a message meant for a colleague.

A message that arrives while the thread's agent is still answering an earlier one does not join that run: it starts
its own run, which the agent queues behind the first, and gets its own reply.

## Access

| `access.mode` | Who may start turns | Notes |
| --- | --- | --- |
| `owner` (default) | only the owner | the owner pairs with the `pairUrl` or `pair <code>`; `POST /v2/channels/:id/pair` makes a new code (24 hours, single use) |
| `allowlist` | the owner and `access.allow`: platform ids, `@handles`, email addresses or `@domain` | sending `allow` alone picks this mode |
| `workspace` | everyone in the owner's Slack workspace, or at the owner's email domain | not for Telegram or HTTP |
| `anyone` | anyone who finds the bot | needs `access.confirm: true`: it lets strangers spend your credit |

`access.approvers` may answer an agent's questions and approvals, as the owner does. On a channel open beyond its
owner, only the owner and approvers can approve (see [Approvals and questions](#approvals-and-questions)). People who
are not allowed get no answer; the event log records `access_denied`.

## Scope: which agent answers

| `scope` | One agent per |
| --- | --- |
| `thread` (default) | thread (Slack thread, Telegram forum topic, email thread); a chat without threads is one thread |
| `chat` | chat or channel |
| `user` | sender, across chats |
| `shared` | the whole channel: one agent, replying in the right thread |
| `key` | your `keyTemplate`, with `{conversation}`, `{thread}`, `{sender}` and `{channel}` |

Agent keys are deterministic: `ch_<channel>_<conversation key>_<hash>` for Telegram, Slack and email.

### One agent per channel: `settings.conversation`

With `{"settings":{"conversation":"channel"}}` (Slack today; scope `thread`, the default) a Slack channel is **one
conversation**, and so one agent, which every thread in it reaches. It suits a team's always-on agent for a project.
The default, `"thread"`, keeps one agent per thread.

- A mention, in any thread or at the top level, brings the agent into that thread. Later replies there reach it as
  the [trigger mode](#trigger-modes-which-messages-the-agent-answers) says: context in `mention` mode, turns in
  `thread` mode (`{"conversation":"channel","trigger":"thread"}` answers every reply in its threads).
- Each message names its thread in the header the runtime writes (`[Channel message · slack channel · thread
  1700000000.000100 · from …]`), never in the sender's words, and its turn's reply goes to that thread.
- Messages from different threads are separate runs of the one agent, queued in order; each keeps its thread. While
  one thread's run waits (a tool, or a question or approval nobody has answered yet), the others wait behind it, and a
  person's new mention in one thread supersedes their own open question in another. Messages that don't address the
  agent are dropped while any of its threads waits on a question (they neither answer nor supersede it).
- `send_channel_message` takes `thread` alone: a thread the agent has seen, or `"new"` for a top-level message (a
  daily summary), whose thread is then the agent's too: replies under it reach it as the trigger mode says. Left out,
  it writes in the thread being answered; with no turn to answer (a schedule), at the channel's top level.
- Only the runtime's opening header names the sender and the thread. Text inside a message that looks like one is
  marked `(quoted)` as the sender's.
- DMs stay conversations of their own, each with its own agent.

Messages also name their thread for scopes wider than a thread (`chat`, `user`, `shared`, a `keyTemplate` without
`{thread}`) and on a channel that answers as an existing agent. `conversation: "channel"` is refused with a scope
other than `thread`, which already picks the agent; on a channel that answers as an existing agent it changes nothing.

## Answer as an agent you already have

A Telegram, Slack or email channel can answer as an agent that already exists, with its own instructions, tools,
model, memory and files: name it with `agent` (its id or key) instead of `definition`.

```sh
curl -H "Authorization: Bearer $CAMELRUN_API_KEY" -H 'Content-Type: application/json' \
  -d '{"kind":"telegram","credentials":{"botToken":"<from @BotFather>"},"agent":"support-triage"}' \
  https://run.camelai.com/v2/channels
```

- Every conversation on the channel goes to that one agent (`scope` doesn't apply). The channel never changes the
  agent's config; it only gives it `send_channel_message`.
- The channel is owner-only ("Only me": `access.mode` `owner`, no `allow` or `approvers`), or open to named people:
  `access.mode` `allowlist` with `allow` (and `approvers` if you like). Everyone on those lists talks to the same
  agent, so they share its memory, files and tools, and can see what it learned from the others. Confirm that with
  `access.sharedAgent: true` on the request that first lets them in (create, opening an owner-only channel, or moving a
  shared channel to another agent); without it the request is refused with `400 confirmation_required`. Later changes
  to the lists don't ask again. The confirmation isn't stored.

  ```json
  { "kind": "telegram", "credentials": { "botToken": "<from @BotFather>" }, "agent": "support-triage",
    "access": { "mode": "allowlist", "allow": ["@alice", "@bob"], "sharedAgent": true } }
  ```

- `anyone` and `workspace` access stay refused (`400 agent_needs_owner_only`): anyone who finds the bot, or a whole
  workspace, would share the agent. Such a channel keeps making one agent per conversation from a definition.
- An agent answers on one channel at most.
- A channel message that arrives while the agent is busy (an API run, a schedule) waits its turn. Runs you start from
  the API don't post into the channel, unless the agent calls `send_channel_message`.
- Deleting the agent turns the channel off (`statusReason: "agent_deleted"`). Point it at another agent, or back at a
  definition, with `PATCH` and `status: "active"`.
- `PATCH { "agent": null, "definition": "support" }` goes back to a definition.

## Approvals and questions

When the agent asks (`ask_human`, a tool that needs approval, an MCP elicitation), the channel shows it as buttons:
**Approve** / **Deny**, or one button per option. A text reply in the thread works too (`yes` / `no`, or the
answer). Email has no buttons: reply to the email with `yes` / `no` or the answer. Only the reply's new text counts,
not its subject or the quoted email below it. The answer goes through the same path as
`POST /v2/agents/:id/inputs/:inputId`, and the card is edited to say who answered. If the request was already answered
elsewhere (the console, the API) or has expired, a reply in the thread goes to the agent as a new message.

Who can answer:

- **Questions** (`ask_human`, an MCP elicitation): the person whose message started the turn, the owner, or an
  `access.approvers` entry. This is how the agent asks the person it is talking to.
- **Sign-in requests** (an MCP URL elicitation: "open this page", usually to connect an account): only the person
  whose message started the turn, with **Done** / **Cancel**; a text reply never answers one, and their messages wait
  behind it instead of cancelling it. Whoever opens the page connects their own account, so nobody can finish it for
  them: not the owner, not an approver, and not you in the console. The page only ever goes to them directly: on Slack
  a card only they see ([Slack](slack.md)), on Telegram their private chat with the bot (the group gets a line without
  the link). A bot can't write first to someone who never started it: the group is told so, with **Cancel**, and the
  person can press **Start** in a private chat with the bot, cancel, and ask again.
- **Sign-in requests on email** can't be finished there: an email can't address one person privately (a thread may
  have several) and has no buttons. The thread is told who needs to connect an account, never the page, and to contact
  the team that runs the agent. Messages on the thread wait until you close the request. Stop the run in the console,
  or decline the request with `POST /v2/agents/:id/inputs/:inputId` and `{ "approved": false }` so the agent goes on
  without it.
- **Approvals** on an owner-only channel (`access.mode` `owner`, no `allow` or `approvers`): the owner, who is the
  only one who can start a turn there.
- **Approvals** on a channel open beyond its owner (`allowlist`, `workspace`, `anyone`, or `owner` with `allow` or
  `approvers`): only the owner or an `access.approvers` entry. The person who started the turn is not asked: they get
  a note that the request is waiting for approval from the team, and their taps and `yes` replies approve nothing (the
  event log records `denied`, `not_owner_or_approver`). A customer writing to a support inbox can't approve the refund
  their own message asked for. The owner or an approver approves in the console, with
  `POST /v2/agents/:id/inputs/:inputId`, or on Slack and Telegram with a tap or reply in the same thread. A new
  message from the person who asked waits until the approval is answered or expires, instead of cancelling it.

Anyone else's tap is refused. On email, a sender whose message failed DMARC (or SPF and DKIM) is never taken for the
owner or an approver.

## Proactive messages: `send_channel_message`

Every agent of a Telegram, Slack or email channel has the tool `send_channel_message`
(`{ text?, files?, to?: "this" | "new", conversation?, thread? }`). It posts to this thread (or the agent's latest
conversation when a schedule runs it), to a conversation the channel already knows, or as a new thread. An agent that
answers many threads names one it has seen with `thread` alone. `conversation` and `thread` only ever reach
conversations and threads the agent itself was spoken to in, never another agent's (another channel, someone else's
DM) (see [one agent per channel](#one-agent-per-channel-settingsconversation)). Files are
workspace paths. A channel sends at most `limits.proactivePerDay` (default 100) such messages a day. It is not called
`send_message` because that is the delegate suite's tool for talking to child agents.

## Delivery, limits and the event log

- **Record, then acknowledge, then run.** Each platform event is verified, deduplicated by its platform id for seven
  days, and written to disk before camelRun acknowledges it. A retried webhook starts no second turn; the run also
  carries an idempotency key.
- **Outbound** is ordered per conversation, one step per message part, with rate buckets per chat and per bot that
  honour the platform's `retry_after`. A send that may or may not have reached the platform (a timeout, a dropped
  connection) is marked `uncertain`: it is re-sent only where the platform deduplicates (HTTP), never on Telegram,
  Slack or email, and the turn is never run again. Uncertain and failed parts show in the event log.
- **Inbound limits** (`limits`): `perSenderPerMinute` (default 10), `perSenderPerDay` (200), `perChannelPerDay`
  (1,000), `proactivePerDay` (100). Past a per-sender limit, that sender is told once per window, then dropped. Past
  `perChannelPerDay`, only the first sender over it is told; every message after that is dropped until the window
  resets.
- **Event log**: `GET /v2/channels/:id/events` keeps 14 days of event ids and outcomes (`received`, `duplicate`,
  `access_denied`, `rate_limited`, `run_started`, `sent`, `retry`, `uncertain`, `failed`…), never message bodies.
  Rows about a message also say who sent it (the platform's id and one display name), the Slack channel's or Telegram
  group's name, and the thread; a settings row lists the names of the settings that changed, never their values.
  Nothing else about people is kept: no avatars, profile emails or phone numbers. Slack names are looked up after the
  message is acknowledged and kept for a day. The log is deleted with the channel. Only the channel's own account, or
  the deployment's admin key, can read it.
- **Test panel**: `POST /v2/channels/:id/test` with `{ "text" }` runs the channel's definition on a private test
  conversation and returns the reply and what the run cost (`costUsd`, from the run's own billing record); nothing
  reaches the platform. Every real message on the channel starts a run like this one and is billed the same way.

## Security

- Signatures are checked on the raw body before parsing: Telegram's `secret_token`, Slack's v0 HMAC, and your
  `webhookSettings` for HTTP. Only Cloudflare's own email handler can deliver email.
- Bot tokens and signing secrets are sealed with the vault key, shown masked, and replaced by credentials you PATCH.
  Adapters never hold them: their requests go through an egress gateway that allows only the platform's hosts, follows
  no redirects, and fills the token in only for the hosts it belongs to.
- Files are downloaded only from the platform's own file host.
- Every channel turn starts with a line saying it came from the channel, who sent it and whether the sender is verified.
  Tools receive the same as `origin` (in the signed tool identity for MCP servers, in the body for webhook tools),
  including `from.verified`.

## The API

See [API_V2.md](../../v2/docs/API_V2.md#channels) for every field. In short: `POST /v2/channels`, `GET /v2/channels`,
`GET|PATCH|DELETE /v2/channels/:id`, `POST /v2/channels/:id/pair`, `GET /v2/channels/:id/events`,
`POST /v2/channels/:id/test`, and the inbound URL `POST /v2/channels/:id/inbound`.

Legacy kinds: `slack-webhook` and `email-webhook` are v2's earlier JSON-posting channels (a bare `kind: "slack"` or
`"email"` with no adapter field still makes one, and the response says so). Discord is not a channel kind; Discord bots
live in [camelBots](https://bots.camelai.com).
