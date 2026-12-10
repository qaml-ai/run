### Parity CI guard for REST routes, console calls, and hosted MCP tools

- Added `v2/worker/src/mcp-parity.ts` (excluded from the runtime Worker bundle) with `MCP_ROUTE_PARITY`,
  `MCP_ALLOWLIST_RATCHET`, `CONSOLE_ACTION_PARITY`, and `CONSOLE_ALLOWLIST_RATCHET` mapping all 511 registered native `/v2`
  and compatibility routes and all 94 user-facing console API calls.
- Added `v2/tests/mcp-parity.test.ts` to verify: `mcp-parity.ts` is never imported by `v2/worker/src/**`; `createTenantMcpServer`
  live-registers the cited tools and `/action` enum values for tenant and OAuth auth; every registered route (`registeredAppRoutes`,
  `registeredAnthropicRoutes`, `registeredOpenAIRoutes`, `registeredAgentCoreRoutes`, and scan-login endpoints) is mapped or
  covered by a one-way ratcheted allowlist; and every `console/web/**` API call maps to a public REST route or policy allowlist.
- Exported read-only route/server inspection hooks (`createTenantMcpServer` in `v2/worker/src/hosted-mcp.ts`,
  `registeredAnthropicRoutes` in `v2/worker/src/compat/anthropic/routes.ts`, `registeredOpenAIRoutes` in
  `v2/worker/src/compat/openai/routes.ts`, and `registeredAgentCoreRoutes` in `v2/worker/src/compat/agentcore/routes.ts`)
  with zero runtime behavior or bundle-size changes.
- Config changes: none.
