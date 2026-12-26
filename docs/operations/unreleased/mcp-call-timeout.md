# Long MCP calls can return their results

Remote tools that take a finite numeric `timeoutMs` above 300,000 ms now get the requested time plus
12 minutes for setup, file transfers and delivery. For a tool without a timeout argument, a
runtime-authenticated server can set a total deadline in `_meta["agent-runtime/timeoutMs"]` in
`tools/list`. The default remains 300 seconds. camelRun caps the transport deadline at 28 minutes
and forwards larger values unchanged. This also applies inside codemode and workflows.
