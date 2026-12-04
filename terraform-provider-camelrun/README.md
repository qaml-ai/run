# Terraform provider for camelRun

Manage camelRun as code: agents, definitions, skills, repos, webhooks, channels, schedules, API keys and provider keys,
over camelRun's native `/v2` API (`v2/docs/API_V2.md`). Built on HashiCorp's `terraform-plugin-framework`; needs
Terraform 1.11 or later (write-only attributes).

```hcl
terraform {
  required_providers {
    camelrun = { source = "camelai/camelrun" }
  }
}

provider "camelrun" {} # CAMELRUN_API_KEY, and CAMELRUN_BASE_URL for a self-hosted camelRun

resource "camelrun_agent" "support" {
  key          = "support"
  model        = "anthropic/claude-sonnet-5-5"
  instructions = "Answer support questions."
  builtins     = ["files", "web_fetch"]
}
```

The source address `camelai/camelrun` is a placeholder until the Registry namespace is chosen (see Publishing):
`RegistryNamespace` in `internal/provider/provider.go`.

## Resources and data sources

| Terraform | API | Notes |
| --- | --- | --- |
| `camelrun_agent` | `PUT /v2/agents/:key`, `GET`/`DELETE /v2/agents/:id` | Every config field; `agent_token` (sensitive); destroy waits for the asynchronous deletion; `keep_repo_on_destroy` |
| `camelrun_definition` | `PUT`/`GET`/`DELETE /v2/definitions/:slug` | The same config fields as an agent |
| `camelrun_skill` | `PUT`/`GET`/`DELETE /v2/skills/:slug` | `SKILL.md` and reference files |
| `camelrun_repo` | `POST /v2/repos`, `GET`/`DELETE /v2/repos/:id` | No rename in the API: a new `name` replaces it |
| `camelrun_webhook` | `POST`/`GET`/`PATCH`/`DELETE /v2/webhooks` | `secret_wo`; a new secret replaces the webhook |
| `camelrun_channel` | `POST`/`GET`/`PATCH`/`DELETE /v2/channels` | `credentials_wo`, `secret_wo` |
| `camelrun_schedule` | `POST`/`GET`/`DELETE /v2/agents/:id/schedules` | POST upserts by id, so changes are in place |
| `camelrun_token` | `POST`/`GET`/`DELETE /v2/tokens` | `token` only at creation; no update in the API: changes replace the key |
| `camelrun_provider_key` | `PUT`/`GET`/`DELETE /v2/providers/:provider` (and `/v2/key-scopes/:scope/...`) | `api_key_wo`, `headers_wo` |
| data `camelrun_account` | `GET /v2/me` | |
| data `camelrun_agent`, `camelrun_agents` | `GET /v2/agents/:idOrKey`, `GET /v2/agents` (all pages) | |
| data `camelrun_model`, `camelrun_models` | `GET /v2/models` | |

Agent tokens (`agt_tok_...`) are not a separate resource: the API mints one per agent and returns it from the upsert,
so it is `camelrun_agent.agent_token`.

## Behaviour

- **No drift.** What the API fills in or normalises is read back without a diff: defaults (`queue`, `dreaming`,
  `spend_limit_usd`, history), sorted and lowercased hosts (`network.allowed_hosts` is a set), canonical language tags,
  JSON compared by value (`parameters`, `web_tools`), credential-looking URL parts the API masks (`?api_key=***`), the
  effective sandbox size (`effective_instance_type`), and fields the API leaves out when false.
- **An agent is what its configuration says.** `PUT /v2/agents/:key` merges: a field left out keeps its value. Without
  a `definition`, the provider sends every field, so a field removed from the configuration returns to the API's
  default (`network` back to unrestricted, `builtins` to none). With a `definition`, a field left out takes the
  definition's value; the API re-applies it on every update.
- **Write-only secrets** (`_wo`, Terraform 1.11): MCP server and webhook tool headers, webhook and channel secrets,
  channel credentials and provider keys are never stored in state or plan. Each has a `_wo_version`: change it to send
  new values. Header values the API already holds are kept on updates (the provider sends back the API's `***`
  placeholders, which the API resolves to the saved values on the same host). Sandbox `env` is not secret in the API
  (it is returned on read) and is a plain map.
