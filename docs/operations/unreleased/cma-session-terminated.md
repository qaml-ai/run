### Claude Managed Agents: archiving ends a session; running sessions are not archived or deleted

As Managed Agents documents it, `POST /anthropic/v1/sessions/{id}/archive` now ends the session: the session and its
primary thread read `status: "terminated"` (they read `idle` before), and `session.status_terminated` is listed among
its events and sent to an open stream at once. Archiving or deleting a session while a turn is running or queued is
now a 400 (`invalid_request_error`) asking for a `user.interrupt` first; before, archive went ahead with the turn
still running and delete removed the agent under it. Details:
[`v2/docs/compat/anthropic-managed-agents.md`](../../v2/docs/compat/anthropic-managed-agents.md) (Events and their ids).
