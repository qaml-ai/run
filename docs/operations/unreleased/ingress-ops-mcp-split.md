### The ingress starts faster: operator MCP moved to its own Worker

The operator MCP servers at `/ops/mcp` and `/ops/scan-login/mcp` now run in a new Worker, `camelrun-v2-ops-mcp`,
which the ingress calls over a service binding (`OPS_MCP`). The ingress still answers those URLs and still checks the
operator (admin key, Cloudflare Access, console cookie, ops OAuth) and the scan-login bearer; the new Worker has no
route and no secrets. `/SKILL.md` and `/llms-full.txt` are now static assets in `console/dist`, copied there by
`npm run build:console`, with the same URLs, content types and cache headers. Without the MCP SDK, zod, ajv and the
two documents, the ingress bundle is much smaller and every cold ingress request starts sooner.

Config changes: a new Worker, `camelrun-v2-ops-mcp` (`v2/ops-mcp/wrangler.example.jsonc`, binding `V2` to the API
Worker), which `.github/workflows/deploy.yml` deploys before the ingress (force input `deploy_ops_mcp`); the ingress gains the `OPS_MCP` service binding and drops its Text module rule.
Without `OPS_MCP`, `/ops/mcp` and `/ops/scan-login/mcp` answer `503` (`ops_mcp_unconfigured`).
