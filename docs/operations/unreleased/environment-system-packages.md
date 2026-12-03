### Environments install Debian system packages

A sandbox environment can now install any Debian package, as Claude Managed Agents (`config.packages.apt`) and the
OpenAI Agents API (`packages.system`) do; both compatibility APIs accept them, and the native API takes
`sandbox.packages.system`. A package can be pinned with `name=version`. Before, a package the image lacked was a 400.

Packages come only from Debian trixie's signed archive at one snapshot.debian.org timestamp, recorded with the
environment so a rebuild installs the same versions. apt runs as root at build time only, first, in a build container
whose network reaches only snapshot.debian.org; every command in a session still runs as uid 1000 with
`no_new_privs`, under the session's own network policy. Setuid, setgid and file-capability bits the packages add are
stripped. Packages the image already has need no install.

A failed build names why: `environment_package_not_found` (Debian has no such package or version),
`environment_package_install_failed` (apt failed), `environment_package_unsafe` (a package wrote `/etc/ld.so.preload`
or changed the sandbox daemon) or `environment_build_timeout`, with apt's message. Nothing is left half-installed. The
security trade-off is in `v2/docs/CAMELFS_SECURITY.md`.

#### Config changes

- None to set. The container image's daemon protocol is 8 and the sandbox policy version 6: deploy the Worker and its
  image together. Every sandbox environment builds again on its next use after the deploy.
- Build containers with system packages reach `snapshot.debian.org` through the platform's egress gateway.
