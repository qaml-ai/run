# Moving from v2 to v3

You can migrate one integration at a time. Both APIs use the same tenant, history,
files, billing and keys. Keep calling v2 until you change how the client addresses
agents and sessions. A simple path prefix replacement would target the wrong objects.

| v2 | v3 |
| --- | --- |
| Definition at `/v2/definitions/{slug}` | Agent at `/v3/agents/{idOrSlug}` |
| Agent at `/v2/agents/{idOrKey}` | Session at `/v3/sessions/{idOrKey}` |
| `PUT /v2/definitions/help` | `POST /v3/agents` with `slug: "help"` to create. Use `PUT` to replace or `PATCH` to edit the agent. |
| Copy a definition with its secrets | Pass `secretsFrom` on agent creation, replacement or update. See [Copy an agent with its secrets](README.md#copy-an-agent-with-its-secrets). |
| `PUT /v2/agents/ticket-41` with `definition: "help"` | `POST /v3/sessions` with `{"key":"ticket-41","agent":"help"}` to create |
| Edit a session's sandbox, instructions, tools or MCP servers | `PATCH /v3/sessions/{session}/config`, `update_session_config` or `camelrun v3 sessions config <session>` |
| `POST /v2/agents/ticket-41/runs` | `POST /v3/sessions/ticket-41/runs` or `/messages` |
| Ensure an agent repo and write attachments with v2 | `POST /v3/sessions/ticket-41/files` or `upload_files` (32 MiB REST and repository JSON limits, 8 MiB MCP message limit). Pass the returned `files` to the run. |
| `/v2/agents/{idOrKey}/workflows` and its subpaths | `/v3/sessions/{session}/workflows` with the same workflow IDs. Start, list, inspect, resume and cancel [workflows](README.md#workflows) here. V3 schedules can also target workflows. |
| `/v2/workflows` and its subpaths | `/v3/workflows` with the same handles. Validate with `POST /v3/workflows/validate`. Read `sessionKey` for `agentKey` and `replayScope` for workflow `scope`. |
| Run's `agentId` | `sessionId` with the same `agt_` ID |
| Agent's `definition` or run's `definitionSlug` | Session or run's `agent` (slug), `agentId` (stable ID) and `agentName` (display name) |
| Indexed run's `runId` | `id` and `runId` carry the same value |
| Run filters `agent` and `definitionSlug` | `session` and `agent`, respectively. Use `agentId` for one exact agent. |
| `agentMs` and `agentTimeUsd` | `activeMs` and `activeTimeUsd` |
| `agentToken` | `sessionToken` with the same `agt_tok_` format and permissions |
| `definition_not_found` / `agent_not_found` | `agent_not_found` / `session_not_found` |
| MCP `/mcp` or `/v2/mcp` | Separate `/v3/mcp` catalog. Refresh tool discovery. Old `get_agent` becomes `get_session`. |

1. Read the agent by slug, then store its `agent_` ID. Changing the name preserves
   both identifiers. Reuse of a deleted slug creates a different agent.
2. Keep using existing session keys and IDs. Sessions created before stable agent
   IDs remain unassigned. A slug can be reused, so v3 keeps the recorded slug in
   `agent` and leaves `agentId`, `agentName` and `agentRevision` null. Legacy
   inline sessions also have `agent: null`. Find these sessions with
   `GET /v3/sessions?agent=unassigned`. Only new inline v3 sessions create an
   Untitled agent.
3. Send prompts to the session. Check the run's `status` for success or failure.
   Use session `state` for current work and filter lists with `?state=waiting`
   to find sessions that need an answer. Session detail keeps the runtime
   `status` field (`running` or `idle`) where available.

Channel and hosted MCP conversations remain visible by default. Legacy forks
with custom keys can also appear because v2 recorded no way to distinguish them
from ordinary sessions. Use `includeSystem=true` to see forks with generated
keys and other recognized system sessions.

Existing tool identity JWT claims (`agent`, `definition`, `client_id`),
`X-CamelRun-Agent`, scope names, workflow and codemode builtins retain their
existing meaning. Anthropic, OpenAI and AgentCore contracts stay unchanged.
See the [v3 reference](README.md) for pagination, permissions and every MCP tool.

## What still needs v2

These jobs have no standalone v3 REST route or `/v3/mcp` tool. Keep the calls
below alongside your v3 client. In `/v2/agents/{key}`, use the **session key**.
For hosted tools on `/mcp` or `/v2/mcp`, see the [v2 parity map](../../v2/worker/src/mcp-parity.ts).
Some administrative calls require a tenant key.

### Sessions, files and automation

| Job | Where to do it |
| --- | --- |
| Upload a file larger than the [v3 attachment limits](README.md#attach-files) | Ensure the session repo in v3, upload with `PUT /v2/repos/{repoId}/blobs/{hash}`, then commit with `POST /v2/repos/{repoId}/write`. Pass the committed path, commit hash and content type in v3 `files`. |
| Manage repos and camelFS files | `/v2/repos` and `/v2/repos/{repoId}` with `/ls`, `/files`, `/grep`, `/write`, `/refs`, `/history`, `/diff`, `/restore` or `/fork`. |
| Delegate coding tasks, fan out work or cancel tenant-wide work | `POST /v2/coding-tasks`, `POST /v2/swarms`, `POST /v2/cancel-all`. V3 can cancel individual runs. |
| Manage skills and browse presets | List skills at `GET /v2/skills`, read, write or delete at `/v2/skills/{slug}`. Browse `GET /v2/presets`. V3 can reference skills. |
| Manage memory and history stores | `/v2/memory-stores` and `/v2/memory-stores/{id}/memories` or `/versions`. Use `/v2/history-stores` and `/v2/history-stores/{id}/agents`, `/read` or `/search` for membership and shared history. |
| Manage dream jobs | GET or POST `/v2/dreams`, GET `/v2/dreams/{id}`, POST to its `/cancel` or `/archive`. V3 can trigger a single session's dream. |
| Configure, pair or test channels and read channel events | `/v2/channels`, `/v2/channels/{id}` and its `/pair`, `/test` and `/events` routes. |
| Use a live WebSocket or session-specific MCP endpoint | `/v2/agents/{key}/ws` or `/v2/agents/{key}/mcp`. V3 supports JSON event pages. |
| Manage voice calls and transcripts | `/v2/voice/calls`, `/v2/voice/calls/{id}` and its `/transcript` and `/end` routes. |
| Upload or retrieve media, generate images, synthesize speech or transcribe audio | `POST /v2/media`, `GET /v2/media/{id}`, `POST /v2/images`, `POST /v2/speech`, `POST /v2/transcriptions`. |

For vendor-specific resources, use the compatibility APIs. Anthropic environments
and vaults live at `/anthropic/v1/environments` and `/anthropic/v1/vaults`.
OpenAI environments live at `/openai/v1/agents/environments`.
Upload vendor files at `POST /anthropic/v1/files` or `POST /openai/v1/files`.
Native session runs use the workspace references above.

### Keys, settings and administration

| Job | Where to do it |
| --- | --- |
| Issue, list or revoke API and repo tokens | POST or GET `/v2/tokens` or `/v2/repos/{repoId}/tokens`. Append `/{tokenId}` for DELETE. |
| Manage provider keys and key scopes | GET `/v2/providers` or `/v2/key-scopes/{scope}/providers`. Append `/{provider}` for PUT or DELETE. Remove a scope with `DELETE /v2/key-scopes/{scope}`. V3 can select a scope. |
| List or audit credentials and rotate secret values | `GET /v2/credentials`, `GET /v2/credentials/{key}/audit`, `PUT /v2/credentials/{key}`. V3 can get or delete a credential and write AWS role credentials. |
| Read or rotate the notification secret | `GET /v2/webhooks/notify-secret`, `POST /v2/webhooks/notify-secret/rotate`. V3 manages webhook subscriptions. |
| Read or change tenant settings | GET or PATCH `/v2/settings`. |
| Manage the team, invitations and members | `/v2/team`, `/v2/team/invites`, `/v2/team/members/{accountId}`. |
| Change billing or start checkout | `PATCH /v2/billing`, `POST /v2/billing/checkout`. V3 reads billing and usage. |
| Configure or test OpenTelemetry export | GET, PUT or DELETE `/v2/otel`, POST `/v2/otel/test`. |

### Evals and analytics

| Job | Where to do it |
| --- | --- |
| Manage eval sets and runs | `/v2/evals/sets`, `/v2/evals/sets/{slug}`, `/v2/evals/runs`, `/v2/evals/runs/{id}` and its `/cancel` route. For replays, use `GET /v3/replays/{id}` and `POST /v3/replays/{id}/cancel`. |
| Review suggestions and compare results | `/v2/evals/suggestions` and `/v2/evals/suggestions/{id}` with `/accept`, `/dismiss` or `/save`. Use `POST /v2/evals/compare` or `GET /v2/evals/runs/{id}/comparison`. |
| Generate or save improvements | `POST /v2/improvements/generate`, `POST /v2/improvements/{id}/save`. |
| Write goals and experiments | PUT or DELETE `/v2/goals/{slug}`. POST `/v2/experiments` to create, then POST to `/v2/experiments/{id}/start`, `/stop`, `/promote` or `/discard`. V3 reads goals, experiments and results. |
| Record events, manage aliases or delete a person | `POST /v2/events`, `POST /v2/users/{userId}/aliases`, `DELETE /v2/users/{userId}/aliases/{alias}`, `DELETE /v2/users/{userId}`. |

## Switch one client at a time

These entry points require packages built from source. Until 2.1.0 is
published, `npm install` gets v2-only `@camelai/run` and `@camelai/camelrun`
(2.0.1), and `pip install camelai-run` gets v2-only 2.0.0.

The default TypeScript and Python clients and existing CLI commands keep their
v2 behavior. Each example resumes the same session by key.
Set `CAMELRUN_API_KEY` and point
`CAMELRUN_URL` at a server that supports v3.

### [TypeScript](../../v2/sdk/README.md)

```ts
import { CamelRunV3 } from "@camelai/run/v3";

const client = new CamelRunV3();
const session = await client.sessions.get("ticket-41");
const run = await client.runs.start(session.id, { prompt: "Continue", wait: true });
console.log(run.status, run.text);
```

### [Python](../../v2/sdk-python/README.md)

```python
import os
from camelai_run.v3 import CamelRun

with CamelRun(base_url=os.environ["CAMELRUN_URL"]) as client:
    session = client.get_session("ticket-41")
    run = client.start_run(session["id"], "Continue", wait=True)
    print(run["status"], run.get("text"))
```

For async code, import `AsyncCamelRun` from the same module, use `async with`
and await each operation.

### [CLI](../../packages/cli/README.md)

```sh
camelrun v3 sessions get ticket-41
camelrun v3 sessions run ticket-41 "Continue" --stream
camelrun v3 sessions history ticket-41 --limit 20 --all --json
```

To start fresh, `camelrun v3 sessions create --key new-ticket` also creates an
Untitled agent. Reuse the key when retrying creation. Existing `--data`, `--config`
and `--query` calls still work. Use `--json` to keep machine-readable output on
a terminal. See the [tool-to-command table](cli-parity.md).
