### Claude Managed Agents: list filters are applied, not ignored

`GET /anthropic/v1/agents` now applies `created_at[gte]` and `created_at[lte]`, which it used to ignore (so a
filtered list returned every agent). `GET /anthropic/v1/sessions` now applies `created_at[gt|gte|lt|lte]`,
`agent_version` (with `agent_id`, as at Managed Agents) and `memory_store_id`, all ignored before; `deployment_id`
lists no sessions, since camelRun has no deployments. `GET /anthropic/v1/environments` takes `limit` up to 1,000,
as Managed Agents does (it was 100). A bound that is not an RFC 3339 time, or an
`agent_version` that is not a positive integer, is a 400. Filtered pages are filled from the pages after them, so a
page is short only at the end of the list (or when `statuses` drops sessions from it). Details:
[`v2/docs/compat/anthropic-managed-agents.md`](../../v2/docs/compat/anthropic-managed-agents.md) (Coverage).
