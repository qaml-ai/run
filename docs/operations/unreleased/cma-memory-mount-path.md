### Claude Managed Agents: memory stores are at their `mount_path` in the sandbox

A memory store attached to a Managed Agents session (`/anthropic/v1`) is now at the path the API returns,
`/mnt/memory/<slug>/`, in `bash` as in the file tools. Before this change, `mount_path` and the session's
instructions named `/mnt/memory/<slug>`, but the shell had no `/mnt/memory`. The store existed only at
`/workspace/mnt/memory/<slug>/`, so clients and agents that used the returned path failed.

The sandbox of a session with memory stores now links `/mnt/memory` to the workspace's `mnt/memory/`. This works the
way `/mnt/session` does. The link is root-owned, and the agent cannot replace, remove or redirect it. A `read_only`
store stays read-only through the link: a write fails with `Read-only file system`. Writes to a `read_write` store
through the link are workspace writes, checkpointed and saved to the store at turn end, as through the workspace path.
Sessions without memory stores have no `/mnt/memory`, and nothing else changes for them. The instructions now name
each store at its `mount_path`.

**Native API.** `/v2` agents take `workspace: { memoryDir: true }`, which gives the sandbox the same link. See
`v2/docs/API_V2.md` and `v2/docs/compat/anthropic-managed-agents.md` (Memory stores).

#### Config changes

No new environment variable, secret or binding.

| Item | Kind | Required | Default | How to set it |
|---|---|---|---|---|
| Daemon protocol 7 | `camelfsd/Dockerfile.cf-container` image | Required | Built with the Worker | Deploy the Worker and the container image together. A container whose daemon reports another protocol is replaced before use, warm-pool containers included, so the first boots after the deploy are cold. A mount with `memoryDir` that the daemon does not confirm is refused with `503 sandbox_policy_unconfirmed` |
| Sandbox policy version 5 | `AgentDO` code | Automatic | n/a | A config with `workspace.memoryDir` (every new Managed Agents session with memory stores) needs an agent object on the new code. During a rollout, an object still on older code is refused with `503 sandbox_policy_unconfirmed`, and the call should be retried. Sessions without memory stores are unchanged |
