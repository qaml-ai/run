# Slack: bring your own app

A Slack channel lets people in your Slack workspace talk to a camelRun agent: @mention it in a channel, DM it, or
let it follow a thread. This page covers setup, what the bot does, and what to check when it doesn't answer. The
channel core it shares with Telegram, email and HTTP (access, scope, approvals, limits, the event log) is in
[Channels](channels.md).

## Who this is for

Each customer makes **their own Slack app**, from a manifest link camelRun gives them, in their own workspace. There
is no shared camelRun Slack app: no "Add to Slack" button, no OAuth install, no Slack Marketplace listing. You own the
app: its name, icon, workspace and tokens. camelRun only receives its requests and calls Slack with its bot token.

One channel is one app in one workspace. For a second workspace, or a second bot, make another channel.

## Setup

In the console, **Integrations → Channels** walks through this as a checklist ("Finish setup in Slack"), ticking each step from
what the channel has seen. The same steps with the API:

1. **Create the channel.** In **Integrations → Channels**, choose **Add channel**, then under
   **Where do messages come from?** select **Slack**. Under **Answers with**, pick a definition (shown as an agent),
   or pick a session to copy its setup into a new definition. Answering as an agent you already have
   (`"agent": "<id or key>"` instead of `definition`) is API-only. With the API:

   ```sh
   curl -H "Authorization: Bearer $CAMELRUN_API_KEY" -H 'Content-Type: application/json' \
     -d '{"kind":"slack","definition":"support","access":{"mode":"owner"}}' \
     https://run.camelai.com/v2/channels
   ```

   The channel starts as `pending_credentials`. The response has:
   - `installUrl`: Slack's "Create app from manifest" page with the manifest filled in.
   - `webhookUrl`: `https://run.camelai.com/v2/channels/<id>/inbound`, the app's request URL for events and
     interactivity both.
   - `setup.manifestJson`: the same manifest as JSON (the console's **View manifest JSON**), for making the app by
     hand.

2. **Create the app from the link.** Open `installUrl` (the console's **Create the Slack app**), pick your workspace
   and create the app. The app is named after the channel (or its definition), cut to Slack's 35 characters.

3. **Request URL verification.** When the app is made, Slack sends a `url_verification` challenge to the request URL.
   A `pending_credentials` channel answers that challenge and nothing else: it has no signing secret yet to check
   anything with. The console ticks **Create the Slack app** when it sees the challenge answered (event log: a
   `handshake` row with outcome `answered`); until then it shows "Waiting for Slack to verify the request URL…". If
   Slack's check comes late or never comes, press **I've made it**, then open **Event Subscriptions** in the app and
   check that the request URL shows **Verified**.

4. **Install the app to your workspace.** In the app's settings, **Install App** (or **OAuth & Permissions**) ›
   **Install to Workspace**, and allow.

5. **Copy two values:**
   - the **Bot User OAuth Token** (starts with `xoxb-`), under **OAuth & Permissions**, after installing;
   - the **Signing Secret**, under **Basic Information** › **App Credentials** (letters a–f and digits).

6. **Paste them.** In the console's **Connect it** step, or:

   ```sh
   curl -X PATCH -H "Authorization: Bearer $CAMELRUN_API_KEY" -H 'Content-Type: application/json' \
     -d '{"credentials":{"botToken":"xoxb-…","signingSecret":"…"}}' \
     https://run.camelai.com/v2/channels/$CHANNEL
   ```

   camelRun checks the token with Slack's `auth.test` before saving anything, and records the bot user, the
   workspace and the scopes the token was granted. The channel becomes `active`, and the console shows "Connected to
   <workspace> as @<bot>".

7. **Pair** (only for `access.mode` `owner`, the default). The response has a `pairingCode`: DM the bot
   `pair <code>` and you become the owner; only your messages reach the agent. `POST /v2/channels/:id/pair` makes a
   new code (24 hours, single use). Or set `access.mode` to `"workspace"` so everyone in the app's workspace can use
   it, with no pairing.

8. **Invite it to a channel.** In Slack, `/invite @<bot>` in the channel your team will use, then @mention it there.
   It answers in a thread. Slack only sends the bot messages from channels it has been added to. DMs work without an
   invite.

**Check connection** in the console (or `PATCH /v2/channels/:id` with `{"check":true}`) runs `auth.test` again and
re-reads the granted scopes, without changing anything else. It is refused (`409 channel_not_active`) on a channel
that isn't active.

### What the setup errors mean

| Where | Message or code | Meaning | Fix |
| --- | --- | --- | --- |
| Pasting the keys | `400 invalid_credentials`: "credentials.botToken does not look like Bot User OAuth Token (xoxb-…)" | the token isn't `xoxb-` followed by 10 to 250 letters, digits or dashes | Copy the Bot User OAuth Token again from **OAuth & Permissions** |
| Pasting the keys (console) | "That's an app-level token (xapp-)", "a user token (xoxp-)", "a configuration/refresh token (xoxe-)" | a different Slack token was pasted | Paste the Bot User OAuth Token (`xoxb-`) |
| Pasting the keys | `400 invalid_credentials`: "credentials.signingSecret does not look like Signing Secret (Basic Information)" | the secret isn't 16 to 128 characters of `a`–`f` and digits (often the Client Secret or Verification Token was pasted) | Copy **Signing Secret** from **Basic Information** › **App Credentials** |
| Pasting the keys | `400 invalid_request`: "credentials.botToken is required" | one of the two values is missing | Send both, `botToken` and `signingSecret` |
| Pasting the keys | `422 invalid_credentials`: "Slack rejected the bot token (… invalid_auth)" (or `not_authed`, `token_revoked`, `token_expired`, `account_inactive`) | Slack's `auth.test` refused the token | Copy the token again after installing; reinstall if it was revoked |
| Pasting the keys | `422 invalid_credentials`: "… not_allowed_token_type" or "did not name the bot user" | not a bot token | Paste the Bot User OAuth Token (`xoxb-`) |
| Pasting the keys | `422 invalid_credentials` with a network error or Slack's 5xx | Slack couldn't be asked; the console says "Slack couldn't check the bot token just now" | Try again in a moment |
| Slack's request URL check | `409 channel_pending_credentials` (event log: `inbound` `rejected`, `pending_credentials`) | an event other than the URL challenge arrived before the keys were pasted | Paste the keys; Slack retries events |
| Slack's request URL check | `404 channel_not_found` | the request URL points at a deleted channel, or the wrong id | Make a new channel and a new app from its link, or fix the URL in **Event Subscriptions** and **Interactivity** |
| Every request | `401 invalid_signature` (event log: `inbound` `rejected`, `invalid_signature`) | the signing secret pasted doesn't match the app's, or the request is over 5 minutes old | Paste the keys again with the app's **Signing Secret**; the console warns "their signature doesn't match" |
| Every request | (none: `200`) | the channel is `disabled` | Its request URL is not refused: requests are still verified and acknowledged, but nothing is taken in (event log: `inbound` `dropped`, `channel_disabled`). See [Security](#security) |

## The manifest: scopes and events

The manifest (`v2/worker/src/channels/adapters/slack.ts`, version 2) sets the bot user (always online, with a Messages
tab you can write in), the request URL for both event subscriptions and interactivity, no Socket Mode, no org-wide
deploy and no token rotation. It does not turn on Slack's agent or assistant view: `assistant:write` is there only for
the status line.

Bot token scopes:

| Scope | Why |
| --- | --- |
| `app_mentions:read` | receive @mentions (`app_mention`) |
| `chat:write` | post replies, buttons and the Stop control; edit and delete them; stream replies (`chat.startStream`) |
| `im:history` | receive DMs (`message.im`) |
| `im:read`, `im:write` | DMs with the bot: people write to it from its Messages tab, and it replies there |
| `mpim:history` | receive group DMs (`message.mpim`) |
| `mpim:read` | group DMs the bot is in |
| `channels:history` | receive messages in public channels the bot is in (`message.channels`): thread context and trigger modes |
| `channels:read` | the public channel's name in the event log (Slack's events carry only ids) |
| `groups:history` | the same for private channels (`message.groups`) |
| `groups:read` | the private channel's name in the event log |
| `files:read` | download files people share (without it Slack answers with its sign-in page instead of the file) |
| `files:write` | upload files the agent sends |
| `reactions:write` | the :eyes: reaction on receipt |
| `assistant:write` | the status line (`assistant.threads.setStatus`) |
| `users:read` | who wrote, by display name, in the event log |

Bot events: `app_mention`, `message.im`, `message.mpim`, `message.channels`, `message.groups`, and `app_uninstalled`
and `tokens_revoked`, which turn the channel off when the app is removed (below).

## When the manifest changes: reinstalling

When camelRun's manifest gains a scope or event, the manifest version goes up (version 2 added `mpim:history`,
`mpim:read`, `reactions:write` and the `message.mpim` event). Apps made from an earlier link keep working: each new
feature is skipped where its scope is missing, as with `reactions:write` below.

camelRun compares the scopes Slack reports for the token (the `x-oauth-scopes` header of `auth.test`, read when keys
are pasted and on every **Check connection**) with the current list. The channel's `setup` block has
`manifestVersion`, `installedManifestVersion`, `requiredScopes`, `grantedScopes`, `missingScopes` and the current
`manifestJson`. When `missingScopes` isn't empty, the console shows a banner, "Your Slack app needs a reinstall to
grant new permissions", naming the scopes. To update:

1. Open your app at [api.slack.com/apps](https://api.slack.com/apps).
2. Either:
   - **OAuth & Permissions** › **Bot Token Scopes**: add the missing scopes. Best if you changed the app's name, icon
     or settings. This adds scopes only: a new event (such as `message.mpim`) also needs adding under **Event
     Subscriptions** › **Subscribe to bot events**.
   - **App Manifest**: paste the manifest from the banner's **Update manifest**. This replaces the whole manifest,
     scopes and events at once, including any name, description or settings you changed.
3. **Reinstall to Workspace** (Slack asks after a scope change). The bot token usually stays the same; if Slack shows
   a new one, use **Paste new token**.
4. **Check connection**. The banner goes when nothing is missing; otherwise it says what is still missing.

Events aren't reported by Slack, so camelRun can't tell whether an app has subscribed to a new one: only scopes are
checked. If a Slack token reports no scopes at all, the channel works and **Check connection** says "permissions
couldn't be read" (`setup.permissionsUnknown`).

## What the bot does

- **Mentions.** An @mention in a channel opens a thread, and that thread stays with one agent (with the default
  `scope: "thread"`). Later messages in the thread without a mention reach the agent as context, not as turns (see
  [Trigger modes](#trigger-modes)). Your mention of the bot is removed from the text the agent sees; mentions of
  other people stay (`<@U…>`).
- **DMs.** Every DM starts a turn; a top-level DM is one conversation. Group DMs need a mention, as channels do.
- **Threads.** Replies go in the thread. A message that arrives while the agent is still answering an earlier one
  starts its own run, queued behind the first, with its own reply.
- **:eyes: on receipt.** A message that starts a run gets an :eyes: reaction at once. It comes off when the reply
  starts, or when the run ends.
- **Status line.** While the agent works, the thread shows "is thinking…", then "is using <tool>…" for the latest
  tool (`assistant.threads.setStatus`). Slack drops a status after two minutes without a message, so camelRun sets it
  again every 90 seconds while a run works without streaming. A top-level DM has no thread, so no status line.
- **Streaming replies.** In a thread the reply streams with `chat.startStream`, `chat.appendStream` and
  `chat.stopStream`, as Markdown that Slack renders. A top-level DM has no thread to stream into: the reply is posted,
  then edited as it grows. Posted replies (not streamed) are converted to Slack mrkdwn and split at 3,900 characters.
- **Stop button.** A run still working after about 5 seconds gets a small "Working on it…" message with a **Stop**
  button. It is deleted when the run ends. Stop cancels the run as `POST /v2/agents/:id/runs/:runId/cancel` does, and
  the message then reads "Stopped by <name>.". Quick replies never show one.
- **Files.** Files people share are downloaded with the bot token, only from `files.slack.com`, and saved to the
  agent's workspace under `channel-files/` (up to 10 per message and 100 MB each). The agent sends files with
  `send_channel_message`: up to 5 per message and 50 MB each (`413 file_too_large` above that).
- **Questions and approvals.** Tools that need approval (MCP tool approvals included) show **Approve** / **Deny**
  Block Kit buttons. `ask_human` with options shows one button per option (up to 10); a question without options, and
  an MCP form elicitation, is posted as text with no buttons. A reply in the thread that mentions the bot (`yes`, `no`,
  or the answer) works too, except for an MCP form elicitation, which needs an object: fill it in on the session's page
  in the console, or answer it with `POST /v2/agents/:id/inputs/:inputId` (a text reply gets "That request could not be
  answered (invalid_approval)").
  The message is edited to say who answered. Who may answer: [Approvals and
  questions](channels.md#approvals-and-questions).
- **Sign-in requests (connect card).** When an MCP server asks the person to open a page (a URL elicitation, usually
  "connect your account"), the page goes only to the person whose message started the turn: a card only they can see
  (`chat.postEphemeral`, covered by `chat:write`) with a link button and **Done** / **Cancel**. In a channel the thread
  also gets "<name> needs to connect an account to continue; check your private message.", never the link; in a DM
  the card is all there is. **Done** continues the tool call (the elicitation's accept), **Cancel** declines it; once
  the answer is in, the card is replaced by the outcome ("Thanks, continuing.", "Sign-in cancelled.", or "This request
  is no longer open." when it expired or was answered elsewhere) and the thread line edited ("Account connected by
  <name>."). A press that doesn't go through (the account is at its limit of busy agents, or the agent couldn't be
  reached) leaves the card as it is and tells them to press again in a minute. Only that person may press them, not
  the owner or an approver. A reply never answers it, and a message from them while it waits doesn't cancel it either:
  the agent reads that message once the sign-in is finished or cancelled. If Slack can't show the card there (the
  person or the bot isn't in the channel), it goes to their DM with the bot; if that fails too, the thread is told so,
  with a **Cancel** button and still without the link, and they can cancel and ask again. Ephemeral cards are not saved
  by Slack: they disappear on reload and don't show on the person's other devices. If it is gone, stop the run in the
  console, or decline the request with `POST /v2/agents/:id/inputs/:inputId` and `{ "approved": false }`; then they can
  ask again. Only an `https` page is shown; the link is never written to the event log, nor kept in the channel's
  delivery queue once sent.
- **Proactive messages.** The agent posts to a thread, a known conversation or a new thread with
  `send_channel_message` (default 100 a day).
- **What it ignores.** Messages from bots (its own, other apps, Slackbot reminders), edits, deletions and joins.

**Without `reactions:write`** (an app made before version 2 and not reinstalled) everything else works the same,
without the :eyes: reaction. The first `missing_scope` from Slack turns reactions off for the channel (event log:
`reaction` `disabled`, `missing_scope`), so no more calls are wasted. Saving the channel again (new keys, **Check
connection**, any `PATCH`) turns them back on: add the scope and reinstall first.

## Trigger modes

`settings.trigger` sets which messages in channels start a turn. Set it with the API (the console doesn't show it
yet); `null` goes back to the default:

```sh
curl -X PATCH -H "Authorization: Bearer $CAMELRUN_API_KEY" -H 'Content-Type: application/json' \
  -d '{"settings":{"trigger":"thread"}}' \
  https://run.camelai.com/v2/channels/$CHANNEL
```

| `trigger` | Starts a turn | Other messages |
| --- | --- | --- |
| `mention` (default) | an @mention, a DM, a button | in a thread the agent is in: context, not turns |
| `thread` | also every message in a thread the agent is already in | elsewhere: ignored |
| `all` | every message in every channel the bot is a member of (and DMs) | none |

Examples, in `#support` with the bot invited:

- `mention`: "@support-bot why did the deploy fail?" starts a thread and a turn. Alice's "I think it's the cache" in
  that thread is context; the agent sees it on its next turn. "@support-bot is that right?" in the thread starts one.
- `thread`: as above, but Alice's "I think it's the cache" starts a turn too. A message outside any of the agent's
  threads is ignored.
- `all`: "has anyone seen the deploy fail?", with no mention, starts a turn, in a new thread.

Access still applies: a message from someone access doesn't let in starts nothing (in a thread the agent is in, it
stays context). While the agent waits on a question or approval in a thread, a message there without a mention is
dropped; buttons and replies that mention it still answer.

### The `[quiet]` reply

In `thread` and `all` mode, for a message that did not mention it, the agent is told it may reply with exactly
`[quiet]`. That reply (trimmed) posts nothing: no message, no stream, and the status line is cleared (event log:
`turn` `quiet_reply`). Streaming waits until the text can no longer be `[quiet]`, so the token never shows. A turn
that could be quiet also posts no rate-limit notice and no "Sorry, …" failure notice. A reply to a mention or a DM,
and any reply in `mention` mode, is posted whatever it says.

For example, in an `all` channel, "lunch at 12?" gets `[quiet]` and nothing appears, while "the deploy is failing
again" gets an answer. Say in the definition's instructions when the agent should stay quiet.

## One agent per channel

By default (`scope: "thread"`, `settings.conversation: "thread"`) every thread gets its own agent. With
`settings.conversation: "channel"` a Slack channel is one conversation, so one agent answers every thread in it: a
team's always-on agent for a project, with one memory and one workspace.

```sh
curl -X PATCH -H "Authorization: Bearer $CAMELRUN_API_KEY" -H 'Content-Type: application/json' \
  -d '{"settings":{"conversation":"channel","trigger":"thread"}}' \
  https://run.camelai.com/v2/channels/$CHANNEL
```

- A mention, at the top level or in any thread, brings the agent into that thread. Later replies there reach it as the
  [trigger mode](#trigger-modes) says: context with `mention`, turns with `thread` (as in the example).
- Each message's runtime header names its thread (`[Channel message · … · thread 1700000000.000100 · from …]`), and
  that turn's reply goes to that thread. Only that opening header names the sender and thread: text in a message that
  looks like a header is marked `(quoted)`. Tools see the thread in the turn's `origin`, as `conversation.thread`.
- Messages from different threads are separate runs of the one agent, queued in order. While a run in one thread
  waits (a long tool call, or a question or approval nobody has answered), messages in the other threads wait behind
  it. A person's new mention in one thread supersedes their own open question in another. Messages that don't address
  the agent are dropped while any of its threads waits on a question.
- `send_channel_message` takes `thread` alone: a thread the agent has seen (from a message header), or `"new"` for a
  top-level message, such as a daily summary. A top-level message it posts opens a thread that is its own, so replies
  under it reach it. Left out, it writes in the thread being answered; with no turn (a schedule), at the channel's top
  level. A thread the agent hasn't seen is refused (`404 unknown_thread`), and so are other channels and other
  people's DMs.
- DMs stay conversations of their own, each with its own agent.

`conversation: "channel"` needs `scope: "thread"` (the default); with any other scope it is refused
(`400 invalid_request`), because the scope already decides which agent answers. On a channel that answers as an
existing agent it changes nothing: that agent already answers every thread. See [Channels](channels.md#one-agent-per-channel-settingsconversation)
for the other scopes.

## Security

- **Signatures.** Every request is checked with Slack's v0 signature (HMAC-SHA256 of `v0:<timestamp>:<raw body>` with
  the signing secret, compared in constant time) before anything parses it, and refused if the timestamp is more than
  5 minutes off. The only exception is the URL challenge on a `pending_credentials` channel, which echoes the value
  Slack sent and does nothing else.
- **Sealed credentials.** The bot token and signing secret are sealed with the deployment's vault key and only ever
  shown masked. The signing secret is never sent anywhere. The bot token goes only to `slack.com` and
  `files.slack.com`, through an egress gateway that follows no redirects. Replacing a pressed sign-in card uses the
  press's own `response_url` on `hooks.slack.com`, without the token. Pasting new keys replaces the old ones.
- **Acknowledge, then run.** Each event is recorded and deduplicated (seven days) before Slack gets its `200`, well
  inside Slack's 3-second limit; the turn runs after. A retried event starts no second turn.
- **Who may press Stop:** the person whose message started the run, the channel's owner, or an `access.approvers`
  entry. Anyone else's press is refused and nothing changes; Slack shows them no message (event log: `action`
  `denied`, `stop:not_asker_or_approver`).
- **Who may approve:** on an owner-only channel, the owner. On a channel open beyond its owner (`allowlist`,
  `workspace`, `anyone`, or `owner` with `allow` or `approvers`), only the owner or an approver: the person who asked
  gets a note without buttons ("Waiting for approval from the team. The agent will continue once it is approved or
  denied."), and their `yes` replies approve nothing. Questions (`ask_human`) go to the person who
  asked, the owner or an approver.
- **`workspace` access** lets in people whose Slack team is the one the app is installed in (from `auth.test`).
  People Slack reports as from another workspace (Slack Connect) are not let in.
- **Turning off.** Uninstalling the app, or Slack revoking its token, turns the channel off (`status: "disabled"`,
  `statusReason` `app_uninstalled` or `credential_revoked`); so does `PATCH /v2/channels/:id` with
  `{"status":"disabled"}` (`disabled_by_owner`), and deleting the agent the channel answers as (`agent_deleted`). A
  turned-off channel's request URL is not refused: requests are still verified and acknowledged with `200` (a refusal
  would make Slack turn the app's events off), but whatever reason it is off, it takes in no work: messages and button
  presses are dropped (event log: `inbound` `dropped`, `channel_disabled`), start no runs and spend no credit, and
  messages taken in just before it was turned off are dropped the same way (including ones waiting to retry), so nothing
  from that time runs when it is turned back on. A Stop press is dropped too, and the run keeps going. A run already
  working when it was turned off finishes but makes no more calls to Slack: no streamed text, status line or reaction
  changes (its :eyes: stays). Its reply, like other queued deliveries (question and approval cards, failure notices),
  waits unsent until the channel is turned back on, then goes out in order; `send_channel_message`, the Stop control and
  the 90-second status refresh are off.

## Troubleshooting

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| Console stays on "Waiting for Slack to verify the request URL…" | the app was made by hand, or Slack's check failed | In the app's **Event Subscriptions**, set the request URL to the channel's `webhookUrl` and wait for **Verified**; do the same under **Interactivity & Shortcuts** |
| The bot never answers in a channel | it isn't in the channel, or the message didn't mention it (in `mention` mode) | `/invite @<bot>`, then @mention it |
| The bot never answers anyone | `access.mode` `owner` and nobody paired | DM the bot `pair <code>` (a new code: `POST /v2/channels/:id/pair`), or set `access.mode` `"workspace"`. The event log shows `access_denied` with `not_paired` |
| It answers you but not a colleague | owner-only access | Add them to `access.allow`, or use `"workspace"`. Event log: `access_denied`, `not_owner` |
| Console warns that Slack's messages are "turned away" | wrong signing secret (`invalid_signature`) | **Paste the keys again** with the **Signing Secret** from **Basic Information** |
| No :eyes: reaction | the app lacks `reactions:write` (event log: `reaction` `disabled`) | Add the scope, reinstall, then **Check connection** |
| Group DMs get nothing | an app from before manifest version 2: no `mpim:history` or `message.mpim` | Paste the current manifest under **App Manifest**, reinstall |
| The reinstall banner stays after reinstalling | **Reinstall to Workspace** wasn't clicked, or a new token wasn't pasted | Reinstall, paste a new token if Slack showed one, **Check connection** |
| Files reach the agent as errors ("Slack answered with a sign-in page") | the app lacks `files:read` | Add the scope and reinstall |
| Channel is `disabled`, `statusReason` `app_uninstalled` | the app was uninstalled from the workspace (or Slack sent `tokens_revoked`) | Reinstall the app, then `PATCH` the channel with `{"status":"active"}` (or paste the keys again) |
| Channel is `disabled`, `statusReason` `credential_revoked` | Slack refused the token while sending (`invalid_auth`, `token_revoked`, …) | Reinstall, then paste the new bot token and the signing secret (both are required) |
| "Slack couldn't check the bot token just now" | Slack was unreachable or busy during `auth.test` | Try again |
| A thread's agent replies "Sorry, the agent couldn't finish this (<code>)" | the run failed (for example out of credit) | See the run in the console; the code is the run's error |
| The bot tells someone they are over a limit, then ignores them | the sender passed `limits.perSenderPerMinute` (10) or `perSenderPerDay` (200) | Raise `limits` on the channel |

The channel's **Activity** in the console (`GET /v2/channels/:id/events`) has the last 14 days of event ids and
outcomes, never message bodies: start there.

## Limits

- Posted replies split at 3,900 characters (Slack truncates past 40,000 and advises staying near 4,000); streamed
  replies are not split.
- Outbound rate: about one message a second per Slack channel (bursts of 3) and five a second per bot (bursts of 20);
  Slack's `Retry-After` is honoured.
- Inbound: 10 messages a minute and 200 a day per sender, 1,000 a day per channel, 100 proactive messages a day
  (defaults; change them with `limits`).
- Files: incoming up to 100 MB each and 10 per message; outgoing (`send_channel_message`) up to 50 MB each and 5 per
  message.
- Buttons: up to 10 options on an `ask_human` question; labels up to 75 characters.
- One workspace per app, one app per channel. No Socket Mode, no Enterprise Grid org-wide install, no Slack agent or
  assistant view, no slash commands.
- A send that may or may not have reached Slack (a timeout) is not sent again, so nothing posts twice; it shows as
  `uncertain` in the event log.
