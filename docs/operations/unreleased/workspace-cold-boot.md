### Workspaces boot cold in about a second; the warm pool, keep-warm and prewarm are gone

A workspace's container now starts while camelRun leases the branch and admits the VM, and blobs that have not reached
R2 yet are served from the workspace's own store, so a bash agent's first command waits about 0.8-1.2 s for its
workspace instead of 2-12 s. With boots that fast, the three mechanisms that used to hide them are removed: the warm
container pool, keep-warm (pausing an idle workspace instead of stopping it) and prewarm (booting a workspace at run
start or Managed Agents session creation). An idle workspace stops 60 seconds after its last command, as before; the
next command boots a new one from the committed files. You are still billed only for the time your commands run.

A command's workspace changes now always come back with the command (one round trip). When the sandbox cannot collect
them, the command's result names why in `commit.error`; the changes stay in the workspace for the next command.

#### Config changes

- Removed: `WARM_POOL_SIZE`, `CAMELFS_WARM_POOL_LOCATION`, `CAMELFS_VM_KEEPWARM_S`, `CAMELFS_PREWARM` and
  `CAMELFS_VM_PREWARM`. Setting them does nothing; delete them from your `wrangler` config.
- Removed: `GET /v2/internal/camelfs/warm-pool` and `POST /v2/internal/camelfs/warm-pool/kick` (now 404).
- Analytics: the `vm_boot` point's `blob5` is now `cold`, `limited` or `environment`. `hit` and `miss` are gone, an
  unrestricted cold boot is `cold` (it was `off`), and a reuse of a running VM no longer writes a point (it was
  `reused`). `double17` (the pool claim) is always 0. See `v2/docs/COLD_BOOT.md`.
- The container image changes (`/exec` reports `deltaError`); it deploys with the Worker as usual. The daemon protocol
  stays 5.
