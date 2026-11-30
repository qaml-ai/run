# camelRun

A hosted runtime for durable agents, built entirely on Cloudflare. Each agent
is a SQLite Durable Object that runs its own model loop and keeps its history,
runs, events, schedules and human inputs. Its files live in a versioned,
forkable repo (camelFS, on Durable Objects and R2). Model-written JavaScript
runs in a QuickJS sandbox, and shell commands run in a Cloudflare Container.
Agents sleep when idle and wake on a prompt, a schedule, a channel message or
a webhook.

Live at <https://run.camelai.com>: the REST API is under `/v2` (described in
[`v2/docs/API_V2.md`](v2/docs/API_V2.md)), the console is at `/console`, and
the hosted MCP server is at `/mcp` (also served as `/v2/mcp`). The legacy
`/v1` API was retired on 2026-11-21 and answers `410 V1_OPERATION_RETIRED`.

## Use it

Create an account and an API key in the console at
<https://run.camelai.com/console>. Keys look like `cr_live_<tenant>.<id>_<secret>`.
Keep the key on your server.

curl:

```sh
BASE=https://run.camelai.com; AUTH="Authorization: Bearer $CAMELRUN_API_KEY"
# PUT upserts by key: the same key is the same agent, with its history.
curl -s -X PUT $BASE/v2/agents/support-triage -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"instructions": "Be concise."}'
curl -s $BASE/v2/agents/support-triage/runs -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"prompt": "Which tickets look urgent?", "wait": true}' | jq -r .text
```

TypeScript, with the v2 SDK in [`v2/sdk`](v2/sdk) (`CamelRun`). It isn't
published to npm yet. The `@camelai/run` 0.23.x package on npm is the retired
v1 client and won't work against `/v2`.

```ts
import { CamelRun, defineTool } from "./v2/sdk/src/index.ts";

const client = new CamelRun({ baseUrl: "https://run.camelai.com", apiKey: process.env.CAMELRUN_API_KEY! });

// A local tool runs in this process; the SDK serves it over the agent's WebSocket.
const weather = defineTool({
  name: "weather",
  description: "Today's weather in a city",
  parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny", highC: 24 }),
});

const agent = await client.agents.upsert("support-triage", { instructions: "Be concise.", tools: [weather] });
console.log((await agent.run("Should I bring an umbrella in Lisbon today?")).text);
client.close();
```

## Architecture

All of it runs on Cloudflare: Workers, SQLite Durable Objects, R2, Queues and
Containers. There is no Postgres and no D1. See
[docs/operations/architecture.md](docs/operations/architecture.md) and
[v2/README.md](v2/README.md).

- **Ingress Worker** (`v2/ingress`), on `run.camelai.com/*` and
  `agents.camelai.dev/*`. It serves the console and `/ops`, forwards `/v2` and
  `/mcp` to the API Worker, and retires `/v1`.
- **API Worker** `camelrun-v2-prod` (`v2/worker`). It's one Hono app plus these
  Durable Objects:
  - `TenantDO`: keys, credit, definitions, skills, the agent index and repos.
  - `AgentDO`: one per agent, running the pi-durable agent loop.
  - `VoiceCallDO`: voice calls.
  - `CamelfsLineageDO`: repo storage.
  - `CamelfsContainerDO`: one Cloudflare Container per workspace VM.
  - `SignupGuardDO`: signup abuse controls.
- **Codemode sandbox Worker** (`v2/codemode-sandbox`). It's the
  `CodemodeSandbox` Durable Object, running QuickJS with a 32 MiB heap and a
  30 s limit.
- **SVG renderer Worker** (`v2/svg-renderer`), which renders SVG to PNG.
- **camelfsd** (`v2/camelfsd`), in Go:
  - the in-container workspace daemon (`cmd/camelfs-cf-containerd`), which
    gives shells a lazy FUSE + overlayfs workspace;
  - the standalone service used by local development and the end-to-end tests.

## Documentation

- [Quickstart](docs/quickstart.md) and [Concepts](docs/concepts.md), both for v2
- [v2 API reference](v2/docs/API_V2.md) and [camelFS contract](v2/docs/CAMELFS_CONTRACT.md)
- [Known v2 limitations](v2/docs/LIMITATIONS.md)
- Operations: [architecture](docs/operations/architecture.md),
  [deploying your own copy](docs/operations/self-host.md),
  [sandbox](docs/operations/sandbox.md), [tenant isolation](docs/operations/isolation.md)

Most guides under `docs/guides/` and `docs/reference/` still describe the
retired v1 API. Each one says so in a banner at the top.

## Repository

- `v2/`: the runtime.
  - `worker/`: the API Worker and its Durable Objects.
  - `ingress/`: the edge router, console and `/ops`.
  - `codemode-sandbox/`, `svg-renderer/`, `scan-login-edge/`: the other Workers.
  - `camelfsd/`: the Go workspace daemon and container image.
  - `sdk/`: the v2 TypeScript client.
  - `tests/`: the end-to-end suite in workerd against a compiled camelfsd.
  - `docs/`: the v2 API and camelFS contracts.
- `console/`: the tenant console SPA, served by ingress.
- `clients/`, `sdk/`: the v1 TypeScript and Python SDKs (`@camelai/run` 0.23.x, `camelai-run`). They target the retired `/v1` API.
- `packages/`: the CLI (`packages/cli`, still v1), `create-run-app`, and the React, Vue, Svelte and Solid bindings.
- `plugins/chatgpt/`: the camelRun plugin for ChatGPT and Codex.
- `examples/`: v1-era examples.
- `docs/`: documentation (see above).
- `shared/`, `scripts/`, `third-party/`.

See [AGENTS.md](AGENTS.md) for how to build, test and deploy.

## License

The runtime (`v2/`, `console/`, `shared/`, and everything else not listed below) is licensed under the
[GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only).

The client SDKs and frontend packages are MIT, so you can use them in any application:

- `clients/` (the v1 TypeScript and Python SDKs) and `sdk/`: [MIT](clients/LICENSE)
- `packages/` (React, Vue, Svelte, Solid, `create-run-app`, the CLI): MIT, each with its own `LICENSE`
- `shared/client-protocol.ts`, which ships inside the v1 SDK: MIT
- `examples/`: [MIT](examples/LICENSE)
- `plugins/`: MIT, each plugin with its own `LICENSE`

### Commercial licensing

If the AGPL-3.0 doesn't work for your organization, we offer the runtime under a commercial license too. Contact us through [camelai.com](https://camelai.com).

Contributions are accepted under our [Contributor License Agreement](CLA.md); see [CONTRIBUTING.md](CONTRIBUTING.md).
