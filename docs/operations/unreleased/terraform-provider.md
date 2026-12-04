### Terraform provider for the native API

`terraform-provider-camelrun/` is a Terraform provider (HashiCorp `terraform-plugin-framework`, Terraform 1.11+) for
camelRun's `/v2` API, so an account's agents and their setup can be managed as code. Source address
`qaml-ai/camelrun`, published to the Terraform Registry from the `qaml-ai/terraform-provider-camelrun` mirror.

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

See `terraform-provider-camelrun/README.md` and its `docs/`.
