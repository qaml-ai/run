# Running your own copy

The supported way to run your own copy of camelRun v2 is to deploy the v2
Workers to your own Cloudflare account. Follow
[Deploying camelRun into your own Cloudflare account](deploy-your-own-cloudflare.md):
it covers the resources to create, the example configs
(`v2/*/wrangler.example.jsonc`), every secret and setting, the deploy order, the
first tenant, upgrades and troubleshooting. Running it on your own machines, on
plain workerd with Docker or on celld, is experimental: see
[Outside Cloudflare](#outside-cloudflare-experimental). There's no Docker image and no
Postgres: the Docker/Postgres self-host of v1 was deleted along with v1 on
2026-11-21.

Every setting the Workers read, including the self-host ones below, is listed in
`v2/config/settings.json`.

## Which features need which Cloudflare products

The Worker uses two Cloudflare bindings, and only a small part of each. Anything
that implements that part can be bound in their place:

| Binding | Method | Called from | Used for |
| --- | --- | --- | --- |
| `AI` | `websearch({gatewayId, query, provider, limit})` | `v2/worker/src/bindings/ai-search.ts` | `web_search` on `cloudflare-ceramic`, `cloudflare-exa`, `cloudflare-linkup` |
| `AI` | `run(model, input)` | `runWorkersAi` in `v2/worker/src/decision-classifiers.ts` | `/v2/decisions` on `cloudflare/clef`, `cloudflare/clef-omni`, `cloudflare/clef-flash`, `cloudflare/typesafe/jev-1.14.0` |
| `BROWSER` | `quickAction(action, payload)` | `v2/worker/src/bindings/browser.ts` | One-shot browser tools (`browser_markdown`, `browser_screenshot`, ...) |
| `BROWSER` | `acquire`, `connectSession`, `closeSession`, `getSession` (and `history` when present) | `v2/worker/src/bindings/browser.ts`, `browser-session/drivers.ts` | Interactive Chromium sessions (`browser_open` and the rest) |

Nothing else is called. Agent models never go through `AI`: they call their
providers directly, so an OpenAI-compatible endpoint is a custom model
(`docs/guides/custom-models.md`), not a binding.

| Feature | On Cloudflare | Without it |
| --- | --- | --- |
| `web_search` on `cloudflare-ceramic` (the default), `cloudflare-exa`, `cloudflare-linkup` | Workers AI (`"ai": {"binding": "AI"}`), through the account's `default` AI Gateway (or the one `CF_AI_GATEWAY_ID` names), paid with AI Gateway credits | Set `WEB_SEARCH_DEFAULT_PROVIDER` to `exa`, `brave` or `parallel` with its key, or bind the AI shim |
| Decisions on `cloudflare/*` models | Workers AI (`env.AI.run`) | Bind the AI shim with the Workers AI REST API, or use the default `openrouter/typesafe/jev-1.14` |
| `web_search` on `exa`, `brave`, `parallel` | Nothing: a direct API call with `EXA_API_KEY`, `BRAVE_SEARCH_API_KEY` or `PARALLEL_API_KEY` (or a tenant's own key) | Works the same |
| Browser tools, engines `kitesurf` (default) and `chromium` | Browser Run (`"browser": {"binding": "BROWSER"}`) | Bind the browser shim, with a Kitesurf or Chrome DevTools endpoint |
| Browser sessions (`browser_open` and the rest), Chromium | Browser Run sessions through `BROWSER` | The browser shim with a Chrome DevTools endpoint and `BrowserShimSessionDO` |
| Browser sessions on Kitesurf, Live View | Browser Run (Kitesurf through its CDP endpoint, `BROWSER_RUN_ACCOUNT_ID`) | Not available: `browser_engine_unsupported` |
| Browser tools on a tenant's own browser (`browser: {provider: "cdp"}`) | Nothing: the Worker speaks CDP to the tenant's endpoint | Works the same |
| `bash` and workspace files | Containers (`CamelfsContainerDO`) | workerd's own Containers on Docker, or a `v2/camelfsd` you run yourself with `CAMELFS_URL` pointing at it |
| Agents, runs, history, billing | Durable Objects (SQLite) | workerd runs them locally (`durableObjectStorage`) |
| Media, camelFS blobs | R2 | The R2 shim on plain workerd; wrangler dev and celld have R2 |
| Agent deletion (and the other [durable tasks](#durable-tasks)) | Workflows (`AGENT_DELETION_WORKFLOW`, `DURABLE_TASK_ENGINE=cloudflare_workflows`) | camelRun's own engine, `DurableTaskDO` (`DURABLE_TASK_ENGINE=durable_object`), which the self-host configs select |
| Shared secrets in one place (`SECRET_SOURCES`, `STORE_*` bindings) | Secrets Store (deploy guide, `deploy-your-own-cloudflare.md#secrets-store`) | Environment variables: leave `SECRET_SOURCES` unset or set `NAME=env`, and keep `TOOL_HEADER_KEY_ID` unset (`vs1`, `VAULT_SECRET`). A `NAME=store` entry fails with `secret_binding_missing`, never an env var in its place |

`v2/scripts/check-worker-config.ts` (`npm run check:config`) prints what a
config turns on and fails on one that cannot work.

## Durable tasks

Some work outlives the request that asks for it and runs as a durable task (`v2/worker/src/lib/durable-task.ts`):
agent deletion (`DELETE /v2/agents/:idOrKey` answers `202` and the `AgentDeletionWorkflow` finishes it), the ops
rollup ([Ops reports](#ops-reports)), each occurrence of an OpenAI Agents `new_session` automation (`OpenAIAutomationWorkflow`), and the abuse stop and
operator recovery of a tenant's VMs (`AbuseStopWorkflow`, `AbuseUnsuspendWorkflow`). Each is a class with a
`run(event, step)` of
retried steps, and two engines run the same classes:

| Engine (`DURABLE_TASK_ENGINE`) | What runs it | Bindings | Where |
| --- | --- | --- | --- |
| `cloudflare_workflows` | Cloudflare Workflows | One Workflow per task (`AGENT_DELETION_WORKFLOW`, `OPS_ROLLUP_WORKFLOW`, `OPENAI_AUTOMATION_WORKFLOW`, `ABUSE_STOP_WORKFLOW`, `ABUSE_UNSUSPEND_WORKFLOW`); `wrangler deploy` creates them | camelRun's own deploys, and your Cloudflare account (`deploy-your-own-cloudflare.md`) |
| `durable_object` | camelRun's engine: one `DurableTaskDO` per task instance, driven by its alarm | `DURABLE_TASK_DO` (class `DurableTaskDO`, a SQLite Durable Object) | Every self-host config: plain workerd (`npm run build:self-host:workerd`), `wrangler dev -c self-host/wrangler.jsonc`, `wrangler.celld.jsonc` |

Set `DURABLE_TASK_ENGINE` in every config; there is no default and nothing is inferred from the bindings. Each
problem is a named `503`, and the work is refused, never run inline in the request:

| Problem | Error |
| --- | --- |
| `DURABLE_TASK_ENGINE` unset | `durable_task_engine_not_selected` |
| Any other value | `durable_task_engine_unknown` |
| `cloudflare_workflows` without the task's Workflow binding | `workflows_not_configured` |
| `durable_object` without `DURABLE_TASK_DO` | `durable_task_do_not_configured` |
| `durable_object`, and a Workflow binding for the task too | `durable_task_engine_mismatch` |

`GET /v2/health/deep` reports each task's engine under `durableTasks`: `cloudflare_workflows`, `durable_object`, or
the problem (`engine_not_selected`, `engine_unknown`, `engine_mismatch`, `not_configured`, `class_not_registered`).
`npm run check:config` fails a config with any of them.

The `durable_object` engine keeps Workflows' semantics:

- **Steps are durable.** A step's result is written (and synced) before `step.do` returns, and a replay of `run`
  returns it without running the step again, so a completed step never re-runs after an eviction, a restart or a
  retry of a later step. An attempt the object did not live to finish counts as a failed attempt and is retried, as
  on Workflows (steps run at least once).
- **Retries follow the step's config**, with Workflows' defaults (5 retries, 1 second, exponential, 10 minute
  timeout) and arithmetic: `limit` retries after the first attempt, each after `delay`, `delay * n` (linear) or
  `delay * 2^(n-1)` (exponential). The wait is the object's alarm, not a request held open. A `NonRetryableError` is
  not retried. When retries run out, `step.do` throws the error to the flow (which may catch it); an error `run`
  does not catch ends the instance `errored`.
- **`step.sleep` and `step.sleepUntil`** wait on the alarm too (`waiting`).
- **The instance id is the idempotency key**: a second start with the same id is `created: false`. `restart` runs an
  instance again from the top with the same params, its earlier step results discarded.

Where they differ: `step.waitForEvent`, a delay function, and pausing or terminating an instance are not supported
(none of camelRun's tasks use them; a flow that calls `waitForEvent` ends `errored`); a `NonRetryableError` the flow
does not catch is reported with its own name and message (Workflows says the instance was terminated by one); and the
status of an instance whose step is waiting to retry carries that step's last error, which Workflows does not report.
Every task is registered on both engines, so a deployment runs all of its durable tasks on the one engine it selects.
There is no dashboard or `wrangler workflows` CLI: read an instance with `GET /v2/agents/:idOrKey/deletion` (agent
deletion) or `/v2/health/deep`.

## Outside Cloudflare (experimental)

`v2/self-host/` runs camelRun on your own machines. Its entry,
`v2/self-host/index.ts`, is the Worker plus the stand-ins a runtime outside
Cloudflare may lack: the AI and BROWSER shims, and an R2 shim for plain
workerd. One bundle (`npm run build:self-host`) serves every runtime below.

These were tested on 2026-12-01 with workerd 1.20261103.1 (the one the repo
pins), wrangler 4.157.0, celld 0.6.3 and Docker 29, on the mock model
(`DEFAULT_MODEL=mock/default`). `v2/self-host/smoke.ts` runs the checks: an
agent run, an R2 write and read through `/v2/media`, a `bash` command, a
one-shot schedule (an alarm) and the agent WebSocket.

| | plain workerd + Docker | `wrangler dev` + Docker | celld |
| --- | --- | --- | --- |
| SQLite Durable Objects, alarms, hibernating WebSockets | works | works | works |
| R2 | works with the R2 shim | works | works |
| Queues | not bound; webhooks deliver inline | bound, not exercised | bound, not exercised |
| `bash` in the camelFS container (FUSE + overlayfs) | works | works with FUSE privileges | blocked |
| `bash` through an external camelfsd (no container) | works | works | works |
| Web search, browser, `cloudflare/*` decisions | the AI and BROWSER shims | the shims | the shims |
| Browser sessions (Chromium) | the BROWSER shim and Chrome | the shim and Chrome | not tested |
| Images, Analytics Engine | not bound | not bound | not available |
| Durable tasks (agent deletion) | works (`DurableTaskDO`) | works (`DurableTaskDO`) | `DurableTaskDO`, not tested |

### The AI and BROWSER shims

Two stand-ins from `v2/self-host/shims.ts` replace Workers AI and Browser Run.
Each runtime binds them to the Worker's own entrypoints, as `AI` and `BROWSER`.
Each implements exactly the methods in the table above; anything it cannot
serve fails with a named error, and nothing else answers in its place.

**`AiShim`**

- `websearch({provider, query, limit})` asks the direct provider you mapped
  that Cloudflare provider to in `SELF_HOST_SEARCH_PROVIDERS` (for example
  `{"ceramic":"brave"}`), on that provider's key. The result says what answered
  (`answeredBy`). A provider you did not map fails with
  `search_provider_not_configured`. Search quality is that provider's, not
  Ceramic's. Searches are still priced as the Cloudflare provider the agent
  named; set `WEB_SEARCH_DEFAULT_PROVIDER` to the direct provider for its own
  price. The shim ignores the gateway id the Worker sends.
- `run(model, input)` posts `{model, input}` to the Workers AI REST API
  (`POST {base}/run`, the call pi-ai makes for these models) with the exact
  model id, and answers the envelope's `result`, as the binding does. `base` is
  `https://api.cloudflare.com/client/v4/accounts/<SELF_HOST_WORKERS_AI_ACCOUNT_ID>/ai`,
  with the secret `SELF_HOST_WORKERS_AI_API_TOKEN` (a token with Workers AI
  Read) as the bearer token, or `SELF_HOST_WORKERS_AI_URL` for another server
  with the same API (the token is sent when set). Clef is Cloudflare's own model
  family and Jev's `@cf` build runs only there, so this is the one upstream that
  serves the same models; the model is never mapped to another one. Without
  either setting, `cloudflare/*` decisions fail with `ai_run_not_configured`; a
  failed call fails with `ai_run_failed` and the API's message. The default
  decision model, `openrouter/typesafe/jev-1.14`, needs none of this.

**`BrowserShim`**

- `quickAction` runs the Quick Actions camelRun uses (markdown, screenshot,
  snapshot, and extract's scrape, links, content and accessibility tree) over
  the Chrome DevTools Protocol. Engine `kitesurf` goes to
  `BROWSER_KITESURF_CDP_URL` and `chromium` to `BROWSER_CDP_URL`, with
  `BROWSER_KITESURF_CDP_HEADERS` / `BROWSER_CDP_HEADERS` (JSON, as secrets) on
  the connection. An engine with no endpoint fails with
  `browser_not_configured`; the other engine is not used in its place.
  Kitesurf is the default engine here as in production. On Chromium, each
  action runs in a browser context of its own, disposed afterwards, so actions
  share no cookies or storage.
- `acquire`, `connectSession`, `closeSession` and `getSession` run interactive
  Chromium sessions. Each session is a browser context on `BROWSER_CDP_URL`,
  held by a `BrowserShimSessionDO` (bound as `BROWSER_SHIM_SESSIONS`). The
  context outlives connections, so tabs, cookies and form state survive between
  runs as on Browser Run, until `browser_close` or the session's keep-alive
  passes with no connection open. `getSession` reports the start and end times
  the Worker reconciles a session's bill against. Every connection goes through
  a proxy that keeps the session inside its context: new tabs open there,
  `Target.getTargets` and target events show only its targets, another
  context's target or CDP session is "not found", and browser-level methods
  other than the ones the session manager uses are refused
  (`browser_cdp_unsupported`). Without `BROWSER_SHIM_SESSIONS`, `browser_open`
  fails with `browser_sessions_not_configured`.
- Not available: Live View and handoff (`browser_live_view` fails with
  `browser_engine_unsupported`: the browser has no `Cloudflare.getLiveView`),
  `connectSession` with a `targetId`, and Kitesurf sessions. Kitesurf sessions
  go through Browser Run's own CDP endpoint, not the binding, so `browser_open`
  on Kitesurf fails with `browser_engine_unsupported`. Open sessions with
  `engine: "chromium"`, or set `BROWSER_DEFAULT_ENGINE=chromium`, which also
  moves one-shot tools to Chromium. An agent can still use any DevTools
  endpoint, Kitesurf included, through a `cdp` provider record
  (`docs/guides/browser.md`).

`BROWSER_CDP_URL` takes a WebSocket URL (Browserless: `ws://host:3000`), or a
plain Chrome's `http://host:9222/json/version`, which the shim resolves to the
browser's current WebSocket URL on every connection (Chrome changes it on each
start) while keeping the host you configured. For example:

```sh
chrome --headless --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 --user-data-dir=/var/lib/camelrun-chrome
# BROWSER_CDP_URL=http://127.0.0.1:9222/json/version
```

A browser context separates cookies, storage and cache, not processes: the
sessions of every tenant run in the same Chrome. Run it as an unprivileged user,
keep its DevTools port off public networks (it has no authentication), and give
it a separate host or container if tenants must not share a renderer.

Kitesurf is open source (Apache-2.0, `github.com/cloudflare/kitesurf`). It is
not published as an npm package: it builds with Bazel and Rust and isolates
pages with Cloudflare's Dynamic Workers, so it cannot be bundled into this
Worker. Its tagged releases publish a Docker image that runs it on workerd and
serves CDP at `/devtools/browser`, which the shim drives as its default engine:

```sh
docker run --rm -p 127.0.0.1:8787:8787 ghcr.io/cloudflare/kitesurf
```

Kitesurf's own warnings apply: locally it runs page JavaScript in workerd, which
is not a hardened sandbox, and the container has no authentication, so keep its
port off public networks. Results differ from Browser Run's in small ways: no
HTTP status, no accessibility tree scoped by `root` (that fails with
`browser_cdp_unsupported`), and the browser time is the wall time the shim held
the browser.

### Plain workerd with Docker

workerd runs Containers itself, without wrangler or miniflare, through
`containerEngine = (localDocker = ...)` and a `container` entry on the Durable
Object namespace. It needs the `cloudflare/proxy-everything` egress sidecar
image; camelFS needs it too, because the container reads its blobs through
`interceptOutboundHttp`. workerd has no R2 of its own, so the entry fills
`MEDIA_BUCKET` and `CAMELFS_BUCKET` with a bucket stored in a SQLite Durable
Object (`v2/self-host/r2-shim.ts`).

`npm run build:self-host:workerd` bundles the entry and the codemode sandbox
and writes `dist/self-host-workerd/camelrun.capnp`, which wires the AI and
BROWSER shims, the R2 shim, every Durable Object and the camelFS container:

```sh
cd v2 && npm ci
docker build -f camelfsd/Dockerfile.cf-container -t camelfs:selfhost camelfsd
npm run build:self-host:workerd
cd dist/self-host-workerd
ADMIN_SECRET=... VAULT_SECRET=... TOOL_IDENTITY_PRIVATE_JWK=... \
TOOL_IDENTITY_ISSUER=http://127.0.0.1:8787/v2 DEFAULT_MODEL=mock/default \
BRAVE_SEARCH_API_KEY=... \
  ../../node_modules/.bin/workerd serve camelrun.capnp --experimental
```

`v2/self-host/workerd/build.mjs` lists the options: the port, the storage
directory, the image names, and the search, Workers AI and browser settings.
The API listens on 8787, so the config expects Kitesurf on 9222
(`docker run -p 127.0.0.1:9222:8787 ghcr.io/cloudflare/kitesurf`). With Chrome
for sessions and Workers AI for `cloudflare/*` decisions:

```sh
BROWSER_CDP_URL=http://127.0.0.1:9333/json/version SELF_HOST_WORKERS_AI_ACCOUNT_ID=<account> \
  npm run build:self-host:workerd
cd dist/self-host-workerd && SELF_HOST_WORKERS_AI_API_TOKEN=... ADMIN_SECRET=... ... workerd serve camelrun.capnp --experimental
```

The shim part of the generated `camelrun.capnp` is service bindings back into
the API Worker's own entrypoints, and one more SQLite Durable Object:

```capnp
const api :Workerd.Worker = (
  bindings = [
    (name = "AI", service = (name = "api", entrypoint = "AiShim")),
    (name = "BROWSER", service = (name = "api", entrypoint = "BrowserShim")),
    (name = "BROWSER_SHIM_SESSIONS", durableObjectNamespace = "BrowserShimSessionDO"),
    (name = "SELF_HOST_SEARCH_PROVIDERS", text = "{\"ceramic\":\"brave\"}"),
    (name = "BROWSER_CDP_URL", text = "http://127.0.0.1:9333/json/version"),
    (name = "SELF_HOST_WORKERS_AI_ACCOUNT_ID", text = "<account>"),
    (name = "SELF_HOST_WORKERS_AI_API_TOKEN", fromEnvironment = "SELF_HOST_WORKERS_AI_API_TOKEN"),
    # ... the Worker's own settings, Durable Objects and R2 shim
  ],
  durableObjectNamespaces = [
    (className = "BrowserShimSessionDO", uniqueKey = "camelrun-v2-BrowserShimSessionDO", enableSql = true),
    # ...
  ],
);
```

The config grants the camelFS container `SYS_ADMIN`, `/dev/fuse` and
`apparmor=unconfined`, which is what FUSE and overlayfs need, and which gives a
process in the container root-equivalent access on a rootful Docker host. Run it
on a host you would trust with that, or under rootless Docker.

Two host requirements, and the images in `v2/self-host/docker/` for hosts that
lack them (Fly.io sprites lack both):

- The sidecar's iptables rules use the `socket` match
  (`CONFIG_NETFILTER_XT_MATCH_SOCKET`). Without it the sidecar exits with
  `Extension socket revision 0 not supported` and every start fails with
  `Container failed to start`. `Dockerfile.egress-no-xt-socket` rewrites that
  rule into the nftables `socket` expression; pass it as `EGRESS_IMAGE`.
- `camelfs-cf-containerd` makes PID 1 non-dumpable, so `docker exec` (the
  startup probe) needs `CAP_SYS_PTRACE` on the host. Without it the probe fails
  with `Container startup probe exited with 128`. `Dockerfile.camelfs-no-ptrace`
  is a test-only image that keeps a shell as PID 1.

### wrangler dev

From `v2/`, with `ADMIN_SECRET`, `VAULT_SECRET` and your search key in
`self-host/.dev.vars`:

```sh
npx wrangler dev -c self-host/wrangler.jsonc         # bash through a camelfsd at CAMELFS_URL
npx wrangler dev -c self-host/wrangler.celld.jsonc   # bash in the camelFS container on Docker
```

On Linux, wrangler grants the container FUSE privileges only under rootless
Docker (or WSL and macOS); under rootful Docker the mount fails with
`fusermount3: fuse device not found`. wrangler always pulls the egress image,
so a custom one must come from a registry (`MINIFLARE_CONTAINER_EGRESS_IMAGE`).

### celld

celld (`github.com/denoland/celld`) is Deno's runtime for Workers code outside
Cloudflare: it reads a wrangler config and runs the Worker, its Durable Objects,
R2 and Queues itself. It is the containers option in the sense that it starts a
Container class's containers on a local OCI runtime, as Cloudflare Containers
would.

`celld dev self-host/wrangler.celld.jsonc` runs everything except the camelFS
container. The config binds the shims as in `wrangler.jsonc`, including
`BrowserShimSessionDO`; that Durable Object was added after the 2026-12-01 celld
run and has been tested on wrangler dev and plain workerd only. celld rejects these keys of `worker/wrangler.production.jsonc`:
`account_id`, `analytics_engine_datasets`, `browser`, `images`, `keep_vars`,
`minify`, `observability`, `preview_urls`, `routes`, `workers_dev`, and
`containers[0].images`; `self-host/wrangler.celld.jsonc` leaves them out.

The container is blocked twice:

- `interceptOutboundHttp()` is not implemented in celld, so the container
  cannot read its blobs.
- celld starts every container with `CapDrop: ALL`, `no-new-privileges` and no
  devices, whatever `CELLD_CONTAINER_RUNTIME` names, so FUSE and overlayfs
  cannot mount (`mount: permission denied`, no `/dev/fuse`).

Until celld supports both, set `CAMELFS_BACKEND=http`, `CAMELFS_URL` and
`CAMELFS_SIGNING_KEY` to an external `camelfsd --backend local --vm-driver local`,
as the e2e tests do. Commands then run on that host with no isolation, and the
repositories live in camelfsd's data directory rather than R2.

### Tests

- `v2/tests/self-host.test.ts` runs the Worker with both shims bound (wrangler,
  Miniflare): `web_search` through `websearch`, `/v2/decisions` on
  `cloudflare/clef-flash` through `run` against a stub Workers AI REST API (the
  exact request body), browser tools through `quickAction`, and a Chromium
  session through `acquire`/`connectSession`/`closeSession` on a stub browser,
  plus every unconfigured case's error.
- `v2/tests/self-host-cdp-scope.test.ts` drives camelRun's session manager
  through the scoping proxy and checks that nothing outside the session's
  context is reachable.
- `v2/tests/self-host-chrome.test.ts` repeats the session run on a real headless
  Chrome; it is skipped unless `CHROME_BIN` names one.
- `v2/self-host/smoke.ts` checks a running deployment, now including `ai-run`
  and, with `--browser-session`, a Chromium session across two runs. It passed
  on plain workerd with headless Chrome 158 on 2026-12-02.

## Not covered

- Backups. State lives in DO SQLite and R2; there's no export tool.

## Ops reports

The cross-tenant ops reports read a D1 rollup by default (`OPS_REPORT_SOURCE=d1`, see
[Ops rollup (D1)](deploy-your-own-cloudflare.md#ops-rollup-d1)). The self-host configs set
`OPS_REPORT_SOURCE=live`: each report reads every tenant's Durable Object, which is fine for a few tenants. Under
`wrangler dev`, Miniflare runs D1 locally, so the rollup works there too: add the `OPS_DB` binding from
`v2/worker/wrangler.example.jsonc` (the rollup runs on the `durable_object` engine the self-host configs select; see
[Durable tasks](#durable-tasks)), run
`npx wrangler d1 migrations apply OPS_DB --local -c self-host/wrangler.jsonc`, set `OPS_REPORT_SOURCE=d1`,
and start a slot with `POST /v2/admin/ops/rollup` (wrangler dev runs no cron
unless started with `--test-scheduled`). Plain workerd has no D1: keep `live`.
