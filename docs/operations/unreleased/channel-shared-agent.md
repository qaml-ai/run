### A channel answering as an existing agent can let named people in

A Telegram, Slack or email channel that answers as an existing agent (`agent`, #1388) was owner-only. It can now also
be an allowlist: `access.mode` `allowlist` with `allow` entries and, if you like, `approvers`. Everyone listed talks
to the same agent and shares its memory, files and tools, so the request that first lets them in must say
`access.sharedAgent: true`: creating such a channel, opening an owner-only agent channel with `PATCH`, or pointing a
shared channel at another agent. Without it the request is refused with `400 confirmation_required`, naming the
field. Changing the lists afterwards doesn't ask again; the confirmation isn't stored.

- `anyone` and `workspace` access stay refused for an agent channel (`400 agent_needs_owner_only`).
- `access.sharedAgent` on a channel that answers with a definition is `400 invalid_request`.
- Senders not on the list are refused as on every channel (`access_denied` in the event log). Unpairing the owner
  (`access.owner: null`) works as before; the former owner then gets in only if listed.

The check is in the Worker only; nothing new is stored, so Durable Objects still on the previous code during the
deferred rollout enforce the allowlist as they always have.
