### v2: import LangGraph Deep Agents data with `POST /v2/import/langgraph`

A tenant can copy its LangSmith Deployment / Agent Server data into camelRun: assistants become definitions (with
subagents for `delegate`), threads become keyed agents with their history, files and `TODOS.md` in a repo, the store
becomes a `langgraph-store` repo of JSON files and crons become schedules. `interrupt_on` becomes the definition's
`approvalRequired` (builtins by their camelRun tool names). The report lists what cannot move: graph code, custom
Python tools, non-Deep-Agent state and pending interrupts. The source
API key is used for the one request and never stored; the source URL goes through the outbound SSRF guard and
redirects are refused. See `docs/guides/migrate-from-langgraph-deep-agents.md`.
