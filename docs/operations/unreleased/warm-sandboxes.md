# Workspaces start faster and stay warm between turns

camelRun now keeps a couple of workspace containers started and ready. A new workspace takes one of them instead of waiting several seconds for a container to boot. A ready container never held anyone's data, and each one serves a single workspace before it is destroyed.

An idle workspace is now paused for up to nine minutes instead of being stopped after a minute. The next command resumes the same shell, with its directory and variables. While paused, nothing in it runs. You are still billed only for the time your commands run.

## Config changes

- `WARM_POOL_SIZE`: how many started, never-mounted workspace containers to keep ready. Unset is 2, `0` turns the pool off, at most 20. Production sets `2`; pilot and staging use the same default.
- `CAMELFS_WARM_POOL_LOCATION`: optional Durable Object location hint for the pool (for example `wnam`). Unset by default.
- `CAMELFS_VM_KEEPWARM_S`: seconds an idle workspace stays paused before it is stopped. Unset or `0` keeps the old stop at the idle timeout; at most `540`. Production sets `540`.
- `CAMELFS_PREWARM`: `on` (default) or `off` for both workspace prewarms (run start and Managed Agents session creation). Production sets `on`, and turns it off once the pool's hit rate is at least 95% over a day.
- Deploying this needs a container rollout: container Durable Object behaviour changes (warm-pool slots, single-use binding).
