<div align="center">

<p><img src="docs/assets/banner.png" alt="camelRun — Open source Claude Managed Agents" width="100%" /></p>

**The open-source runtime for durable AI agents.**
Claude Managed Agents compatible. Any model. Runs on Cloudflare or on your own servers.

[Website](https://run.camelai.com) · [Quickstart](docs/quickstart.md) · [Concepts](docs/concepts.md) · [API](v2/docs/API_V2.md) · [Pricing](docs/pricing.md)

**[Try the hosted version at run.camelai.com →](https://run.camelai.com/console)** Sign up, get an API key and run an
agent in a minute. Nothing to deploy.

</div>

---

camelRun gives every agent its own durable home: a database for its memory, a workspace for its files, and a
computer for its work. Agents sleep when idle, cost nothing while they wait, and wake on a message, a schedule or a
webhook, exactly where they left off.

## Already using Claude Managed Agents? Change two lines.

Point the official Anthropic SDK at camelRun. Your agents, sessions and event streams keep working, and now they can
run on any model.

```ts
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({
  baseURL: "https://run.camelai.com/anthropic",
  apiKey: process.env.CAMELRUN_API_KEY,
});

const agent = await client.beta.agents.create({
  name: "researcher",
  model: "azure/gpt-6-luna", // covered by the $1 starter credit; or claude-…, openai/…, gemini/…, openrouter/… with added balance or BYOK
});
```

<!-- conformance:start -->
**Measured compatibility:** Claude Managed Agents API: 162/200 (81.0%) · OpenAI Agents API: 107/107 (100.0%). The vendors' own SDK tests (`@anthropic-ai/sdk` 1.20.0, `openai` 7.74.0) run against camelRun; [results and gaps](docs/compatibility.md).
<!-- conformance:end -->

Moving from somewhere else? Import from the [OpenAI Agents API](docs/guides/migrate-from-openai-agents.md),
[LangGraph and Deep Agents](docs/guides/migrate-from-langgraph-deep-agents.md) or
[Bedrock AgentCore](docs/guides/migrate-from-bedrock-agentcore.md).

## Why camelRun

| | |
|---|---|
| **Any model** | Claude, GPT, Gemini and hundreds more through OpenRouter, or your own endpoint. Swap models without rewriting your agent. |
| **Durable by default** | Each agent is its own database. Its history, runs and state survive restarts, deploys and long waits. |
| **Fork anything** | Fork an agent with its full history and files, then try another approach without losing the first. |
| **A real computer** | Every agent gets a shell, a versioned workspace and a fast code sandbox. |
| **Your tools stay yours** | Tools defined in your code run in your process. The agent calls them; your data never leaves your server. |
| **Open source, run it anywhere** | Read every line. Use our hosted service, deploy to your own Cloudflare account, or [self-host on your own machines](docs/operations/self-host.md) with workerd and Docker (experimental). |
| **Pay for what runs** | Model usage plus $0.05 per running hour. Idle agents are free. Bring your own keys any time. |

## More than chat

- **Voice:** realtime voice calls, speech and transcription.
- **Decisions:** calibrated yes/no, choice and score answers in a few hundred milliseconds.
- **Everywhere your users are:** channels, webhooks, schedules and human approval steps.
- **Teams of agents:** delegation and durable multi-agent workflows.
- **Answers you can trust:** structured output, checked by a grader before it's returned.
- **Memory that improves:** agents consolidate what they learn while they sleep.
- **In the tools you already use:** connect ChatGPT, Claude, Codex or any MCP client to the hosted MCP server.
- **Built for your customers:** per-customer API keys and per-customer provider keys.

## Get started

Create an account and an API key at [API keys](https://run.camelai.com/console/api-keys), then:

> The default model is `azure/gpt-6-luna` (when `model` is omitted, unless overridden in [Models](https://run.camelai.com/console/models)). New accounts receive **$1 in free starter credit** (which on platform keys covers only `azure/gpt-6-luna`; other models, including `claude-*` and `gpt-*`, need added balance or BYOK) and **$5 in infrastructure credit** for BYOK runs.

```sh
BASE=https://run.camelai.com/v2/agents/hello; AUTH="Authorization: Bearer $CAMELRUN_API_KEY"
curl -X PUT $BASE -H "$AUTH" -H "Content-Type: application/json" -d '{"instructions": "Be concise."}'
curl $BASE/runs -H "$AUTH" -H "Content-Type: application/json" -d '{"prompt": "Say hello", "wait": true}'
```

Or with an SDK or the CLI:

```sh
npm install @camelai/run          # TypeScript: import { CamelRun } from "@camelai/run"
pip install camelai-run           # Python: from camelai_run import CamelRun
npx @camelai/camelrun --help      # CLI: agents, run, stream, history, keys, models
```

```ts
import { CamelRun } from "@camelai/run";

const client = new CamelRun(); // reads CAMELRUN_API_KEY
const agent = await client.agents.upsert("hello", { instructions: "Be concise." });
console.log((await agent.run("Say hello")).text);
```

Next: the [Quickstart](docs/quickstart.md), then [Concepts](docs/concepts.md).

| Package | Registry | For |
|---|---|---|
| [`@camelai/run`](v2/sdk) 2.x | npm | TypeScript SDK for `/v2` |
| [`camelai-run`](v2/sdk-python) 2.x | PyPI | Python SDK for `/v2` |
| [`@camelai/camelrun`](packages/cli) 2.x | npm | CLI for `/v2` |

The 0.x releases of these were the v1 clients. The v1 API was retired on 2026-11-21 (`410`), so they no longer work;
npm keeps them under the `legacy-v1` tag. `@camelai/run-react`, `-vue`, `-svelte`, `-solid` and
`@camelai/create-run-app` were v1-only and are deprecated.

## Under the hood

camelRun is built entirely on Cloudflare: Workers, SQLite Durable Objects, R2, Queues and Containers, with
[pi](https://github.com/earendil-works/pi) as the agent loop. No Postgres, no servers to babysit. The full product,
sandbox included, also runs on your own machines on workerd with Docker (experimental).
[celld](https://github.com/denoland/celld) runs the API today; the sandbox there is still in progress. Read the [architecture](docs/operations/architecture.md), or
[deploy your own copy](docs/operations/deploy-your-own-cloudflare.md) into your Cloudflare account.

Building on the code? Start with [AGENTS.md](AGENTS.md) and [v2/README.md](v2/README.md).

## License

camelRun is licensed under the [MIT License](LICENSE), the runtime, SDKs, CLI and plugins alike.

The client SDKs, the CLI and the plugins also carry their own copy of the MIT license:

- `v2/sdk/` (the TypeScript SDK, `@camelai/run`): [MIT](v2/sdk/LICENSE)
- `v2/sdk-python/` (the Python SDK, `camelai-run`): [MIT](v2/sdk-python/LICENSE)
- `packages/cli/` (the CLI, `@camelai/camelrun`): [MIT](packages/cli/LICENSE)
- `plugins/`: MIT, each plugin with its own `LICENSE`

Contributions are accepted under our [Contributor License Agreement](CLA.md); see [CONTRIBUTING.md](CONTRIBUTING.md).