- **Create never adopts.** Agents and definitions are created with `If-None-Match: *`: an existing key is
  `agent_exists` / `definition_exists` (import it instead), never silently taken over.
- **Destroy follows the API.** An agent's deletion is asynchronous: the provider waits until
  `GET /v2/agents/:id/deletion` says `deleted` (up to 15 minutes). The repo camelRun provisioned for the agent is
  deleted with it unless `keep_repo_on_destroy = true`; a repo given in `repo_id` never is.
- **Errors carry the API's code**: `Creating agent support: agent_exists` with the status and message in the detail.
- **Retries**: `429` and `503` (rate limits, and an account whose runtime is still updating after a deploy) are retried
  up to 5 times, waiting what `Retry-After` asks (at most 60 seconds a wait), else exponential backoff with jitter.
- **Import**: agents by key or id; definitions and skills by slug; repos, webhooks, channels and API keys by id;
  schedules as `<agent>/<schedule id>`; provider keys as `<provider>` or `<key scope>/<provider>`. Write-only values,
  an API key's secret and a channel's `agent_config` can't be read back.

## Develop

Run builds and tests on the warm sprite pool, not your machine (`AGENTS.md`):

```sh
scripts/sprite-test --dirty --no-deps --dir terraform-provider-camelrun -- go test ./...      # unit tests
scripts/sprite-test --dirty --dir terraform-provider-camelrun -- \
  env TF_ACC=1 go test ./internal/provider -run TestAcc -count=1 -timeout 30m                 # acceptance tests
scripts/sprite-ci --only tf-provider                                                          # both, as CI runs them
```

The acceptance tests boot the camelRun Worker in local workerd with mock models (`v2/scripts/terraform-acc-worker.ts`,
the way `v2/tests` does; it needs `npm ci` in `v2/`) and run every resource through create, read, update, import and
destroy, with an empty plan required after each apply. Set `CAMELRUN_API_KEY` (and `CAMELRUN_BASE_URL`) to run them
against another camelRun instead. Terraform is downloaded by `terraform-plugin-testing` when it is not on `PATH`.

Docs in `docs/` are generated from the schema and `examples/` with tfplugindocs: `go generate ./...` (needs Terraform
for `terraform fmt`). CI fails when they are stale.

## Publishing

Not done yet; nothing in this repository publishes. To ship it to the Terraform Registry:

1. **Repository.** The Registry reads only a public GitHub repository named `terraform-provider-camelrun` with the
   provider at its root. Create it under the organization that will be the namespace (for `camelai/camelrun`, the
   GitHub organization `camelai`). The monorepo mirrors this directory there with `.github/workflows/terraform-provider-mirror.yml`:
   set the repository variable `TERRAFORM_PROVIDER_MIRROR_REPO` (`camelai/terraform-provider-camelrun`) and the
   secret `TERRAFORM_PROVIDER_MIRROR_DEPLOY_KEY` (a deploy key with write access on the mirror). If the organization
   is not `qaml-ai`, consider changing the module path in `go.mod` to match the mirror (only `go install` cares).
2. **Namespace.** Sign in to registry.terraform.io with GitHub, and set `RegistryNamespace` in
   `internal/provider/provider.go` (and `source` in `examples/` and docs) if it is not `camelai`.
3. **Signing key.** Make a GPG key (RSA or DSA; the Registry does not take ECC): `gpg --full-generate-key`. Add the
   ASCII-armored public key to the namespace in the Registry (User settings, Signing keys), and the private key and
   passphrase to the mirror repository as the secrets `GPG_PRIVATE_KEY` and `PASSPHRASE`.
4. **Release flow.** `.goreleaser.yml` and `.github/workflows/release.yml` (run in the mirror) build every platform,
   sign the checksums and publish a GitHub release on a `v*` tag. In the monorepo, tag
   `terraform-provider-camelrun/v0.1.0` and push it: the mirror workflow pushes `v0.1.0` to the mirror, which
   releases it.
5. **Register.** In the Registry, Publish, Provider, choose the mirror repository. The Registry installs a webhook
   and ingests each new release.
