### Channel trigger modes and `[quiet]` replies

Slack channels take `settings.trigger`: `mention` (default, unchanged), `thread` (every reply in a thread the agent is
in starts a turn) or `all` (every message in channels the bot is in). In `thread` and `all` mode a reply that is exactly
`[quiet]` posts nothing. See "Trigger modes" in `docs/guides/channels.md`.

Config changes: none. Existing channels have no `trigger` setting and keep `mention`.
