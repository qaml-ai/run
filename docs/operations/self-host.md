# Running your own copy

The supported way to run your own copy of camelRun v2 is to deploy the v2
Workers to your own Cloudflare account. Running it on your own machines, on
plain workerd with Docker or on celld, is experimental: see
[Outside Cloudflare](#outside-cloudflare-experimental). There's no Docker image and no
Postgres: the Docker/Postgres self-host of v1 was deleted along with v1 on
2026-11-21.

This isn't a packaged, supported path yet. The configurations are written for
camelAI's own account and domains, so expect to edit them.

## What you need

- A Cloudflare account on a plan with Durable Objects (SQLite), R2, Queues,
  Containers, Browser Run, Workers AI, Images and Workers Analytics Engine. All
  of these are bound in `v2/worker/wrangler.production.jsonc`. Web Search runs
  through the account's `default` AI Gateway (every account has one; set
  `CF_AI_GATEWAY_ID` to use another) and is paid with AI Gateway credits. Without Workers AI or Browser Run, see
  [the self-host shims](#the-ai-and-browser-shims).
- Node 22+ and Go 1.24+, to build and test (see [AGENTS.md](../../AGENTS.md)).
- Model provider keys. Set them per tenant through `PUT /v2/providers/:provider`,
  or as Worker secrets for platform-provided models.

## Configurations

| Config | What it deploys |
| --- | --- |
| `v2/worker/wrangler.pilot.jsonc` | A separate API Worker with its own DOs, R2 buckets, containers and queue. It has no `CODEMODE_SANDBOX` binding, no `VoiceCallDO` and no `BROWSER` binding: copy those from the production config if you need codemode, voice or the browser |
| `v2/worker/wrangler.production.jsonc` | The production API Worker `camelrun-v2-prod` |
| `v2/codemode-sandbox/wrangler.jsonc` | The `CodemodeSandbox` Worker, which the API Worker binds by `script_name` |
| `v2/svg-renderer/wrangler.jsonc` | The SVG renderer, bound as `SVG_RENDERER` |
| `v2/ingress/wrangler.jsonc` | The edge router, console and `/ops` (optional, if you call the API Worker directly) |
| `v2/worker/wrangler.jsonc` | Local development and tests |

## What to change

- **`account_id`.** Every config hard-codes camelAI's account id
  (`85bbd288…`). Replace it, or remove it and let `CLOUDFLARE_ACCOUNT_ID` set
  it.
- **Routes and hostnames.**
  - `routes` name `run.camelai.com` and `agents.camelai.dev`.
  - The ingress code also checks those hostnames (`v2/ingress/index.ts`).
  - So do `TOOL_IDENTITY_ISSUER` and `VOICE_PUBLIC_URL` in the Worker vars.
- **Resource names.** Create the R2 buckets and the queue named in the config,
  or rename them.
- **Secrets.** Set these as Worker secrets:
  - `ADMIN_SECRET`: the bootstrap and operator key.
  - `VAULT_SECRET`: it seals provider keys. If it's unset, the code falls back
    to a fixed development value (`v2/worker/src/crypto.ts`), so always set it.
  - `TOOL_IDENTITY_PRIVATE_JWK`: it signs webhook tool calls.

  Use Wrangler's `--secrets-file` on the first deploy, and keep that file
  outside the checkout.
- **Vars.** Check `SIGNUP_MODE`, the abuse controls (`v2/docs/SIGNUP_ABUSE.md`),
  `STRIPE_MODE` (leave Stripe unconfigured unless you sell credit), and
  `DEFAULT_MODEL`.

## Deploy

From `v2/`, deploy the codemode sandbox and SVG renderer first, because the
production config binds both (the pilot binds only the SVG renderer):

```sh
cd v2
npm ci
npx wrangler deploy -c codemode-sandbox/wrangler.jsonc
npx wrangler deploy -c svg-renderer/wrangler.jsonc
npx wrangler deploy -c worker/wrangler.pilot.jsonc   # builds and pushes the camelFS container image too
```

Create a tenant with the admin key, then use the API key it returns:

```sh
curl -s https://<your-host>/v2/tenants -H "X-Admin-Key: $ADMIN_SECRET" \
  -H "Content-Type: application/json" -d '{"name": "me", "initialCreditsUsd": 10}'
```

Check `/v2/health`, then run an agent and a `bash` command, which boots a
container. `v2/README.md` has the production smoke steps.

## Which features need which Cloudflare products

The Worker uses two Cloudflare bindings, and only a small part of each. Every use
of `AI` is in `v2/worker/src/bindings/ai-search.ts` (Web Search,
`env.AI.websearch`), and every use of `BROWSER` is in
`v2/worker/src/bindings/browser.ts` (Browser Run's `quickAction`). Anything that
implements that part can be bound in their place.

| Feature | On Cloudflare | Without it |
| --- | --- | --- |
| `web_search` on `cloudflare-ceramic` (the default), `cloudflare-exa`, `cloudflare-linkup` | Workers AI (`"ai": {"binding": "AI"}`), through the account's `default` AI Gateway (or the one `CF_AI_GATEWAY_ID` names), paid with AI Gateway credits | Set `WEB_SEARCH_DEFAULT_PROVIDER` to `exa`, `brave` or `parallel` with its key, or bind the AI shim |
| `web_search` on `exa`, `brave`, `parallel` | Nothing: a direct API call with `EXA_API_KEY`, `BRAVE_SEARCH_API_KEY` or `PARALLEL_API_KEY` (or a tenant's own key) | Works the same |
| Browser tools, engines `kitesurf` (default) and `chromium` | Browser Run (`"browser": {"binding": "BROWSER"}`) | Bind the browser shim, with a Kitesurf or Chrome DevTools endpoint |
| Browser tools on a tenant's own browser (`browser: {provider: "cdp"}`) | Nothing: the Worker speaks CDP to the tenant's endpoint | Works the same |
| `bash` and workspace files | Containers (`CamelfsContainerDO`) | workerd's own Containers on Docker, or a `v2/camelfsd` you run yourself with `CAMELFS_URL` pointing at it |
| Agents, runs, history, billing | Durable Objects (SQLite) | workerd runs them locally (`durableObjectStorage`) |
| Media, camelFS blobs | R2 | The R2 shim on plain workerd; wrangler dev and celld have R2 |

`v2/scripts/check-worker-config.ts` (`npm run check:config`) prints what a
config turns on and fails on one that cannot work.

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
| Web search, browser | the AI and BROWSER shims | the shims | the shims |
| Images, Analytics Engine | not bound | not bound | not available |

### The AI and BROWSER shims

Two stand-ins from `v2/self-host/shims.ts` replace Workers AI and Browser Run.
Each runtime binds them to the Worker's own entrypoints, as `AI` and `BROWSER`:

- **`AiShim`** answers `websearch({provider, query, limit})` with the direct
  provider you mapped that Cloudflare provider to in
  `SELF_HOST_SEARCH_PROVIDERS` (for example `{"ceramic":"brave"}`), on that
  provider's key. The result says what answered (`answeredBy`). A provider you
  did not map fails with `search_provider_not_configured`; nothing else answers
  in its place. Search quality is that provider's, not Ceramic's. Searches are
  still priced as the Cloudflare provider the agent named; set
  `WEB_SEARCH_DEFAULT_PROVIDER` to the direct provider for its own price. The
  shim ignores the gateway id the Worker sends.
- **`BrowserShim`** runs the Quick Actions camelRun uses (markdown, screenshot,
  snapshot, and extract's scrape, links, content and accessibility tree) over
  the Chrome DevTools Protocol. Engine `kitesurf` goes to
  `BROWSER_KITESURF_CDP_URL` and `chromium` to `BROWSER_CDP_URL`, with
  `BROWSER_KITESURF_CDP_HEADERS` / `BROWSER_CDP_HEADERS` (JSON, as secrets) on
  the connection. An engine with no endpoint fails with
  `browser_not_configured`; the other engine is not used in its place.
  Kitesurf is the default engine here as in production.
  The shim has no session methods: interactive sessions (`browser_open` and the
  rest) on the Cloudflare provider fail with `browser_sessions_unsupported`.
  For sessions, give agents `browser: { provider: "cdp" }` and a `cdp` provider
  record pointing at your Chrome or Kitesurf DevTools endpoint
  (`docs/guides/browser.md`).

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
directory, the image names, and the search and browser settings. The API
listens on 8787, so the config expects Kitesurf on 9222
(`docker run -p 127.0.0.1:9222:8787 ghcr.io/cloudflare/kitesurf`).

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

`celld dev self-host/wrangler.celld.jsonc` runs everything except the camelFS
container. celld rejects these keys of `worker/wrangler.production.jsonc`:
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

## Not covered

- Backups. State lives in DO SQLite and R2; there's no export tool.
