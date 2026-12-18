Upload attachments with `POST /v3/sessions/{session}/files`, hosted MCP
`upload_files`, or `camelrun v3 sessions upload <session> <file>...`. The
TypeScript and Python v3 clients support the same operation. Pass the returned
`files` to a message or run. Each batch accepts up to 20 files and 4 MiB decoded.
