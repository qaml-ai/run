### The sandbox daemon no longer trusts programs from its image

The camelFS container daemon (`v2/camelfsd/cmd/camelfs-cf-containerd`) no longer runs any program from the container
image as root or before a tenant command is confined. It sets `no_new_privs` for tenant commands itself, on a thread it
then discards, and executes the tenant program directly at uid 1000; until now it ran the image's
`/usr/bin/setpriv --no-new-privs` and `/usr/bin/env -i` as uid 1000 before the flag was set. As root it mounts FUSE
with `/dev/fuse` and `mount(2)` only, never through the image's `fusermount3`, and it refuses to start when the image
has an `/etc/ld.so.preload`. The platform's readiness probes, which run as root, now execute the daemon binary
(`camelfs-cf-containerd ready`, and `install-egress-ca` for limited networking, which installs the interception CA in
Go) instead of the image's `true`, `/bin/sh`, `install`, `ln`, `openssl`, `cat`, `sed` and `grep`. Tenants see no change: the same user, groups, environment, `PATH`, `HOME` and
`no_new_privs`. The daemon protocol stays 4. This is the groundwork for images and environments that tenants shape.
