# Terraform provider for camelRun

Manage camelRun as code: sessions, definitions, skills, repos, webhooks, channels, schedules, API keys and provider keys,
over camelRun's native `/v2` API (`v2/docs/API_V2.md`). Built on HashiCorp's `terraform-plugin-framework`; needs
Terraform 1.11 or later (write-only attributes).

**Using it:** the user guide, [`docs/guides/terraform.md`](../docs/guides/terraform.md), says when to use this provider
and when to use Anthropic's (`anthropics/anthropic`, for Claude Managed Agents configurations), and has the
local-build steps (`dev_overrides`) to use until the provider is on the Terraform Registry.

```hcl
terraform {
  required_providers {
    camelrun = { source = "qaml-ai/camelrun" }
  }
}

provider "camelrun" {} # CAMELRUN_API_KEY, and CAMELRUN_BASE_URL for a self-hosted camelRun

resource "camelrun_session" "support" {
  key          = "support"
  model        = "anthropic/claude-sonnet-5-5"
  instructions = "Answer support questions."
  builtins     = ["files", "web_fetch"]
}
```

The source address is `qaml-ai/camelrun` (`RegistryNamespace` in `internal/provider/provider.go`), published from
the `qaml-ai/terraform-provider-camelrun` mirror; see Publishing.

## Moving existing sessions before the next major release

The deprecated `camelrun_agent` still manages a v2 agent. Install the minor release that includes
`camelrun_session` and back up each workspace's state securely. State can contain tokens.
Rename the resource type and all references together. Keep every argument unchanged and add a move for each address.

```hcl
moved {
  from = camelrun_agent.support
  to   = camelrun_session.support
}
```

For schedules, change `agent = camelrun_agent.support.id` to `agent = camelrun_session.support.id`.
If you used `.key`, keep `.key`. Switching between the two replaces the schedule even for the same session.
Keep the exact prefix in imported IDs such as `support/sch_012345` or `agt_012345/sch_012345`.
Only import unmanaged sessions, by key or ID. Reimporting loses the stored token.
Rename `data.camelrun_agent` references and data blocks to `camelrun_session` without a move.
Keep `camelrun_definition` and its slug imports unchanged.

Run `terraform plan` in each workspace. Expect moves with zero adds, changes or destroys.
Stop on replacement. Apply the moves, verify a clean plan and keep the blocks until all workspaces have migrated.

### Next major release plan

Only after this migration will `camelrun_agent` mean a v3 agent (today's definition).
First separate the session implementation from `agentResource` and freeze the version 0 source schema
used by its state mover. Reject session IDs (`agt_...`) on fresh imports into the new agent resource.
Give the new agent resource schema version 1 and register a version 0 state upgrader that always returns an error before any API call,
including for imported state. The diagnostic must say “Install the migration minor release, apply the moved blocks
from camelrun_agent to camelrun_session in every workspace, then retry the major upgrade.”
Test that unmigrated state fails without writes. Support a separate move from `camelrun_definition` and resolve
legacy slug imports to the new identity then.

## Resources and data sources

| Terraform | API | Notes |
| --- | --- | --- |
| `camelrun_session` | `PUT /v2/agents/:key`, `GET`/`DELETE /v2/agents/:id` | Every config field; `agent_token` (sensitive); destroy waits for the asynchronous deletion; `keep_repo_on_destroy` |
| `camelrun_definition` | `PUT`/`GET`/`DELETE /v2/definitions/:slug` | The same config fields as an agent |
| `camelrun_skill` | `PUT`/`GET`/`DELETE /v2/skills/:slug` | `SKILL.md` and reference files |
| `camelrun_repo` | `POST /v2/repos`, `GET`/`DELETE /v2/repos/:id` | No rename in the API: a new `name` replaces it |
| `camelrun_webhook` | `POST`/`GET`/`PATCH`/`DELETE /v2/webhooks` | `secret_wo`; a new secret replaces the webhook |
| `camelrun_channel` | `POST`/`GET`/`PATCH`/`DELETE /v2/channels` | `credentials_wo`, `secret_wo` |
| `camelrun_schedule` | `POST`/`GET`/`DELETE /v2/agents/:id/schedules` | POST upserts by id, so changes are in place |
| `camelrun_token` | `POST`/`GET`/`DELETE /v2/tokens` | `token` only at creation; no update in the API: changes replace the key |
| `camelrun_provider_key` | `PUT`/`GET`/`DELETE /v2/providers/:provider` (and `/v2/key-scopes/:scope/...`) | `api_key_wo`, `headers_wo` |
| data `camelrun_account` | `GET /v2/me` | |
| data `camelrun_session`, `camelrun_agents` | `GET /v2/agents/:idOrKey`, `GET /v2/agents` (all pages) | |
| data `camelrun_model`, `camelrun_models` | `GET /v2/models` | |

Agent tokens (`agt_tok_...`) are not a separate resource: the API mints one per agent and returns it from the upsert,
so it is `camelrun_session.agent_token`.

## Sandbox size

For `camelrun_session`, `camelrun_agent` and `camelrun_definition`, choose either a named
`sandbox.instance_type` (`standard-1` through `standard-4`) or a custom Cloudflare Container size.
The hosted default stays `standard-2`. Larger sizes cost more per second of command execution.

```hcl
sandbox = {
  custom_instance_type = {
    vcpu       = 8
    memory_mib = 24576
    disk_mb    = 40000
  }
}
```

All three values are required. Set 0.0625 to 8 vCPU, 256 to 24576 MiB memory and 2000 to 40000 MB disk.
Memory and disk take whole numbers. The example reports `effective_instance_type = "custom:8:24576:40000"`
on a session.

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

The provider is published to the Terraform Registry as `qaml-ai/camelrun`. The Registry reads only a public GitHub
repository named `terraform-provider-<name>` with the provider at its root, so this directory is mirrored to
[`qaml-ai/terraform-provider-camelrun`](https://github.com/qaml-ai/terraform-provider-camelrun).

How it is wired (set up 2026-12-04):

- **Mirror.** `.github/workflows/terraform-provider-mirror.yml` in the monorepo pushes this directory's history to the
  mirror on every change to `main`, using the repository variable `TERRAFORM_PROVIDER_MIRROR_REPO`
  (`qaml-ai/terraform-provider-camelrun`) and the secret `TERRAFORM_PROVIDER_MIRROR_DEPLOY_KEY` (a write deploy key on
  the mirror).
- **Signing.** The mirror holds `GPG_PRIVATE_KEY` and `PASSPHRASE` (RSA 4096, fingerprint
  `D6C676250014F1C39D2BD24B485E90DF7A657FE0`). The same public key is registered under the `qaml-ai` namespace's
  signing keys in the Registry. A backup of the key is kept outside the repository by the maintainers.
- **Release.** `.goreleaser.yml` and `.github/workflows/release.yml` run in the mirror: on a `v*` tag they test, build
  every platform, sign the checksums and publish a GitHub release, which the Registry ingests through the webhook it
  installed when the provider was registered.

To release a new version, tag the monorepo and push the tag; the mirror workflow turns
`terraform-provider-camelrun/vX.Y.Z` into `vX.Y.Z` on the mirror:

```sh
git tag terraform-provider-camelrun/v0.1.1 origin/main
git push origin terraform-provider-camelrun/v0.1.1
```

Versions follow semver; a breaking schema change needs a major version or a state upgrader.
