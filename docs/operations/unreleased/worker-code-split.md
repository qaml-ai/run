### Workers: the API Worker is uploaded as separate modules, so cold isolates start faster

Every cold isolate of the API Worker (the front Worker and each Durable Object woken from eviction) used to parse the
whole 5.6 MB bundle before running anything. The Worker is now built by `v2/scripts/split-build.mjs` (esbuild code
splitting) into separate ES modules and uploaded as they are. The compatibility facades (`/anthropic`, `/openai/v1`,
the LangGraph importer), hosted MCP, the email parser and the disposable-domain list load on first use. A cold isolate
now loads about 4.5 MB instead of 5.3 MB, and `wrangler check startup` dropped about 19% (201 to 162 ms on the same
machine).

#### Config changes

- `worker/wrangler.*.jsonc` (production, pilot, staging, example): `main` is `.split/index.js`, with `build.command`
  (`node scripts/split-build.mjs`), `no_bundle`, `find_additional_modules`, `base_dir` and an ESModule rule. Run
  `wrangler` from `v2/`, as before. Self-hosted deployments copy these lines from `wrangler.example.jsonc`.
