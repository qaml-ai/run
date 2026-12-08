### camelfsd: each VM of an environment gets its own machine ID and SSH host keys

Every VM of an environment boots from one snapshot of its build container, so files a system package wrote to identify
the machine were the same in all of them: on production two VMs of an environment with `openssh-server` and `dbus`
had the same `/etc/machine-id`, `/var/lib/dbus/machine-id` and SSH host keys (one tenant's VMs only; the bare image
has none of these files, and the private host keys were never readable by the sandbox user). The sandbox daemon now
gives each boot its own, as root, before any sandbox command runs: a new `/etc/machine-id` (and the same ID in
`/var/lib/dbus/machine-id` when that is a file), a new ed25519 host key, and other host key types removed. An absent
or empty `/etc/machine-id` is left as it is. Existing environments are fixed at their VMs' next boot; nothing is
rebuilt.
