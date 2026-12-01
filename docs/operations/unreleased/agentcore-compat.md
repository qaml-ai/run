### v2: AWS Bedrock AgentCore importer and Memory API

`POST /v2/import/agentcore` copies an AgentCore account into camelRun, using a short-lived STS session. Runtimes and
harnesses become definitions, gateway MCP targets become MCP servers, and memories keep their ids. Each memory session
becomes a keyed agent with its history, and long-term records become a skill. The response reports what cannot move,
chiefly the container code, Lambda/OpenAPI targets and Identity secrets.

The AgentCore Memory API (events, records and memory resources) is served at `/agentcore` and `/agentcore/control`.
The unmodified AWS SDKs reach it through an endpoint override, signing with SigV4 access keys from
`POST /v2/agentcore/access-keys`. Runtime and the other AgentCore APIs answer `NotImplementedException`. Deploying
adds the `AgentCoreDO` Durable Object (migration `agentcore-compat-v1`). Guide:
`docs/guides/migrate-from-bedrock-agentcore.md`.

Recovery: rolling back across the `AgentCoreDO` migration is not possible, so a bad release is fixed forward. Keep the
class export, binding and migration, and set `AGENTCORE_COMPAT_ENABLED=false` on the Worker: every AgentCore route
(`/agentcore/*`, `/v2/agentcore/*`, `/v2/import/agentcore`) answers 404 and the data stays. Unset means enabled. See
`v2/docs/compat/agentcore.md`, "Recovery".
