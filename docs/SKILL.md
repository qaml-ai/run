---
name: camelrun
description: Set up a durable camelRun v2 agent, run a first prompt, and verify its reply. Use when integrating camelRun into a project or trying it through Hosted MCP.
---

# Set up camelRun v2

The API is `https://run.camelai.com/v2`. An agent has a stable key, instructions, conversation history, and optional tools and workspace files. Reusing its key continues the same conversation.

## Pick a connection

- For an existing Hosted MCP connection, call `whoami` to verify the account. Otherwise, connect an MCP client to `https://run.camelai.com/mcp` and sign in. For example, run `codex mcp add camelrun --url https://run.camelai.com/mcp`, then `codex mcp login camelrun`.
- For an app or shell, create a `cr_live_…` API key in the [console](https://run.camelai.com/console/api-keys) and set `CAMELRUN_API_KEY` in the server environment. Check for the variable without printing it. Have the user set it if it is missing. Keep it out of source files, client-side code, and chat.

Every new signup receives $1 in starter credit and $5 in infrastructure credit for runs using your own provider key (BYOK). The default model is `azure/gpt-6-luna` (when `model` is omitted or `camelrun/default`, unless overridden in [Models](https://run.camelai.com/console/models)). On our keys, the $1 starter credit covers only `azure/gpt-6-luna`; other models need added balance or BYOK. With your own key for any provider, starter credit (after the infrastructure credit) pays for agent time and VM, so you can try any model without adding credit. On BYOK, the provider bills you for its model calls. camelRun meters active agent time at $0.05 per agent-hour plus VM compute when used. Check the account with `GET /v2/me` and `GET /v2/billing`, or browse the [available models and provider keys](https://camelai.com/docs/camelrun/models-and-keys).

## Create an agent and send a prompt

Choose a key for the job, write a short set of `instructions`, and run a representative prompt. Use `azure/gpt-6-luna` to try the starter credit. Keep the key for follow-up prompts and check the returned `status` and `text` before reporting success.

Set `runLimits` on the account or agent, or pass `spendLimitUsd` and `maxOutputTokens` on one run. Guards stop stalled streams and repeated tool calls. Set an individual limit to `null` to opt out.

### HTTP

```sh
API=https://run.camelai.com/v2
curl --fail-with-body -sS -X PUT "$API/agents/quickstart" \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H 'Content-Type: application/json' \
  -d '{"model":"azure/gpt-6-luna","instructions":"Answer in one sentence."}'
curl --fail-with-body -sS "$API/agents/quickstart/runs" \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H 'Content-Type: application/json' \
  -d '{"prompt":"What is a durable agent?"}'
```

The run request waits by default. For async work, pass `"wait": false` and fetch `GET /v2/agents/quickstart/runs/:runId` using the returned `id`. For a one-off prompt with no retained conversation, use `POST /v2/runs`.

### TypeScript

Install the v2 SDK with `npm install @camelai/run@^2`. Run this as an ES module on Node.js 22.21 or later.

```js
import { CamelRun } from "@camelai/run";

const apiKey = process.env.CAMELRUN_API_KEY;
if (!apiKey) throw new Error("Set CAMELRUN_API_KEY");
const client = new CamelRun({ apiKey });
try {
  const agent = await client.agents.upsert("quickstart", {
    model: "azure/gpt-6-luna",
    instructions: "Answer in one sentence.",
  });
  const run = await agent.run("What is a durable agent?");
  console.log(run.status, run.text);
} finally {
  client.close();
}
```

Use `defineTool` for a tool that runs in your process and `agent.stream(prompt)` for streaming. [TypeScript SDK guide](https://camelai.com/docs/camelrun/sdks)

### Python

Install the v2 Python SDK with `pip install "camelai-run>=2"` (Python 3.10 or later). It reads `CAMELRUN_API_KEY`.

```python
from camelai_run import CamelRun

with CamelRun() as client:
    agent = client.agents.upsert("quickstart", model="azure/gpt-6-luna", instructions="Answer in one sentence.")
    run = agent.run("What is a durable agent?")
    print(run["status"], run["text"])
```

`AsyncCamelRun` is the asyncio client. Tools that run in your process are TypeScript-only for now. From a terminal:
`npx @camelai/camelrun@^2 run quickstart "Hello"`.

### Hosted MCP

First time: `start_agent({ key: "quickstart", message: "What is a durable agent?" })` creates the agent (defaulting to `azure/gpt-6-luna`, covered by the $1 starter credit) and returns its first reply in one call. Other models need added balance or BYOK. Step by step:

1. `upsert_agent({ key: "quickstart", model: "azure/gpt-6-luna", instructions: "Answer in one sentence." })`
2. `send_message({ agent: "quickstart", message: "What is a durable agent?" })`
3. Runs queue automatically at the account's runs-per-minute or busy-agent limit. Hosted MCP waits up to 45 s per call. If `send_message` or `get_run` returns `status: "queued"` (with `queuedAt`, `queuePosition` and a `Queued.` hint) or `status: "running"`, poll `task_status({ taskId, cursor })` or `get_run({ agent: "quickstart", runId, cursor, waitSeconds: 45 })` until the run settles. For tool and workflow details, call `read_docs({ topic: "mcp" })`.

## Compatibility APIs

- Claude Managed Agents uses `https://run.camelai.com/anthropic/v1/*`. Set `baseURL: "https://run.camelai.com/anthropic"` in the Anthropic SDK, which adds `/v1` itself.
- OpenAI Agents uses `https://run.camelai.com/openai/v1/*`. Set `baseURL: "https://run.camelai.com/openai/v1"` in the OpenAI SDK.

Both accept a camelRun tenant API key. On starter-credit accounts, pass `model: "azure/gpt-6-luna"` (not `claude-*` or `gpt-*`) when creating compatibility agents/sessions until you add credits or a BYOK key. [camelRun v2 overview](https://camelai.com/docs/camelrun/overview) · [v1-to-v2 migration guide](https://camelai.com/docs/camelrun/v1-to-v2)
