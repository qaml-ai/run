# Moving from OpenAI's Agents API

camelRun serves OpenAI's hosted Agents API (the beta behind `client.beta.agents`) at
`https://run.camelai.com/openai/v1`. Code written against the official `openai` SDK runs on camelRun once you change
two settings:

- **`baseURL`**: `https://run.camelai.com/openai/v1`.
- **The API key**: a camelRun API key (`cr_live_…`). Make one in the [console](https://run.camelai.com/console/api-keys).

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://run.camelai.com/openai/v1",
  apiKey: process.env.CAMELRUN_API_KEY,
});

const agent = await client.beta.agents.create({
  model: "gpt-5.5", // needs added balance or BYOK; pass "azure/gpt-6-luna" on the $1 starter credit
  instructions: "You help with orders.",
  tools: [{
    type: "function",
    name: "lookup_order",
    description: "Look up an order by id",
    parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  }],
});

const session = await client.beta.agents.sessions.create({ agent_id: agent.id, environment: { type: "none" } });
const result = await client.beta.agents.sessions
  .stream(session.id, {
    input: "Where is order 42?",
    toolHandlers: { lookup_order: async ({ id }) => orders.get(id) },
  })
  .finalResult();
console.log(result.output_text);
```

```python
from openai import OpenAI

client = OpenAI(base_url="https://run.camelai.com/openai/v1", api_key=os.environ["CAMELRUN_API_KEY"])
```

## What carries over

The following work as they do at OpenAI:

- **Agents and sessions.** A session copies its agent's configuration when it is created.
- **Input.** `agent.session.input.message` starts a turn. A message sent while a turn runs steers it.
  `agent.session.input.cancel` stops the turn.
- **Function tools.** The session goes to `requires_action`, lists the call in `required_actions`, and waits until you
  send `agent.session.input.tool_result`. The SDK's `toolHandlers` do this for you. A call can wait up to 14 days.
- **The event stream.** `GET …/events` has no replay. It carries turn events, items, text deltas and session status.
  `sessions.create({ stream: true })` works too.
- **History.** `items`, `turns` and `turns/{id}/items` are available.
- **Other parts:**
  - MCP servers over HTTP;
  - `web_search`, `tool_search` and programmatic tool calling;
  - multi-agent (camelRun's `delegate`);
  - structured output (`text.format: json_schema`);
  - `spend_control` budgets in USD;
  - `Idempotency-Key`;
  - automations, on an existing session or creating a new session on each run;
  - artifacts, which are the files a turn changed.

**Models.**

- **Free starter credit:** new accounts include **$1 in starter credit** covering only `azure/gpt-6-luna` on platform
  keys; pass `model: "azure/gpt-6-luna"` (not `gpt-5.5`) until you add credits or a BYOK key.
- An OpenAI model name runs on camelRun's OpenAI route: `gpt-5.5` becomes `openai/gpt-5.5`.
- Any camelRun model id also works as `model`, for example `azure/gpt-6-luna`, `azure/gpt-6.1-terra` or `openrouter/…`.
- Runs are billed to your camelRun credit, or to your own provider key if you added one.
- A model camelRun has no price for fails its turn with `model_price_unknown`.

**Sandbox.** `environment: { type: "openai_hosted" }` gives the agent camelRun's sandbox, with files and a shell. Its
files persist across the session's turns in the session's repository. The session environment's `files` are written
there before the first turn: inline (`{ type: "inline", path: "/workspace/…", data: "<base64>" }`) or uploaded
(`{ type: "file_id", file_id: "file-…", path: "/workspace/…" }`). Between turns,
`client.beta.agents.environments.files.create(session.environment.id, …)` (or `.upload`) writes one more file, and
`.list` lists the workspace's files.

**Files.** `client.files.create({ file, purpose: "user_data" })` (or `"vision"`, `"assistants"`) uploads a file to
camelRun, and `retrieve`, `list`, `content` and `delete` work as at OpenAI. Uploads are up to 20 MiB each.

**Images.** `input_image` parts with a data URL, an https URL or a `file_id` reach the model, in a session's first
input, in later messages and in function tool outputs.

**Delegation.** With `multi_agent: { enabled: true }`, each child the agent delegates to is a subagent:
`sessions.subagents.list`, its items and turns work, and the session's items show `create_subagent_call` and
`agent_message`. The session stream announces each one (`agent.session.subagent.created`) and carries its own turns
and items (`turn.subagent_id` set); `sessions.stream` still ends on the root turn. `sessions.traces.list` returns an
OTLP trace per finished turn.

## What is different

- **Network policies are enforced, as an allowlist.** `network.access: "disabled"` gives the session no egress, and
  `"restricted"` with `allowed_domains` lets it reach only those hosts (`*.example.com` for subdomains). The same
  hosts bound `web_search` and `web_fetch`. `blocked_domains` (a denylist) is rejected with a 400. See
  "Network policy" in `v2/docs/compat/openai-agents.md`.
- **Vaults hold `static_bearer`, `mcp_oauth` and `environment_variable` credentials.** `client.beta.agents.vaults` and its
  `credentials` work, and a session's `vault_ids` sends each MCP credential to the MCP tool whose
  `server_url` it is bound to (or the one its `credential_id` names). An `environment_variable` credential is a
  placeholder in the sandbox that camelRun's egress gateway replaces with the secret in HTTPS request headers to its
  `allowed_hosts`, as OpenAI's proxy does. A stored environment's `vault_ids` (up to 10) apply to every session created
  from it. You can
  also put an MCP server's credential in the tool itself: `transport: { type: "http", server_url, authorization:
  "<token>" }` or `headers`. camelRun encrypts it and never returns it: reads show `"[redacted]"`. Model keys belong
  in camelRun provider keys.
- **Not supported (400):**
  - files on stored environments before a session uses them, skills and plugins (also in templates);
  - self-hosted environments;
  - computer use;
  - stdio MCP servers;
  - `review: "auto_review"`.
- **Absent:** reasoning items are not produced. Trace spans use OpenTelemetry's GenAI attributes, not OpenAI's.
- **No Terraform provider for this API.** To manage camelRun as code, use camelRun's own provider
  (`qaml-ai/camelrun`) against the native API; see [Terraform](terraform.md).

Every error has OpenAI's shape (`{ error: { message, type, code, param } }`), so the SDK's error classes work as
before. The full list is in `v2/docs/compat/openai-agents.md`.

## Bring your data

`POST /openai/v1/_camelrun/import` copies your Files API files, agents, sessions (with their history), artifacts and
automations from OpenAI to camelRun, with the same ids. Your code keeps working against the ids it stored.

```sh
curl -s https://run.camelai.com/openai/v1/_camelrun/import \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" \
  -d "{\"openai_api_key\": \"$OPENAI_API_KEY\", \"dry_run\": true}"
```

- **Start with `"dry_run": true`.** It lists what would be copied, and writes nothing.
- **Narrow it down** with `session_ids`, `max_sessions` (default 100) and `include` (`{ "artifacts": false }`, …).
  Pass `project` for a project key.
- **Imported sessions continue.** The next message picks up from the imported history. A session that was mid-turn
  is imported idle.
- **Secrets stay at OpenAI.**
  - `vaults` lists each credential by name, with `needs_reentry: true`.
  - `needs_reentry` lists the MCP servers whose credentials you need to set again.
  - `warnings` lists what was dropped: unsupported tools and network policies.
- **Assistants API data** (threads, assistants) cannot be imported: that API was shut down on 2026-08-26.

**Your OpenAI key:**

- It is used for this one request and sent only to `https://api.openai.com`.
- camelRun never stores, logs or returns it.
- Revoke it when the import is done if you made it for the import.
