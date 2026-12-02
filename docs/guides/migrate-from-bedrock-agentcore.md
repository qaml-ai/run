# Migrate from AWS Bedrock AgentCore

AgentCore and camelRun put the agent in different places. On AgentCore Runtime, you ship the agent loop yourself, as
a container or a code package, and AWS runs it in a microVM per session. In camelRun, the runtime owns the loop,
along with the history and files. You declare the agent (model, instructions, tools) and start runs.

A migration therefore has three parts:

1. Turn your agent code into a camelRun **definition**: instructions plus tools.
2. Run the **importer** to copy what can be copied: configs, memory, sessions with history and MCP servers.
3. Point any code that still uses **AgentCore Memory** at camelRun. It works unchanged with the AWS SDK.

The API details and the full coverage matrix are in
[v2/docs/compat/agentcore.md](../../v2/docs/compat/agentcore.md).

## What maps to what

| AgentCore | camelRun |
|---|---|
| Runtime (your container, `InvokeAgentRuntime`) | a keyed agent (`PUT /v2/agents/:key`) built from a definition; `POST /v2/agents/:key/runs` (streaming via `GET /v2/agents/:key/events`) |
| `runtimeSessionId` | the agent key: one keyed agent per conversation keeps its own history and files |
| `X-Amzn-Bedrock-AgentCore-Runtime-User-Id` | `actor` on the run |
| Harness (managed loop) | a definition: model, instructions, `mcpServers`, `builtins` |
| Gateway (MCP targets) | `mcpServers` on the agent or definition |
| Gateway Lambda / OpenAPI / Smithy targets | webhook tools (a custom tool with a `url`) or an MCP server you host |
| Memory, short-term events | the agent's own history (automatic), or the AgentCore Memory API on camelRun |
| Memory, long-term records | the AgentCore Memory API on camelRun; a skill for shared notes; [dreaming](dreaming.md) writes `/workspace/MEMORY.md` |
| Identity (OAuth and API-key credential providers) | [provider keys](models-and-keys.md) for model keys, MCP `headers` or MCP OAuth for tool credentials, and camelRun's tool identity (signed JWTs, `GET /v2/.well-known/jwks.json`) for your own MCP servers (`auth: { type: "runtime" }`; webhook tools are not signed: put a secret in their `headers`) |
| Code Interpreter | the `bash`, `files` and `codemode` builtins (a workspace per agent) |
| Browser | the `browser` builtin |
| Observability (CloudWatch, OTEL) | run records, the events stream, `GET /v2/usage` and webhooks |
| Inbound JWT authorizer | camelRun API keys, agent tokens or OAuth; your backend authenticates end users and passes `actor` |

## 1. Turn the agent code into a definition

A typical AgentCore agent, written with Strands:

```python
app = BedrockAgentCoreApp()
agent = Agent(model="us.anthropic.claude-sonnet-4-5-v1:0",
              system_prompt="You are Acme support. Be brief.",
              tools=[lookup_order])

@app.entrypoint
def invoke(payload):
    return {"result": agent(payload["prompt"]).message}
```

The camelRun version is a definition:

```sh
curl -X PUT https://run.camelai.com/v2/definitions/support \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" \
  -d '{
    "model": "anthropic/claude-sonnet-4.5",
    "instructions": "You are Acme support. Be brief.",
    "tools": [{
      "name": "lookup_order",
      "description": "Look up an order by id",
      "parameters": {"type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"]},
      "url": "https://api.acme.example/camelrun/lookup_order"
    }]
  }'
```

The rest of the code moves like this:

- **Tools.** Each `@tool` function becomes either a webhook tool (camelRun POSTs the arguments to your URL) or an
  SDK-attached tool answered over the agent's WebSocket. Tools you already serve over MCP become `mcpServers`
  entries. See [tools](tools.md).
- **Custom loop logic** (routing, guardrails, retries) becomes instructions, tools with `requiresApproval`,
  [structured output](structured-output.md), [workflows](workflows.md) or [delegation](multi-agent.md).

The app then calls camelRun instead of `invoke_agent_runtime`:

```python
# before
client.invoke_agent_runtime(agentRuntimeArn=ARN, runtimeSessionId=session_id,
                            payload=json.dumps({"prompt": text}))
# after: one keyed agent per conversation
requests.put(f"{BASE}/v2/agents/support-{session_id}", headers=H, json={"definition": "support"})
requests.post(f"{BASE}/v2/agents/support-{session_id}/runs", headers=H,
              json={"prompt": text, "actor": user_id, "wait": True}).json()["text"]
```

Unlike an AgentCore session, the conversation survives idle time. There is no 15-minute idle stop and no 8-hour cap.

## 2. Run the importer

The importer reads your AgentCore account and writes into the camelRun account that calls it.

**Credentials.** Give it an STS session, never long-term keys on their own:

```sh
aws sts assume-role --role-arn arn:aws:iam::123456789012:role/camelrun-import \
  --role-session-name camelrun-import --duration-seconds 900
```

The role needs read access only. The actions used are:

- `bedrock-agentcore:ListAgentRuntimes`, `GetAgentRuntime`, `ListHarnesses`, `GetHarness`, `ListGateways`,
  `GetGateway`, `ListGatewayTargets`, `GetGatewayTarget`, `ListMemories`, `GetMemory`
- `bedrock-agentcore:ListActors`, `ListSessions`, `ListEvents`, `ListMemoryRecords`

Long-term keys are accepted only together with `assumeRole`. The importer then uses them for a single 15-minute
`AssumeRole` call and nothing else.

**Request.** Start with a dry run:

