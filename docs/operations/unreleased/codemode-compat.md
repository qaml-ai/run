### Codemode tool names, web helpers and file search

Codemode accepts the namespaces shown by `api()`. For example, `tools.mcp.bot__list_bots`
and `tools.mcp__bot__list_bots` call `tools.bot__list_bots`. A short MCP name such as
`tools.mcp__list_bots` works when it identifies one tool.
Use `await tools.mcp("bot__list_bots")` to see its signature and
`await tools.mcp("bot__list_bots", {})` to run it.
Codemode also accepts `tools.mcp.call(name, args)` and `tools.mcp.call({name, arguments: args})`
unless an MCP tool owns `call`. Errors for direct-only tools now tell the model to call them outside the script.

When `tools.camel__list_connections` is missing, codemode prefers `tools.camel__connections_list`
on the same server. It falls back to `tools.camel__analysis_list_connections` only when that is the
sole match. Use `"camel__list_connections" in tools` to check availability.

Scripts now have `URL`, `URLSearchParams`, UTF-8 `TextEncoder` and `TextDecoder`, and
`structuredClone` for common data types. Use `await formatDateTime(date, locale, options)`
for time zones and daylight saving.

`grep_files` accepts leading `(?i)`, `(?m)` and `(?s)` flags. An invalid regular expression
returns literal matches and a `warning`, including when nothing matches.

When QuickJS reports “not a function”, codemode now suggests escaping backticks in
template literals or renaming a local variable that shadows a helper like `text()`.
For unexpected tokens and identifiers, codemode now points to the character in your
script when the wrapper or UTF-8 encoding shifts the column. It also flags quotes
that may have closed a string early.
Check the list of completed tool calls before retrying a failed script.
