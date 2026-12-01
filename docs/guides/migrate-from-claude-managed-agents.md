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
- Listing events with `types`, `order`, `created_at` bounds and paging, and the live event stream, with
  `event_deltas: ["agent.message"]` previews (`event_start`, `event_delta`).
- Session threads: the primary thread, its events and its stream.
- A `request-id` on every response (the SDK's `request_id`), and the camelRun agent and run behind each session
  (`camelrun_agent_key`, the `x-camelrun-run-id` header) for tracing.
- Tools: the `agent_toolset_20260401` toolset (bash, read, write, edit, glob, grep, web_fetch, web_search), MCP
  servers with `mcp_toolset`, custom tools your code runs, and `permission_policy: always_ask` on any of them.
- Custom skills, as camelRun skills you upload with `PUT /v2/skills/:slug` and reference by slug.
- Anthropic-style errors, so the SDK raises its usual exceptions.

Behind the facade each session is an ordinary camelRun agent with the key `cma_<session id>`. You can use every
`/v2` feature on it (files, schedules, webhooks, the console). The compatibility guide in
`v2/docs/compat/anthropic-managed-agents.md` has a runnable quickstart and a walkthrough that forks a session's
workspace.

## Importing what you have

`POST https://run.camelai.com/anthropic/v1/_camelrun/import` copies your Managed Agents account into camelRun with the
original ids, so stored agent, environment and session ids keep working:

```sh
curl https://run.camelai.com/anthropic/v1/_camelrun/import \
  -H "x-api-key: $CAMELRUN_API_KEY" -H "content-type: application/json" \
  -d '{"anthropic_api_key": "'"$ANTHROPIC_API_KEY"'", "dry_run": true}'
```

- It copies every agent and its versions, every environment, and every session with its transcript (messages, tool
  uses and their results). An imported session continues with its context on its next message.
- Options: `dry_run` (reports exactly what a real run would copy, and copies nothing), `include_archived`, and
  `session_ids`: only these sessions and the agents and environments they use. Running it again skips what exists.
- Your Anthropic key is used for this one request, sent only to `https://api.anthropic.com`, and never stored,
  logged or returned.
- The report lists what it imported, skipped and failed, what you must set up again (`needs_reentry`: vaults and
  the sessions that used them, mounted resources) and warnings (for example an Anthropic prebuilt skill that was
  dropped).

## Gaps

- **`networking: limited` is not enforced.** It is stored so your code runs, and environment responses carry an
  `x-camelrun-warning` header saying so. camelRun containers have unrestricted network access; do not rely on it
  for isolation. `packages` is stored and not installed.
- **No vaults, memory stores, Skills API, deployments, multi-agent configs, outcomes or self-hosted
  environments.** These answer with a clear `400`. Use camelRun MCP headers, repos, skills and `delegate` instead.
- **File resources only** (no GitHub repository or memory-store resources), and no `user.tool_result` or
  `system.message` events. Files the agent writes are not in the Files API; read them from its repo.
- **No documents in messages.** Document blocks in `user.message` are refused; images work.
- **No `agent.thinking` events.** Previews cover `agent.message`. Sessions created before December 2026 get
  previews only for text that arrives as a message is persisted.
- **Coarse file tool permissions.** Enabling any of read, write, edit, glob or grep enables all five. Asking for
  write or edit also asks before camelRun's other file-writing tools.
- **Usage** on a session covers its last 64 turns.

The full coverage table is in `v2/docs/compat/anthropic-managed-agents.md` in the camelRun repository.
