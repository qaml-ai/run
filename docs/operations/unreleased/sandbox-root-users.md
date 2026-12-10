### Root users is the only Cloudflare sandbox mode

Every Cloudflare sandbox VM now runs its commands (and `sandbox.services`) as root of its own user namespace with uids
and gids 0-4294867294 (Docker's 32-bit range but for its last 100000 ids), in a root filesystem of its own: `useradd`, `su`, `chown` to any of those ids, `apt-get install` and
services that drop privileges (Postgres, nginx) work out of the box. Changes outside `/workspace` last for the VM's
life; checkpoints keep content and the executable bit, never owners (existing non-root workspace files are owned by uid
1000, which maps to root inside). Threat model in `v2/docs/CAMELFS_SECURITY.md` ("Root users").

The `CAMELFS_ROOT_USERS` and `CAMELFS_ROOT_USERS_TENANTS` gate variables and `403 workspace_root_users_not_enabled`
have been removed. `workspace.rootUsers` remains accepted in the API schema as a deprecated field and is ignored on
Cloudflare backends (explicit `rootUsers: true` on a non-Cloudflare backend still returns
`501 workspace_root_users_unsupported`).

The container's daemon token is rotated right after the container starts (`POST /rotate_token`). The copy in the
container's start environment opens nothing after that.

Rollback: **do not roll back past #1729.** Code from before #1729 reads legacy `ru;` workspace keys as writable and
does not understand root workspaces.

Config changes: removed `CAMELFS_ROOT_USERS` and `CAMELFS_ROOT_USERS_TENANTS`.
