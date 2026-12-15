Codemode scripts can parse nested tool results larger than the model's 50 KiB text preview.
If a result is too large to save for replay, the call rejects with an explanation. Check
`web_fetch`'s `truncated` flag to see whether it shortened the page body.

Codemode now parses JSON from MCP tools. Read fields directly, for example
`const {sessionId} = await tools.camel__browser_launch(args)`. Remove any extra
`JSON.parse` around the call. Plain text stays a string. Builtins such as
`web_fetch` still return JSON text.

If `fs` is unavailable, the error now points to `searchTools("file")`.
