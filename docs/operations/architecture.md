# Architecture

camelRun v2 runs on Cloudflare only: Workers, SQLite Durable Objects, R2,
Queues and Containers. There is no Postgres and no D1. The Node/Postgres/ECS v1
runtime was deleted on 2026-11-21. Its history is in git and in
`v2/docs/OPS_V1_HISTORY.md`.

```text
client (curl, v2 SDK, console, MCP client)
  -> ingress Worker (v2/ingress)               run.camelai.com/*, agents.camelai.dev/*
       /console, /ops   served by ingress (console SPA via static assets)
       /v1, /clients    410 V1_OPERATION_RETIRED
       /v2/*, /mcp      -> API Worker camelrun-v2-prod (v2/worker, Hono)
            TenantDO(tenantId)       keys, credit ledger, definitions, skills, agent index, repos, channels, webhooks
            AgentDO(agentId)         pi-durable agent loop and the agent's own SQLite state
              -> CodemodeSandbox     cross-script DO (v2/codemode-sandbox): QuickJS, 32 MiB, 15 min active
              -> CamelfsLineageDO    repo storage: SQLite + R2 (camelFS)
                   -> CamelfsContainerDO(vmId) -> Cloudflare Container running camelfs-cf-containerd
            VoiceCallDO              realtime voice calls
            SignupGuardDO            signup abuse controls
            R2  media bucket, camelFS bucket
            Queue  camelrun-v2-prod-events (webhooks, channels), dead letters to camelrun-v2-prod-events-dlq
            Analytics Engine  camelrun_runs_prod
       SVG_RENDERER service -> svg-renderer Worker (v2/svg-renderer)
```

## Workers

| Worker | Source | Config | Role |
| --- | --- | --- | --- |
| ingress | `v2/ingress` | `v2/ingress/wrangler.jsonc` | Routes `run.camelai.com/*` and `agents.camelai.dev/*`; serves the console and `/ops`; forwards `/v2` and `/mcp` through the `V2` service binding; retires `/v1` |
| `camelrun-v2-prod` | `v2/worker` | `v2/worker/wrangler.production.jsonc` | The `/v2` API (one Hono app, `v2/worker/src/index.ts`) and every Durable Object except codemode. No public routes: reached only through the ingress's `V2` service binding, which strips the internal headers (`X-Admin-Key`, `X-Tenant-Id`, `X-OAuth-Session`, `X-Ops-Viewer`, `X-Internal-*`) from every forwarded request |
| `camelrun-v2-codemode-sandbox` | `v2/codemode-sandbox` | `v2/codemode-sandbox/wrangler.jsonc` | `CodemodeSandbox`, a subclass of `pi-codemode`'s Cloudflare sandbox DO |
| `camelrun-v2-svg-renderer` | `v2/svg-renderer` | `v2/svg-renderer/wrangler.jsonc` | SVG to PNG rendering for `/v2/images/render` and the `render_image` tool |
| scan-login edge | `v2/scan-login-edge` | `v2/scan-login-edge/wrangler.jsonc` | Disabled-by-default login door for authorized scanners (`docs/operations/scan-login.md`) |

`v2/worker/wrangler.pilot.jsonc` deploys a separate pilot copy at
`run-v2-pilot.camelai.dev`.

## Durable Objects

All of these are SQLite-backed DOs (see the `migrations` in
`wrangler.production.jsonc`):

- **`TenantDO`**, one per tenant. Tenant API keys (`cr_live_<tenantId>.…`)
  and agent tokens (`agt_tok_<tenantId>.<agentId>.…`) carry their tenant id.
  The Worker routes each request straight to that tenant's DO, which checks the
  token hash. It holds the profile, API keys, sealed provider keys, the credit
  ledger, daily usage, definitions, skills, the agent index, repos, webhooks,
  channels, leases and rate buckets.
- **`AgentDO`**, one per agent, addressed by `idFromName(agentId)`. It holds
  the configuration, messages, compactions, runs, steers, events, human inputs,
  schedules, children, step cache, VM session and voice sessions. It runs the
  pi-durable loop (`@earendil-works/pi-durable` from npm), plus batch and steer
  queues, compaction, fork, hibernatable WebSockets, sub-agent delegation,
  replay-based workflows and dreaming.
- **`CamelfsLineageDO`**, one per repo lineage. It stores content-addressed
  trees and commits in SQLite, with blobs written through to R2 via an outbox.
  It bounds its own file size below the 10 GiB DO cap (see `v2/README.md`).
- **`CamelfsContainerDO`**, one per workspace VM. It owns one Cloudflare
  Container (`scheduling_policy: "durable_object"`) built from
  `v2/camelfsd/Dockerfile.cf-container`, with instance type `standard-1` in
  production.
- **`VoiceCallDO`**: realtime voice calls.
- **`SignupGuardDO`**: invite and signup reservation state for abuse controls
  (`v2/docs/SIGNUP_ABUSE.md`).
- **`CodemodeSandbox`**: lives in the codemode Worker and is reached through a
  cross-script binding. Each agent uses an instance named `${agentId}:root`.

There is no shared database: a tenant's state is in its `TenantDO`, and an
agent's state is in its `AgentDO`. A few names are singletons, such as the
console account index in `TenantDO` and the `SignupGuardDO` instances.

## A run

1. `POST /v2/agents/:key/runs` authenticates the caller in its `TenantDO`,
   which resolves the agent and returns its balance (`authorizeAndPrepareRun`). The
   request then goes to the agent's `AgentDO`.
2. `AgentDO` queues the prompt, or steers the active run (`whileRunning`), and
   runs the model loop. Every step is persisted in the DO's SQLite, so an evicted
   DO resumes where it left off.
3. Tools run where they are defined:
   - **SDK-attached tools** are called over the agent's hibernatable WebSocket
     (`/v2/agents/:key/ws`).
   - **Webhook tools** are called by HTTPS, signed with the tool-identity JWT
     (`/v2/.well-known/jwks.json`).
   - **MCP servers** are reached over HTTP.
   - **Builtins** run in the platform: `files`, `bash`, `codemode`, `browser`,
     `web_search`, `web_fetch`, `images`, `delegate`, `workflows`, `human`,
     `skills`, `tool_search`.
4. `bash` and file tools act on the agent's repo. A command runs in a container
   VM; afterwards the lineage DO collects the workspace delta and commits it
   atomically.
5. Events stream over SSE (`/v2/agents/:key/events`) or the WebSocket.
   Webhooks and channel replies go out through the events queue.
6. Usage is settled into the tenant's credit ledger through a settlement outbox
   (`v2/worker/src/pi/settlement-outbox.ts`).

## Deploys

When CI passes on `main`, `.github/workflows/deploy.yml` deploys, among the Workers that changed, the SVG
renderer, the codemode sandbox, the production Worker (with its container image
when that changed), then the console and ingress, and runs a smoke check. A `plan` job decides what ships; when nothing
does (a superseded or no-op commit) the `deploy` job shows as skipped. `GET /v2/version` `.commit` is the commit the
production Worker runs. `main` is production. See [AGENTS.md](../../AGENTS.md) and
[ci-next-branch.md](ci-next-branch.md#deploys-and-how-to-tell-whether-one-shipped).
