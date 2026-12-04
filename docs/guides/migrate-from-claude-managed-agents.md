# Migrating from Claude Managed Agents

camelRun serves the Claude Managed Agents API. Code written for Managed Agents with the official Anthropic SDK runs
against camelRun when you change two things: the base URL and the key.

## Point the SDK at camelRun

TypeScript:

```ts
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({
  baseURL: "https://run.camelai.com/anthropic",
  apiKey: process.env.CAMELRUN_API_KEY, // cr_live_…
});
```

Python:

```python
import anthropic

client = anthropic.Anthropic(base_url="https://run.camelai.com/anthropic", api_key=os.environ["CAMELRUN_API_KEY"])
```

The rest of your code stays as it is: `client.beta.agents`, `client.beta.environments`, `client.beta.sessions` and
`client.beta.sessions.events` (send, list, stream).

## The key

Use a camelRun API key (`cr_live_…`) from the console. The SDK sends it as `x-api-key`; `Authorization: Bearer`
works too. Agent tokens are refused. A key with only `agent:read` can read but not create; creating agents,
environments and sessions needs `agent:admin`, sending events needs `agent:run`. The importer needs a full-access
key.

## Models

- `claude-…` model ids go straight to Anthropic, with prompt caching: on your own Anthropic key when the account has
  one ([Models and keys](models-and-keys.md)), else on camelRun's Anthropic key, billed from your camelRun credit at
  Anthropic's prices (the exact id, dated or not, must be in the catalog there, else `model_price_unknown`). With no
  Anthropic key at all a `claude-…` id is refused (`anthropic_key_required`); name `openrouter/anthropic/…` to run the
  same Claude model through OpenRouter.
- Any camelRun model id works too (`azure/gpt-6.1-terra`, `openrouter/…`): change the agent's `model` and its
  sessions move to that provider.
- `effort` maps to camelRun's thinking level (`xhigh` and `max` map to `high`).

## What is supported

- Agents with versions, update with an optimistic `version`, archive, version history.
- Environments (`cloud`).
- Sessions: create (from an agent id, a pinned version, or `agent_with_overrides`), `initial_events`, `budget`,
  `metadata`, `title`; retrieve, list, update, archive, delete.
- Sessions with file `resources` (mounted at `/workspace/mnt/session/uploads/…`), added and removed later too.
- The Files API: upload, list (`scope_id`, `ids[]`), retrieve, delete. Uploaded files are not downloadable, as at
  Anthropic.
- Events: `user.message` (text and images: base64, URL or a file id), `user.interrupt`, `user.custom_tool_result` (text and base64 images),
  `user.tool_confirmation` (including `deny_message`, which the model sees).
- Outcomes: `user.define_outcome` (text or file rubric, `max_iterations`), graded by a separate request to the
  session's model, with `span.outcome_evaluation_start` / `_end` and the session's `outcome_evaluations`.
- Listing events with `types`, `order`, `created_at` bounds and paging, and the live event stream, with
  `event_deltas: ["agent.message"]` previews (`event_start`, `event_delta`).
