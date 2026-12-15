### A calmer console during updates

When a Durable Object is still updating after a deploy, the console shows “Updating, back in a minute” and
retries for two minutes. After that, choose Retry. A single-use sign-in challenge or a paid eval start
needs a fresh submission. The API and hosted MCP report `updating` with `retryAfterSeconds` and preserve
the previous code in `legacyCode`. HTTP 503 responses for updates also include `Retry-After`.
