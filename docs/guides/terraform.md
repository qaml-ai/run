# Terraform

You can manage camelRun with Terraform in two ways. Both talk to the same camelRun account with the same API key; they
differ in the shape of the resources you write.

- **Option 1: Anthropic's provider (`anthropics/anthropic`).** camelRun serves Anthropic's Claude Managed Agents API at
  `https://run.camelai.com/anthropic`, so Anthropic's own Terraform provider works against it. You write
  `anthropic_beta_agent`, `anthropic_beta_vault` and the rest, exactly as you would for Anthropic.
- **Option 2: camelRun's provider (`qaml-ai/camelrun`).** Our own provider for camelRun's native `/v2` API. You write
  `camelrun_session`, `camelrun_channel`, `camelrun_schedule` and the rest, and get the features Anthropic's shape has no
  place for.

Already using `camelrun_agent`? Back up state securely and install the minor release with `camelrun_session`.
Rename the resource and references, keeping schedule targets on the same `.id` or `.key`. Add a block per resource.

```hcl
moved {
  from = camelrun_agent.support
  to   = camelrun_session.support
}
```

Expect no creates, updates or destroys. Apply the moves in every workspace before the next major release.
Rename singular data sources and references without a move. Keep definitions unchanged.

## Which provider should I use?

| Your situation | Use | Why |
| --- | --- | --- |
| You already have Terraform for Claude Managed Agents (or use Anthropic's provider) | **Option 1**, `anthropics/anthropic` | Your `.tf` files move to camelRun with a two-line change to the provider block. Nothing else to learn. |
| You're building on camelRun's own API (`/v2`, the SDKs, the console) | **Option 2**, `qaml-ai/camelrun` | It manages what you see in camelRun: agents by key, channels (Slack, email, …), webhooks, schedules, scoped API keys, your own model keys (BYOK), sandbox sizes, history and the rest. |
| You have Managed Agents Terraform and also want camelRun-only features | **Both, in one config** | Keep your agents in Option 1 and add account-wide pieces, such as your own model keys or scoped API keys, with Option 2. See [Using both](#using-both-in-one-config). |

If you're starting fresh and don't need to stay compatible with Anthropic, use Option 2.

There is no Terraform provider for OpenAI's Agents API shape (camelRun's `/openai/v1` facade). If you came from OpenAI's
API ([Moving from OpenAI's Agents API](migrate-from-openai-agents.md)), use Option 2.

### What's the difference, concretely?

The two providers are two views of the same account:

- An `anthropic_beta_agent` is a Managed Agents **agent**: a template. Each session you start from it becomes an
  ordinary camelRun agent with the key `cma_<session id>`. Terraform manages the template, not the sessions.
- A `camelrun_session` manages a durable v2 agent with its own key, history, files and token, that you run
  directly (`POST /v2/agents/:key/runs`, the SDKs, a channel or a schedule).

| | Option 1: `anthropics/anthropic` | Option 2: `qaml-ai/camelrun` |
| --- | --- | --- |
| API it calls | `https://run.camelai.com/anthropic/v1` (Managed Agents shape) | `https://run.camelai.com/v2` (camelRun native) |
| Registry status | Published by Anthropic; install as usual | Being published; until then build it locally ([steps](#install-build-it-locally)) |
| Terraform version | 1.11 or later (tested with 1.17) | 1.11 or later |
| Resources | agents, environments, vaults and credentials, skills, memory stores and memories, deployments | sessions, definitions, skills, repos, webhooks, channels, schedules, API keys, provider keys |
| Secrets | Vault credentials (`token_wo`, `secret_value_wo`) | MCP and tool headers, webhook and channel secrets, channel credentials, provider keys (all `_wo`) |
| Not covered | Organization admin resources, tunnels | Managed Agents resources (use Option 1) |

## Option 1: Anthropic's provider

For teams moving Claude Managed Agents Terraform to camelRun. Everything else about the Managed Agents facade (the
SDK, sessions, the importer, the gaps) is in [Migrating from Claude Managed Agents](migrate-from-claude-managed-agents.md).

### Example

One agent that uses an MCP server, with the server's token stored write-only in a vault:

```hcl
terraform {
  required_version = ">= 1.11"
  required_providers {
    anthropic = {
      source  = "anthropics/anthropic"
      version = "0.1.0"
    }
  }
}

# The two lines that point the provider at camelRun: base_url, and your account's organization_id.
provider "anthropic" {
  base_url        = "https://run.camelai.com/anthropic"
  organization_id = "0328ff60-7b49-57c2-a0e7-b678a213aaf4" # yours: GET /v2/me, anthropicOrganizationId
}

resource "anthropic_beta_agent" "support" {
  name   = "support"
  model  = { id = "claude-sonnet-5-5" } # needs added balance or BYOK; use "azure/gpt-6-luna" on the $1 starter credit
  system = "You answer customer support questions. Be concise."
  mcp_servers = [
    { url = { name = "docs", url = "https://mcp.example.com/mcp" } },
  ]
  tools = [
    { agent_toolset_20260401 = {} },
    { mcp_toolset = { mcp_server_name = "docs" } },
  ]
  deletion_protection = false # lets `terraform destroy` archive it; see "Destroy"
}

resource "anthropic_beta_vault" "support" {
  display_name        = "support"
  deletion_protection = false
}

# Write-only: the token is sent to camelRun and never stored in Terraform state.
resource "anthropic_beta_vault_credential" "docs_mcp" {
  vault_id     = anthropic_beta_vault.support.id
  display_name = "docs MCP token"
  auth = {
    static_bearer = {
      mcp_server_url   = "https://mcp.example.com/mcp"
      token_wo         = var.docs_mcp_token
      token_wo_version = 1 # change it to send a new token
    }
  }
}

variable "docs_mcp_token" {
  type      = string
  sensitive = true
  ephemeral = true
}
```

Sessions pick up the credential when you start them with the vault (`vault_ids` on `client.beta.sessions.create`), as
on Anthropic.

Moving an existing configuration from Anthropic means changing only the `provider "anthropic"` block: add `base_url`,
set `organization_id` to your camelRun account's, and use a camelRun key. Your resources stay as they are.

### Authenticate

Use a camelRun API key (`cr_live_…`, from [the console](https://run.camelai.com/console/api-keys)), not an Anthropic key:

```sh
export ANTHROPIC_API_KEY=cr_live_...
terraform init && terraform apply -var docs_mcp_token="$DOCS_MCP_TOKEN"
```

`api_key` in the provider block works too, and `ANTHROPIC_BASE_URL` works in place of `base_url`. Don't set `profile`:
it conflicts with `base_url`.

### Find your ids

`organization_id` is required. On camelRun an account is one organization with one workspace, and both ids are fixed for
the life of the account. Read them from `GET /v2/me`:

```sh
curl -s https://run.camelai.com/v2/me -H "authorization: Bearer $CAMELRUN_API_KEY" \
  | jq '{anthropicOrganizationId, anthropicWorkspaceId}'
```

`anthropicOrganizationId` (a UUID) goes in `organization_id`. `anthropicWorkspaceId` (`wrkspc_…`) can go in the
optional `workspace_id`. Every `/anthropic` response also carries them in the `anthropic-organization-id` and
`anthropic-workspace-id` headers.

Resource ids (`agent_…`, vault and credential ids and so on) are the ones the Managed Agents API returns: list them
with the Anthropic SDK pointed at camelRun (`client.beta.agents.list()`, `client.beta.vaults.list()`, …) or
`GET https://run.camelai.com/anthropic/v1/agents`.

### Import

Import works as it does on Anthropic. Agents you made with the SDK, or copied in with the
[importer](migrate-from-claude-managed-agents.md), can be brought under Terraform:

```sh
terraform import anthropic_beta_agent.support '<agent_id>'
terraform import anthropic_beta_vault.support '<vault_id>'
terraform import anthropic_beta_vault_credential.docs_mcp '<vault_id>/<credential_id>'
terraform import anthropic_beta_memory.runbook '<memory_store_id>/<memory_id>'
```

Environments, deployments, memory stores and skills import by their id. `import` blocks (Terraform 1.5+) work too.
Write-only values (`token_wo`, `secret_value_wo`) can't be read back: after an import, set them in the configuration
and apply.

### Destroy

As on Anthropic:

- **Agents and deployments are archived**, not deleted. An archived agent is kept, hidden from lists (unless
  `include_archived`), can't be updated, and its deployments stop. Terraform drops it from state.
- **Everything else is deleted**: environments, vaults and credentials, skills, memory stores and memories.
- **`deletion_protection` defaults to `true`** on agents, environments, vaults, skills and memory stores. While it is
  `true`, `terraform destroy` (and any change that would replace the resource) stops with an error. Set it to `false`,
  apply that, then destroy. Credentials, memories and deployments don't have the setting.
- **To stop managing something without archiving or deleting it**, remove it from state instead:
  `terraform state rm <address>`, or a `removed` block with `lifecycle { destroy = false }`.

Destroying an agent here never touches the camelRun agents behind its past sessions (`cma_<session id>`); archive or
delete those sessions with the SDK.

### What's supported

These resources plan, apply, refresh, update in place, import and destroy without drift:

- `anthropic_beta_agent`
- `anthropic_beta_environment`
- `anthropic_beta_vault`
- `anthropic_beta_vault_credential`: `static_bearer` and `environment_variable` credentials (`mcp_oauth` works in the
  API too)
- `anthropic_skill` and `anthropic_beta_skill`: a file change publishes a new version
- `anthropic_beta_memory_store`, `anthropic_beta_memory`
- `anthropic_beta_deployment`

Their data sources work too, as do `anthropic_organization` and `anthropic_models` (the Claude models an agent can
name; `created_at`, `capabilities` and lifecycle fields stay null). An agent's `model.id` can also be a camelRun model
(`azure/gpt-6.1-terra`).

**Not supported** (they fail with `400 invalid_request_error`, "Not supported by the camelRun Managed Agents
compatibility API"):

- Organization admin resources: `anthropic_workspace`, workspace members, service accounts, RBAC groups, federation,
  spend limits, external keys, compliance settings, telemetry destinations, `anthropic_beta_organization_webhook`, and
  Claude Tag. On camelRun the account is the organization; manage people and keys in the console.
- Tunnels: `anthropic_beta_tunnel`, `anthropic_beta_tunnel_certificate`.
- `platform` other than `anthropic` (`aws`, `google_cloud`, `bedrock`): those talk to the clouds, not to camelRun.
- Environments with `packages`, and the other facade gaps listed in
  [Migrating from Claude Managed Agents](migrate-from-claude-managed-agents.md#gaps).

Managed Agents webhooks are registered with `POST /anthropic/v1/_camelrun/webhooks`, outside Terraform.

## Option 2: camelRun's provider

For managing camelRun itself: the agents, channels, webhooks and keys you work with in `/v2`, the SDKs and the
console. Its full reference (every attribute of every resource) is in
[`terraform-provider-camelrun/docs`](../../terraform-provider-camelrun/docs/index.md), and how it behaves is in its
[README](../../terraform-provider-camelrun/README.md).

### Status

The provider's Registry address is `qaml-ai/camelrun`, and it is **being published to the Terraform Registry**. Until it
is there, `terraform init` can't download it: build it from source and point Terraform at the build, as below. Your
`.tf` files don't change when it is published; you remove the override and run `terraform init`.

### Install: build it locally

You need Go 1.25 or later and Terraform 1.11 or later.

1. **Build the provider:**

   ```sh
   git clone https://github.com/qaml-ai/run.git
   cd run/terraform-provider-camelrun
   go build -o "$HOME/.terraform-providers/camelrun/terraform-provider-camelrun" .
   ```

2. **Tell Terraform to use that build** with a `dev_overrides` block in `~/.terraformrc` (on Windows,
   `%APPDATA%/terraform.rc`). The path is the directory holding the binary, written out in full (no `~`):

   ```hcl
   provider_installation {
     dev_overrides {
       "qaml-ai/camelrun" = "/home/you/.terraform-providers/camelrun"
     }
     # Every other provider installs from the Registry as usual.
     direct {}
   }
   ```

   To keep this to one project, put the block in a file of its own and set `TF_CLI_CONFIG_FILE` to it.

3. **Use it.** With only `qaml-ai/camelrun` in the configuration, skip `terraform init` and run `terraform plan` or
   `apply` directly. When the configuration has other providers too (such as Option 1's), run `terraform init` for
   them; it skips `qaml-ai/camelrun`. Terraform prints a "Provider development overrides are in effect" warning on
   every command: that's expected.

To update, `git pull` and run the `go build` again. When the provider is on the Registry, delete the `dev_overrides`
block and run `terraform init`.

### Example

One agent that uses an MCP server, with the server's token sent write-only:

```hcl
terraform {
  required_version = ">= 1.11"
  required_providers {
    camelrun = {
      source  = "qaml-ai/camelrun"
      version = "~> 0.1"
    }
  }
}

provider "camelrun" {} # reads CAMELRUN_API_KEY

resource "camelrun_session" "support" {
  key          = "support"
  model        = "anthropic/claude-sonnet-5-5" # needs added balance or BYOK; use "azure/gpt-6-luna" (or omit) on the $1 starter credit
  instructions = "You answer customer support questions. Be concise."
  builtins     = ["files", "web_fetch"]

  mcp_servers = [{
    name = "docs"
    url  = "https://mcp.example.com/mcp"
  }]
  # Write-only: sent to camelRun, never stored in Terraform state.
  mcp_server_headers_wo = {
    docs = { Authorization = "Bearer ${var.docs_mcp_token}" }
  }
  headers_wo_version = 1 # change it to send new header values

  # For a larger, higher-cost VM use custom_instance_type in place of instance_type.
  # sandbox = { custom_instance_type = { vcpu = 8, memory_mib = 24576, disk_mb = 40000 } }
  sandbox = { instance_type = "standard-2" }
}

variable "docs_mcp_token" {
  type      = string
  sensitive = true
  ephemeral = true
}

output "support_agent_token" {
  value     = camelrun_session.support.agent_token
  sensitive = true
}
```

Then `terraform apply -var docs_mcp_token="$DOCS_MCP_TOKEN"`. The agent's key (`support`) is the one you run it by:
`POST /v2/agents/support/runs`, or the same key in the SDKs. `agent_token` is its own `agt_tok_…` token, for
code that should reach only this agent.

The [examples](../../terraform-provider-camelrun/examples) directory has one for every resource: channels, webhooks,
schedules, definitions, skills, repos, API keys and provider keys.

### Authenticate

Set `CAMELRUN_API_KEY` to a camelRun API key (`cr_live_…`, from [the console](https://run.camelai.com/console/api-keys)),
or set `api_key` in the provider block. Most resources need a full-access key; `camelrun_token` (API keys) needs one with
`tokens:write`. `base_url` (or `CAMELRUN_BASE_URL`) is only for a self-hosted camelRun; it defaults to
`https://run.camelai.com`. There is no `organization_id`: the key decides the account.

### Find your ids

Most resources are named by you, so there is nothing to look up: agents by `key`, definitions and skills by `slug`,
provider keys by provider. The account itself is `GET /v2/me` (`tenantId`), or the `camelrun_account` data source.
Everything else has an id the API returns:

| To import | Find the id with |
| --- | --- |
| an agent | its key, or `GET /v2/agents` (`id`, `agt_…`); data sources `camelrun_session`, `camelrun_agents` |
| a repo | `GET /v2/repos`, or `repoId` on `GET /v2/agents/:key` |
| a webhook, channel or API key | `GET /v2/webhooks`, `GET /v2/channels`, `GET /v2/tokens` |
| a schedule | `GET /v2/agents/:key/schedules` |

### Import

Every resource imports:

```sh
terraform import camelrun_session.support support                # by key, or by id
terraform import camelrun_definition.base base                   # slug
terraform import camelrun_skill.sql camel-bots/sql-storage       # slug
terraform import camelrun_repo.docs '<repo id>'
terraform import camelrun_webhook.events '<webhook id>'
terraform import camelrun_channel.slack '<channel id>'
terraform import camelrun_token.ci '<key id>'
terraform import camelrun_schedule.daily 'support/<schedule id>' # <agent>/<schedule id>
terraform import camelrun_provider_key.anthropic anthropic       # or <key scope>/<provider>
```

Write-only values, an API key's secret, and a channel's `agent_config` can't be read back. After importing, put the
secrets in the configuration and apply once.

Creating never takes over something that exists: applying a `camelrun_session` whose key is already in use fails with
`agent_exists` (`definition_exists` for definitions). Import it instead.

### Destroy

- **Agents are deleted**, not archived: the agent, its history and its token. Deletion is asynchronous; the provider
  waits until it finishes (up to 15 minutes).
- **The agent's repo goes with it** if camelRun made the repo for the agent. Set `keep_repo_on_destroy = true` to keep
  the files. A repo you gave in `repo_id` (for example a `camelrun_repo`) is never deleted with the agent.
- Everything else is deleted. Destroying a `camelrun_token` revokes the key at once.
- There is no `deletion_protection`. Use Terraform's `lifecycle { prevent_destroy = true }` on resources you can't
  afford to lose.

### What's supported

| Resource | What it manages |
| --- | --- |
| `camelrun_session` | An agent: model, instructions, builtins, tools, MCP servers, network policy, sandbox size and packages, history, dreaming, browser, search, spend limit and the rest; `agent_token` |
| `camelrun_definition` | A reusable configuration agents are made from |
| `camelrun_skill` | A skill (`SKILL.md` and reference files) |
| `camelrun_repo` | A repo for an agent's workspace |
| `camelrun_webhook` | An outgoing webhook for run and input events (`secret_wo`) |
| `camelrun_channel` | Slack, Telegram, GitHub, email or HTTP channel (`credentials_wo`, `secret_wo`) |
| `camelrun_schedule` | A cron or calendar schedule on an agent |
| `camelrun_token` | A scoped API key; its secret is an attribute only when it is created |
| `camelrun_provider_key` | Your own model provider key (BYOK), for the account or a key scope (`api_key_wo`) |

Data sources: `camelrun_account`, `camelrun_session`, `camelrun_agents`, `camelrun_model`, `camelrun_models`.

Not covered yet: runs and Claude Managed Agents sessions, volumes, workspaces, monitors, triggers,
vault secrets, GitHub Apps and Managed Agents resources (use Option 1).

## Using both in one config

Use both when your agents are in Managed Agents shape and you also want something only the native API has. Both
providers can share one key; they reach the same account.

Good fits, from Option 2 next to Option 1 agents:

- `camelrun_provider_key`: your own Anthropic key, so `claude-…` models in every session run on it, billed by Anthropic.
- `camelrun_token`: scoped API keys for your services.
- Native agents (`camelrun_session`) and their channels, webhooks and schedules, alongside your Managed Agents.

One rule: **don't manage the same thing with both.** In particular, don't import the `cma_<session id>` agents behind
sessions as `camelrun_session`: sessions create and own them.

```hcl
terraform {
  required_version = ">= 1.11"
  required_providers {
    anthropic = {
      source  = "anthropics/anthropic"
      version = "0.1.0"
    }
    camelrun = {
      source  = "qaml-ai/camelrun"
      version = "~> 0.1"
    }
  }
}

# Both read the same camelRun key: ANTHROPIC_API_KEY and CAMELRUN_API_KEY set to one cr_live_ key.
provider "anthropic" {
  base_url        = "https://run.camelai.com/anthropic"
  organization_id = "0328ff60-7b49-57c2-a0e7-b678a213aaf4" # yours: GET /v2/me, anthropicOrganizationId
}

provider "camelrun" {}

# Option 1: the agent, as in Managed Agents.
resource "anthropic_beta_agent" "support" {
  name                = "support"
  model               = { id = "claude-sonnet-5-5" }
  system              = "You answer customer support questions. Be concise."
  tools               = [{ agent_toolset_20260401 = {} }]
  deletion_protection = false
}

# Option 2: the account's own Anthropic key (BYOK), written write-only.
resource "camelrun_provider_key" "anthropic" {
  provider_name          = "anthropic"
  api_key_wo             = var.anthropic_api_key
  credentials_wo_version = 1 # change it to send a new key
}

variable "anthropic_api_key" {
  type      = string
  sensitive = true
  ephemeral = true
}
```

## Troubleshooting

**"Organization check failed: the configured credentials belong to organization X, but the provider is pinned to organization_id = Y"
(Option 1).** Anthropic's provider checks, before every plan and apply, which organization the key belongs to. X is the
organization of the key you gave. Usually:

- `organization_id` is your Anthropic organization's, from the configuration you moved. Replace it with
  `anthropicOrganizationId` from `GET /v2/me`.
- The key is another camelRun account's, or an Anthropic key (`sk-ant-…`) left in `ANTHROPIC_API_KEY`. Use the
  `cr_live_…` key of the account you mean.
- `base_url` is missing, so the provider is talking to Anthropic. Check for an `ANTHROPIC_BASE_URL` or `profile` that
  overrides it.

If X is a UUID you recognise from `GET /v2/me`, put it in `organization_id`. The ids never change for an account, so
once it matches it stays matched. The same check applies to `workspace_id` ("act in workspace …"): use
`anthropicWorkspaceId`, or leave `workspace_id` out. (`organization_id = "unchecked"` skips the check; don't use it to
hide a wrong key.) "could not verify which organization the credentials belong to" means the provider got no answer it
could read: usually a wrong `base_url` or an invalid key.

**Drift: a plan shows changes you didn't make.** Both providers read back what the API stores, so a change made outside
Terraform (in the console, the SDK or the API) shows in the next plan, and `apply` puts the configuration back. If you
meant the change, copy it into the configuration instead. Write-only values are the exception: Terraform can't see
them, so a secret changed elsewhere doesn't show as drift. Bump its `_wo_version` (or `headers_wo_version`) to send
the configured value again. With Option 2, an agent without a `definition` is exactly its configuration: removing a
field (say `network`) resets it to the API's default, which shows in the plan as that change. With a `definition`, a
field you leave out takes the definition's value.

**503 during an apply.** camelRun answers `503` with `Retry-After` while it can't serve a request right now: during a
deploy, an account's runtime may still be updating (`settings_unavailable`), or an agent may be moving between hosts.
Nothing was changed by the refused request. Option 2 retries `429` and `503` up to 5 times, waiting as `Retry-After`
asks. If an apply still stops with a 503 (with either provider), run `terraform apply` again a minute later: it picks up
where it stopped.

**"Agent is protected from deletion" (Option 1).** Anthropic's provider protects agents, environments, vaults, skills
and memory stores by default (`deletion_protection`); the error names the kind of resource. Set
`deletion_protection = false` on the resource, run `terraform apply`, then destroy. To leave it in camelRun and only stop
managing it, use `terraform state rm` instead.
The same applies when a change would replace the resource (for example a new `vault_id` on a credential means a new
credential, and its vault must be replaceable).

**`agent_exists` on apply (Option 2).** The key is already used by an agent made outside Terraform. Import it
(`terraform import camelrun_session.<name> <key>`) or choose another key.

**"Provider development overrides are in effect" (Option 2).** Expected while you use a local build. If
`terraform init` instead fails to find `qaml-ai/camelrun` in the Registry, the `dev_overrides` block isn't being read:
check the path to `~/.terraformrc` (or `TF_CLI_CONFIG_FILE`) and that the directory in it holds
`terraform-provider-camelrun`.
