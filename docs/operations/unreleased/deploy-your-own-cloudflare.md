### A guide to deploying camelRun into your own Cloudflare account

`docs/operations/deploy-your-own-cloudflare.md` goes from an empty Cloudflare account to a working deployment: the
resources to create, example configs for the four Workers (`v2/*/wrangler.example.jsonc`), every secret with how to
create it, the deploy order, the first operator tenant, a smoke test, costs, upgrades and the error codes a missing
setting gives. `docs/operations/self-host.md` now covers only running without Cloudflare's products.

**Config changes:** none to the Workers. `v2/config/settings.json` lists every setting, secret and binding the Workers
read; `v2/tests/config-docs.test.ts` fails when the code, the wrangler configs or the guide drift from it.
