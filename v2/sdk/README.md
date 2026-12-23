# @camelai/run

The TypeScript SDK for [camelRun](https://run.camelai.com) v2: durable keyed agents, runs, streaming, history,
stateless runs, decisions and webhooks. No dependencies. ESM and CommonJS, with types. Node 22+, Bun, Deno,
browsers and Workers (anything with `fetch`; local tools need a `WebSocket`).

```sh
npm install @camelai/run
```

> **2.x defaults to the v2 API (`/v2`).** `@camelai/run` 0.x was the v1 client. The v1 API was retired on 2026-11-21 and
> answers `410 V1_OPERATION_RETIRED`, so 0.x no longer works. It stays installable as `@camelai/run@legacy-v1`.

## Opt in to v3

Build from source for v3. Until 2.1.0 is published,
`npm install @camelai/run` installs the v2-only release (2.0.1).

Import the v3 subpath for reusable agents and durable sessions. The package root still uses v2.
Set `CAMELRUN_API_KEY`, or pass `apiKey` and optionally `baseUrl` to the constructor.

```ts
import { CamelRunV3 } from "@camelai/run/v3";

const client = new CamelRunV3();
const agent = await client.agents.create({ slug: "help", instructions: "Answer briefly." });
const session = await client.sessions.create({ agent: agent.id, key: "ticket-41" });
const run = await client.runs.start(session.id, { prompt: "What is a session?", wait: true });
const { calls } = await client.calls.listForSession(session.id, run.id);
const { events, nextAfter } = await client.sessions.events(session.id, { after: 0 });
const { messages } = await client.sessions.history(session.id, { before: "latest" });
const { buckets, coverage } = await client.slots.history({ agent: agent.id, bucketMs: 3_600_000 });
```

For inline creation, omit `agent` in `client.sessions.create({ key: "ticket-42", instructions: "Answer briefly." })`.
This creates an Untitled agent. Keep any returned `sessionToken` private. Use the same key or pass
`{ idempotencyKey: "ticket-42" }` as the second argument for retries.

Filter sessions with `client.sessions.list({ state: "waiting" })`. Session lifecycle uses `state`.
The optional detail `status` describes runtime activity. Sessions and runs expose the slug in
`agent`, the stable ID in `agentId` and the display name in `agentName`. Each can be null.
Run lists return both `id` and `runId`. Read elapsed time from `usage.activeMs` on a run or
`activeMs` on an index row, and cost from `totals.activeTimeUsd` with `include: "responses"`.

Methods return wire envelopes. Follow `nextCursor` even on empty session pages and `nextResponseOffset` for
more calls. Use `runs.getForSession(session.id, run.id)` for immediate reads or `runs.get(run.id)` after indexing.
`runs.create({ input: "Hello" })` is stateless. HTTP failures throw `CamelRunError` with the server code,
including `agent_not_found` and `session_not_found`.

Use `client.request("list_inputs", { params: { session: session.id } })` for any operation in the exported
`v3Routes` manifest. Pass path arguments in `params`, filters in `query` and JSON in `body`.

## Quickstart

```ts
import { CamelRun, defineTool } from "@camelai/run";

const client = new CamelRun(); // reads CAMELRUN_API_KEY (and CAMELRUN_URL, default https://run.camelai.com)

// A local tool runs here, in your process. The SDK serves it over the agent's WebSocket.
const weather = defineTool({
  name: "weather",
  description: "Today's weather in a city",
  parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny", highC: 24 }),
});

// PUT upserts by key: the same key is the same agent, with its history, every time.
const agent = await client.agents.upsert("quickstart", { instructions: "You are a concise assistant.", tools: [weather] });

const run = await agent.run("Should I bring an umbrella in Lisbon today?");
console.log(run.status, run.text);

// Stream the next run's events; `result` is its final RunRecord.
const stream = agent.stream("And tomorrow?");
for await (const event of stream) {
  // A UI can replace its preview with stream.text on each text_delta or text_reset.
  if (event.type === "tool_call_start") console.error("Using a tool…");
}
console.log((await stream.result).text);

console.log(await agent.history({ limit: 20 }));
client.close();
```

Create an API key (`cr_live_…`) in the console at <https://run.camelai.com/console/api-keys>. It controls every agent in the
account: keep it on your server. A browser gets the agent's own token (`agent.agentToken`) instead.

An agent that names no `model` uses the account's default (`azure/gpt-6-luna` unless overridden). On our keys, a new account's **$1 starter credit** covers only `azure/gpt-6-luna`; other models need added balance at <https://run.camelai.com/console/settings/billing> or your own provider key via BYOK (where starter and infrastructure credit cover agent time and VM for any model). See [models and provider keys](https://camelai.com/docs/camelrun/models-and-keys).

## What's in it

| | |
|---|---|
| `client.agents` | `upsert(key, config, { createOnly? })` (`createOnly`: fail with `412 agent_exists` if the key is taken), `get`, `list`, `delete`. An `AgentHandle` has `run`, `submit`, `steer`, `stream`, `getRun`, `history`, `events`, `eventStream`, `answerInput`, `abort`, `fork`, `compact`, `resetContext`, `schedules`, `runWorkflow`, `getWorkflow` |
| `client.runs.create` | one stateless run (`POST /v2/runs`) |
| `client.decisions.decide` | a choice with confidence and scores (`POST /v2/decisions`) |
| `client.models.list` | the models the account can use (`{ includeUnavailable: true }` for all) |
| `client.tokens` | API keys: `create`, `list`, `delete` |
| `client.otel` | `get()`, `set({ endpoint, headers? })`, `delete()`, `test()` manage account OTLP trace export with an admin key. Pass an agent ID as the last argument for an override. Reads include delivery status and mask header values. |
| `client.webhooks` | `create`, `list`, `update` (`url`, `events`, `enabled: false` to pause), `delete`, `test` (one signed `webhook.test` event), and `verify` (also exported as `verifyWebhook`) |
| also | `definitions`, `skills`, `repos`, `providers`, `billing`, `channels`, `media`, `images`, `me()` |

For classification use `await client.decisions.decide({ input: "refund", choices: ["billing", "support"] })`.
In agent codemode or workflow scripts use `await camelrun.decide({ input: "refund", choices: ["billing", "support"] })`.
The default is `cloudflare/clef-2`. Alternatives include `cloudflare/clef`, `cloudflare/clef-omni`,
`cloudflare/clef-flash`, `cloudflare/typesafe/jev-1.14.0`, `openrouter/typesafe/jev-1.14` and `openrouter/typesafe/jev-1.13`.

Codemode exposes `camelrun.decide` and `camelrun.extract` by default. An agent or definition with a
`builtinTools` allowlist gets only the helpers it lists. For example, `{"builtins":["codemode"],"builtinTools":["camelrun.extract"]}`
keeps extraction and hides decisions, including `wf.decide`. Include any other built-in tools you need in the same list.
Use `[]` to exclude both helpers and all other tools governed by the list, or `null` to clear it. Runs inherit this setting.

Errors are `CamelRunError` with the API's `code` and the HTTP `status`.

## Sandbox size

Use `sandbox.instanceType` on v2 agents and definitions, v3 agents and v3 sessions.
Choose `standard-1` through `standard-4`, `null` for the deployment default (hosted `standard-2`), or a custom size.

```ts
import { CamelRun, type SandboxInstanceType } from "@camelai/run";

const instanceType: SandboxInstanceType = { vcpu: 8, memoryMib: 24576, diskMb: 40000 };
const client = new CamelRun();
await client.agents.upsert("builder", { sandbox: { instanceType } });
```

Custom sizes require 0.0625–8 vCPU, 256–24576 MiB memory and 2000–40000 MB disk.
Memory and disk take whole numbers. Larger sizes cost more per second of command execution.
The sandbox is replaced as a whole, so include any other sandbox settings you want to keep.
For an existing v3 session, call `client.sessions.updateConfig("builder", { sandbox: { instanceType } })`
on a `CamelRunV3` client. Pass `{ sandbox: null }` to clear the environment and restore the default size.

## Continuing a trace

Pass a W3C version 00 `traceparent` to `agent.run`, `submit`, `steer` or `stream`. The SDK sends it as a header
on the initial submission. For example, call `await agent.run("Check this order", { traceparent })` with the
value from your tracer. For the initial prompt on an upsert, use `client.agents.upsert(key, { prompt }, { traceparent })`.
HTTP channels take `{ text, traceparent }` on `send` and `stream`.

The v3 client takes the same options as a final argument, for example
`await client.runs.start(session, { prompt }, { traceparent })`. This also works with `sessions.create` and `sessions.send`.
Pass `{ traceparent }` last on `agent.answerInput` or v3 `client.sessions.answerInput` for a background
tool result that starts a new run. A paused run keeps its original trace when resumed.

With OTLP export enabled, the run's `invoke_agent` span is a child of the supplied parent. An invalid or
missing header starts a fresh trace. The run keeps its trace and root span IDs across restarts. Each exported
run span carries the agent or session ID in `gen_ai.conversation.id`.

## Verifying webhooks

```ts
import { verifyWebhook } from "@camelai/run";

const event = await verifyWebhook({
  payload: await request.text(), // the raw body
  signature: request.headers.get("X-CamelRun-Signature"),
  secret: process.env.CAMELRUN_WEBHOOK_SECRET!,
});
```

It checks the HMAC-SHA256 `t=…,v1=…` signature and a 5-minute timestamp window, and throws `CamelRunError`
(`webhook_signature_invalid`) otherwise.

## Links

- API reference: <https://github.com/qaml-ai/run/blob/main/v2/docs/API_V2.md>
- Python: `pip install camelai-run` (2.x is the v2 client)
- CLI: `npx @camelai/camelrun --help`
- Source: <https://github.com/qaml-ai/run/tree/main/v2/sdk> (MIT)
