Upload attachments with `POST /v3/sessions/{session}/files`, hosted MCP
`upload_files`, or `camelrun v3 sessions upload <session> <file>...`. The
TypeScript and Python v3 clients support the same operation. Pass the returned
`files` to a message or run. Each batch accepts up to 20 files. REST requests
and repository writes each allow 32 MiB of JSON. Hosted MCP messages allow 8 MiB.
The console composer uses the same session upload route.