```sh
curl -X POST https://run.camelai.com/v2/import/agentcore \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" \
  -d '{
    "region": "us-east-1",
    "credentials": {"accessKeyId": "ASIA...", "secretAccessKey": "...", "sessionToken": "..."},
    "modelMap": {"us.anthropic.claude-sonnet-4-5-v1:0": "anthropic/claude-sonnet-4.5"},
    "sessionDefinition": "agentcore-support-agent",
    "dryRun": true
  }'
```

Options:

| Field | Meaning |
|---|---|
| `include` | `{runtimes, harnesses, memories, gateways}`: `true` (default), `false`, or a list of ids or names |
| `modelMap` | AWS model id to camelRun model id. A resource whose model is not in it uses `defaultModel` when you pass one, else it is not imported (`agentcore_model_unmapped` in `errors`) |
| `defaultModel` | the model for resources whose AWS model `modelMap` lacks |
| `placeholderInstructions` | `true` imports a resource that declares no system prompt with placeholder instructions; otherwise it is not imported (`agentcore_instructions_missing`) |
| `sessionDefinition` | the definition that owns imported memory sessions (default: the only imported definition) |
| `sessions` | `false` to skip creating session agents |
| `copyMcpHeaders` | copy harness MCP headers (they often hold API keys); off by default |
| `limits` | `sessions` (200), `eventsPerSession` (1000), `records` (5000), `pages` (50) |
| `dryRun` | read and report, write nothing |

**What it creates:**

- A definition `agentcore-<runtime name>` per runtime and `agentcore-harness-<name>` per harness. A runtime's model
  and instructions are read from `MODEL_ID`- and `SYSTEM_PROMPT`-style environment variables when they exist. Other
  variable names are listed, and their values are never copied.
- Gateway `mcpServer` targets as MCP servers on every imported definition.
- Each memory, with the same id, in camelRun's AgentCore Memory API: events (ids kept) and long-term records.
- One keyed agent per memory session, `agentcore.<memory name>.<hash>`, with the conversation as history. The hash
  covers the memory's full ARN (account, region, memory id), the actor and the session, so two AWS accounts or regions
  never share an agent. It understands the Strands session-manager format, including tool calls.
- A skill `agentcore/memory-<name>-<digest>` (the digest identifies the source memory) with the long-term records as notes, one file per namespace. It is not attached
  to any agent, because the records of all your users share it. Attach it only where that is acceptable.

The import is idempotent: run it again and sessions already imported are left alone.

**The report.** The response lists what was created and what needs you:

- `cannotMove`: the container or code, Lambda/OpenAPI/Smithy gateway targets, inline function tools, Policy,
  interceptors and hooks, Identity secrets, runtime session state, CloudWatch data.
- `manualSteps`: models without a mapping, environment variables to re-enter as provider keys or MCP headers,
  credentials for MCP targets, JWT authorizers.
- `errors`: per resource, with AWS error types. One failure does not stop the rest.
- `truncated`: what was cut by `limits`, by a size budget, or because AWS repeated a `nextToken`.

The credentials are used only during the request. They are never stored, logged or returned, and the importer talks
only to `https://*.amazonaws.com`.

## 3. Keep using AgentCore Memory from your code

If code that stays (a webhook tool, a backend, a Strands agent you still run yourself) uses AgentCore Memory, point
the SDK at camelRun. Mint an access key first:

```sh
curl -X POST https://run.camelai.com/v2/agentcore/access-keys \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -d '{"name": "support-backend"}'
# → {"accessKeyId": "CRAK_...", "secretAccessKey": "...", "endpoints": {...}}
```

Then set:

```sh
export AWS_ENDPOINT_URL_BEDROCK_AGENTCORE=https://run.camelai.com/agentcore
export AWS_ENDPOINT_URL_BEDROCK_AGENTCORE_CONTROL=https://run.camelai.com/agentcore/control
export AWS_ACCESS_KEY_ID=CRAK_...  AWS_SECRET_ACCESS_KEY=...  AWS_REGION=us-east-1
```

or pass `endpoint_url=` (boto3) or `endpoint:` (JS v3) together with the credentials.

**What works.** `CreateEvent`, `ListEvents`, `GetEvent`, `DeleteEvent`, `ListActors`, `ListSessions`, the memory
record calls, and `CreateMemory`/`GetMemory`/`ListMemories`/`UpdateMemory`/`DeleteMemory`.

**Scopes.** The key carries the `agentcore:*` scope. Pass `"scopes": ["agentcore:read"]` for a read-only key. Raw
HTTP clients can send `Authorization: Bearer <camelRun API key>` instead of signing.

**Differences from AWS:**

- `RetrieveMemoryRecords` ranks by words in common (full-text search with BM25 and stemming), not by embeddings. It
  searches every record that passes your filters.
- `x-amz-security-token`, presigned URLs and unsigned or streaming payloads are refused: sign the body with a
  camelRun access key.
- camelRun does not run AgentCore's extraction strategies, so new long-term records come only from
  `BatchCreateMemoryRecords`. You can write them yourself, or let camelRun [dreaming](dreaming.md) keep `MEMORY.md`
  per agent.
- Every other AgentCore operation answers `NotImplementedException`, and the message names the camelRun equivalent.

## Things to know

- **Network.** camelRun agents and their sandbox have no egress allowlist and no VPC mode. A tool inside your VPC must
  be reachable over HTTPS, for example as an MCP server with authentication.
- **Signed requests.** SigV4 requests to camelRun are verified with camelRun's keys, not AWS IAM, so IAM policies and
  conditions do not apply. Use scoped keys instead.
