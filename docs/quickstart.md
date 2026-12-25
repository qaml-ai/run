# Quickstart

In a few minutes you'll have an agent running on camelRun v2 that calls a tool
in your own process and answers you. The runtime keeps the agent's model loop,
history and files. Your tools stay in your code, with your credentials.

This page covers the v2 API at `https://run.camelai.com/v2` and its clients:
`@camelai/run` 2.x (npm), `camelai-run` 2.x (PyPI) and the `@camelai/camelrun`
2.x CLI. The v1 API (`/v1`, and the 0.x releases of those packages) was retired
on 2026-11-21 and answers `410 V1_OPERATION_RETIRED`.

**Through MCP.** Connect a coding agent to the hosted MCP server. Signing in
creates your account:

```sh
claude mcp add --scope user --transport http camelrun https://run.camelai.com/mcp   # then /mcp in Claude Code
codex mcp add camelrun --url https://run.camelai.com/mcp && codex mcp login camelrun
```

In Claude, or ChatGPT on a Business, Enterprise or Edu plan, add `https://run.camelai.com/mcp` as a custom
connector and sign in. The console's Get started page walks through each tool.

## 1. Get an API key

Sign in to the console at <https://run.camelai.com/console/api-keys> and create an API
key, then export it:

```sh
export CAMELRUN_API_KEY=cr_live_...
```

The key can create and control every agent in your account. Keep it on your
server and never ship it to a browser. To give a browser access, use the
agent's own token instead (see [Concepts](concepts.md#agents-are-durable-and-keyed)).

## 2. Run an agent with curl

```sh
BASE=https://run.camelai.com; AUTH="Authorization: Bearer $CAMELRUN_API_KEY"

# PUT upserts by key: the same key is the same agent, with its history, every time.
curl -s -X PUT $BASE/v2/agents/quickstart -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"model":"azure/gpt-6-luna","instructions":"You are a concise assistant."}'

# The request waits by default.
curl -s $BASE/v2/agents/quickstart/runs -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"prompt":"Write a haiku about durable agents."}' | jq -r .text
```

The default model is `azure/gpt-6-luna` (when `model` is omitted or `camelrun/default`, unless overridden via `PATCH /v2/settings`). New accounts receive **$1 in free starter credit** — which on platform keys covers only `azure/gpt-6-luna` — plus **$5 in infrastructure credit** for BYOK runs. Other models (including `claude-*` and `gpt-*` on the compatibility APIs, where starter-credit accounts must pass `model: "azure/gpt-6-luna"`) need added balance at [Billing](https://run.camelai.com/console/settings/billing) or your own provider key (BYOK, where starter credit still covers agent time and VM compute for any model). To choose another model, list the available models and pass an `id` as `model` in the upsert:

```sh
curl -s "$BASE/v2/models?available=true" -H "$AUTH" | jq -r '.[].id'
```

## 3. Add a tool in your process (TypeScript)

Install the v2 TypeScript SDK (`CamelRun`) and use Node.js 22.21 or later.

```sh
npm install @camelai/run@^2
```

`@camelai/run` 2.x speaks `/v2`. The 0.x releases were the retired v1 client.

Save this as `quickstart.mjs` and run `node quickstart.mjs`.

```js
import { CamelRun, defineTool } from "@camelai/run";

const apiKey = process.env.CAMELRUN_API_KEY;
if (!apiKey) throw new Error("Set CAMELRUN_API_KEY");
const client = new CamelRun({ apiKey });

// A local tool runs here, in your process. The SDK serves it over the agent's WebSocket.
const weather = defineTool({
  name: "weather",
  description: "Today's weather in a city",
  parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  execute: ({ city }) => ({ city, forecast: "sunny", highC: 24 }),
});

try {
  const agent = await client.agents.upsert("quickstart-weather", {
    model: "azure/gpt-6-luna",
    instructions: "Use the weather tool to answer questions about the weather.",
    tools: [weather],
  });
  const run = await agent.run("Should I bring an umbrella in Lisbon today?");
  console.log(run.status, run.text);
} finally {
  client.close();
}
```

### The same in Python

```sh
pip install camelai-run
```

```python
from camelai_run import CamelRun

with CamelRun() as client:  # reads CAMELRUN_API_KEY
    agent = client.agents.upsert("quickstart", model="azure/gpt-6-luna", instructions="You are a concise assistant.")
    run = agent.run("Write a haiku about durable agents.")
    print(run["status"], run["text"])
```

The Python SDK covers agents, runs, streaming, history, decisions and webhook
verification (`AsyncCamelRun` for asyncio); tools that run in your process are
TypeScript-only for now. From a terminal: `npx @camelai/camelrun run quickstart "Hello"`.

## 4. Stream it

`run()` waits for the whole run. To watch it as it happens, read the agent's
events, either over SSE or from the SDK:

```sh
curl -N "$BASE/v2/agents/quickstart/events?after=0" -H "$AUTH" -H "Accept: text/event-stream"
```

```ts
const stream = agent.stream("Now one about forks.");
for await (const event of stream) {
  // A UI can replace its preview with stream.text on each text_delta or text_reset.
  if (event.type === "tool_call_start") console.error("Using a tool…");
}
console.log((await stream.result).text);
```

The run record is the source of truth, and events are for display. Fetch a run
again with `GET /v2/agents/quickstart/runs/:runId`.

## What just happened

- `PUT /v2/agents/quickstart` created a keyed agent, or found the existing one
  and brought it to this configuration. It lives until you delete it
  (`DELETE /v2/agents/quickstart`), so running again continues the same
  conversation.
- Because the agent has a local tool, your process served it. The runtime sent
  a `tool_call` over the WebSocket the SDK holds, and the SDK answered with a
  `tool_result`. Tools can also be HTTPS webhooks (`url`) or MCP servers. See
  [Concepts](concepts.md#tools-where-they-run).
- The run record has `status` (`queued`, `running`, `input_required`,
  `completed`, `failed` or `cancelled`), plus `text`, `output`, `toolCalls`,
  `filesChanged`, `usage` and `error`.

Need one answer per input with nothing to remember? Skip the agent:
`POST /v2/runs` (`client.runs`) is one stateless call.

Next: [Concepts](concepts.md), then the [v2 API reference](../v2/docs/API_V2.md).
