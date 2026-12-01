# Claude Managed Agents compatibility API

Code written for Claude Managed Agents runs against camelRun with the official Anthropic SDK by changing its base URL to `https://run.camelai.com/anthropic` and its key to a camelRun API key. Agents (with versions), environments, sessions, events (send, list and a live stream), custom tools, tool confirmations, interrupts and budgets are supported; unsupported features answer with Anthropic-style errors. `POST /anthropic/v1/_camelrun/import` copies agents, environments and sessions from Anthropic with their original ids; the customer's Anthropic key is used for that request only.

`networking: limited` is stored but not enforced, and environment responses say so in an `x-camelrun-warning` header.

Two `/v2` agent features come with it: custom tools with `client: true`, which pause the run until the caller returns the result through the inputs API, and `approvalRequired`, which asks for approval before builtin, custom or MCP tools run. A denial's `message` reaches the model.

The user guide is `docs/guides/migrate-from-claude-managed-agents.md`; the coverage table is `v2/docs/compat/anthropic-managed-agents.md`.

`claude-*` models on the Managed Agents API go straight to Anthropic (`anthropic/<id>`, prompt-cached) when the account has its own Anthropic key or camelRun has a platform Anthropic key, and through OpenRouter otherwise. The route is fixed when a session is created.

Session `usage` on the Managed Agents API now follows Anthropic's definitions: `input_tokens` is the uncached input (cache reads and writes are reported apart), and `active_seconds` is camelRun's agent time. `server_tool_use` counts web searches and fetches.

The Managed Agents event stream and event list now follow Anthropic's sequence per turn: `session.status_running` and `session.thread_status_running` before the `user.message` echo, `span.model_request_start` and `span.model_request_end` (with the request's token usage) around each model call, and `session.thread_status_idle` and `session.usage` before `session.status_idle`.

The Managed Agents importer's `dry_run` now reports exactly what a real run copies, and `session_ids` copies only those sessions and the agents and environments they use (it used to copy every environment, and could copy unrelated agents).

The Managed Agents importer's report now says what is ready and what still needs moving, for a dry run and a real run alike: every agent, version, environment, session, vault, file, mounted repository and memory store has a status (`imported`, `imported_with_changes`, `skipped`, `needs_action`) and a reason, each session has `ready_to_use`, models show what they became (an unmappable one is named, never replaced), tool, permission and networking differences are listed, and notes for what the importer never moves (workspace files, packages, secrets, MCP credentials, memory stores, files, deployments and schedules) are always present, with a readable `summary` and an "after importing" checklist. A session's workspace files used to go unmentioned. The new `copy_files: true` copies the files a session wrote to `/mnt/session/outputs/` into its camelRun workspace (8 MiB per file, 32 MiB per request).
