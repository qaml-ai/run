### Sandboxes: background services (`sandbox.services`)

An agent can now declare long-running processes next to its commands, such as a database:
`sandbox.services: [{ name, command, cwd?, env?, ready?: { command | port, timeoutS? }, restart? }]` (at most 8).
Every VM of the agent starts them when its workspace mounts, including every boot after the idle stop, and the sandbox
daemon supervises them until the VM stops:

- They run as the sandbox user in process groups of their own, so a command's timeout never kills them. `restart` is
  `always` (the default), `on-failure` or `never`, with 1-30 s backoff. A crash loop can't block a command.
- A VM's first commands wait for the services to be ready (`ready.command` exits 0 or `ready.port` accepts), within
  `ready.timeoutS` (default 30 s) and the command's own timeout. A service that is not ready is named on the command's
  stderr, with its log path.
- Logs: `$CAMELRUN_SERVICES_DIR/<name>.log` (`/run/camelrun/services`, rotated at 1 MiB, one older file kept), and
  `status.json` beside them.
- Services never keep a VM up: the idle stop is unchanged. Service data belongs outside `/workspace` (workspace files
  are committed after every command), and a service should initialize its data when it is missing, because a new VM
  starts with a fresh disk.
- Example: Postgres from `packages.system: ["postgresql"]`, `initdb` in `setup` (into `/opt/camelrun/env`, so it is in
  the snapshot) and `postgres -D ... -k /tmp` as the service, with `ready.command: "pg_isready -h /tmp"`. Measured on
  the pilot: ready 0.4 s after the mount; the first command after an idle stop ran `psql -c 'SELECT 1'` in about 0.3 s
  of VM time (`true` on the same environment without the service: 0.07 s); later commands were unchanged.
- Services are not part of the environment's build: changing them never rebuilds the snapshot, and a sandbox of
  services alone builds nothing. They are part of the VM's confirmed policy (`servicesKey`): a VM with other services
  is replaced, and a daemon that does not confirm them is refused with `503 sandbox_policy_unconfirmed`.

The SDK's `SandboxEnvironment` has `services`. Docs: `v2/docs/API_V2.md` (`sandbox.services`),
`v2/docs/CAMELFS_CONTRACT.md` (Services), `docs/operations/sandbox.md`.

#### Config changes

None. Durable Object storage: the lineage's `vms` table gains `services_key` (guarded `ALTER TABLE`). The container
image changes (the daemon), so environments rebuild on the rollout, as on every image change.
