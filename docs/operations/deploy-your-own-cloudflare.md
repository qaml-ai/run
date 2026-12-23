# Deploying camelRun into your own Cloudflare account

This guide takes you from an empty Cloudflare account to a working camelRun v2: the API, agents, workspaces with
`bash`, web search and the browser. You deploy four Workers from this repository with Wrangler. Nothing here needs
Postgres, Docker images of ours, or anything outside Cloudflare except the model provider keys you choose.

To run camelRun outside Cloudflare (workerd and Docker, or celld), see [Running your own copy](self-host.md).

Every setting, secret and binding is listed in `v2/config/settings.json`, with what it is for, whether you need it
and its default. `v2/tests/config-docs.test.ts` fails when the code reads a setting that the list or this guide is
missing, so the [settings reference](#settings-reference) below is complete for this commit.

## Quick install

The self-host installer (`v2/scripts/byo-deploy.ts`) automates the guide below end to end in your Cloudflare account.
It runs preflight permission checks first, creates only missing resources prefixed with `--instance` (never deletes
anything, ignores unrelated Workers/buckets/zones), generates secrets once, deploys all five Workers in order, and
bootstraps the operator tenant.

It refuses camelAI's own Cloudflare accounts, with no override: the production account ID, and any account with a
Worker script named `camelrun-v2-prod`, `camelrun-v2-prod-tenant`, `camelrun-v2-prod-camelfs`, `camelrun-v2-pilot`,
`camelrun-v2-chiridion-staging`, `camelrun-v2-scan-login-edge`, `chiridion-app` or `chiridion-app-staging`, or a zone
named `camelai.com`, `camelai.dev` or `qaml.ai`. The zone part
needs **Zone: Read**; without it, preflight skips that part and says so.

**Prerequisites:**

- Cloudflare **Workers Paid** account with **R2** enabled once in the dashboard.
- **Docker** running locally (`docker version` works) to build and push the camelFS workspace container image.
- **Node 22+**, with `cd v2 && npm ci` run once.
- A Cloudflare API token stored in a private file (`--token-file`; never read from ambient environment variables) with:
  - **Workers Scripts: Edit**, **Workers R2 Storage: Edit**, **Queues: Edit**, **Containers: Edit**, **Account Settings: Read**
  - **D1: Edit** (optional: omit or pass `--no-d1` to run ops reports live with `OPS_REPORT_SOURCE=live`)
  - **Workers Routes: Edit** (only for `--domain` mode)

**Option 1 — `workers.dev` mode (no custom domain needed):**

```sh
cd v2
npm run byo:deploy -- \
  --account-id <your-32-hex-account-id> \
  --token-file ~/.secrets/cf.token \
  --workers-dev \
  --default-model openrouter/openai/gpt-6-luna \
  --model-key-file ~/.secrets/openrouter.key \
  --smoke
```

Only the ingress Worker is public (`<instance>-ingress.<subdomain>.workers.dev`, `workers_dev: true`). The account must
already have a workers.dev subdomain. `--workers-dev-subdomain <name>` claims one when it has none. That is an
**account-wide** change (every Worker in the account shares the subdomain), so it only happens with that flag, and the
dry-run plan and confirm prompt list it.

In both modes the API Worker and helper Workers stay private (`workers_dev: false`, no routes; security review R1)
and get traffic only through the ingress `V2` service binding, so the ingress's header stripping always applies.
Any unlisted `*.workers.dev` hostname is refused with `403 host_not_allowed`. Because the ingress strips
`X-Admin-Key` on `/v2/*`, the installer enables `OPS_ADMIN_KEY_DOOR=on` on the rendered ingress config. Admin calls
without Cloudflare Access then go to `/ops/v2/*` (for example `POST /ops/v2/tenants`, which the installer uses to
create the operator tenant in both modes, and `POST /ops/v2/billing/credits`). Once Cloudflare Access
(`AGENT_ADMIN_ACCESS_TEAM` / `AGENT_ADMIN_ACCESS_AUD`) is configured, Access always wins. The installer also sets
`INGRESS_ROOT_REDIRECT_URL=/console/` (so `GET /` opens your console) and `DEPLOYMENT_KIND=self_host` on the API Worker
(so `GET /v2/health/deep` checks only settings every deployment needs, not camelAI production's list).

**Option 2 — custom domain on a Cloudflare zone:**

```sh
cd v2
npm run byo:deploy -- \
  --account-id <your-32-hex-account-id> \
  --token-file ~/.secrets/cf.token \
  --domain run.example.com --zone example.com \
  --default-model openrouter/openai/gpt-6-luna \
  --model-key-file ~/.secrets/openrouter.key
```

**Useful flags:**

- `--dry-run`: prints the full plan and validates the generated API Worker config without calling Cloudflare or writing files.
- `--instance <name>`: prefix for all Workers, R2 buckets, Queues, D1, and Workflows (default: `camelrun`).
- `--model-key-file <path>`: optional; omit it if tenants will bring their own keys (`PUT /v2/providers/:provider`) or when using a keyless model such as `mock/default`.
- `--no-d1`: skip D1 provisioning and run ops reports live (`OPS_REPORT_SOURCE=live`, no `OPS_DB` binding). Also enabled automatically if the token lacks D1 access.
- `--smoke`: after deploy, runs a `mock/default` agent with `bash` that writes `/workspace/smoke.txt` and reads it back in a second run to verify camelFS persistence.

**State and upgrades:**

- State lives in `~/.camelrun-deploy/<instance>/` (override with `--state-dir`), mode `0700`: `secrets.json` (mode `0600`), `operator.json` (mode `0600`), rendered Wrangler `configs/`, and `last-run.json` (step timings, health, and smoke status; never secret values).
- **Re-running the same command upgrades in place**: it reuses existing secrets (never regenerates `VAULT_SECRET`), re-renders configs from the current `wrangler.example.jsonc` templates so new bindings and migrations flow through, skips creating existing resources, redeploys every Worker, and keeps `operator.json`. R2 buckets and the D1 database are looked up by name and Queues read every page, so a large account never hides an existing resource; a create that answers "already exists" reuses it.
- **Keep `secrets.json` safe.** If `<instance>-api` already exists in the account but `secrets.json` is missing or incomplete (another machine, a lost or different `--state-dir`), the installer stops and names the path to restore. New secrets would make every sealed tenant secret (provider keys and other vault data) unreadable and end existing console sessions. If that data is already lost, `--reset-secrets` generates new secrets anyway and warns.
- **Keep `operator.json` safe.** It is the only copy of the operator API key: the installer writes the raw response there (mode `0600`) before parsing it. If `operator.json` is missing but a tenant named `operator` exists, the installer stops instead of minting a second one. Restore the file, or mint a new key for that tenant with `POST /v2/tokens` using a key it still has (or from the console), or pass `--new-operator` to create another operator tenant.

The rest of this page is the manual step-by-step guide and complete settings reference.

## What you deploy

| Worker | Config to start from | What it does |
| --- | --- | --- |
| `camelrun-v2-codemode-sandbox` | `v2/codemode-sandbox/wrangler.example.jsonc` | The `CodemodeSandbox` Durable Object that runs `codemode` scripts. The API Worker binds it by script name |
| `camelrun-v2-svg-renderer` | `v2/svg-renderer/wrangler.example.jsonc` | Renders SVG to PNG. Bound by the API Worker as `SVG_RENDERER` |
| `camelrun-v2` | `v2/worker/wrangler.example.jsonc` | The API (`/v2`), every Durable Object, and the camelFS workspace container |
| `camelrun-v2-ingress` | `v2/ingress/wrangler.example.jsonc` | The public front door: `/v2` (forwarded to the API Worker over its `V2` binding, with admin and internal headers stripped), the console, `/ops`, OAuth, `/mcp` and the compatibility APIs (`/anthropic`, `/openai`, `/agentcore`) |
| `camelrun-v2-ops-mcp` | `v2/ops-mcp/wrangler.example.jsonc` | The operator MCP servers at `/ops/mcp` and `/ops/scan-login/mcp`. No route and no secrets: the ingress authorizes each request and calls it over its `OPS_MCP` binding. Optional: without it those two routes answer `503` |

The example configs match production (`wrangler.production.jsonc` and the others) in everything but names, routes
and camelAI's own settings; the config test keeps them that way. `v2/scan-login-edge/` is camelAI's security-scanner
login and is not needed.

## Prerequisites

- **A Cloudflare account on the Workers Paid plan.** Durable Objects with SQLite, R2, Queues, Containers, Browser Run,
  Workers AI, Images and Workers Analytics Engine all need it.
- **These products enabled on the account:**
  - R2: open **R2 Object Storage** in the dashboard once and accept the terms.
  - Containers: included in Workers Paid. Wrangler builds the image locally, so the machine you deploy from needs
    Docker running (`docker version` must work).
  - Browser Run (formerly Browser Rendering): included in Workers Paid, nothing to turn on.
  - AI Gateway: the account's `default` gateway is used unless you set `CF_AI_GATEWAY_ID`. Load **credits** on it
    (dashboard: **AI > AI Gateway**, credits / unified billing): Cloudflare Web Search, the default `web_search`
    provider, is paid from them.
  - Workers Analytics Engine: open **Workers & Pages > Analytics Engine** once to enable it. Datasets are created on
    the first write; there is nothing to create by hand.
  - Queues and Durable Objects: included in Workers Paid.
- **A domain on Cloudflare** (an active zone), for the routes. The examples use `run.example.com` in the zone
  `example.com`.
- **Node 22+**, and for the console build the repository root's dependencies.
- **Wrangler auth.** `npx wrangler login` (interactive), or `CLOUDFLARE_API_TOKEN` set to an API token. Start the
  token from the **Edit Cloudflare Workers** template and add **Workers R2 Storage: Edit**, **Queues: Edit** and
  **Containers: Edit**, for the one account and zone. When a command fails for a permission, the error names it.
- **At least one model provider key** (OpenRouter, Anthropic, OpenAI, Gemini or Azure OpenAI), unless every tenant
  brings its own with `PUT /v2/providers/:provider`.

Install the v2 dependencies once:

```sh
git clone https://github.com/qaml-ai/run.git camelrun && cd camelrun/v2
npm ci
```

All commands below run from `v2/` unless they say otherwise.

## Create the resources

The names match the example configs. If you change one, change it in the config too.

```sh
npx wrangler r2 bucket create camelrun-v2-media
npx wrangler r2 bucket create camelrun-v2-camelfs
npx wrangler queues create camelrun-v2-events
npx wrangler queues create camelrun-v2-events-dlq
npx wrangler d1 create camelrun-v2-ops   # put the printed database_id in the OPS_DB binding, then:
npx wrangler d1 migrations apply OPS_DB --remote -c worker/wrangler.example.jsonc
```

- **The dead-letter queue** (`camelrun-v2-events-dlq`) must exist before the first deploy: the API Worker's events
  consumer names it as its `dead_letter_queue`, and the Worker consumes it too. A webhook or channel reply that fails
  its six attempts (30 s backoff, doubling) lands there and raises `ops.event_dead_lettered`. A dead-letter queue is
  named `<events queue>-dlq`; the Worker tells it apart by that suffix.
- **Upgrading a deployment made before 2026-12-02**: create the dead-letter queue first, then deploy. For camelAI's own:
  `npx wrangler queues create camelrun-v2-prod-events-dlq`, `npx wrangler queues create camelrun-v2-pilot-events-dlq`
  and `npx wrangler queues create camelrun-v2-chiridion-staging-events-dlq`.
- **Upgrading a deployment that set `CAMELFS_BASE=snapshot`**: the snapshot base is gone (2026-12) and
  every workspace boots from the camelFS image. Set `CAMELFS_BASE=image` and deploy that first, then this release; then
  delete what the snapshot base used: the R2 bucket `<name>-camelfs-base` (empty it first) and the Workflows
  `<name>-camelfs-base` and `<name>-camelfs-env` (`npx wrangler workflows delete <workflow>`). Sandbox environments
  are rebuilt on the image on their next use.
- **Upgrading to system packages (2026-12-03, daemon protocol 8, sandbox policy 6)**: nothing to set. Deploy the Worker
  and its image together, as usual: environments are keyed by image and daemon protocol, so every sandbox environment
  builds again on its next use, and containers on the protocol-7 daemon are replaced. Environments with
  `packages.system` reach `deb.debian.org` from their build container (through the platform's egress gateway), and
  `snapshot.debian.org` on a rebuild that pins versions the CDN no longer has; a deployment whose Workers cannot reach
  them gets `environment_package_install_failed` on those builds. During the
  rollout an agent object or environment builder still on the old code answers `503 sandbox_policy_unconfirmed` for
  such an environment rather than building it without its packages.
- **Durable Objects** are created by the deploy, from each config's `migrations`.
- **The container image** is built and pushed by the API Worker's deploy, from `camelfsd/Dockerfile.cf-container`.
- **Workflows** (`ops-rollup`, agent deletion, OpenAI automations, the abuse stop and recovery) are created by the
  deploy, from each config's `workflows`.
- **Analytics Engine** creates the `camelrun_runs` dataset on the first write.
- **AI Gateway**: use `default` and set nothing. To use a gateway of your own, create it (dashboard **AI > AI
  Gateway > Create Gateway**, or the API below), load credits on it, and set `CF_AI_GATEWAY_ID` to its id:

  ```sh
  curl -sS -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/ai-gateway/gateways" \
    -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
    -d '{"id":"camelrun","cache_ttl":0,"cache_invalidate_on_update":false,"collect_logs":false,"rate_limiting_interval":0,"rate_limiting_limit":0,"rate_limiting_technique":"fixed"}'
  ```

- **Turnstile** (optional, for public sign-up): see [Sign-up and abuse controls](#sign-up-and-abuse-controls).

## Copy and edit the configs

Copy each example to a name of your own. Keeping your copies next to the examples makes upgrades a diff:

```sh
for d in codemode-sandbox svg-renderer worker ingress; do cp $d/wrangler.example.jsonc $d/wrangler.mine.jsonc; done
```

Then, in each `wrangler.mine.jsonc`:

- **Account.** The examples name no account. Set `CLOUDFLARE_ACCOUNT_ID` in your shell, or add
  `"account_id": "<your account id>"` (dashboard: **Workers & Pages**, right-hand column).
- **Routes.** Replace `run.example.com` and `example.com` in `ingress/`; the ingress takes `<host>/*`. The API Worker
  has **no routes** and `workers_dev: false` (security review R1): the ingress forwards `/v2` to it over the `V2`
  service binding after stripping `X-Admin-Key`, `X-Tenant-Id`, `X-OAuth-Session`, `X-Ops-Viewer` and `x-internal-*`.
  Don't add a route to it; a public API route would skip that stripping. Admin calls go through the ingress's
  `/ops/v2/*` door (see [First run](#first-run)).
- **Deployment kind.** Keep `DEPLOYMENT_KIND` set to `self_host` in `worker/` (the example sets it), so
  `GET /v2/health/deep` checks only the settings every deployment needs, not camelAI production's list.
- **Hostnames.** Set `PUBLIC_HOSTNAMES` to your host in `worker/` and `ingress/` (comma-separated if you have
  aliases; the first is the primary). The ingress answers only on these and refuses every request without them.
- **Public URLs.** In `worker/wrangler.mine.jsonc`, set `TOOL_IDENTITY_ISSUER` to `https://<host>/v2` and
  `VOICE_PUBLIC_URL` to `https://<host>`.
- **Staff.** `OPS_ALLOWED_EMAIL_DOMAINS` (ingress) and `OPS_INTERNAL_DOMAINS` (API Worker) are empty in the
  examples: nobody is admitted to `/ops` or treated as staff by email domain. Set them to your own domains, or list
  people in `OPS_ALLOWED_EMAILS` / `OPS_ALLOWED_GITHUB` (see [Console and ops](#console-and-ops)).
- **Names.** If you rename a Worker, update whoever binds it: `CODEMODE_SANDBOX`'s `script_name` and
  `SVG_RENDERER`'s `service` in the API Worker, `V2`'s `service` in the ingress and the ops-mcp Worker, and
  `OPS_MCP`'s `service` in the ingress. The container's `name` is the
  API Worker's name. If you rename a bucket, queue or dataset, change `bucket_name` (also `FONT_BUCKET` in the SVG
  renderer, which shares the media bucket), `queue` (producer and consumer) or `dataset`.
- **`DEFAULT_MODEL`.** The built-in default, `azure/gpt-6-luna`, needs camelAI's Azure deployments. The example
  sets `anthropic/claude-sonnet-5-5`; set it to a model one of your platform keys serves (`GET /v2/models` lists
  the usable ones; `?include=unavailable` adds the rest, each with its `unavailableReason`).
- **Sign-up.** The example sets `SIGNUP_MODE` to `invite` on both Workers. Keep the two equal.
- **Leave these as they are:** `durable_objects` (including `code_update_strategy`), `migrations`, `containers`,
  `compatibility_date` and `compatibility_flags`. The config test checks the examples match production in these.
- **`V1_MIGRATION`** stays `off`: it is camelAI's own migration of v1 accounts.

Check a config before you deploy it. It reports what the config turns on and fails on one that cannot work:

```sh
node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/check-worker-config.ts worker/wrangler.mine.jsonc
```

`npm run check:config` runs the same check on every checked-in config.

### The ingress is required

The API Worker has no public route, so the ingress is how anything reaches it. By default the ingress sends `/` to
camelai.com and `/docs` to camelAI's docs; set `INGRESS_ROOT_REDIRECT_URL=/console/` and
`INGRESS_DOCS_REDIRECT_URL=/SKILL.md` in `ingress/wrangler.mine.jsonc` to keep visitors on your host (the
`byo:deploy` installer does).

## Secrets

Secrets are never in a config file. Create each value, keep it in a file outside the checkout, and give it to the
Worker. On the first deploy of a Worker, `--secrets-file` uploads them with the version (JSON or `.env` format); after
that, `wrangler secret put` changes one:

```sh
umask 077; mkdir -p ~/camelrun-secrets
# ... write ~/camelrun-secrets/worker.json and ingress.json as below ...
npx wrangler deploy -c worker/wrangler.mine.jsonc --secrets-file ~/camelrun-secrets/worker.json
npx wrangler secret put VAULT_SECRET -c worker/wrangler.mine.jsonc     # prompts for the value, or reads it from stdin
npx wrangler secret list -c worker/wrangler.mine.jsonc                 # names only
```

Generate the values:

```sh
openssl rand -base64 32        # ADMIN_SECRET, VAULT_SECRET, CONSOLE_SESSION_SECRET: one run each
node -e 'const {generateKeyPairSync, randomUUID} = require("node:crypto");
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  console.log(JSON.stringify({ ...jwk, kid: randomUUID() }))' > ~/camelrun-secrets/tool-identity.jwk
npx wrangler secret put TOOL_IDENTITY_PRIVATE_JWK -c worker/wrangler.mine.jsonc < ~/camelrun-secrets/tool-identity.jwk
node -e 'const {generateKeyPairSync, randomUUID} = require("node:crypto");
  const jwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
  console.log(JSON.stringify({ ...jwk, kid: randomUUID() }))' > ~/camelrun-secrets/wag-signing.jwk
npx wrangler secret put WAG_SIGNING_PRIVATE_JWK -c worker/wrangler.mine.jsonc < ~/camelrun-secrets/wag-signing.jwk
```

`Worker` below is the API Worker (`-c worker/wrangler.mine.jsonc`), `ingress` is `-c ingress/wrangler.mine.jsonc`.
Put each secret on every Worker the table names, with the same value.

| Secret | Workers | Need | What it is for | How to get it |
| --- | --- | --- | --- | --- |
| `ADMIN_SECRET` | Worker, ingress | Required | The admin key (`X-Admin-Key`): creating tenants, `/v2/admin/*`, and the ingress's calls to the Worker | `openssl rand -base64 32` |
| `VAULT_SECRET` | Worker (and the tenant and camelfs scripts, same value) | Required | Seals provider keys and other stored secrets. Unset, sealing and unsealing fail with `vault_secret_missing` (`check:config` reminds you). Replace it only as [Rotating the vault sealing key](vault-key-rotation.md) says: changing it in place makes every sealed value unreadable | `openssl rand -base64 32` |
| `VAULT_SECRET_NEXT` | Worker (and the tenant and camelfs scripts) | Only while rotating the vault key | The next vault key: values sealed under either key open. See [Rotating the vault sealing key](vault-key-rotation.md) | `openssl rand -base64 32` |
| `VAULT_SEAL_KEY` | Worker (and the tenant and camelfs scripts) | Only while rotating the vault key | A plain var, not a secret: `current` (default) or `next`, the key that seals new values | `next` during a rotation |
| `AGENTCORE_KEY_ID_SECRET` | Worker | Optional (AgentCore) | Tags new AgentCore access-key ids, so they survive a vault key rotation. Without it they are tagged under the vault key | `openssl rand -base64 32`, its own value |
| `CONSOLE_SESSION_SECRET` | Worker, ingress, tenant | Console | Seals console session cookies. Use the same value on all three Workers. Without it on the ingress, sign-in answers `console_auth_unconfigured` | `openssl rand -base64 32` |
| `TOOL_IDENTITY_PRIVATE_JWK` | Worker | Webhook tools, MCP runtime auth | Ed25519 private JWK with a `kid`; signs the identity token sent with custom tool and MCP calls. Its public key is served at `/v2/.well-known/jwks.json`. Missing or malformed: `tool_identity_unavailable` | The `node` command above |
| `TOOL_IDENTITY_RS256_JWKS` | Worker | Optional RS256 for RFC 9068 runtime MCP tokens. Omit for Ed25519. | Secret RSA JWKS with the active private key first and optional public rotation keys after it. Use unique `kid` values across both algorithms. | RSA keys of at least 2048 bits |
| `TOOL_IDENTITY_NEXT_PUBLIC_JWK` | Worker | Only while rotating the tool identity key | The public half (no `d`) of the key that will sign next, with its own `kid`: published in `/v2/.well-known/jwks.json` beside the signing key before the switch. See [Rotating the tool identity key](#rotating-the-tool-identity-key) | The public half of a new key |
| `MCP_AUDIENCE_POLICY` | Worker | Only while checking the MCP audience rule | A plain var. `observe`: MCP runtime tokens keep the entry's `audience` as given, and each call the tenant-bound rule would change or refuse logs `mcp_runtime_audience_change` (tenant, server name, origin, old and new `aud`). Unset: the rule is enforced | `observe` for a short scan before enforcing |
| `TOOL_IDENTITY_PREVIOUS_PUBLIC_JWK` | Worker | Only right after a planned rotation | The public half of the key that signed until the switch: still published, and its callback tokens still accepted, while they live. Never set it to a leaked key | The old key's public half |
| `WAG_SIGNING_PRIVATE_JWK` | Worker (and the tenant script, same value) | `wag` vault credentials and [AWS roles](../guides/aws-role-credentials.md) | EC P-256 private JWK with a `kid`, separate from the tool identity key; signs workload authorization grants (ES256, `typ: oauth-wag+jwt`). Its public key is served at `<issuer>/jwks.json`. Needs the plain vars `WAG_ISSUER_BASE_URL` (`https://<host>/v2`) and `WAG_ISSUER_MODE` (`deployment` on self-host). Missing or malformed: `wag_unavailable`. See [Workload authorization grants](../guides/workload-authorization-grants.md) | The second `node` command above |
| `WAG_SIGNING_NEXT_PUBLIC_JWK`, `WAG_SIGNING_PREVIOUS_PUBLIC_JWK` | Worker | Only while rotating the WAG key | Public halves (no `d`) of the next and previous grant signing keys, published beside the signing key. See [Rotating the WAG signing key](#rotating-the-wag-signing-key) | The public half of a key |
| `CAMELFS_SIGNING_KEY` | Worker | Only with `CAMELFS_BACKEND=http` | Signs tokens to an external camelfsd. Not used on Cloudflare (`CAMELFS_BACKEND=cloudflare`) | `openssl rand -hex 32` (an Ed25519 seed) |
| `TURNSTILE_SECRET` | Worker, ingress | Public sign-up | Turnstile Siteverify. See [Sign-up](#sign-up-and-abuse-controls) | The Turnstile widget |
| `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` | Worker | At least one, or tenants' own keys | Platform model keys. See [Model provider keys](#model-provider-keys) | The provider's console |
| `AZURE_OPENAI_SOL_API_KEY`, `AZURE_OPENAI_LUNA_API_KEY`, `AZURE_OPENAI_REALTIME_API_KEY` | Worker | Optional | Azure OpenAI resources (with their `_ENDPOINT` vars) | The Azure resource's **Keys and Endpoint** |
| `ELEVENLABS_API_KEY` | Worker | Voice | ElevenLabs voice agents and voice search | elevenlabs.io |
| `EXA_API_KEY`, `BRAVE_SEARCH_API_KEY`, `PARALLEL_API_KEY` | Worker | Only for those search providers | Platform keys of the direct `web_search` providers | exa.ai, brave.com/search/api, parallel.ai |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Worker | Selling credit | See [Billing](#billing-stripe) | The Stripe dashboard |
| `GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_SECRET` | ingress | OAuth sign-in | See [Console and ops](#console-and-ops) | The OAuth app |
| `BROWSER_RUN_API_TOKEN` | Worker | Kitesurf sessions | Interactive Kitesurf sessions. See [Browser](#browser) | An account API token with only Browser Run Write |

The secrets file is a flat JSON object of name to value, for example
`{"ADMIN_SECRET": "…", "VAULT_SECRET": "…", "TOOL_IDENTITY_PRIVATE_JWK": "{\"kty\":\"OKP\",…}"}`. A deploy only adds
or changes the secrets in the file; it never deletes others.

### Selecting RS256 for runtime access tokens

Leave `TOOL_IDENTITY_PRIVATE_JWK` in place for legacy and callback tokens. For RS256, set
`TOOL_IDENTITY_RS256_JWKS` on each Worker that signs runtime calls or serves discovery. Store a JSON object
with a `keys` array. Put the active private RSA JWK first. For rotation, append the next public JWK, wait for
the JWKS cache to refresh (60 seconds), then promote the new private JWK to the first position and keep the
old public JWK until outstanding tokens expire (two minutes). Never reuse a key ID. Check that verifiers
accept RS256 before enabling the setting. It affects every server that selected `rfc9068`.

### Rotating the tool identity key

`TOOL_IDENTITY_PRIVATE_JWK` signs MCP runtime-identity tokens and webhook-tool callback tokens; customers' servers
verify them against `/v2/.well-known/jwks.json` (served with `max-age=60`, but verifiers may hold keys longer). Rotate
it in two deploys of the secrets, never by replacing it in place:

1. Make a new key with a new `kid` (the `node` command above). Put its public half, the JSON without `d`, in
   `TOOL_IDENTITY_NEXT_PUBLIC_JWK`. JWKS now lists both keys; the old one still signs.
2. After verifiers have refreshed, put the new private key in
   `TOOL_IDENTITY_PRIVATE_JWK` and delete `TOOL_IDENTITY_NEXT_PUBLIC_JWK`. For a planned rotation, put the old public
   half in `TOOL_IDENTITY_PREVIOUS_PUBLIC_JWK` until the longest callback wait has passed (24 hours plus a minute), then
   delete it. **If the old key leaked, leave `TOOL_IDENTITY_PREVIOUS_PUBLIC_JWK` unset**: the old key leaves JWKS at
   once, and callback tokens it signed are refused even before they expire.

How long "refreshed" takes: the JWKS response has `max-age=60`, but verifiers cache on their own terms. The camelRun
SDK verifiers (`verifyRuntimeToken`, `serveTools`) keep a key set for up to 300 seconds, and integrators may cache
longer, so wait several minutes at the very least; give integrators who pin keys notice and an hour or more.

A rotation slot holding a private key (`d`), or a `kid` reused for a different key, does not stop signing: the
signing key still signs MCP and webhook-tool tokens. It breaks verification on our side instead: `GET
/v2/.well-known/jwks.json` and `/v2/tool-callbacks/:callId` answer `503 tool_identity_unavailable` until the slot is
fixed, rather than publish an ambiguous key set. Check the JWKS right after setting a slot.

### Rotating the WAG signing key

AWS role credentials use the same ES256 key and discovery endpoints. For split deployments, provision the
same `WAG_SIGNING_PRIVATE_JWK` on the API and tenant scripts before enabling the issuer. Set
`WAG_ISSUER_BASE_URL=https://<host>/v2` and the same `WAG_ISSUER_MODE` on both scripts.
Use `tenant` on shared installations. IAM must be able to fetch the discovery
document and JWKS over public HTTPS on port 443. The tenant script needs outbound HTTPS to
`sts.us-east-1.amazonaws.com`. No AWS keys are needed on any Worker.

`WAG_SIGNING_PRIVATE_JWK` signs workload authorization grants; authorization servers that trust your issuer fetch its
keys from `<issuer>/jwks.json` (`max-age=60`; they also refetch when a grant names a `kid` they don't hold). Rotate it
the same two-step way, with `WAG_SIGNING_NEXT_PUBLIC_JWK` and `WAG_SIGNING_PREVIOUS_PUBLIC_JWK`. A grant lives 30
seconds, so the previous slot can go a minute after the switch, and a leaked key leaves at once. Never reuse the tool
identity key here: the two are separate on purpose.
If a WAG key or slot is malformed (not P-256, a private part in a public slot, one `kid` for two keys, a key pair that
does not match), every issuer's `<issuer>/.well-known/openid-configuration` and `<issuer>/jwks.json` answer
`503 wag_unavailable` and no grant is signed, until the secret is fixed.

## Deploy

Deploy in this order: the API Worker binds the first two, the ops-mcp Worker binds the API Worker, and the ingress
binds both.

```sh
cd v2
npx wrangler deploy -c codemode-sandbox/wrangler.mine.jsonc
npx wrangler deploy -c svg-renderer/wrangler.mine.jsonc
node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/check-worker-config.ts worker/wrangler.mine.jsonc
docker version >/dev/null && npx wrangler deploy -c worker/wrangler.mine.jsonc --secrets-file ~/camelrun-secrets/worker.json
npx wrangler deploy -c ops-mcp/wrangler.mine.jsonc
(cd .. && npm ci && npm run build:console)      # the ingress serves console/dist, with /SKILL.md, /llms.txt and /llms-full.txt
npx wrangler deploy -c ingress/wrangler.mine.jsonc --secrets-file ~/camelrun-secrets/ingress.json
```

- The API Worker's deploy builds the camelFS image (`camelfsd/Dockerfile.cf-container`) with Docker, pushes it to
  your account's registry and rolls it out to the container. A later deploy that did not change `v2/camelfsd/` can
  skip that with `--containers-rollout=none`, as camelAI's CI does (`.github/workflows/deploy.yml`).
- The API Worker's `workflows` (agent deletion, OpenAI automations, and the abuse stop and recovery) are created or updated by the same deploy;
  nothing to create beforehand. A Workflow runs on the Worker's newest code at once, while Durable Objects may still
  run the previous release for up to a day, so each step asks the object for its capability first and retries until
  it has it. A Workflow whose name is taken in your account fails the deploy: rename it in your config.
- Durable Object code updates are deferred (`code_update_strategy`): a running object keeps its old code until it
  sleeps, for up to 24 hours. Keep that setting; it is what lets a deploy not kill running agents and containers.
- Run `wrangler` from `v2/`. The API Worker's config builds it first (`build.command`: `node scripts/split-build.mjs`)
  into `worker/.split/`, one ES module per lazily loaded part, and uploads those modules as they are (`no_bundle`):
  a cold isolate parses only the parts it uses. Keep the `main`, `build`, `no_bundle`, `find_additional_modules`,
  `base_dir` and `rules` lines of the example as they are.
- The split build stamps Git `HEAD` even with uncommitted edits. Git archives carry their commit too.
  For other source copies, set `CAMELRUN_COMMIT` to the full 40-character lowercase SHA at build time.
  The production API config requires a commit. For a dry run without one, use
  `SPLIT_DRY_RUN=1 wrangler deploy --dry-run` with the config. Never set this flag for an upload.
- `wrangler deploy --dry-run -c <config> --outdir dist/<name>` builds a Worker without uploading it. For the API
  Worker it builds the container image too, so it needs Docker as well, unless you add `--containers-rollout=none`.

## First run

Create an operator tenant with the admin key. The ingress strips `X-Admin-Key` from `/v2/*`, so admin calls use its
`/ops/v2/*` door: with Cloudflare Access configured, an Access service token (`CF-Access-Client-Id` and
`CF-Access-Client-Secret` headers instead of `X-Admin-Key`); without Access, set `OPS_ADMIN_KEY_DOOR=on` on the
ingress and send `X-Admin-Key` (see [Console and ops](#console-and-ops)). Its API key is printed once, so write it to
a private file:

```sh
export CR=https://run.example.com
umask 077
curl -sS -X POST "$CR/ops/v2/tenants" -H "X-Admin-Key: $ADMIN_SECRET" -H "Content-Type: application/json" \
  -d '{"name": "operator", "kind": "operator", "initialCreditsUsd": 25}' > ~/camelrun-secrets/operator.json
export CR_KEY=$(jq -r .apiKey ~/camelrun-secrets/operator.json)
curl -sS "$CR/v2/me" -H "Authorization: Bearer $CR_KEY" | jq
```

`kind: "operator"` keeps the tenant out of new-tenant quotas and abuse sampling. `initialCreditsUsd` is the platform
credit runs on platform keys draw from; `POST /v2/billing/credits` adds more. Tenants that bring their own model key
(`PUT /v2/providers/:provider`) are not charged for the model.

With `SIGNUP_MODE=invite`, people need an invite to create a console account:

```sh
curl -sS -X POST "$CR/ops/v2/admin/ops/invites" -H "X-Admin-Key: $ADMIN_SECRET" -H "Content-Type: application/json" \
  -d '{"expiresInHours": 72, "uses": 1, "note": "first operator"}' | jq -r .invite.code
```

## Verify

```sh
curl -sS "$CR/v2/health"                     # {"ok":true,"service":"camelrun-worker-v2"}
curl -sS "$CR/healthz"                       # the same, through the ingress
curl -sS "$CR/v2/models" -H "Authorization: Bearer $CR_KEY" | jq 'length'   # usable models; 0 means no key serves any
```

Then an agent with a shell, search and the browser, on a real model:

```sh
curl -sS -X PUT "$CR/v2/agents/smoke" -H "Authorization: Bearer $CR_KEY" -H "Content-Type: application/json" \
  -d '{"instructions": "Be brief.", "builtins": ["bash", "web_search", "browser"]}' | jq '{id, model}'
run() { curl -sS -X POST "$CR/v2/agents/smoke/runs" -H "Authorization: Bearer $CR_KEY" -H "Content-Type: application/json" \
  -d "$(jq -n --arg p "$1" '{prompt: $p, wait: true}')" | jq '{status, text, error, usage: (.usage | {costUsd, vmMs, webSearches, browserCalls})}'; }
run 'Run `uname -a && df -h /workspace` with bash and show the output.'
run 'Search the web for "Cloudflare Durable Objects" and give the first result URL.'
run 'Use the browser to read https://example.com and quote its heading.'
```

Each run should end `completed`: the first with `vmMs` above 0 (the first command boots the container, 2 to 15
seconds), the second with `webSearches: 1`, the third with `browserCalls` of 1 or more. A failure names its cause in
`error.code`; see [Troubleshooting](#troubleshooting). Then sign in to the console at `https://<host>/console/`.

## Settings reference

`v2/config/settings.json` has every entry below with its kind, Workers, default and the feature it belongs to.
Vars go in the config's `vars`; secrets as above. Booleans and numbers are strings in `vars`.

### Bindings

All in the example configs; you only change resource names.

| Binding | Type | Worker | Need | What it is |
| --- | --- | --- | --- | --- |
| `TENANT_DO` | Durable Object `TenantDO` | API | Required | Per-tenant SQLite: keys, credit, definitions, agent index |
| `AGENT_DO` | Durable Object `AgentDO` | API | Required | Per-agent SQLite: config, history, runs, schedules |
| `SIGNUP_GUARD_DO` | Durable Object `SignupGuardDO` | API | Required | Sign-up reservations, invites, rate counters |
| `CAMELFS_LINEAGE_DO` | Durable Object `CamelfsLineageDO` | API | Required | camelFS repos, refs and objects. Missing: `camelfs_not_configured` |
| `CAMELFS_CONTAINER_DO` | Durable Object `CamelfsContainerDO` + container | API | Required | The workspace container `bash` runs in. Missing: `compute_not_configured` |
| `CAMELFS_OBJECT_INDEX_DO` | Durable Object `CamelfsObjectIndexDO` | API | Optional | Which tenants hold each camelFS object: tenant purge and the R2 sweep (`docs/operations/camelfs-object-gc.md`). Missing: objects are never deleted from R2 |
| `VOICE_CALL_DO` | Durable Object `VoiceCallDO` | API | Voice | Missing: `voice_unavailable` |
| `AGENTCORE_DO` | Durable Object `AgentCoreDO` | API | AgentCore API | The AWS Bedrock AgentCore compatibility API |
| `CHANNEL_DO` | Durable Object `ChannelDO` | API | Channels | Slack, Telegram and email channels. Missing: adapter channels answer `channels_unavailable` |
| `EMAIL` | Email Service `send_email` | API and separate tenant Worker | Product email | Onboard the sending domain and include the `EMAIL_FROM` address in `allowed_sender_addresses`. The admin test returns `503 email_not_configured` if the binding is missing |
| `CHANNEL_EMAIL` | Email Service `send_email` | API | Email channels | For channel replies, onboard the sending domain and append `{ "name": "CHANNEL_EMAIL" }` to the `send_email` array. Missing: `channel_email_not_configured` |
| `AGENT_DELETION_WORKFLOW` | Workflow `AgentDeletionWorkflow` | API | Agent deletion | `DELETE /v2/agents/:idOrKey` answers `202` and this Workflow finishes the deletion (`DURABLE_TASK_ENGINE=cloudflare_workflows`). `wrangler deploy` creates the Workflow (named `<worker name>-agent-deletion` in the examples; a name is unique per account). Missing: `workflows_not_configured` |
| `OPENAI_AUTOMATION_WORKFLOW` | Workflow `OpenAIAutomationWorkflow` | API | OpenAI Agents API | One occurrence of a `new_session` automation, started by the tenant's timer. With `DURABLE_TASK_ENGINE=cloudflare_workflows`. Missing: such automations answer `workflows_not_configured` |
| `ANTHROPIC_DEPLOYMENT_WORKFLOW` | Workflow `AnthropicDeploymentWorkflow` | API | Claude Managed Agents API | One scheduled slot of a deployment (`/anthropic/v1/deployments` with a `schedule`), started by the tenant's timer. With `DURABLE_TASK_ENGINE=cloudflare_workflows`. Missing: a deployment with a schedule answers `503` (`workflows_not_configured`); manual runs still work |
| `ABUSE_STOP_WORKFLOW` | Workflow `AbuseStopWorkflow` | API | Abuse controls | Stops a tenant's VMs for a suspension or quota event, one step per VM. Missing: the stop is reported `not_configured` |
| `ABUSE_UNSUSPEND_WORKFLOW` | Workflow `AbuseUnsuspendWorkflow` | API | Abuse controls | Operator recovery: resumes held VMs, then lifts the suspension. Missing: unsuspending an account with held VMs answers `workflows_not_configured` |
| `CODEMODE_SANDBOX` | Durable Object `CodemodeSandbox` (`script_name`) | API, codemode-sandbox | `codemode` | Defined by the codemode-sandbox Worker |
| `MEDIA_BUCKET` | R2 | API | Required | Media, tool images, skills. Missing: `media_bucket_unconfigured` |
| `CAMELFS_BUCKET` | R2 | API | Required | camelFS blobs and checkpoints |
| `FONT_BUCKET` | R2 | svg-renderer | Optional | On-demand font cache (`svg-fonts/`); the media bucket |
| `EVENTS_QUEUE` | Queue (producer and consumer) | API | Optional | Webhook delivery. Without it, deliveries run inline. The API Worker also consumes `<queue>-dlq`, its dead-letter queue |
| `ANALYTICS` | Analytics Engine dataset | API | Optional | Run analytics (`camelrun_runs`) |
| `ANALYTICS_PIPELINE` | Basin Pipelines stream (`pipelines`) | API | Optional | A long-term copy of every `ANALYTICS` point, with `ANALYTICS_PIPELINE_ENABLED=true` ([Long-term analytics](#long-term-analytics)). Not in the example config |
| `OPS_DB` | D1 | API | Ops reports | The ops rollup ([Ops rollup (D1)](#ops-rollup-d1)). Missing with `OPS_REPORT_SOURCE=d1`: `ops_db_not_configured` |
| `OPS_ROLLUP_WORKFLOW` | Workflow `OpsRollupWorkflow` | API | Ops reports | Fills `OPS_DB` from the 15-minute cron. Missing: `workflows_not_configured` |
| `AI` | Workers AI | API | Web search | Cloudflare Web Search, and the `cloudflare/*` decision models (`env.AI.run`). Missing: `search_not_configured`, `decision_model_unavailable` |
| `BROWSER` | Browser Run | API | Browser | The browser tools. Missing: `browser_not_configured` |
| `IMAGES` | Cloudflare Images | API | Images | WebP and GIF to PNG for tool images and SVG. Missing: `image_conversion_unavailable` |
| `CF_VERSION_METADATA` | Version metadata | API | Optional | `GET /v2/version` reports the version id, upload time and tag (null without the binding). The commit comes from the bundle and survives secret changes. Unstamped builds fall back to a full commit tag or null. |
| `SVG_RENDERER` | Service `camelrun-v2-svg-renderer` | API | SVG | Missing: `svg_renderer_unavailable` |
| `ASSETS` | Static assets `console/dist` | ingress | Console | The console app, the ops dashboard and the onboarding documents (`/SKILL.md`, `/llms.txt`, `/llms-full.txt`) |
| `V2` | Service, the API Worker | ingress, ops-mcp | Required | Everything the ingress forwards, and the ops reports and actions the ops-mcp Worker calls |
| `OPS_MCP` | Service `camelrun-v2-ops-mcp` | ingress | Ops MCP | `/ops/mcp` and `/ops/scan-login/mcp`. The ingress authorizes the request, then calls this Worker with the operator and the credential it forwards to the API Worker. Missing: those routes answer `503` (`ops_mcp_unconfigured`) |

### Core settings

| Var | Default | What it does |
| --- | --- | --- |
| `PUBLIC_HOSTNAMES` | none | Your public hostnames, comma separated, the first primary. Required on the ingress (which answers only on them, and 503 `public_hostnames_not_configured` without them); on the API Worker, OAuth accepts them as resource aliases and scan login answers on the primary |
| `TOOL_IDENTITY_ISSUER` | none | `https://<host>/v2`, the `iss` of tool identity tokens. With `TOOL_IDENTITY_PRIVATE_JWK`, needed for webhook tools and MCP runtime auth |
| `WAG_ISSUER_BASE_URL` | none | `https://<host>/v2`: the base of workload authorization grant issuers (`wag` vault credentials name one), `<base>/issuers/<id>`. Unset: `wag` vault credentials are refused with a 400 naming it. Malformed (not https, a query or fragment): `503 wag_unavailable` |
| `WAG_ISSUER_MODE` | `tenant` | `tenant`: one grant issuer per account (hosted). `deployment`: one issuer for the whole deployment, `<base>/issuers/deployment` (self-host; the installer sets it). Anything else: `503 wag_unavailable` |
| `VOICE_PUBLIC_URL` | the request's origin | The public origin: OAuth issuer and resource, Stripe return URLs, voice callbacks |
| `DEFAULT_MODEL` | `azure/gpt-6-luna` | The model of agents that name none. Set one your keys serve |
| `DURABLE_TASK_ENGINE` | none (required) | The engine of durable tasks (agent deletion, the ops rollup, OpenAI automations, the abuse stop and recovery): `cloudflare_workflows`, the Workflow bindings above (the example config), or `durable_object`, camelRun's own engine on a `DURABLE_TASK_DO` Durable Object (the self-host configs; [Durable tasks](self-host.md#durable-tasks)). Unset or unknown: those tasks answer `503 durable_task_engine_not_selected` / `durable_task_engine_unknown` |
| `CAMELFS_BACKEND` | `cloudflare` when the camelFS DO and bucket are bound and `CAMELFS_URL` is unset | `cloudflare` (native, this guide) or `http` (an external camelfsd). Set it explicitly |
| `CAMELFS_CONTAINER_INSTANCE` | `standard-2` | The default Containers instance type of a workspace (`standard-1` to `standard-4`), for agents that name none. On a fixed machine (a self-hosted or local daemon) it declares that machine's size, which is reported and billed; the self-host configs set `standard-1` |
| `CAMELFS_VM_SIZES` | off | `on` starts the workspace of an agent with a `sandbox.instanceType` (the OpenAI facade's `container_size` maps onto it) at a named size (`standard-1` to `standard-4`) or [custom size](sandbox.md#workspace-size) up to 8 vCPU, 24 GiB and 40 GB, chosen per start under the `durable_object` scheduling policy (one container class serves every size). VM time is billed at Cloudflare's cost for the size. Off, the default is accepted and any other size is `501 instance_type_unsupported` (`400 unsupported_parameter` on the OpenAI facade). Leave it off on a self-hosted workerd (Docker containers) |
| `CAMELFS_VM_IDLE_TIMEOUT_S` | `60` | Base idle seconds after the last command, the default for new and unfunded accounts |
| `CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S` | `300` | Default idle seconds for funded, staff and operator accounts (at most 540, limited by the idle budget for custom sizes). On any account, `sandbox.idleTimeoutSeconds` overrides the account default within the VM size limits and never below the base timeout. |
| `CAMELFS_PREFETCH` | `on` | `on`: after a workspace VM boots, its daemon fetches the committed files in the background, many per request (up to 2 GiB and 10 minutes, keeping 1 GiB of the container's disk free), so a venv or `node_modules` from an earlier VM reads at disk speed. `off`: each file is fetched the first time it is read |
| `CAMELFS_PREWARM` | `on` | `on`: a bash agent's workspace boots when its run starts or it is upserted, alongside the model's first call (skipped after 2 prewarms in a row saw no command; an unused one stops after 30 s, at your cost). `off`: the first bash command boots it |
| `CAMELFS_TEST_HOOKS` | unset | Test only (the E2E suite's own Worker config): `true` lets a test hold a lineage's next checkpoint at a named step or drop its next delta ack. Never set it in a deployment |
| `CAMELFS_URL` | `http://127.0.0.1:8790` | An external camelfsd, with `CAMELFS_BACKEND=http` (self-hosting) |
| `AGENTCORE_COMPAT_ENABLED` | on | `false`, `0`, `off` or `no` answers 404 on the AgentCore routes |
| `V1_MIGRATION` | `off` | camelAI's own v1 account claims (`claim`). Leave it `off` |
| `DEPLOYMENT_KIND` | unset (the example sets `self_host`) | `self_host`: this deployment is not camelAI production, so `GET /v2/health/deep` reports only settings every deployment needs (`ADMIN_SECRET`, `VAULT_SECRET`, `CAMELFS_BACKEND`, `DURABLE_TASK_ENGINE`) as missing, not camelAI's Azure, ElevenLabs, Turnstile and other keys, and no camelAI pending config. The example config and the `byo:deploy` installer set it |
| `WF_AUTO_PARK_THRESHOLD_MS` | `15000` | Positive integer milliseconds a slow-capable workflow step waits inline before transitioning to a parked `slow_call` wait (clamped to `20000` ms max; `0`, `off`, `false`, or `disabled` disables `slow_call` promotion/parking and `wf.map` tail parking while ceilings and `tool_timeout` normalization stay active; unrecognized values fail workflow attempts) |
| `WF_CHILD_PARK_THRESHOLD_MS` | `120000` | Positive integer milliseconds a workflow child run or delegate waits inline before transitioning to a hibernated `child_run` wait (`0`, `off`, `false`, or `disabled` disables all child parking including `wf.map` tail parks while durable `child_run` routing stays active; unrecognized values fail workflow attempts) |

### Model provider keys

Platform keys serve every tenant that has no key of its own, billed from the tenant's credit at the model's price.
A tenant's own key (`PUT /v2/providers/:provider`) always wins for that tenant; a key scope never falls back to a
platform key. `GET /v2/models?include=unavailable` says why a model is unavailable (`platform_key_missing`, `no_tenant_key`, …); a run on
a model with no key fails with `missing_provider_key` (`model_key_missing` for camelAI's Azure models).

| Name | Kind | What it serves |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | secret | `openrouter/*` models, including the decision alternative `openrouter/typesafe/jev-1.14` (TypeSafe Jev on OpenRouter) |
| `ANTHROPIC_API_KEY` | secret | `anthropic/*`, and Managed Agents `claude-*` models (without it they go through OpenRouter) |
| `OPENAI_API_KEY` | secret | `openai/*`, and transcription, speech, image generation and moderation |
| `GEMINI_API_KEY` | secret | `gemini/*` |
| `AZURE_OPENAI_SOL_ENDPOINT`, `AZURE_OPENAI_SOL_API_KEY` | var or secret, secret | `azure/gpt-6.1-terra` and `azure/gpt-6.2-sol`: an Azure OpenAI resource with deployments of those names |
| `AZURE_OPENAI_LUNA_ENDPOINT`, `AZURE_OPENAI_LUNA_API_KEY` | var or secret, secret | `azure/gpt-6-luna` |
| `ELEVENLABS_API_KEY` | secret | ElevenLabs voice agents and voice search (`missing_provider_key` without it) |

The default decision model `cloudflare/clef-2` and other Workers AI models (`cloudflare/typesafe/jev-1.14.0`, `cloudflare/clef*`) run on the `AI` binding and
need no key.

### Voice

| Name | Kind | Default | What it does |
| --- | --- | --- | --- |
| `AZURE_OPENAI_REALTIME_ENDPOINT`, `AZURE_OPENAI_REALTIME_API_KEY` | var, secret | none | Azure OpenAI Realtime voice |
| `AZURE_OPENAI_REALTIME_MODELS` | var | `gpt-realtime-2.1` | Comma-separated Realtime deployments on that resource |
| `AGENT_VOICE_SESSIONS_PER_TENANT` | var | built-in limit | Concurrent voice sessions per tenant |
| `AGENT_PRICE_ELEVENLABS_AGENTS_MINUTE_USD` | var | none | USD per minute of an ElevenLabs call, plus the LLM's rate below. In the example config |
| `AGENT_PRICE_ELEVENLABS_LLM_MINUTE_USD`, `AGENT_PRICE_ELEVENLABS_GEMINI_3_1_LLM_MINUTE_USD`, `AGENT_PRICE_ELEVENLABS_HAIKU_LLM_MINUTE_USD` | var | none | The LLM rates. A call whose rate is unset is unpriced and refused, never billed at another rate |

### Product email

`EMAIL_FROM` defaults to `camelRun <no-reply@mail.camelai.com>`. In your own deployment, set it to an address on your
onboarded domain and update the `EMAIL` binding's sender allowlist to match. If `TenantDO` runs in a separate Worker,
give it the same `EMAIL` binding, sender allowlist and `EMAIL_FROM`. The directory object sends team invitations.
`WELCOME_EMAIL_ENABLED=true` sends camelAI's hosted welcome email once per newly verified user from `Miguel Salinas <miguel@mail.camelai.com>` (which must also be in `EMAIL`'s `allowed_sender_addresses`); leave it unset (the default) when self-hosting.
To test delivery from the API Worker, send
`POST /ops/v2/admin/email/test` (the `/ops/v2` door) with `X-Admin-Key` and a JSON body containing `to`.

### Channels

| Var | Default | What it does |
| --- | --- | --- |
| `CHANNEL_EMAIL_DOMAIN` | none | The domains email channels receive mail on, comma separated; new addresses use the first. Route them to the API Worker with Email Routing |
| `CHANNEL_PUBLIC_URL` | `VOICE_PUBLIC_URL`, else the request's origin | The origin of channel webhook URLs and Slack app manifests |

### Web search

`web_search` asks one provider: the agent's `search.provider`, else `WEB_SEARCH_DEFAULT_PROVIDER`, else
`cloudflare-ceramic`. There is no automatic fallback; an agent opts into one with `search.fallback`.

| Name | Kind | Default | What it does |
| --- | --- | --- | --- |
| `WEB_SEARCH_DEFAULT_PROVIDER` | var | `cloudflare-ceramic` | `cloudflare-ceramic`, `cloudflare-exa`, `cloudflare-linkup` (Cloudflare Web Search, on the `AI` binding) or `exa`, `brave`, `parallel` (direct APIs) |
| `CF_AI_GATEWAY_ID` | var | `default` | The AI Gateway Cloudflare Web Search runs through. It must exist and have credits |
| `EXA_API_KEY`, `BRAVE_SEARCH_API_KEY`, `PARALLEL_API_KEY` | secret | none | Platform keys of the direct providers. Missing: `search_provider_not_configured`. Tenants can bring their own (`PUT /v2/providers/exa`) |

The `cloudflare-*` providers always bill your account's AI Gateway credits; with none loaded, searches fail with
`search_provider_failed` naming the HTTP status the gateway answered.

### Browser

The browser tools run on Browser Run through the `BROWSER` binding: its Quick Actions (markdown, screenshot,
snapshot, extract) for one-shot calls, and Chromium sessions. A tenant can use its own browser instead with
`browser: { provider: "cdp" }` and a `cdp` provider record (`browser_provider_not_configured` without one).

| Name | Kind | Default | What it does |
| --- | --- | --- | --- |
| `BROWSER_DEFAULT_ENGINE` | var | `kitesurf` | `kitesurf` or `chromium`: the engine of a call or session when neither it nor the agent picks one. Kitesurf is free while in beta; Chromium is billed per browser-hour |
| `BROWSER_RUN_ACCOUNT_ID` | var | none | Your account id (the config's `account_id`). Interactive Kitesurf sessions (`browser_open` and the rest) run on Browser Run's CDP endpoint, which the binding does not expose. `check:config` fails when it differs from `account_id` |
| `BROWSER_USE_API_KEY` | secret | none | Optional platform Browser Use Cloud key. Keep it out of vars. Tenant keys take precedence |
| `BROWSER_USE_PRICE_PER_HOUR_USD` | var | none | Positive USD per browser-hour. Both settings are required for platform Browser Use sessions. Scoped sessions require their own key |
| `BROWSER_RUN_API_TOKEN` | secret | none | An account API token with only the **Browser Run Write** permission, for those sessions. Never a var |
| `BROWSER_RUN_API_BASE`, `BROWSER_ALLOW_LOOPBACK` | var | none | Tests only; ignored in production |

Chromium sessions need only `BROWSER`. Without the two Kitesurf settings, `browser_open` on Kitesurf fails with
`browser_engine_unsupported`, naming what is missing; one-shot Kitesurf calls need only the binding.

Creating `BROWSER_RUN_API_TOKEN`: dashboard **Manage Account > Account API Tokens > Create Token > Create Custom
Token**, with one permission, **Account > Browser Run > Write** ("Browser Rendering - Edit" in older dashboards), for
this account only. Copy it straight into `npx wrangler secret put BROWSER_RUN_API_TOKEN -c worker/wrangler.mine.jsonc`;
it is shown once. `docs/guides/browser.md` has the details.

### Limited networking

An agent's `network` policy (and Managed Agents `networking: limited`) needs no setting, secret or binding of its own.
It needs `CAMELFS_BACKEND` = `cloudflare` with `CAMELFS_CONTAINER_URL` unset: any other backend refuses limited VMs with
`501 network_policy_unsupported` rather than run them with open egress.

- The main module exports `CamelfsEgressGateway`. The container DO reaches it through `ctx.exports`, which needs a
  `compatibility_date` of 2025-11-17 or later. A custom main module must re-export it next to `CamelfsBlobGateway`.
- A limited VM's container starts with `enableInternet: false`. HTTP and HTTPS go through the gateway via
  `interceptAllOutboundHttp` and `interceptOutboundHttps("*")`, which use 4 of a container's 128 intercept entries.
  These are set per VM in code; do not set `enableInternet` in the wrangler config.
- The container image must have `/etc/ssl/certs/ca-certificates.crt` and `/usr/local/share/ca-certificates`
  (Debian `ca-certificates`, as `camelfsd/Dockerfile.cf-container` does) and the daemon at
  `/usr/local/bin/camelfs-cf-containerd`. The daemon binary installs the platform's interception CA there
  (`camelfs-cf-containerd install-egress-ca`, the readiness probe); a limited VM whose image lacks them fails to start
  (`502 egress_ca_unavailable`).
- The package-manager hosts (`packageManagers: true`) are the code constant `PACKAGE_MANAGER_HOSTS` in
  `worker/src/lib/network-policy.ts`.
- With the `browser` builtin, `network` is refused (`400`): a browser's pages load from any host.

### Read-only workspaces

An agent's `workspace` policy needs no setting, secret or binding of its own. It needs `CAMELFS_BACKEND` =
`cloudflare`: an external camelfsd fails read-only commands with `501 workspace_read_only_unsupported`. The workspace
daemon applies it at mount, so the container image must be the one built from this release's
`camelfsd/Dockerfile.cf-container` (daemon protocol 4). The Worker replaces a container on an older daemon before
mounting on it. Like network policies, every component confirms the policy it applied, and a
boot without that confirmation fails with `503 sandbox_policy_unconfirmed` (expected only during a rollout).

### Webhook schema rollout

Leave `WEBHOOK_V3_SENDERS_READY` unset (default `false`) on the first deploy. This installs readers
that can deliver both schemas while v2 creation and delivery continue. Wait at least 24 hours after
the last sender deployment to cover deferred Durable Object updates. Confirm all senders support
v3, then set `WEBHOOK_V3_SENDERS_READY=true` on the API Worker and the separate tenant Worker.
Until then, creating or resuming a v3 endpoint returns HTTP 503. The flag does not pause existing
endpoints. Once v3 is active, keep schema-aware senders on rollback.

### Sign-up and abuse controls

`v2/docs/SIGNUP_ABUSE.md` explains each control. All are vars on the API Worker unless noted.

| Name | Default | What it does |
| --- | --- | --- |
| `TEAMS_ENABLED` | `false` | Deploy the Workers with Teams off. At least 24 hours later, with the updated ingress in place, set `true` on the API Worker and on the tenant Worker if deployed separately. Allow 30 days for old cookies to expire before the cleanup deploy |
| `SIGNUP_MODE` | `open` | `open`, `oauth_only` or `invite`. Set it on the API Worker and the ingress, to the same value |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET` | none | Turnstile on password sign-up and sign-in, on both Workers (`TURNSTILE_SECRET` is a secret). Without both, challenges are skipped and the Worker logs `turnstile_unconfigured` |
| `AUTH_RATE_LIMIT_ENABLED` | `true` | `false` turns off the sign-up and sign-in rate counters |
| `SIGNUP_IP_LIMIT`, `SIGNUP_ASN_LIMIT` | `3`, `200` | Sign-ups per IP (IPv6 /64) and per ASN per hour |
| `SIGNIN_IP_LIMIT`, `SIGNIN_ACCOUNT_LIMIT`, `SIGNIN_WINDOW_SECONDS` | `30`, `10`, `900` | Password sign-ins per IP, failed ones per account, per window |
| `DISPOSABLE_EMAIL_BLOCK_ENABLED` | `true` | The bundled disposable-email blocklist (`v2/worker/src/data/`), on sign-up only |
| `DISPOSABLE_DOMAINS_EXTRA` | empty | More domains to block, comma or space separated |
| `NEW_TENANT_QUOTAS_ENABLED` | `true` | Daily quotas for unpaid self-serve tenants younger than `NEW_TENANT_DAYS` (`7`) |
| `NEW_TENANT_VM_MINUTES_PER_DAY`, `NEW_TENANT_R2_BYTES`, `NEW_TENANT_RUNS_PER_DAY` | `60`, `1073741824`, `200` | The quotas |
| `AUTO_SUSPEND_ENABLED` | `true` | Workspace anomaly detection for unpaid self-serve tenants |
| `AUTO_SUSPEND_MODE` | `log` | `log` records and alerts; `enforce` also suspends and stops VMs |
| `ABUSE_VM_QUOTA_MULTIPLIER`, `ABUSE_EGRESS_BYTES_PER_MINUTE`, `ABUSE_EGRESS_SUSTAINED_MINUTES` | `4`, `1073741824`, `5` | Anomaly thresholds |
| `OPS_ABUSE_ALERT_TENANT_ID` | none | Operator tenant for ops and abuse alerts. camelRun production requires the same ID on the API and tenant Workers. Its enabled webhooks receive matching alerts |
| `OPS_ALERT_EMAIL` | none | Comma-separated recipients for every ops alert, even without webhooks. Set on both Workers with `OPS_ABUSE_ALERT_TENANT_ID`, `EMAIL` and `EMAIL_FROM`. See `v2/docs/MONITORING.md` for a delivery test |
| `OPS_INTERNAL_DOMAINS` | none | Staff email domains, comma separated: exempt from quotas and counted as staff in ops. camelAI's production sets its own |

Creating the Turnstile widget: in the dashboard, **Turnstile > Add widget**, with your console hostname and mode
**Managed**. Or with the API (the token needs **Turnstile: Edit**):

```sh
curl -sS -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/challenges/widgets" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "camelrun console", "domains": ["run.example.com"], "mode": "managed"}' > ~/camelrun-secrets/turnstile.json
```

Put the site key in both configs' `vars` as `TURNSTILE_SITE_KEY`, and the secret on both Workers:
`npx wrangler secret put TURNSTILE_SECRET -c worker/wrangler.mine.jsonc`, then the same with `-c ingress/wrangler.mine.jsonc`.

### Console and ops

With `TEAMS_ENABLED=true` on the API Worker, ingress serves `GET /console/auth/teams`,
`POST /console/auth/teams/switch`, `GET /console/auth/invites/:token` and `POST /console/auth/invites/:token/accept`.
The request and response formats are in `v2/docs/API_V2.md`.

Ingress settings. Password sign-in needs only `ADMIN_SECRET` and `CONSOLE_SESSION_SECRET` on the ingress.

| Name | Kind | What it does |
| --- | --- | --- |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | var, secret | GitHub sign-in. Create an OAuth app (GitHub **Settings > Developer settings > OAuth Apps**) with callback `https://<host>/console/auth/callback` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | var, secret | Google sign-in. A Google Cloud OAuth client (Web application) with redirect URI `https://<host>/console/auth/google/callback` |
| `OPS_ALLOWED_EMAILS`, `AGENT_ADMIN_EMAILS` | var | Verified emails allowed into `/ops`, comma separated (both are read) |
| `OPS_ALLOWED_EMAIL_DOMAINS` | var | Domains whose verified Google or GitHub emails may use `/ops`, comma separated. No default: unset, nobody is admitted by domain |
| `OPS_ALLOWED_GITHUB` | var | GitHub logins allowed into `/ops` |
| `AGENT_ADMIN_ACCESS_TEAM`, `AGENT_ADMIN_ACCESS_AUD` | var | Cloudflare Access in front of `/ops`: `https://<team>.cloudflareaccess.com` and the Access application's AUD tag |
| `AGENT_OPENAI_APPS_CHALLENGE` | var | camelAI's OpenAI Apps domain verification. Leave it unset |
| `INGRESS_ROOT_REDIRECT_URL` | var | Optional redirect target for `GET /` on the ingress (absolute `http(s)` URL or root-relative path; default `https://camelai.com/run`). The `byo:deploy` installer sets `/console/`; set the same on a manual deploy to open your console |
| `INGRESS_DOCS_REDIRECT_URL` | var | Optional redirect target for `GET /docs` and `/docs/*` (and the `docs` field in 404 JSON; defaults to `https://camelai.com/docs/camelrun/overview`) |
| `OPS_ADMIN_KEY_DOOR` | var | Explicit self-host opt-in (`on`, default `off`): allows `X-Admin-Key` on `/ops/v2/*` (without `X-Internal-Ops-Door`) only when Cloudflare Access is unset. Ignored whenever `AGENT_ADMIN_ACCESS_TEAM` or `AGENT_ADMIN_ACCESS_AUD` is configured. Never set in production |

`/ops` also accepts `X-Admin-Key`. `/ops/v2/<path>` forwards to the API Worker's `/v2/admin/*`, `/v2/tenants`,
`/v2/billing/credits` and `/v2/health/deep` with the ingress's admin key. By default—and always when Cloudflare Access
is configured (`AGENT_ADMIN_ACCESS_TEAM` or `AGENT_ADMIN_ACCESS_AUD`)—`/ops/v2/*` accepts only a Cloudflare Access JWT
for the ops application, for example a service token's (`CF-Access-Client-Id`/`CF-Access-Client-Secret`), and sets
`X-Internal-Ops-Door: access`. On a self-hosted deployment with no Cloudflare Access configured and explicit opt-in
`OPS_ADMIN_KEY_DOOR=on` (set by the `byo:deploy` installer), `/ops/v2/*` accepts `X-Admin-Key` matching `ADMIN_SECRET`
without setting `X-Internal-Ops-Door`. The Access application must cover `/ops/v2/*`.

API Worker settings for console sign-in. The console's Google and GitHub sign-in hands back the account's console API
key, so the API Worker reads the identity from the provider's proof rather than from what the ingress says:

| Name | Kind | What it does |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID` | var | The same Google client id as on the ingress: the audience a Google ID token proof must name |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | var, secret | The same GitHub OAuth app as on the ingress: a GitHub proof must be a token GitHub issued to this app (`POST /applications/{client_id}/token`), not any token for the same person. GitHub allows two client secrets, so the Worker can get its own |
| `CONTEXT_OAUTH_CLIENT_ID`, `CONTEXT_OAUTH_CLIENT_SECRET` | var, secret | Optional [Context.dev server app](https://docs.context.dev/oauth-apps/connect) for web_fetch. Register the HTTPS origin of `VOICE_PUBLIC_URL` followed by `/v2/providers/context/oauth/callback`. Enable `data:execute`. Configure the Worker running TenantDO (in a split deployment, repeat the ID on both API and tenant Workers and put the secret on the tenant Worker). API keys work without OAuth. |
| `CONSOLE_OAUTH_PROOF` | var | `required`: a Google or GitHub console sign-in without the provider's proof (Google's ID token, or the GitHub access token) is refused with `401 provider_proof_required`. Unset: proof is checked when the ingress sends it, and a sign-in without it is logged (`console_oauth_login_unproven`). Set `GOOGLE_CLIENT_ID`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` first, then deploy an ingress that sends proof, then set this |

### Long-term analytics

Analytics Engine keeps `ANALYTICS` points for 3 months. To keep them longer, the API Worker also sends each point to a
Basin Pipelines (formerly Cloudflare Pipelines) stream, and a pipeline writes it into an Apache Iceberg table in R2
(Basin Catalog, formerly R2 Data Catalog). It is off unless both are set:

| Name | Kind | What it does |
| --- | --- | --- |
| `ANALYTICS_PIPELINE` | Pipelines binding | `"pipelines": [{ "binding": "ANALYTICS_PIPELINE", "stream": "<stream id>" }]` |
| `ANALYTICS_CALLS_PIPELINE` | Pipelines binding | Basin Pipelines binding for `camelrun.calls` per-call model and tool records |
| `ANALYTICS_ERRORS_PIPELINE` | Pipelines binding | Basin Pipelines binding for `camelrun.errors` normalized failure and recovered error records |
| `ANALYTICS_PIPELINE_ENABLED` | var | `true` sends each point (plus `calls`/`errors` records) to Basin Pipelines with TenantDO outbox fallback. Default `false` |
| `BASIN_SQL_ENDPOINT` | var | Optional full Basin SQL query endpoint URL override (used for self-hosted or test query gateways) |
| `BASIN_SQL_WAREHOUSE` | var | Basin R2 Data Catalog warehouse UUID passed in Basin SQL query requests |
| `BASIN_SQL_AUTH_TOKEN` | secret | API token with Cloudflare R2 SQL read permission for Basin SQL queries |

The send is not awaited: it never delays or fails a run. A failed send is counted, logged as
`analytics_pipeline_failed` (the first, then every 100th in an isolate) and written to Analytics Engine as the event
`analytics_pipeline_failed` (blob7 = the event that was lost). Setup, with an account API token that can edit
Pipelines and R2 (and an R2 API token with Admin Read & Write for the sink):

```sh
npx wrangler r2 bucket create camelrun-v2-analytics
npx wrangler basin catalog enable camelrun-v2-analytics      # prints the warehouse name and catalog URI
npx wrangler basin pipelines streams create camelrun_runs_stream --schema-file config/analytics-pipeline-schema.json
npx wrangler basin pipelines sinks create camelrun_runs_sink --type r2-data-catalog --bucket camelrun-v2-analytics \
  --namespace camelrun --table runs --catalog-token "$R2_CATALOG_TOKEN" --roll-interval 300 --compression zstd
npx wrangler basin pipelines create camelrun_runs_pipeline --sql "INSERT INTO camelrun_runs_sink SELECT * FROM camelrun_runs_stream"
npx wrangler basin pipelines streams list                    # the stream id for the binding
```

For per-call analytics, create the optional streams in the same catalog. Run these commands from `v2/` with Wrangler 4.157.0.

```sh
for table in calls errors; do
  npx wrangler pipelines streams create "camelrun_${table}_stream" \
    --schema-file "config/analytics-${table}-schema.json" --http-enabled=false --http-auth=false
  npx wrangler pipelines sinks create "camelrun_${table}_sink" --type r2-data-catalog \
    --bucket camelrun-v2-analytics --namespace camelrun --table "$table" \
    --catalog-token "$R2_CATALOG_TOKEN" --roll-interval 300 --compression zstd
  npx wrangler pipelines create "camelrun_${table}_pipeline" \
    --sql "INSERT INTO camelrun_${table}_sink SELECT * FROM camelrun_${table}_stream"
done
```

Confirm both pipelines are running before deploying. Set `ANALYTICS_PIPELINE_ENABLED=true` and bind each
stream ID on the API Worker and, if split, the tenant Worker. AgentDO stages each record only when its
stream is bound. Check each table after its first delivery. See `v2/docs/ANALYTICS_LONG_TERM.md` for queries.

### Ops rollup (D1)

Cross-tenant ops reports (`/ops` and the ops MCP tools: growth, usage, revenue, health, acquisition, MCP, tenants,
activity trend, product signals, and customer health's new-customers list, kept hourly) read a D1 database, `OPS_DB`, instead of waking every tenant's Durable Object on
each request. The Workflow `OPS_ROLLUP_WORKFLOW` fills it: the 15-minute cron (`triggers.crons`) starts one instance
per slot, which copies the tenant registry and one snapshot per tenant into D1 in batches of 50. Reports compute their
figures as of the newest complete slot and say so (`snapshot.as_of`, header `X-Ops-Snapshot-At`). One account's report
(`/v2/admin/ops/account`) still reads that account live. The schema is in `v2/worker/migrations/ops/` and
`v2/docs/OPS_ROLLUP.md`.

| Name | Kind | What it does |
| --- | --- | --- |
| `OPS_DB` | D1 binding | The rollup's database. Create it with `wrangler d1 create`, put its `database_id` in the config, and apply the migrations with `wrangler d1 migrations apply OPS_DB --remote -c <config>` before the first deploy that reads it (and after each new migration) |
| `OPS_ROLLUP_WORKFLOW` | Workflow binding | `OpsRollupWorkflow`; the deploy creates it. Without it the cron logs `workflows_not_configured` and starts nothing |
| `OPS_REPORT_SOURCE` | var | `d1` (default): reports read `OPS_DB`, and answer `ops_db_not_configured` without it, `ops_rollup_pending` until the first slot completes. `live`: reports read every tenant's Durable Object on each request, as before (self-host without D1) |

To fill it now instead of waiting for the cron, `POST /ops/v2/admin/ops/rollup` (the `/ops/v2` door) with `X-Admin-Key` starts the current
slot; `GET /v2/admin/ops/rollup` shows the newest slot and its Workflow state. The usage report keeps agent and
end-user counts for 1, 7, 14, 30 and 90 days; another `days` answers `400 ops_window_not_rolled_up`.

### Billing (Stripe)

Without Stripe, credit comes only from the admin API (`initialCreditsUsd`, `POST /v2/billing/credits`) and the
console's buy button answers `stripe_unavailable`. To sell credit (`docs/operations/billing.md` has the details):

| Name | Kind | What it does |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | secret | A Stripe secret or restricted key (Checkout Sessions write) |
| `STRIPE_WEBHOOK_SECRET` | secret | The signing secret of the webhook endpoint below |
| `STRIPE_MODE` | var | `test` or `live`, matching the key |
| `STRIPE_AUTO_TOP_UP` | var | Set to `on` for new enrollments and automatic charges. Enrolled accounts keep their off switch and payment protections when unset. Keep unset until the enable rule lands. |
| `STRIPE_BILLING_URL` | var | The console billing page for Stripe's return URLs (default `/console/billing` on `VOICE_PUBLIC_URL`) |

Register the endpoint `https://<host>/v2/billing/stripe/webhook` in the Stripe dashboard (**Developers > Webhooks**),
in the same mode, for `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`payment_intent.succeeded`, `charge.refunded`, `refund.updated` and `charge.dispute.closed`.
For automatic purchases, also subscribe to `charge.dispute.created` and grant the restricted key the permissions
in the [test-mode checklist](billing.md#founder-checklist-in-stripe-test-mode).

### First-party and internal

camelAI's own; leave them unset: `BUILDER_CUTOVER_CREDIT_TENANT_ID` and `APP_RUNTIME_CREDIT_TENANT_IDS` (first-party
tenants whose credit is replenished), `RUN_FOLLOWUP_TENANT_IDS` (tenants whose agents classify each finished run by
what the customer did next, for the `run_followup` analytics event; empty, the default, turns it off), `V1_MIGRATION` (above), and the security-scanner login `SCAN_LOGIN_SECRET`,
`SCAN_LOGIN_ADMIN_TOKEN`, `SCAN_LOGIN_USER` and `SCAN_LOGIN_IPS` (with the `scan-login-edge` Worker).

### Freebuff ad conversions

camelAI's own ad tracking on `run.camelai.com` only (never `agents.camelai.dev` or other hosts); leave both unset when self-hosting, and nothing changes.

| Name | Kind | What it does |
| --- | --- | --- |
| `FREEBUFF_TAG_ID` | ingress var (public) | Freebuff's tag id. Set, on `run.camelai.com` only (never `agents.camelai.dev`), the signed-out sign-in and sign-up pages (`/console/`, `/console/sign-in`, `/console/signup`, no console session cookie, no Global Privacy Control) carry Freebuff's tag in `<head>`, CSP allows `https://freebuff.com` in `script-src` and `connect-src`, and a new account keeps the ad click id (`bfcid`, from the sign-up request or the tag's `bfcid` cookie) on its `ops_tenants` row |
| `FREEBUFF_INGEST_KEY` | secret on the Worker that runs TenantDO | Freebuff ingest key. Set, each new account with a click id is reported once as `signup_completed` from the backend (a password account once its email is verified) (an alarm job in the `__console_accounts__` TenantDO, retried for up to 24 hours). Unset, the Worker logs `freebuff: FREEBUFF_INGEST_KEY not set; skipping conversion` and sends nothing; setting it later reports new sign-ups only |

Country gate: for visitors Cloudflare places in the 43 restricted EU/EEA, UK or Swiss codes — the 27 EU states, `IS`, `LI`, `NO`, EU outermost regions and Åland (`RE`, `GP`, `MQ`, `GF`, `YT`, `MF`, `AX`), the UK (`GB`), Gibraltar and UK Crown Dependencies (`GI`, `JE`, `GG`, `IM`), and Switzerland (`CH`) — or in no known country, the ingress
serves the page without the tag and keeps no click id, so no conversion is sent (`v2/shared/freebuff.ts`). On `run.camelai.com` when configured, the page is
rendered per request with `Cache-Control: private, no-cache` and `Vary: CF-IPCountry, Sec-GPC, Cookie`. A browser that sends Global
Privacy Control keeps no click id either.

In camelRun's production the secret goes on `camelrun-v2-prod-tenant`:
`npm exec -- wrangler secret put FREEBUFF_INGEST_KEY --name camelrun-v2-prod-tenant` (from `v2/`).

### Tests only

`EMAIL_OUTBOX=memory` captures the latest 100 product emails per isolate. Use `GET /v2/admin/email/outbox` to read them
and `DELETE` on the same path to clear them. Both require `X-Admin-Key`. Production rejects this setting.

Ignored in production (`CAMELFS_BACKEND=cloudflare` or `STRIPE_MODE=live`) or meant for the test suite; do not set:
`ALLOW_DEV_VAULT_SECRET` (`1` runs without `VAULT_SECRET` on a fixed development value), `ALLOW_MOCK_MODELS` (serves `mock/*` models), `PENDING_COST_RETRY_BASE_MS`, `COMPAT_ANTHROPIC_API_ORIGIN`,
`OPENAI_IMPORT_BASE_URL`, `WEB_SEARCH_EXA_URL`, `WEB_SEARCH_BRAVE_URL`, `WEB_SEARCH_PARALLEL_URL`,
`VOICE_OPENAI_BASE_URL`, `VOICE_ELEVENLABS_BASE_URL`, `MEDIA_OPENAI_BASE_URL`,
`CAMELFS_LINEAGE_HOT_BLOBS_BUDGET_BYTES`, `CAMELFS_LINEAGE_META_OBJECTS_BUDGET_BYTES`,
`CAMELFS_LINEAGE_MAINTENANCE_MIN_BYTES`, `CAMELFS_CHECKPOINT_BATCHES_PER_CALL`, `AGENTCORE_QUERY_STATS`, `CAMELFS_DEV_TOKEN`, `CAMELFS_CONTAINER_URL`,
`CAMELFS_CONTAINER_TOKEN`, `CHANNEL_TELEGRAM_API_URL`, `CHANNEL_SLACK_API_URL`, and on the ingress `GITHUB_WEB_URL`, `GITHUB_API_URL` and `GOOGLE_ISSUER` (the last two also on the API Worker, for console sign-in proof).

## Costs and limits

You pay Cloudflare directly; camelRun's own prices apply only to what tenants are billed. Check Cloudflare's pricing
pages for current rates.

- **Idle**: the Workers Paid plan, plus storage: R2 (media, camelFS blobs) and Durable Object SQLite. After the last
  command, a workspace stops after `sandbox.idleTimeoutSeconds` or the account default (60 seconds for new and
  unfunded accounts, 300 for funded, staff and operator accounts). Idle time is yours, not the tenant's: at
  `standard-2` five idle minutes cost about $0.005.
- **Running**: Workers requests and CPU, Durable Object requests and duration, and Containers while a workspace runs,
  billed for the instance type's memory, CPU and disk (`standard-2` by default; `CAMELFS_CONTAINER_INSTANCE` picks
  another; with `CAMELFS_VM_SIZES=on`, an agent's `sandbox.instanceType` picks its own).
- **Browser**: Browser Run browser-hours (Kitesurf is free while in beta; Chromium is billed per hour).
- **Search**: AI Gateway credits for each Cloudflare Web Search (Ceramic is about $0.00025 a search); direct
  providers bill your key with them.
- **Models**: your provider accounts.
- **Limits**: a tenant's concurrent agents, rate limit and monthly cap are set per tenant (`POST /v2/tenants` takes
  `concurrencyLimit`, `rateLimitRpm`, `monthlyCapUsd`); open Chromium browser sessions are capped at 20 per tenant
  (`browserSessionLimit` on `PATCH /v2/admin/ops/account`). Containers have account-level instance limits; raise them
  with Cloudflare if many workspaces run at once.

## Upgrades

```sh
git fetch && git log --oneline HEAD..origin/main -- v2/ docs/operations/unreleased/
git diff HEAD origin/main -- v2/config/settings.json v2/*/wrangler.example.jsonc
git merge origin/main
```

- **Read the config changes first.** Each change that adds or changes a setting, binding or secret has a "Config
  changes" line in its note in `docs/operations/unreleased/` (and, after a release, in the release notes), and the
  same change in `v2/config/settings.json` and this guide.
- **Carry the example's changes into your copies.** The diff of `wrangler.example.jsonc` is what to apply to
  `wrangler.mine.jsonc`: new bindings, vars, `compatibility_date`, and above all new `migrations`. Append new
  migration tags in order; never edit, reorder or remove a tag that has deployed.
- **Deploy in the same order** as the first time. Deploy the API Worker without `--containers-rollout=none` when
  `v2/camelfsd/` changed, so the new image rolls out.
- **Data needs no migration step.** Durable Object SQLite schemas are created and extended in each object, and a
  shape change ships as two deploys (expand, then contract). Deferred code updates mean old and new code run side by
  side for up to 24 hours.

## Troubleshooting

Errors name what is missing. In a run they are in `error.code`; from the API, in `{"error": {"code", "message"}}`.

| Code | Cause | Fix |
| --- | --- | --- |
| `missing_provider_key` | No key for the model's provider (or for OpenAI media, ElevenLabs) | Set the platform key, or the tenant's own with `PUT /v2/providers/:provider` |
| `model_key_missing` | An `azure/*` camelAI model without `AZURE_OPENAI_*` settings; often the built-in `DEFAULT_MODEL` | Set `DEFAULT_MODEL` to a model you serve |
| `search_not_configured` | No `AI` binding, or `WEB_SEARCH_DEFAULT_PROVIDER` is not a provider | Bind Workers AI, or set a direct provider and its key |
| `search_provider_not_configured` | A direct provider (`exa`, `brave`, `parallel`) without its platform key | Set `EXA_API_KEY`, `BRAVE_SEARCH_API_KEY` or `PARALLEL_API_KEY` |
| `search_provider_key_missing` | A key-scoped agent on a direct provider, with no key in its scope | Add the scope's provider record |
| `search_provider_failed` | The provider answered an error; for `cloudflare-*`, most often the AI Gateway has no credits, or `CF_AI_GATEWAY_ID` names a gateway that does not exist | Load credits; check the gateway id |
| `browser_not_configured` | No `BROWSER` binding | Add `"browser": {"binding": "BROWSER"}` |
| `browser_provider_not_configured` | `browser: {provider: "cdp"}` without a `cdp` provider record | `PUT /v2/providers/cdp` |
| `tool_identity_unavailable` | `TOOL_IDENTITY_ISSUER` or `TOOL_IDENTITY_PRIVATE_JWK` missing or not an Ed25519 JWK with `kid` | Generate it as in [Secrets](#secrets) |
| `wag_unavailable` | `WAG_SIGNING_PRIVATE_JWK` missing or not a usable P-256 JWK with `kid`, a broken rotation slot, or `WAG_ISSUER_BASE_URL` / `WAG_ISSUER_MODE` malformed (the reason is logged as `wag_issuer_misconfigured`, never the value) | Generate the key as in [Secrets](#secrets); set the vars as in [Core settings](#core-settings) |
| `camelfs_not_configured`, `compute_not_configured` | The camelFS Durable Objects or container are not bound | Copy `durable_objects`, `containers` and `migrations` from the example |
| `media_bucket_unconfigured` | No `MEDIA_BUCKET` | Bind the R2 bucket |
| `image_conversion_unavailable` | No `IMAGES` binding | Add `"images": {"binding": "IMAGES"}` |
| `svg_renderer_unavailable` | No `SVG_RENDERER` | Deploy the SVG renderer and bind it |
| `decision_model_unavailable` | A `cloudflare/*` decision model without the `AI` binding | Bind Workers AI, or use `openrouter/typesafe/jev-1.14` |
| `voice_unavailable`, `realtime_unavailable` | No `VOICE_CALL_DO`, or no Realtime provider settings | See [Voice](#voice) |
| `stripe_unavailable` | Stripe not configured, or an invalid billing URL | See [Billing](#billing-stripe) |
| `console_auth_unconfigured` | The ingress lacks `ADMIN_SECRET` or `CONSOLE_SESSION_SECRET` | Put both on the ingress, with the Worker's values |
| `invite_required` | `SIGNUP_MODE=invite` and no valid invite | Mint one (`POST /v2/admin/ops/invites`) |
| `unauthorized` on `/v2/tenants` | Wrong or missing `X-Admin-Key`, or the call went to `/v2/tenants` through the ingress (which strips it) | Use `/ops/v2/tenants` with the Worker's `ADMIN_SECRET` (`OPS_ADMIN_KEY_DOOR=on`) or an Access service token |
| `public_hostnames_not_configured` (every ingress request) | The ingress has no `PUBLIC_HOSTNAMES` | Set it to your host(s) |
| The console or `/healthz` returns your origin's page | The host is not in the ingress's `PUBLIC_HOSTNAMES` | Add it |
| `vault_secret_missing` | `VAULT_SECRET` is not set on the API Worker | `npx wrangler secret put VAULT_SECRET` (the value sealed keys were made with) |
| `browser_engine_unsupported` on `browser_open` | Kitesurf sessions without `BROWSER_RUN_ACCOUNT_ID` and `BROWSER_RUN_API_TOKEN` | See [Browser](#browser), or use `engine: "chromium"` |
| `Cannot connect to the Docker daemon` on deploy | The container image is built locally | Start Docker, or deploy with `--containers-rollout=none` when the image has not changed |

Logs: `npx wrangler tail -c worker/wrangler.mine.jsonc` streams the API Worker's logs; `turnstile_unconfigured`,
`auth_limiter_fail_open` and `abuse_rpc_fail_open` there are warnings, not failures.
