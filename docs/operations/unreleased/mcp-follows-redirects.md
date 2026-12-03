### MCP servers follow redirects

MCP HTTP requests used to refuse every redirect, so a server that answered `307` for a trailing slash or a moved
endpoint was unreachable. They now follow up to 5 redirects (`v2/worker/src/lib/mcp-redirect.ts`), for Streamable
HTTP servers and signed-identity (`auth: { type: "runtime" }`) servers alike:

- Every hop passes the outbound SSRF guard again: a redirect to a private, loopback, metadata or internal address is
  refused before it is sent.
- Under an agent `network` policy, a hop to another host than the configured server's must be on `allowedHosts`.
- A POST follows only `307` and `308`, which keep the body; `301`, `302` and `303` fail with an error naming the new
  location, since they would turn the JSON-RPC call into a body-less GET.
- The `Authorization` header, vault credentials and every custom header go only to the configured server's origin. A
  hop to another origin keeps only the MCP protocol headers; the run records a `run_warning` with code
  `mcp_redirect_credentials_dropped` (header names, never values; once per run, server and origin), and a `401` or
  `403` from that origin fails naming the headers that were not sent. Point the server's URL at the new endpoint to
  send them there.

Webhook tools, async webhook tools and channel deliveries still refuse every redirect. Nothing is stored differently,
so an agent object still on the earlier code during the deferred rollout keeps refusing redirects until it updates.
