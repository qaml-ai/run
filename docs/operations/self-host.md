# Running your own copy

camelRun v2 only runs on Cloudflare. To run your own copy, deploy the v2
Workers to your own Cloudflare account. There's no Docker image and no
Postgres: the Docker/Postgres self-host of v1 was deleted along with v1 on
2026-11-21.

This isn't a packaged, supported path yet. The configurations are written for
camelAI's own account and domains, so expect to edit them.

## What you need

- A Cloudflare account on a plan with Durable Objects (SQLite), R2, Queues,
  Containers, Browser Rendering, Images and Workers Analytics Engine. All of
  these are bound in `v2/worker/wrangler.production.jsonc`.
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

## Not covered

- Running outside Cloudflare. The Go tree still has `--backend=aws` and a
  Firecracker VM driver, but nothing deployed uses them, and the Worker needs
  Cloudflare's Durable Objects and Containers.
- Backups. State lives in DO SQLite and R2; there's no export tool.
