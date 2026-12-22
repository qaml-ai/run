Agent runs can continue a W3C version 00 trace from a `traceparent` header. The CLI accepts
`--traceparent`, and the TypeScript and Python SDKs and hosted MCP accept `traceparent`.
Run trace and root span IDs survive restarts. Exported spans include the agent or session ID
in `gen_ai.conversation.id`.

Use `camelrun otel get`, `set`, `test` and `delete` to manage account or agent destinations.
The Python SDK also supports `client.otel`. See `docs/guides/otel.md`.

Config changes: none.
