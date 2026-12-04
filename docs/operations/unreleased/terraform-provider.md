### Manage camelRun with Terraform: two providers

There are now two ways to manage a camelRun account as code. Both use a camelRun API key and reach the same account; the
user guide, [`docs/guides/terraform.md`](../guides/terraform.md), starts with which one to use:

- **Already have Claude Managed Agents Terraform?** Use Anthropic's provider (`anthropics/anthropic`), pointed at
  camelRun with two lines.
- **Building on camelRun's own API?** Use camelRun's provider (`qaml-ai/camelrun`).
- Both can be used in one configuration.

#### Anthropic's provider works against camelRun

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

#### camelRun's own provider for the native API

`terraform-provider-camelrun/` is a Terraform provider (HashiCorp `terraform-plugin-framework`, Terraform 1.11+) for
camelRun's `/v2` API, so an account's agents and their setup can be managed as code. Source address
`qaml-ai/camelrun`, released as v0.1.0 (signed) from the `qaml-ai/terraform-provider-camelrun` mirror; it is being
registered on the Terraform Registry, and until then the guide shows how to build it and use it with `dev_overrides`.

- **Resources:** `camelrun_agent` (every field of `PUT /v2/agents/:key`: model, instructions, builtins, tools, MCP
  servers, network and workspace policy, sandbox size, packages and setup, history, dreaming, browser, search and the
  rest; the agent token as a sensitive attribute), `camelrun_definition`, `camelrun_skill`, `camelrun_repo`,
  `camelrun_webhook`, `camelrun_channel`, `camelrun_schedule`, `camelrun_token` (API keys; the secret only at creation)
  and `camelrun_provider_key` (the account's own provider keys, also per key scope).
- **Data sources:** `camelrun_account` (`GET /v2/me`), `camelrun_agent`, `camelrun_agents`, `camelrun_model`,
  `camelrun_models`.
- **Secrets are write-only** (`_wo` with a `_wo_version`): MCP and webhook tool headers, webhook and channel secrets,
  channel credentials and provider keys never reach Terraform state.
- **Behaviour:** an agent without a definition is exactly its configuration (a removed field returns to the API's
  default); agents and definitions are created with `If-None-Match: *` and never adopt an existing key; destroying an
  agent waits for its asynchronous deletion, and `keep_repo_on_destroy` keeps the repo camelRun provisioned for it;
  `429` and `503` are retried with `Retry-After`, up to 5 times; errors name the API's error code. Every resource
  imports.
- **Tests:** unit tests, and acceptance tests that boot the Worker in local workerd with mock models
  (`v2/scripts/terraform-acc-worker.ts`). CI runs both in a new `terraform-provider` job, also in `scripts/sprite-ci`
  as `tf-provider`.

See [`docs/guides/terraform.md`](../guides/terraform.md), and `terraform-provider-camelrun/README.md` and its `docs/`.
