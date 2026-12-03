### Workers: workspace containers boot from the camelFS image only; the snapshot base is removed

The snapshot base (`CAMELFS_BASE=snapshot`: workspaces booted from a container snapshot of Cloudflare's stock
`cloudflare/debian-trixie` image with our daemon and tools installed) is gone. It ran on the pilot and, from
2026-12-02 to 2026-12-03, in production. Every workspace container now boots from the camelFS image, or from its
sandbox environment's snapshot. There is no mode to choose and no switch back.

- Sandbox environments (`sandbox`: packages and setup) build as they did before the snapshot base: in their holder's
  alarm on the image, then snapshotted. An environment built on the snapshot base is rebuilt on the image the first
  time an agent uses it after this deploy (a few minutes; meanwhile boots answer `503 environment_pending` as for any
  new environment).
- Kept from that change: a starting container has 120 s to answer (the former deadline was 30 s), a failed boot writes
  a `vm_boot` point (`blob5 = 'failed'`, `blob7` its error code), and every `vm_boot` point names what the container
  started from in `blob6`, now only `image` or `environment`. Points from the snapshot base's time may say
  `base_snapshot`.
- Removed: the `/v2/internal/camelfs/base` admin routes (state, `ensure`, `canary`, `rebuild`, `test-invalidate`,
  `bench-boot`, `bench-result`), the `base_snapshot` analytics event, the `ops.base_snapshot_build_failed` and
  `ops.base_snapshot_restore_failed` alerts, the `503 sandbox_base_*` errors, the scheduled base build and canary, the
  daemon's `digest` probe command, and the deploy step that built and published the base artifacts
  (`v2/camelfsd/base/`, and the `deploy_camelfs_base` input of the deploy workflow).

#### Config changes

| What | Where | Needed for | Notes |
| --- | --- | --- | --- |
| Var `CAMELFS_BASE` removed | `worker/wrangler.production.jsonc`, `worker/wrangler.pilot.jsonc`, `worker/wrangler.example.jsonc` | nothing | Ignored if still set. Deploy a release with `CAMELFS_BASE=image` first if yours says `snapshot` (production and the pilot did, in #1483). |
| Var `CAMELFS_BASE_TEST_HOOKS` removed | `worker/wrangler.pilot.jsonc` | nothing | Ignored if still set. |
| R2 binding `CAMELFS_BASE_BUCKET` removed | the same three configs | nothing | The buckets stay until deleted by hand: `camelrun-v2-prod-camelfs-base`, `camelrun-v2-pilot-camelfs-base`, yours `camelrun-v2-camelfs-base`. Empty one, then `npx wrangler r2 bucket delete <bucket>`. |
| Workflow bindings `CAMELFS_BASE_WORKFLOW` (`CamelfsBaseWorkflow`) and `CAMELFS_ENV_WORKFLOW` (`CamelfsEnvironmentWorkflow`) removed | the same three configs | nothing | The Workflows stay until deleted by hand: `npx wrangler workflows delete <name>` for `camelrun-v2-{prod,pilot}-camelfs-{base,env}`. Durable tasks are now agent deletion, the ops rollup, OpenAI automations, and the abuse stop and recovery. |
| Cron trigger removed from the pilot | `worker/wrangler.pilot.jsonc` | nothing | It ran only the base build and canary. Production keeps its cron (the canary, analytics alerts, the ops rollup). |
