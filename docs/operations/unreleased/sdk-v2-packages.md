### The v2 SDKs and CLI are the packages on npm and PyPI

`npm install @camelai/run` installs the v2 TypeScript SDK (2.0.1, built from `v2/sdk`: `CamelRun`, ESM and
CommonJS, no dependencies). `pip install camelai-run` installs a new v2 Python SDK (2.0.0, `v2/sdk-python`:
`CamelRun` and `AsyncCamelRun` for agents, runs, streaming, history, decisions and webhook verification).
`@camelai/camelrun` 2.0.1 is the CLI on v2 (`agents`, `run`, `stream`, `history`, `keys`, `models`); `camelrun mcp` is
gone, replaced by the hosted MCP server at `https://run.camelai.com/mcp`.

`@camelai/run` 2.0.0 was published from a commit before the SDK rework landed, so it lacks `verifyWebhook`,
`channels.*` and the other #1323 changes; install 2.0.1. The CLI's first v2 release is 2.0.1.

The 0.x releases were the v1 clients and only work against `/v1`, which answers `410 V1_OPERATION_RETIRED`. They stay
installable under the `legacy-v1` dist-tag and are deprecated on npm. `@camelai/run-react`, `-vue`, `-svelte`, `-solid`
and `@camelai/create-run-app` were v1-only and are deprecated with no v2 release.

Both SDKs gain `verifyWebhook` / `verify_webhook` for `X-CamelRun-Signature` (`t=<unix>,v1=<hex HMAC-SHA256 of
"<t>.<body>">`, five minutes' tolerance). The TypeScript SDK gains `client.models.list()`, and its `apiKey` and
`baseUrl` default to `CAMELRUN_API_KEY` and `CAMELRUN_URL` (else `https://run.camelai.com`).

The repository drops the v1 client code: `clients/`, `sdk/`, the framework bindings, `create-run-app`, the shadcn
registry, the v1 examples and the v1-only parts of `shared/`. The console keeps its markdown renderer
(`console/web/lib/markdown.ts`, `console/web/components/agent-markdown.tsx`).
