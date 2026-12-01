# @camelai/run

TypeScript SDK for camelRun v2. Create durable agents by key, run prompts, stream events, and serve tools from your own process. Requires Node.js 22.21 or later for the examples below.

## Install and run

Create a `cr_live_…` API key in the [camelRun console](https://run.camelai.com/console/tokens) and set `CAMELRUN_API_KEY` in your server environment.

```sh
npm install @camelai/run
```

Save this as `quickstart.mjs` and run `node quickstart.mjs`.

```js
import { CamelRun } from "@camelai/run";

const apiKey = process.env.CAMELRUN_API_KEY;
if (!apiKey) throw new Error("Set CAMELRUN_API_KEY");

const client = new CamelRun({ apiKey });
try {
  const agent = await client.agents.upsert("quickstart", {
    model: "azure/gpt-6-luna",
    instructions: "Reply in one sentence.",
  });
  const run = await agent.run("How does a durable agent remember a conversation?");
  console.log(run.status, run.text);
} finally {
  client.close();
}
```

The client defaults to `https://run.camelai.com`. Pass `baseUrl` as the server origin for self-hosting. An upsert reuses the agent and its conversation when you pass the same key. The example uses the starter-credit model. To select another model, see the [model catalog and provider keys](https://camelai.com/docs/camelrun/models-and-keys).

## Local tools and streaming

Add `defineTool` to the import above and replace the code inside `try` with the following. The SDK serves your tool over a WebSocket for as long as the client is open.

```js
const lookupOrder = defineTool({
  name: "lookup_order",
  description: "Look up a demo order by ID",
  parameters: {
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
  },
  execute: ({ id }) => ({ id, status: "shipped" }),
});

const agent = await client.agents.upsert("order-demo", {
  model: "azure/gpt-6-luna",
  instructions: "Use lookup_order to answer questions about orders.",
  tools: [lookupOrder],
});
const stream = agent.stream("What is the status of order 42?");
for await (const event of stream) console.log(event.type, event.data);
const run = await stream.result;
console.log(run.status, run.text);
```

Use `agent.run(prompt, { wait: false })` and `agent.getRun(run.id)` when you want to check the result later. See the [camelRun documentation](https://camelai.com/docs/camelrun/overview) for authentication, events, and the REST API.
