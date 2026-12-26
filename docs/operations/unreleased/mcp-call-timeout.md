# Long MCP calls can return their results

Remote tools that take a numeric `timeoutMs` above 300,000 ms now get the requested time plus
12 minutes for setup, file transfers and delivery. For a tool without a timeout argument, a
runtime-authenticated server can set a total deadline in `_meta["agent-runtime/timeoutMs"]` in
`tools/list`. The default remains 300 seconds. The maximum is 16 minutes for a command and
28 minutes for the full request. This also applies inside codemode and workflows.
