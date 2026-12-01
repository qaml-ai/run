### Read-only workspaces

A `/v2` agent can have a read-only workspace: `workspace: { readOnly: true }`, or `workspace: { readOnlyPaths: [...] }`
for only some subtrees. The sandbox enforces it with read-only mounts, so it holds for `bash` and everything a command
runs, not just for the file tools. Writes fail with `EROFS` in the shell and with `workspace_read_only` from the file
tools. A read-only workspace is never checkpointed, and no command produces a commit. `/tmp` stays writable, and so does
`$HOME`, which becomes a scratch directory beside the workspace; neither is ever persisted.

- **VM reuse:** a VM is never reused or resumed (keep-warm) under a different workspace or network policy. Read-only
  VMs can boot on warm-pool containers.
- **Delegation:** delegated child agents inherit the parent's workspace policy.
- **Managed Agents:** an environment whose metadata has `camelrun.workspace` set to `read_only`, or
  `camelrun.read_only_paths` set to a comma-separated list, gives its sessions a read-only workspace. Tool flags never
  imply one; they select tools only. Managed Agents itself has no read-only setting.

Sandbox policies are now confirmed by every component that applies them: the agent, the workspace lineage, the
container and the workspace daemon. Each echoes the network and workspace policy it applied. A missing or different
echo is refused with `503 sandbox_policy_unconfirmed` before any command runs. This happens during a rollout, when a
Durable Object is still on code from before the policy. Before this change, an agent with limited networking created
during the first minutes of a deploy could run with open egress.

#### Config changes

No new environment variable, secret or binding.

| Item | Kind | Required | Default | How to set it |
|---|---|---|---|---|
| Daemon protocol 4 | `camelfsd/Dockerfile.cf-container` image | Required | Built with the Worker | The Worker and the container image must be deployed together, as always. A container whose daemon reports a protocol other than 4 is replaced before use, warm-pool containers included. With an older image, every boot restarts its container |
| `vms.access_key` | Column in `CamelfsLineageDO` SQLite | Automatic | `''` (writable) | Added by the DO's own schema migration |
| `vm_session.policy_key` | Column in `AgentDO` SQLite | Automatic | `''` (unrestricted, writable) | Added by the DO's own schema migration. Cached VM sessions from before it count as unrestricted and writable |
| `workspace` | `/v2` agent config field | Optional per agent | Unset (writable) | `PUT /v2/agents/:key`; see `v2/docs/API_V2.md` |
| `camelrun.workspace`, `camelrun.read_only_paths` | Managed Agents environment metadata | Optional | Unset (writable) | `POST /v1/environments` with `metadata` |

Read-only workspaces need the Cloudflare Containers backend (`CAMELFS_BACKEND` = `cloudflare`). An external camelfsd
fails the command with `501 workspace_read_only_unsupported`.
