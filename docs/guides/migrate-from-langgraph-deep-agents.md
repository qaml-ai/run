# Migrating from LangGraph Deep Agents

A Deep Agent is code: `create_deep_agent(...)` with your Python tools and middleware, deployed as a LangGraph graph
on LangSmith Deployment (Agent Server). camelRun does not run LangGraph graphs. It runs its own agent loop, configured
by data: a [definition](definitions.md) with a model, instructions, builtins, MCP servers and skills. So a migration
has two parts:

1. **Move the data.** `POST /v2/import/langgraph` reads your Agent Server and creates camelRun definitions, agents with
   their history and files, a store repo and schedules. It reports what it could not move.
2. **Move the code.** Your custom Python tools become webhook tools, MCP tools or SDK tools. Graph code and middleware
   do not come over; most Deep Agents middleware has a camelRun builtin instead.

## How the concepts map

| Deep Agents | camelRun |
| --- | --- |
| `create_deep_agent(model=, system_prompt=)` | A definition with `model` and `instructions`. `anthropic:claude-sonnet-5-5` becomes `anthropic/claude-sonnet-5-5`. Use `modelMap` for older ids. |
| A thread (`thread_id`) and its checkpoints | A keyed agent (`lg-<thread_id>`). Its history is the thread's `messages`; there are no checkpoints to time-travel to, but `POST /v2/agents/:key/fork` forks at a message (`atSeq`) |
| Virtual filesystem (`ls`, `read_file`, `write_file`, `edit_file`, `glob`, `grep`, `delete`) and `state["files"]` | The agent's camelFS repo and the `files` builtin (`read`, `write`, `edit`, `list_files`, `grep_files`, `delete_file`). `/notes.md` is `notes.md` in the repo, `/workspace/notes.md` in a shell |
| `execute` with a sandbox backend | The `bash` builtin: a Linux workspace on the same repo. It has **no egress allowlist**: commands can reach the public internet. Add it with `"builtins": ["bash"]` |
| `write_todos` and `state["todos"]` | No todo tool. The importer writes the todos to `TODOS.md` and the instructions tell the model to keep its plan there |
| `task` subagents (`subagents=[...]`, general-purpose by default) | The `delegate` builtin. Each named subagent becomes a definition `lg-<assistant>--<name>`; the instructions list them, and the model passes the slug as `definition`. A child agent has its own repo unless it forks the parent's (`forkRepo`) |
| `interrupt_on={"tool": True}` (human in the loop) | `approvalRequired` on the definition, set by the importer. Builtins map to the camelRun tools that do the work: `ls` and `glob` to `list_files`, `grep` to `grep_files`, `read_file` to `read`, `write_file` and `edit_file` to `write` or `edit` plus `apply_patch`, `delete_file`, `repo_restore` and `repo_checkpoint`, `delete` to `delete_file`, `execute` to `bash`, `task` to `delegate` and `spawn_agent`. Any other name is kept, so a replacement tool with the same name is gated (an MCP tool is named `server__tool`: rename the entry). The run stops `input_required`; answer with `POST /v2/agents/:key/inputs/:inputId` `{ "approved": true }`. Decisions are approve or decline: there is no `edit` or `respond`. `write_todos` is not mapped (todos are `TODOS.md`), and delegated subagent runs do not stop for approval |
| `memory=["/AGENTS.md"]` | The file is copied into the repo and the instructions tell the model to read and update it |
| `skills=["/skills/"]` (`SKILL.md` folders) | camelRun skills, uploaded with `PUT /v2/skills/:slug`. Folders in the thread's files are copied to `.agents/skills/<name>/` as plain files; camelRun does not load repo-local skills, so upload each one to use it |
| MCP tools (`langchain-mcp-adapters`) | `mcpServers` on the definition. Remote (https) servers only; stdio servers must be deployed behind a URL |
| The store (`/store/items`, namespaces) | A `langgraph-store` repo with one JSON file per namespace (`store/<label>/<label>.json`). No vector search and no TTLs |
| Crons (`/runs/crons`) | Agent schedules (`POST /v2/agents/:key/schedules`), with the cron expression and time zone. A stateless cron runs on one agent (`lg-cron-<cron_id>`) that keeps its history; `end_time` is not imported |
| `langgraph-sdk` clients (`client.runs.stream(...)`) | The camelRun API and SDK: `POST /v2/agents/:key/runs`, events over SSE or WebSocket. camelRun does not serve the Agent Server API |

## Rewriting a custom Python tool

Deep Agents:

```python
from deepagents import create_deep_agent

def lookup_order(order_id: str) -> dict:
    """Look up an order by id."""
    return orders.get(order_id)

agent = create_deep_agent(
    model="anthropic:claude-sonnet-5-5",
    tools=[lookup_order],
    system_prompt="You help with orders.",
    interrupt_on={"lookup_order": True},
)
```

