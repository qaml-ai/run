### Workers: a stalled workspace container start costs a second container, not the command

Some Cloudflare container starts never become ready: the platform does not run the readiness probe, and port 8080
never answers. On 2026-12-04 the agent sandbox benchmark hit three. One bash command waited 375.8 s: 120 s for
readiness, then 241 s for the failed start's destroy, then the model ran the command again. Another session stayed
`in_progress` for 25 minutes. Its readiness probe never returned while the daemon answered `/healthz`, and nothing
bounded that wait. A third failed its command after 137 s. A start on a new container then booted in 1-8 s.

- The whole readiness wait now has a deadline (125 s). A probe that never returns fails the start with
  `504 container_port_timeout`, and the message says which step did not answer.
- A boot whose container is not ready after 30 s starts a second container beside it. The first of the two to be
  ready serves the VM, and the other is destroyed. Healthy starts were ready within 20 s at p99 from the image, and
  within 21 s at p90 from an environment's snapshot. A start that stalls before 30 s (readiness timed out, or its
  container's Durable Object was reset under it) is started once more. At most two containers per boot.
- A given-up attempt releases its VM admission, its container is destroyed in the background, and a stalled one
  writes its `vm_boot` failure point. A failure that a new container would repeat (a policy, the daemon protocol, a
  missing snapshot, an admission refusal) is not retried.
- New log line: `camelfs_vm_boot_discard` (`why`: `stalled` or `lost_race`). The `camelfs_vm_boot` log has
  `retried: 1` or `hedged: 1` when it applies.

#### Config changes

None.
