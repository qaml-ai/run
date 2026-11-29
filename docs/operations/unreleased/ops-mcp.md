### Operations MCP restored on v2

Connect Claude Code with `claude mcp add --transport http camelrun-ops https://run.camelai.com/ops/mcp`, then sign
in through Cloudflare Access. The endpoint uses the `/ops` dashboard's existing operator check and exposes ten
read-only v2 reports: revenue, growth, usage, health, acquisition, MCP activity, activity trend, product signals,
tenants and account details. No mutation routes are exposed; the backend's POST-only, unconfigured `report` route
is omitted. `/v1/ops/mcp` remains retired. See `docs/operations/ops-mcp.md`.