The importer already puts `lookup_order` in the definition's `approvalRequired`, so the tool that replaces it, under
the same name, waits for approval. `"requiresApproval": true` on the tool does the same for one tool.

camelRun, as a **webhook tool**: keep the function, serve it over HTTPS, and name its URL on the agent.

```python
# Your server. camelRun POSTs {"callId", "agentId", "runId", "name", "args"}; the JSON you return is the result.
@app.post("/tools/lookup_order")
def lookup_order_tool(body: dict):
    return orders.get(body["args"]["order_id"])
```

```sh
curl -X PUT https://run.camelai.com/v2/agents/lg-<thread_id> \
  -H "Authorization: Bearer $CAMELRUN_KEY" -H "Content-Type: application/json" \
  -d '{
    "tools": [{
      "name": "lookup_order",
      "description": "Look up an order by id.",
      "parameters": {"type": "object", "properties": {"order_id": {"type": "string"}}, "required": ["order_id"]},
      "url": "https://tools.example.com/tools/lookup_order",
      "requiresApproval": true
    }]
  }'
```

Put the same `tools` on the definition (`PUT /v2/definitions/lg-<assistant_id>`) to give every imported thread the
tool. Webhook URLs must be public https; camelRun does not follow redirects. Webhook calls are not signed (only MCP
servers with `auth: { type: "runtime" }` get the signed tool identity): put a secret in the tool's `headers`. See
[tools](tools.md) for async (`202`) tools and limits.

The other two options:

- **MCP**: if the tools already sit behind an MCP server, add it to `mcpServers` instead of listing each tool.
- **SDK tools**: the TypeScript SDK serves a tool from your process over the agent's WebSocket
  (`defineTool({ name, parameters, requiresApproval, execute })`). The process must stay connected while runs call it.

## Running the importer

```sh
curl -X POST https://run.camelai.com/v2/import/langgraph \
  -H "Authorization: Bearer $CAMELRUN_KEY" -H "Content-Type: application/json" \
  -d '{
    "url": "https://my-deployment.us.langgraph.app",
    "apiKey": "'"$LANGSMITH_API_KEY"'",
    "dryRun": true,
    "modelMap": {"anthropic:claude-sonnet-4-5": "anthropic/claude-sonnet-5-5"}
  }'
```

- `url` and `apiKey`: your deployment's URL and a LangSmith API key that can read it. The key is used for this
  request only. It is sent as `x-api-key` and never stored, logged or returned.
- The URL must be public https, without credentials, a query or a fragment. Private, loopback, link-local and
  metadata addresses and internal hostnames are refused, and redirects are not followed.
- `dryRun: true` reads everything and reports the plan without writing. Run it first.
- `threads: { "limit": 25, "offset": 0 }` imports a page of threads (at most 100 per call). When the report has
  `next`, call again with `threads: next.threads`. The store and crons come with the first page only, unless
  `include` says otherwise.
- `include: { "assistants", "threads", "store", "crons" }` turns parts on or off.
- `modelMap` and `defaultModel` set models. An assistant that names no model is imported only with `defaultModel`;
  otherwise it, its threads and crons are skipped and the report says `langgraph_model_missing`. `builtins` adds
  builtins (for example `["bash", "web_search"]`) to every imported definition; `prefix` (default `lg-`) prefixes
  slugs and agent keys.
- The call needs a tenant API key (`cr_live_...`). Everything it writes is in your tenant and goes through the same
  `/v2` routes, quotas and limits as your own calls. A rerun skips threads already imported: it does not read them
  from the source again or write to their agent or repo, so edits you made to a workspace after the import stay. A
  thread whose import was interrupted is finished on the rerun, with only the steps it had not done. If you delete an
  imported agent, a rerun imports its thread again.

The report lists what was imported (`imported.definitions`, `imported.agents`, `imported.store`,
`imported.schedules`) and two lists to read:

- `actionRequired`: graph code, custom tools to rewrite, skills to upload, MCP servers without an https URL.
- `notImported`: graphs whose state has no `messages` (not a Deep Agent), custom state keys, what an imported
  `interrupt_on` cannot do (`edit` and `respond` decisions, `write_todos`, subagents), pending interrupts
  (the open tool call gets an error result), dropped system messages and non-text content blocks, files over the
  limits or with unsafe paths, crons whose thread was not imported.

Limits per thread: 5,000 messages (8 MiB), 1,000 files, 4 MiB per file and 16 MiB in all. The store import stops at
5,000 items or 16 MiB. One call makes at most 600 requests to your deployment.

After the import, add your rewritten tools, then run an imported thread:

```sh
curl -X POST https://run.camelai.com/v2/agents/lg-<thread_id>/runs \
  -H "Authorization: Bearer $CAMELRUN_KEY" -H "Content-Type: application/json" \
  -d '{"prompt": "Pick up where we left off", "wait": true}'
```
