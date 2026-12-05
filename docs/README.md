# camelRun documentation

The hosted runtime for durable agents: you define tools in your code, and the
runtime runs the model loop, keeps each agent's history and files, runs
model-written code in a sandbox, and wakes agents when there is work.
<https://run.camelai.com>

1. **[Quickstart](quickstart.md)**: an agent answering you in five minutes, in
   TypeScript, curl, or Hosted MCP.
2. **[Concepts](concepts.md)**: durable keyed agents, runs, events, where tools
   run, and people in the loop.
3. **[v2 API reference](../v2/docs/API_V2.md)** and **[TypeScript SDK](../v2/sdk/README.md)**.
4. **[Published v2 documentation](https://camelai.com/docs/camelrun/overview)**, including [pricing](https://camelai.com/docs/camelrun/pricing) and the [v1-to-v2 migration guide](https://camelai.com/docs/camelrun/v1-to-v2).

## Additional repository guides

Guides marked **Retired v1 API** describe the API retired on 2026-11-21.

1. **Guides**
   - [Moving from OpenAI's Agents API](guides/migrate-from-openai-agents.md): the `openai` SDK against camelRun, and importing agents and sessions
   - [Incoming webhook triggers](guides/triggers.md)
   - [Monitors](guides/monitors.md)
   - [Scheduled agents and email reports](guides/schedules.md)
   - [Workspaces](guides/workspaces.md): group agents and definitions and see model and tool spend by project
   - [Application metadata](guides/agents.md): project data in agent lists and indexed filtering
   - [Projects](guides/projects.md): an agent builds a bot, site or report; your app checks and publishes versions
   - [Computers](guides/computers.md): the agent's workspace in v2 (files, `bash` containers, read-only and network policies, environments); v1 computers are retired
   - [Workflows](guides/workflows.md): a script of agent runs, commands, commits and tool calls whose finished steps are cached and replayed; the API and the `run_workflow` builtin
   - [Tools](guides/tools.md): writing tools, attached and served tools, identity, MCP and OpenAPI sources, built-ins
   - [Migrating from LangGraph Deep Agents](guides/migrate-from-langgraph-deep-agents.md): what maps, rewriting Python tools, the importer
   - [Human input](guides/human-input.md): approvals, questions, client tools and MCP elicitations; answering and expiry
   - [Structured output](guides/structured-output.md): a run's answer as an object in your schema (zod, pydantic, JSON Schema)
   - [Browser sessions](guides/browser.md): agents driving a real browser across tool calls: snapshots with refs, clicks, forms, logins, screenshots, Live View
   - [Files](guides/files.md): attachments, what the model sees, files out, volumes, signed links
   - [Voice and audio](guides/voice.md): audio in messages, transcribed for the model; transcribing on its own
   - [Voice calls](guides/voice-calls.md): Discord voice calls camelRun listens to for your bot, utterances to webhooks or an agent
   - [Images](guides/images.md): making and editing images with POST /v1/images
   - [Decisions](guides/decisions.md): typed answers with probabilities from a decision model, with POST /v1/decisions or the decide builtin
   - [End-user credits](guides/end-user-credits.md): charging your own users, with a balance and daily allowances per person
   - [Auto top-up on end-user credits](guides/end-user-auto-top-up.md): topping a person up from their saved card when their balance runs low, on balance events
   - [Agents for many users](guides/multi-user.md): per-user agents, identity, spend
   - [Webhooks](guides/webhooks.md): run and input events, signatures, delivery
   - [Models and keys](guides/models-and-keys.md): the catalog, your own keys and endpoints, key scopes, spend limits
   - [Vault](guides/vault.md): write-only secrets and network access
   - [Definitions](guides/definitions.md): reusable configurations and rolling out changes
   - [Schedules](guides/schedules.md): cron and calendar timing, fresh runs, per-run budgets and email reports
   - [Channels](guides/channels.md): Slack, Telegram, GitHub, email and any service that sends webhooks
   - [Agents as MCP servers](guides/mcp-server.md): connect Claude or Cursor to an agent
   - [Coming from the OpenAI Agents SDK or LangGraph](guides/migrating.md): each concept mapped, and what camelRun does not have
   - [Migrating from Claude Managed Agents](guides/migrate-from-claude-managed-agents.md): the Anthropic SDK against camelRun with a new base URL and key, the importer, and the gaps
   - [Terraform](guides/terraform.md): which provider to use (Anthropic's `anthropics/anthropic` for Managed Agents Terraform, or camelRun's `qaml-ai/camelrun` for the native API), examples, import, destroy, troubleshooting
   - [Dreaming](guides/dreaming.md): nightly consolidation into a memory volume
   - [Session transcripts](guides/session-transcripts.md): time-filtered pages from an agent and its descendants
   - [Exporting your data](guides/export.md): the account export, and moving to a self-hosted runtime
2. **[Production checklist](production.md)**
3. **Reference**
   - [Provision an application](reference/apply.md): volumes, definitions and agents in one transaction
   - [Events](reference/events.md): every event on an agent's stream, and a run's outcome
   - [Limits](reference/limits.md)
   - [Errors](reference/errors.md)
   - [SDKs](reference/sdk.md): TypeScript and Python, the simple and the lower-level API
   - [CLI and MCP server](reference/cli.md): deploy and manage agents from a terminal, or from a coding agent over the hosted MCP server
4. **[Benchmarks](benchmarks.md)**: time to a working agent sandbox on camelRun, Claude Managed Agents and the
   OpenAI Agents API, measured weekly with a public, reproducible method
   ([how a weekly post is made](benchmarks-posting.md))

Running or developing the runtime itself? See [Operations](operations/README.md).
