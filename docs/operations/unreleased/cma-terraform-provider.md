### Anthropic's Terraform provider works against camelRun

Anthropic's official Terraform provider (`anthropics/anthropic` 0.1.0) now manages Claude Managed Agents resources on
camelRun. Set `base_url = "https://run.camelai.com/anthropic"`, use a `cr_live_…` key, and set `organization_id` to
your account's id. The covered resources are agents, environments, vaults and credentials (write-only secrets
included), skills, memory stores and memories, and deployments. Each one plans, applies, refreshes, updates and
destroys without drift. Their data sources work too.

- The provider checks `organization_id` (and optionally `workspace_id`) before every run. `GET /v2/me` now returns
  your account's `anthropicOrganizationId` and `anthropicWorkspaceId`. They are derived from the account and never
  change.
- Every facade response after a verified key carries `anthropic-organization-id` and `anthropic-workspace-id`, as
  Anthropic's API does.
- New facade routes: `GET /anthropic/v1/models` and `/v1/models/:id` (the Claude models an agent can name), and
  `GET /anthropic/v1/organizations/me`.
- The organization admin API (`/v1/organizations/*`: workspaces, service accounts, webhooks and the rest) and tunnels
  (`/v1/tunnels*`) answer `400 invalid_request_error`, "Not supported by the camelRun Managed Agents compatibility
  API". They used to answer `404 Route not found`.

See the Terraform section of `docs/guides/migrate-from-claude-managed-agents.md`.
