### Workers: a container that will not stop no longer hangs a bash command

A workspace container whose start failed is destroyed before the command reports the failure. When Cloudflare's
`destroy()` never returned, the boot, the bash command and the run waited for it forever, and the run could not be
aborted (seen in production on 2026-12-04). Every container destroy now has a deadline (15 s in the container's Durable
Object, 20 s for a call into it), and so does a whole container start (165 s). Past it the caller gets an error, and the
container's orphan alarm destroys it later, so it is not left billed.

- A command whose workspace container did not start now fails with the start's own error even if the container cannot
  be stopped. The `vm_boot` point (`blob5 = 'failed'`) is written before the destroy, so a failed boot is always counted.
- New error codes: `504 container_destroy_timeout` (a container did not stop in time; retryable) and
  `504 container_start_timeout` (a container start never answered; retryable).
- The container logs `camelfs_container_destroy_timeout` when a destroy passes its deadline.

#### Config changes

None.
