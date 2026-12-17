### The console suggests adding camelRun to your coding tool

A card in the bottom-right corner of the console, over the page, shows something you could ask Claude Code or Codex
about your own agents ("Why did catalog-sync fail? Fix it if you can.") and opens the steps to add camelRun's MCP
server to Claude Code, Codex, or another tool that adds a remote MCP server by URL. It appears on computer-size
screens once Get started is closed, and stays until you close it or use its steps. The same steps stay in the account
menu as "Add to your coding tool".
It doesn't check whether a tool is connected and makes no requests of its own.

The Claude Code command in Get started, the quickstart and the CLI reference now adds the server with
`--scope user`, so camelRun is there in every folder you start Claude Code from, not only the one the command ran in.
