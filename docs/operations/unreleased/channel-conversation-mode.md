### One agent per Slack channel (`settings.conversation`)

Slack channels take `settings.conversation`: `thread` (default, unchanged: one agent per thread) or `channel` (one
agent per Slack channel; each message names its thread, its reply goes there; DMs stay their own).
`send_channel_message` takes `thread` alone (a thread the agent has seen, or `"new"`). Agents whose scope spans threads
(`chat`, `user`, `shared`, a `keyTemplate` without `{thread}`, or a channel answering as an existing agent) now see the
thread in the message header too. `send_channel_message`'s `conversation` and `thread` now only reach conversations and
threads the agent itself was spoken to in (before, any conversation the channel knew). See `docs/guides/channels.md`,
"One agent per channel".

Config changes: none. Existing channels have no `conversation` setting and keep one agent per thread.
