### Scoped HTTP channel agents are keyed by a digest of the end user id

A `scope: "user"` HTTP channel now keys each end user's agent `ch_<channel>_uh_<sha256 hex of endUser>`. The earlier
key, `ch_<channel>_u_<endUser>`, replaced characters outside `A-Za-z0-9_-` and cut at 64, so ids such as `a.b` and
`a_b` (or two long ids with the same start) named one agent. The inbound response's `agentKey` names the agent as before.

An end user whose agent was made under the earlier key keeps it when that key is exactly theirs (no character
replaced, at most 62 characters) and every run on it has actor `channel:http:<endUser>`. Any other end user gets a new
agent under the new key. While the release rolls out, an agent object that has not updated yet answers
`503 agent_update_pending` for such an end user's first message; retry it.
