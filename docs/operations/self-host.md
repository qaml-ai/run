# Running your own copy

camelRun v2 only runs on Cloudflare. To run your own copy, deploy the v2
Workers to your own Cloudflare account. There's no Docker image and no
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
  [the self-host shims](#plain-workerd-with-the-self-host-shims).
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
| `bash` and workspace files | Containers (`CamelfsContainerDO`) | Run `v2/camelfsd` yourself and point `CAMELFS_URL` at it |
| Agents, runs, history, billing | Durable Objects (SQLite) | workerd runs them locally (`durableObjectStorage`) |

`v2/scripts/check-worker-config.ts` (`npm run check:config`) prints what a
config turns on and fails on one that cannot work.

## Plain workerd, with the self-host shims

`v2/self-host/` runs camelRun without Workers AI or Browser Run. Its entry
(`v2/self-host/index.ts`) is the Worker plus two stand-ins from
`v2/self-host/shims.ts`, bound to the Worker's own entrypoints
(`v2/self-host/wrangler.jsonc`):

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

Run it with Wrangler's local runtime (workerd), from `v2/`, with
`ADMIN_SECRET`, `VAULT_SECRET` and your search key in `self-host/.dev.vars`:

```sh
npx wrangler dev -c self-host/wrangler.jsonc
```

Or bundle it (`npm run build:self-host`, written to `dist/self-host/`) and
write a workerd config of your own. The part that wires the shims is two service
bindings back into the same Worker:

```capnp
const camelrun :Workerd.Worker = (
  modules = [ (name = "index.js", esModule = embed "dist/self-host/index.js") ],
  compatibilityDate = "2026-03-24",
  compatibilityFlags = ["nodejs_compat"],
  bindings = [
    (name = "AI", service = (name = "camelrun", entrypoint = "AiShim")),
    (name = "BROWSER", service = (name = "camelrun", entrypoint = "BrowserShim")),
    (name = "WEB_SEARCH_DEFAULT_PROVIDER", text = "brave"),
    (name = "SELF_HOST_SEARCH_PROVIDERS", text = "{\"ceramic\":\"brave\"}"),
    (name = "BRAVE_SEARCH_API_KEY", fromEnvironment = "BRAVE_SEARCH_API_KEY"),
    (name = "BROWSER_KITESURF_CDP_URL", text = "ws://127.0.0.1:8787/devtools/browser"),
    (name = "TENANT_DO", durableObjectNamespace = "TenantDO"),
    (name = "AGENT_DO", durableObjectNamespace = "AgentDO"),
    # ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL and the rest as in self-host/wrangler.jsonc
  ],
  durableObjectNamespaces = [
    (className = "TenantDO", uniqueKey = "camelrun-tenant", enableSql = true),
    (className = "AgentDO", uniqueKey = "camelrun-agent", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "camelrun-do"),
);
```

## Not covered

- A packaged plain-workerd deployment. The shims above cover search and the
  browser, but `bash` and the workspace need a `camelfsd` you run yourself; the
  Go tree's `--backend=aws` and Firecracker VM driver are unused.
- Backups. State lives in DO SQLite and R2; there's no export tool.
