### Workers: a bash agent's workspace boots while the model thinks

A bash agent's workspace VM now boots when its run starts, and when the agent is upserted, alongside the model's first
call, so its first bash command usually finds the workspace running instead of waiting 1-2 s (7-8 s on a host that has
not pulled the image) for it to boot.

- Only for agents with the `bash` builtin and VM credits, and not while a sandbox environment is still building. An
  agent whose last two prewarms booted a workspace that no command used gets no more until it runs a command.
- A prewarmed workspace nobody uses stops after 30 seconds (or `CAMELFS_VM_IDLE_TIMEOUT_S` when that is shorter). Its
  first command gives it the usual idle timeout.
- You are still billed only for the time your commands run; a prewarm is never billed. A run's `usage.vmBootMs` counts
  the time its commands waited for a workspace, a prewarm still in flight included.
- Creating a Claude Managed Agents session for an agent with the bash toolset prewarms its workspace too.

#### Config changes

- New var `CAMELFS_PREWARM` (`on` by default; `off` turns prewarms off). See `v2/config/settings.json` and the
  deploy guide.
- Durable Object storage: `CamelfsLineageDO`'s `vms` table gains `active_idle_timeout_s` (added on first use).
