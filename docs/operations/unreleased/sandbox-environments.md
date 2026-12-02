### Sandbox environments: packages and setup commands, installed once, booted from a snapshot

Agents can now carry a sandbox environment: `PUT /v2/agents/:key` with `sandbox: { packages: { pip, npm, cargo, go },
setup, env, files }`. camelRun builds it once per account, definition, network policy and image, in a container of
its own, **as the sandbox user (uid 1000, `no_new_privs`), never as root and never with apt**, into
`/opt/camelrun/env` (on `PATH`). It then snapshots the container's root filesystem (Cloudflare `snapshotContainer`), and
every VM of the agent starts from that snapshot (`start({ containerSnapshot })`). The environment is `pending`, then
`ready` or `failed` with the install log's tail (`sandboxStatus` on the upsert and on `GET /v2/agents/:idOrKey`). A
command waits for a pending build and fails with `409 environment_failed` on a failed one. It never runs on the bare
image instead.

- **Policy confirmation.** The environment joins the sandbox policy echo (`envKey`). The agent's object, the container
  DO and the daemon (from `/etc/camelrun/env.json`, written as root after the build) each confirm it, so code from
  before environments cannot boot the bare image for an environment's VM (`503 sandbox_policy_unconfirmed`). Daemon
  protocol 5. Environment VMs never take a warm-pool container.
- **Claude Managed Agents.** `config.packages.{pip,npm,cargo,go}` are installed; until now any packages were a `400`.
  `limited` networking still needs `allow_package_managers: true`. `apt` is accepted only when every package is
  already in the image (otherwise a `400` names them and lists the image's packages); `gem` is a `400` (no Ruby). The
  importer reports installable environments as imported.
- **OpenAI Agents.** `packages.python` and `packages.npm` are installed. `setup_commands` run as uid 1000, not root: a
  nonzero exit makes the environment `failed`. `env` is accepted
  (non-secret; `OPENAI_*`, `CAMELFS_*` and `PATH` are refused). Environments report `pending`, `ready` or `failed`.
  `packages.system` follows the apt rule; files by `file_id` are a `400`; `container_size` is recorded only.
- A backend without container snapshots (a local daemon override) refuses environments with
  `501 environment_unsupported`.
