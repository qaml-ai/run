# Moving from v2 to v3

You can migrate one integration at a time. Both APIs use the same tenant, history,
files, billing and keys. Keep calling v2 until you change how the client addresses
agents and sessions. A simple path prefix replacement would target the wrong objects.

| v2 | v3 |
| --- | --- |
| Definition at `/v2/definitions/{slug}` | Agent at `/v3/agents/{idOrSlug}` |
| Agent at `/v2/agents/{idOrKey}` | Session at `/v3/sessions/{idOrKey}` |
| `PUT /v2/definitions/help` | `POST /v3/agents` with `slug: "help"` to create. Use `PUT` to replace or `PATCH` to edit the agent. |
| `PUT /v2/agents/ticket-41` with `definition: "help"` | `POST /v3/sessions` with `{"key":"ticket-41","agent":"help"}` to create |
| `POST /v2/agents/ticket-41/runs` | `POST /v3/sessions/ticket-41/runs` or `/messages` |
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

## Switch one client at a time

These entry points require packages built from this branch. The default TypeScript
and Python clients and existing CLI commands keep their v2 behavior. Each example
below resumes the same session by key. Set `CAMELRUN_API_KEY` and point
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
