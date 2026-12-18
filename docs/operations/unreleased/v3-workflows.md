### Workflows in v3

Start, list, inspect, resume and cancel workflows on an existing session.
You can also validate a script, run it on a managed host and poll or cancel
by handle. REST, hosted MCP, `camelrun v3 workflows` and both SDKs use the
existing workflow engine and share records with v2. See `docs/v3/README.md`.

Connected apps can use managed workflows through hosted MCP. Both start
tools recognize `validateOnly` and `requestId`. Workflow lists support
`cursor`, and the SDKs keep failed start records on `CamelRunError.workflow`.
Managed MCP waits report progress on request. Workflows continue after
disconnect. Shortened MCP reads mark their coverage as truncated.
The TypeScript SDK and v3 REST starts reject unknown top-level fields so a
misspelled validation flag cannot start paid work.