- Session threads: the primary thread, its events and its stream.
- A `request-id` on every response (the SDK's `request_id`), and the camelRun agent and run behind each session
  (`camelrun_agent_key`, the `x-camelrun-run-id` header) for tracing.
- Tools: the `agent_toolset_20260401` toolset (bash, read, write, edit, glob, grep, web_fetch, web_search), MCP
  servers with `mcp_toolset`, custom tools your code runs, and `permission_policy: always_ask` on any of them.
- The Skills API for custom skills (`client.skills`): create, list, retrieve, delete and versions. Agents reference
  them as `{ type: "custom", skill_id, version }`, pinned or `latest`; a camelRun skill slug (`PUT /v2/skills/:slug`)
  works as a `skill_id` too.
- Anthropic-style errors, so the SDK raises its usual exceptions.
- Webhooks: Anthropic's event types and payloads, signed so `client.beta.webhooks.unwrap()` verifies them. Register
  endpoints with `POST https://run.camelai.com/anthropic/v1/_camelrun/webhooks` (`url`, `enabled_events`), a camelRun
  extension since Anthropic does it in its Console; the response holds the `whsec_` signing secret, returned only
  once.

Behind the facade each session is an ordinary camelRun agent with the key `cma_<session id>`. You can use every
`/v2` feature on it (files, schedules, webhooks, the console). The compatibility guide in
`v2/docs/compat/anthropic-managed-agents.md` has a runnable quickstart and a walkthrough that forks a session's
workspace.

## Importing what you have

`POST https://run.camelai.com/anthropic/v1/_camelrun/import` copies your Managed Agents account into camelRun with the
original ids, so stored agent, environment and session ids keep working. Start with a dry run:

```sh
curl https://run.camelai.com/anthropic/v1/_camelrun/import \
  -H "x-api-key: $CAMELRUN_API_KEY" -H "content-type: application/json" \
  -d '{"anthropic_api_key": "'"$ANTHROPIC_API_KEY"'", "dry_run": true}' | jq -r .summary
```

- It copies every agent and its versions, every environment, and every session with its transcript (messages, tool
  uses and their results). An imported session continues with its context on its next message.
- Options: `dry_run` (reports exactly what a real run would do, and writes nothing), `include_archived`,
  `session_ids` (only these sessions and the agents and environments they use) and `copy_files` (below). Running it
  again skips what exists.
- Your Anthropic key is used for this one request, sent only to `https://api.anthropic.com`, and never stored,
  logged or returned.

**The importer copies transcripts and memory stores, not the files in a session's container.** Workspace files,
environment packages, vault secrets, MCP credentials, memory version history, uploaded files, deployments and scheduled
runs stay at Anthropic. The report names each one it can see and the step that moves it.

### The report

The response has a readable `summary` and these fields, the same for a dry run and a real run:

| Field | What it holds |
| --- | --- |
| `items` | One entry per agent, agent version, environment, session, vault, vault reference, file, mounted repository and memory store, with `status` (`imported`, `imported_with_changes`, `skipped` or `needs_action`), `reason`, and for changes or actions `changes`, `next_step` and `docs` |
| `sessions_ready` | Per session, `ready_to_use` and the `blockers` that keep it from being ready |
| `models` | Each Managed Agents model id, the camelRun model it runs as (`camelrun_model`), and who uses it. A model that cannot run is `needs_action` with `camelrun_model: null`; it is never swapped for another |
| `tools` | Per agent version and environment: toolset flags and `always_ask` honoured, what changed, what is not enforced and what was dropped |
| `not_moved` | Always present: what the importer never moves, with the next step and a link |
| `counts` | Items per kind and status |
| `checklist` | The "after importing" steps, with this account's numbers |
| `warnings` | Every change and needed action as one line, plus the not-moved notice; never empty |

`agents`, `environments`, `sessions` and `needs_reentry` keep their earlier shape.

A shortened example (synthetic data):

```json
{
  "dry_run": true,
  "summary": "Claude Managed Agents import: dry run (nothing was written).\nAgents: 1 imported (1 with changes), 0 skipped, 0 need action. …\nReady to use: 0 of 1 session(s).\n- sesn_011Q3: 4 blocker(s): file /workspace/report.md: the transcript shows the agent writing it …",
  "items": [
    { "kind": "session", "id": "sesn_011Q3", "status": "imported_with_changes", "reason": "transcript copied (4 message(s)); …", "changes": ["vault_ids cleared: vault secrets cannot be exported, so its vaults are not in camelRun"] },
    { "kind": "file", "id": "file_011CHART", "session_id": "sesn_011Q3", "source": "session_outputs", "path": "/mnt/session/outputs/chart.png", "size_bytes": 48211, "status": "needs_action", "reason": "listed in the session's files and not copied: copy_files was not set", "next_step": "Download /mnt/session/outputs/chart.png from the Anthropic session, then write it to the camelRun workspace: …" },
    { "kind": "file", "id": "/workspace/report.md", "session_id": "sesn_011Q3", "source": "transcript", "path": "/workspace/report.md", "status": "needs_action", "reason": "the transcript shows the agent writing it in the Anthropic container; Anthropic's API cannot read files outside /mnt/session/outputs/, so it was not copied" },
    { "kind": "vault_reference", "id": "vlt_011CRM", "session_id": "sesn_011Q3", "status": "needs_action", "reason": "the session used vault vlt_011CRM; …" }
  ],
  "sessions_ready": [{ "id": "sesn_011Q3", "ready_to_use": false, "blockers": ["file /workspace/report.md: …", "…"] }],
  "models": [{ "anthropic_model": "claude-sonnet-5-5", "camelrun_model": "anthropic/claude-sonnet-5-5", "status": "imported", "reason": "the same model, sent straight to Anthropic", "used_by": ["agent_011REPORT@1", "sesn_011Q3"] }],
  "tools": [{ "subject": "env_011PROD", "kind": "networking", "status": "enforced", "detail": "networking limited to 1 allowed host(s), enforced for the environment's sessions" }],
  "not_moved": [{ "what": "workspace_files", "detail": "Transcripts are copied; the files in each session's container are not. …", "next_step": "…", "docs": "https://run.camelai.com/docs/guides/migrate-from-claude-managed-agents.md#workspace-files" }]
}
```

### Copying session files

Anthropic's API exposes one part of a session's container: the files the agent wrote to `/mnt/session/outputs/`
(`GET /v1/files?scope_id=<session id>`). With `"copy_files": true` the importer copies those into the imported
session's workspace at `/workspace/outputs/<name>`, and reports each file as `imported` with its `camelrun_path`, or
as `needs_action` with the reason:

- at most 8 MiB per file, 100 files per session and 32 MiB per import request (import large sessions one at a time
  with `session_ids`);
- files Anthropic marks not downloadable (uploads, including mounted files) cannot be copied;
- files elsewhere in the container cannot be read through the API at all. The report lists those the transcript shows
  the agent writing (`source: "transcript"`); files made another way (by a bash command, say) are not visible.
- it copies into new sessions only. To copy files for a session imported earlier, delete it
  (`DELETE /anthropic/v1/sessions/<id>`) and import it again with `copy_files: true`.

## After importing

1. **Files.** Move every `file` item with status `needs_action` into the camelRun workspace, and check each Anthropic
   session for files the importer could not see.
2. **Secrets.** Re-enter vault secrets and MCP credentials.
3. **Models.** Fix any model listed as `needs_action`; check the ones `imported_with_changes`.
4. **Tools.** Read `tools` for permission and networking differences.
5. **Packages.** Install environment packages in the session or from the system prompt.
6. **Schedules.** Recreate each deployment with `client.beta.deployments.create` against camelRun.
7. **Memory and skills.** Write memories to `/workspace/MEMORY.md`; upload skills.
8. **Try each session.** `sessions_ready` says which are ready now.

Each step in detail:

### Workspace files

Each imported session is a camelRun agent with the key `cma_<session id>`, and its files live in a workspace repo
mounted at `/workspace`. Download the file from Anthropic (files in `/mnt/session/outputs/` with
`GET https://api.anthropic.com/v1/files/<file id>/content`; for others, ask the Anthropic agent to copy them to
`/mnt/session/outputs/` first), then write it:

```sh
REPO=$(curl -s https://run.camelai.com/v2/agents/cma_$SESSION_ID -H "authorization: Bearer $CAMELRUN_API_KEY" | jq -r .repoId)
curl https://run.camelai.com/v2/repos/$REPO/write -H "authorization: Bearer $CAMELRUN_API_KEY" -H "content-type: application/json" \
  -d '{"message": "Files from Anthropic", "puts": [{"path": "report.md", "base64": "'"$(base64 -w0 report.md)"'"}]}'
```

`path` is relative to `/workspace`. If `repoId` is null the agent has no workspace yet: create one with
`POST /v2/repos`, then `PUT /v2/agents/cma_<session id>` with that `repoId`. See the
[Repos API](https://github.com/qaml-ai/run/blob/main/v2/docs/API_V2.md#repos-v2repos).

### Environment packages

`packages` are recorded and not installed. Install them from the session (`pip install …` with the bash tool), or
add the install command to the agent's system prompt so each session installs what it needs.

### Vault secrets and MCP credentials

Vault credentials are write-only at Anthropic, so nothing is copied, and imported sessions have no `vault_ids`. MCP
server URLs are copied without the credentials a vault supplied. Recreate the vault in camelRun with the same SDK
calls and name it in new sessions (`vault_ids` is create-only, as at Anthropic):

```ts
const vault = await client.beta.vaults.create({ display_name: "Alice" });
await client.beta.vaults.credentials.create(vault.id, {
  auth: { type: "static_bearer", mcp_server_url: "https://mcp.example.com/mcp", token: process.env.CRM_TOKEN! },
});
const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id, vault_ids: [vault.id] });
```

camelRun stores `static_bearer`, `mcp_oauth` (refreshed by camelRun) and `environment_variable` credentials. An
`environment_variable` credential works as at Anthropic: the sandbox sees only a placeholder in `secret_name`, and
camelRun's egress gateway puts the secret in its place on HTTPS requests to the credential's `allowed_hosts`, in the
parts `injection_location` enables. For an imported session, you can instead put each token on the server it belongs to:

```sh
curl -X PUT https://run.camelai.com/v2/agents/cma_$SESSION_ID -H "authorization: Bearer $CAMELRUN_API_KEY" \
  -H "content-type: application/json" \
  -d '{"mcpServers": [{"name": "crm", "url": "https://mcp.example.com/mcp", "headers": {"Authorization": "Bearer …"}}]}'
```

`mcpServers` replaces the agent's list, so send every server it uses (`GET /v2/agents/cma_<session id>` shows them).
Model keys go in with `PUT /v2/providers/:provider` ([Models and keys](models-and-keys.md)).

### Memory stores

Memory stores are copied with their current memories: the same store ids, so `memory_store_id` values in your code
keep working, and each memory at its path (new memory ids). Their version history is not copied, and an imported
session does not mount the stores it had, because stores attach when a session is created: create new sessions with
`resources: [{ "type": "memory_store", "memory_store_id": "…" }]`. One import copies at most 32 MiB of memory content;
memories it leaves out are listed on the store's item, to copy with `POST /v1/memory_stores/:id/memories`.

In camelRun a store is mounted at `/workspace/mnt/memory/<name>/` (Managed Agents' `/mnt/memory/<name>/` below
`/workspace`), and the agent's writes reach the store when its turn ends. See
[Memory stores](../../v2/docs/compat/anthropic-managed-agents.md#memory-stores).

### Files and mounted resources

Files API uploads and mounted file or GitHub repository resources are not copied, and Anthropic does not let uploaded
files be downloaded. Upload the originals from your own copy (as in [Workspace files](#workspace-files)). For a
repository, create a camelRun repo with `POST /v2/repos`, write its files, and give it to the agent with
`PUT /v2/agents/cma_<session id>` and `repoId`.

### Deployments and scheduled runs

Deployments are not imported, so nothing runs on a schedule after the import. Recreate each one against camelRun
with the same SDK call (`client.beta.deployments.create` with the imported agent's id, an environment, the
`initial_events` and the `schedule`): camelRun runs it on its cron schedule and lists its runs in
`client.beta.deploymentRuns`. To add a turn to one existing session on a schedule instead, use
`POST /v2/agents/cma_<session id>/schedules` (cron, optional IANA `timeZone`); see [Schedules](schedules.md).

### Skills

Anthropic prebuilt skills are dropped, and custom skills keep only their Anthropic id, so new sessions of such an
agent are refused until you replace it. Upload each skill's files with `client.skills.create` against camelRun (the
same `SKILL.md` and files), then update the agent's `skills` to the new `skill_id`. Skill files must be UTF-8 text,
512 KiB in all.

### Outcomes

A session's `user.define_outcome` is imported as a user message with its description and inline rubric (a file
rubric is named, not copied). The grader's evaluations are not imported, and an outcome in progress does not continue:
send a new `user.define_outcome` to the imported session to keep grading.

### Networking

`networking: limited` is enforced for every session on the environment: the sandbox, `web_fetch` and `web_search`
reach only `allowed_hosts` (plus the package registries with `allow_package_managers`). The report lists each limited
environment under `tools` as `enforced`. A session's environment is imported with it, even an archived one. A session
whose environment Anthropic no longer has is copied but reported `needs_action`: it takes no new messages (the error
says why) until the environment is imported, and reading it shows `camelrun_needs_action`. An environment's `packages` are not installed, so the environment is `needs_action` and new sessions on it are
refused until they are removed.

### Tools and permissions

The report's `tools` lists, per agent version, what is honoured (enabled toolset tools, `always_ask`, custom tools)
and what differs: under an MCP toolset whose default is `always_ask` with per-tool exceptions, only the tools listed
as `always_ask` ask. Each toolset tool's `enabled` flag is honoured exactly. The web tools' `allowed_domains`,
`blocked_domains`, `user_location` and `max_content_tokens` are imported and enforced; a web tool whose options do not
validate is imported disabled, and `permission_policy: auto` is imported as `always_ask`; both are listed as `dropped`
changes.

## Terraform

Anthropic's Terraform provider (`anthropics/anthropic`, tested with 0.1.0 and Terraform 1.17) manages Managed Agents
resources on camelRun. Point `base_url` at the facade and use your camelRun key:

```hcl
terraform {
  required_providers {
    anthropic = {
      source  = "anthropics/anthropic"
      version = "0.1.0"
    }
  }
}

provider "anthropic" {
  base_url        = "https://run.camelai.com/anthropic"
  organization_id = "0328ff60-7b49-57c2-a0e7-b678a213aaf4" # your account's: GET /v2/me, anthropicOrganizationId
  workspace_id    = "wrkspc_tnt_36cf3c81e6066d2e"          # optional: anthropicWorkspaceId
}
```

Set the key as `ANTHROPIC_API_KEY=cr_live_…` (or `api_key` in the block). `ANTHROPIC_BASE_URL` works in place of
`base_url`. Don't combine either with `profile`.

**`organization_id` and `workspace_id`.** Before every plan and apply, the provider reads which organization and
workspace the key belongs to, and stops if they don't match the block. On camelRun an account is one organization with
one workspace. Both ids are derived from the account and never change. `GET /v2/me` returns them as
`anthropicOrganizationId` (a UUID) and `anthropicWorkspaceId` (`wrkspc_…`). Every facade response also carries them in
the `anthropic-organization-id` and `anthropic-workspace-id` headers, as Anthropic's API does. If the id is wrong, the
provider's error names the right one.

**What works.** These resources plan, apply, refresh, update in place and destroy without drift:

- `anthropic_beta_agent`
- `anthropic_beta_environment`
- `anthropic_beta_vault`
- `anthropic_beta_vault_credential`: tested with `static_bearer` and `environment_variable` credentials. The
  write-only `token_wo` and `secret_value_wo` rotate when their `_version` changes, and never reach state.
- `anthropic_skill` and `anthropic_beta_skill`: a file change publishes a new version.
- `anthropic_beta_memory_store`
- `anthropic_beta_memory`
- `anthropic_beta_deployment`

Their data sources work too (`anthropic_beta_agent`, `anthropic_beta_agents` and the rest), as do
`anthropic_organization` and `anthropic_models`. A change made outside Terraform shows up in the next plan. Destroy
archives agents and deployments and deletes the rest, as on Anthropic.

Every resource defaults to `deletion_protection = true`. Set it to `false` on any resource that `terraform destroy`
should remove.

`anthropic_models` lists the Claude models an agent can name by bare id, with `id`, `display_name`,
`max_input_tokens` and `max_tokens`. camelRun doesn't know Anthropic's `created_at`, `capabilities` or lifecycle
fields, so those stay null. An agent's `model` can also be a camelRun model id (`azure/gpt-6.1-terra`).

**What doesn't work.** The organization admin resources are refused with a `400 invalid_request_error`. These include
`anthropic_workspace`, the service accounts, members, RBAC, federation, spend limits, webhooks and Claude Tag. So are
`anthropic_beta_tunnel` and `anthropic_beta_tunnel_certificate`. The error message starts "Not supported by the
camelRun Managed Agents compatibility API". camelRun webhooks are registered through `/v1/_camelrun/webhooks`, not
`anthropic_beta_organization_webhook`. `platform` must stay `anthropic`: the Bedrock, AWS and Google Cloud platforms
talk to those clouds, not to camelRun.

## Gaps

- **`packages` are not installed.** An environment with any is refused with `400`; install them from bash in the
  session. `networking: limited` is enforced, as on Anthropic: the sandbox, `web_fetch` and `web_search` reach only
  `allowed_hosts` (plus the package registries with `allow_package_managers`), and everything else is blocked.
- **Vaults hold `static_bearer`, `mcp_oauth` and `environment_variable` credentials.**
- **No prebuilt skills or self-hosted
  environments.** These answer with a clear `400`. Use camelRun repos, skills and `delegate` instead.
- **Multiagent: the subagents roster only.** `multiagent` runs its roster on camelRun's `delegate` builtin, with
  Anthropic's thread events and child threads. Send `workflows: {"type": "disabled"}` (dynamic workflow runs and the
  advisor are a `400`); roster agents with custom tools or `always_ask` tools are refused.
- **Memory stores sync at turn boundaries**, not live, and memory versions cannot be redacted.
- **File and memory-store resources only** (no GitHub repository resources), and no `user.tool_result` or
  `system.message` events. Files the agent writes are not in the Files API; read them from its repo.
- **No documents in messages.** Document blocks in `user.message` are refused; images work.
- **Previews.** `agent.message` previews stream the answer's text; `agent.thinking` sends Anthropic's thinking marker
  (`event_start`, then a buffered `agent.thinking` with no content). Sessions created before December 2026 get
  message previews only for text that arrives as a message is persisted.
- **`permission_policy: auto` is refused**, and the web tools' `user_location` localizes by country only (exa, brave
  and parallel; each search result names the fields not used). Each tool's `enabled` flag is honoured
  exactly: a disabled tool does not exist for the model. As on Anthropic, disabling `write` and `edit` does not make
  the workspace read-only while `bash` is enabled. Asking for write or edit also asks before camelRun's other
  file-writing tools.
- **Usage** on a session covers its last 64 turns.

The full coverage table is in `v2/docs/compat/anthropic-managed-agents.md` in the camelRun repository.
