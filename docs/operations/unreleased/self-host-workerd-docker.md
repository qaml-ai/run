### Self-hosting on workerd with Docker, sandbox included (experimental)

- `npm run build:self-host:workerd` writes a workerd config for `v2/self-host/`: the AI and BROWSER shims, an R2 bucket stored in a SQLite Durable Object (plain workerd has no R2), and the camelFS container on the local Docker engine with the FUSE privileges it needs. `bash`, files, agents, alarms and WebSockets all run on the bare `workerd` binary.
- `v2/self-host/wrangler.celld.jsonc` runs the API on [celld](https://github.com/denoland/celld). The camelFS container doesn't run there yet: celld has no `interceptOutboundHttp` and drops every capability, so FUSE can't mount. Use an external camelfsd until then.
- PNG validation no longer needs `node:zlib`'s `crc32`, which celld lacks; media uploads failed there with `crc32 is not a function`.
- `v2/self-host/smoke.ts` checks a deployment, and `docs/operations/self-host.md` has the matrix of what works where.
