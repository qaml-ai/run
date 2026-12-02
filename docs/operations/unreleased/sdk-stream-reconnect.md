### The TypeScript SDK and CLI follow a run when its event stream closes

A deploy or an evicted Durable Object closes a run's event stream cleanly while the run goes on. `agent.stream()` in
`@camelai/run` resolved `result` with the run still `running` and `camelrun stream` exited 0, so a script could
record success for a run that then failed (#1449). The stream now reads the run and, while it is `queued` or
`running`, reconnects from the last event it delivered (`GET /v2/agents/:idOrKey/events?after=<seq>&runId=`) with
backoff and without repeating events; `result` resolves when the run finishes or needs input. `camelrun stream` exits
1 for a run that is still active. The Python SDK (`camelai-run`) already reconnected this way.
