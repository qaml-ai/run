### Codemode tool names, web helpers and file search

Codemode accepts the namespaces shown by `api()`. For example, `tools.mcp.bot__list_bots`
and `tools.mcp__bot__list_bots` call `tools.bot__list_bots`. A short MCP name such as
`tools.mcp__list_bots` works when it identifies one tool.

Scripts now have `URL`, `URLSearchParams`, UTF-8 `TextEncoder` and `TextDecoder`, and
`structuredClone` for common data types. Use `await formatDateTime(date, locale, options)`
for time zones and daylight saving.

`grep_files` accepts leading `(?i)`, `(?m)` and `(?s)` flags. An invalid regular expression
returns literal matches and a `warning`, including when nothing matches.
