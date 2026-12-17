V3 sessions now show `queued` when a run is waiting to start and no work is
running or waiting for an answer. Filter with `GET /v3/sessions?state=queued`,
the hosted MCP tool `list_sessions` or `camelrun v3 sessions list --state queued`.
