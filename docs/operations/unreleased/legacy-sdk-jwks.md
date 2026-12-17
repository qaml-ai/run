Legacy `@camelai/run/server` 0.23.2 fixes a Cloudflare Workers failure after a request ends
during signing key retrieval. Later requests can fetch their own keys. `serveTools` returns
HTTP 503 with `Retry-After` when keys are unavailable and HTTP 401 for invalid tokens.
