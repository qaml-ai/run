### Root users in the sandbox (prototype, opt-in)

`workspace: { rootUsers: true }` on an agent runs its VM's commands as root of a user namespace with uids and gids
0-65535, in a root filesystem of its own: `useradd`, `su`, `chown` to any of those ids, `apt-get install` and services
that drop privileges (Postgres, nginx) work. Changes outside `/workspace` last for the VM's life; checkpoints keep no
owners. Threat model in `v2/docs/CAMELFS_SECURITY.md` ("Root users").
It is off by default: the deployment must set `CAMELFS_ROOT_USERS=on` and list the tenant in
`CAMELFS_ROOT_USERS_TENANTS`, else `403 workspace_root_users_not_enabled`.

The container's daemon token is now rotated right after the container starts (`POST /rotate_token`). The copy in the
container's start environment opens nothing after that.

Rollback: code from before this change reads the new `ru;` workspace key as writable. Clear root-users holder rows
before rolling back past it.

Config changes: `CAMELFS_ROOT_USERS` (default `off`) and `CAMELFS_ROOT_USERS_TENANTS` (comma-separated tenant ids).
