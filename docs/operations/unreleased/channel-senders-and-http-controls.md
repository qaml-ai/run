### Channels say who wrote and where, and HTTP channels can change their secret and turn off

A channel's event log (`GET /v2/channels/:id/events`) now says who wrote and where (V2-L17). Rows about a message carry
`sender` (the platform's id and one display name), `place` (the Slack channel's or Telegram group's name) and `thread`
(the Slack thread or Telegram topic). A settings row carries `changed`, the names of the settings that changed, never
their values. Nothing else about people is stored: no avatars, profile emails or phone numbers, and email gets no
`place` because its subject is message content. Slack events carry only ids, so names come from `users.info` and
`conversations.info` after the message is acknowledged, cached for a day per id, with a 2-second limit. A failed lookup
only leaves the name out. The log is read only through the channel's own API and is deleted with the channel.

The Slack manifest link now asks for `channels:read` and `groups:read` too. Apps made from an older link keep working;
their log names no channels until the owner adds the two scopes and reinstalls the app.

`GET /v2/channels/:id` names the paired owner (`summary.ownerName`), as the platform gave it at pairing.

Event rows really are kept 14 days now. Cleanup used to be scheduled only while the 7-day dedupe rows lasted, so a
quiet channel kept its last week of events until its next message. It now runs while any row it expires remains, and
the API never returns a row older than 14 days.

HTTP channels:

- Their view says whether they have a signing secret (`hasSecret`), as do the legacy `slack-webhook` and
  `email-webhook` kinds.
- `PATCH /v2/channels/:id { secret }` replaces the signing secret. The old secret stops working as soon as the call
  returns, with no grace period: the usual reason to replace a secret is that it leaked, and the sender is the
  account's own server, which can switch at once (requests with an API key keep working throughout). Replies to the
  `outboundUrl` for runs accepted before the change are still signed with the old secret. A secret can't be removed.
- `PATCH { status: "disabled" }` now turns an HTTP channel off: every inbound request answers `410 channel_disabled`
  and is logged. `status: "active"` turns it back on. HTTP channels made without adapter fields (no `scope`) are legacy
  rows and still refuse `status`.
- **Behaviour change for existing data:** an HTTP channel already set to `disabled` through the API, which had no
  effect before, stops taking requests when this deploys. `PATCH { status: "active" }` turns it back on.

`GET /v2/channels` returns `emailDomain`, the domain new email addresses are on, or `null` when this deployment can't
make email channels.

The SDK's `Channel` type gains `hasSecret`, and `ChannelEvent` gains `sender`, `place`, `thread` and `changed`.
