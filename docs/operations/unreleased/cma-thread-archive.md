### Managed Agents: archive child session threads

`POST /anthropic/v1/sessions/:id/threads/:thread_id/archive` now archives idle child threads in multiagent sessions.
Archiving sets `archived_at` and `status: "terminated"`, freezes `stats.duration_seconds`, records a
`session.thread_status_terminated` event on both the session and child thread event lists/streams, raises the
`session.thread_terminated` webhook event, and marks the delegated child handle `archived` so later `send_message`
calls refuse to wake it. Archiving a running child thread or the primary thread continues to return `400`.
