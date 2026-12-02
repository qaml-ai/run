# Claude Managed Agents compatibility API

Code written for Claude Managed Agents runs against camelRun with the official Anthropic SDK by changing its base URL to `https://run.camelai.com/anthropic` and its key to a camelRun API key. Agents (with versions), environments, sessions, events (send, list and a live stream), custom tools, tool confirmations, interrupts and budgets are supported; unsupported features answer with Anthropic-style errors. `POST /anthropic/v1/_camelrun/import` copies agents, environments and sessions from Anthropic with their original ids; the customer's Anthropic key is used for that request only.

`networking: limited` is enforced. A session on a limited environment runs bash in a container whose internet is off: only HTTP and HTTPS to `allowed_hosts` (and the package registries with `allow_package_managers`) go out, through an outbound gateway, and other hosts, ports, protocols, raw IPs and DNS are blocked. `web_fetch` and `web_search` keep to the same hosts, and an MCP server off them needs `allow_mcp_servers`. The `x-camelrun-warning` header is gone. An environment with `packages` is now refused with `400` (they were never installed), and so are `allowed_hosts` entries that are not host names.

Each toolset tool's `enabled` flag is honoured exactly: the agent gets only the enabled tools, so an agent with only `read` enabled has no `write`, `edit` or `bash` (it used to get every file tool). Turning off `write` and `edit` does not make the workspace read-only while `bash` is enabled, as on Anthropic. Per-tool options camelRun cannot honour (`allowed_domains`, `blocked_domains`, `user_location`, `max_content_tokens`, `permission_policy: auto`) are refused with `400` instead of ignored.

New `/v2` agent config: `builtinTools` (only these builtin tools are registered) and `network` (egress limits for the sandbox, `web_fetch` and `web_search`).

Two `/v2` agent features come with it: custom tools with `client: true`, which pause the run until the caller returns the result through the inputs API, and `approvalRequired`, which asks for approval before builtin, custom or MCP tools run. A denial's `message` reaches the model.

The user guide is `docs/guides/migrate-from-claude-managed-agents.md`; the coverage table is `v2/docs/compat/anthropic-managed-agents.md`.

`claude-*` models on the Managed Agents API go straight to Anthropic (`anthropic/<id>`, prompt-cached) when the account has its own Anthropic key or camelRun has a platform Anthropic key, and through OpenRouter otherwise. The route is fixed when a session is created.

Session `usage` on the Managed Agents API now follows Anthropic's definitions: `input_tokens` is the uncached input (cache reads and writes are reported apart), and `active_seconds` is camelRun's agent time. `server_tool_use` counts web searches and fetches.

The Managed Agents event stream and event list now follow Anthropic's sequence per turn: `session.status_running` and `session.thread_status_running` before the `user.message` echo, `span.model_request_start` and `span.model_request_end` (with the request's token usage) around each model call, and `session.thread_status_idle` and `session.usage` before `session.status_idle`.

The Managed Agents importer's `dry_run` now reports exactly what a real run copies, and `session_ids` copies only those sessions and the agents and environments they use (it used to copy every environment, and could copy unrelated agents).

The Managed Agents importer's report now says what is ready and what still needs moving, for a dry run and a real run alike: every agent, version, environment, session, vault, file, mounted repository and memory store has a status (`imported`, `imported_with_changes`, `skipped`, `needs_action`) and a reason, each session has `ready_to_use`, models show what they became (an unmappable one is named, never replaced), tool, permission and networking differences are listed, and notes for what the importer never moves (workspace files, packages, secrets, MCP credentials, memory stores, files, deployments and schedules) are always present, with a readable `summary` and an "after importing" checklist. A session's workspace files used to go unmentioned. The new `copy_files: true` copies the files a session wrote to `/mnt/session/outputs/` into its camelRun workspace (8 MiB per file, 32 MiB per request).

#### Config changes

Limited networking adds no environment variable, secret or `wrangler` binding. What a deployment into its own Cloudflare account needs:

| Item | Kind | Required | Default | How to set it |
|---|---|---|---|---|
| `CamelfsEgressGateway` | Worker entrypoint, exported from the main module (`v2/worker/src/index.ts`) | Required for limited networking | Exported | Nothing to configure: the container DO reaches it through `ctx.exports`, which needs `compatibility_date` 2025-11-17 or later (camelRun uses 2026-03-24) or the `enable_ctx_exports` flag. A custom main module must re-export it next to `CamelfsBlobGateway` |
| `CAMELFS_BACKEND` | Existing variable | Must be `cloudflare` for limited networking | (unchanged) | Only the Cloudflare Containers backend can limit a VM's egress. With another backend, bash in a limited agent fails with `501 network_policy_unsupported`; unrestricted agents are unaffected |
| `CAMELFS_CONTAINER_URL` | Existing variable (local daemon override) | Optional; must be unset for limited networking | Unset | With it set, limited VMs are refused (`501 network_policy_unsupported`), never booted with open egress |
| Container `enableInternet` | Container start option, set by `CamelfsContainerDO` per VM | Not operator-set | `true` for unrestricted VMs, `false` for limited ones | Chosen from the agent's `network` policy at each container start. Do not override it in `wrangler` config |
| Outbound intercepts | Container API, set by `CamelfsContainerDO` | Not operator-set | Limited VMs only | `interceptAllOutboundHttp` and `interceptOutboundHttps("*")` route to `CamelfsEgressGateway`. They use 4 of the container's 128 intercept entries, besides the existing `camelfs.internal` blob intercept |
| Container image | `camelfsd/Dockerfile.cf-container` | Required for limited networking | Already satisfied | A custom image needs `/etc/ssl/certs/ca-certificates.crt` and `/usr/local/share/ca-certificates` (Debian `ca-certificates`); the daemon binary adds the platform interception CA there at start. A limited VM whose image cannot do this fails to start (`502 egress_ca_unavailable`) |
| Package-manager hosts | Code constant `PACKAGE_MANAGER_HOSTS` (`v2/worker/src/lib/network-policy.ts`) | Not configurable | Anthropic's documented list plus `deb.debian.org` and `security.debian.org` | Applied when an agent sets `network.packageManagers: true` (Managed Agents `allow_package_managers`). Change the list in code |
| Warm pool (`WARM_POOL_SIZE`) | Existing setting | Unchanged | (unchanged) | Only unrestricted boots claim a pooled container; a limited VM boots cold (`vm_boot` status `limited`). A paused keep-warm VM resumes only for the network policy it booted under |
| `vms.network_key` | Column in `CamelfsLineageDO` SQLite | Automatic | `''` (unrestricted) | Added by the DO's own schema migration on first use. No action needed |
| `builtinTools`, `network` | `/v2` agent config fields | Optional per agent | Unset (every tool of the enabled suites; unrestricted egress) | `PUT /v2/agents/:key` (see `v2/docs/API_V2.md`). The Managed Agents API sets them from the agent toolset and the environment |
