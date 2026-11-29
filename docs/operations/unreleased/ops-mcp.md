### Operations MCP restored on v2

Connect Claude Code with `claude mcp add --transport http camelrun-ops https://run.camelai.com/ops/mcp`, then open
`/mcp` and sign in to camelRun. OAuth tokens must be issued for the ops MCP resource and their verified sign-in
identity must pass the dashboard's operator allowlist. Existing Access JWT, console-session and admin-key access
still work. Older console sessions must sign in again before accessing any ops endpoint. This addresses V2-L3
in `docs/operations/ops-mcp.md`. Exempt only `/ops/mcp` and
`/.well-known/oauth-protected-resource/ops/mcp` with Cloudflare Access Bypass policies; keep the rest of `/ops`
behind Access. The endpoint exposes ten
read-only v2 reports: revenue, growth, usage, health, acquisition, MCP activity, activity trend, product signals,
tenants and account details. No mutation routes are exposed; the backend's POST-only, unconfigured `report` route
is omitted. `/v1/ops/mcp` remains retired. See `docs/operations/ops-mcp.md`.
