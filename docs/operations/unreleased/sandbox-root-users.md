### Root users in the sandbox (prototype, opt-in)

`workspace: { rootUsers: true }` on an agent runs its VM's commands as root of a user namespace with uids and gids
0-65535, in a root filesystem of its own: `useradd`, `su`, `chown` to any of those ids, `apt-get install` and services
that drop privileges (Postgres, nginx) work. Changes outside `/workspace` last for the VM's life; checkpoints keep no
owners. Threat model in `v2/docs/CAMELFS_SECURITY.md` ("Root users").
