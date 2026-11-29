camelFS container control endpoints now require a per-container credential.
Tenant commands run as an unprivileged user with protected daemon process memory
and private state. Root file updates refuse symlink traversal and replace
hardlinked files without changing their outside targets.

Deploy the matching Worker and container image, then replace old sessions as
described in `v2/docs/CAMELFS_SECURITY.md`. The scoped-blob fix and mandatory
rotation of the previously exposed blob secret must ship first.
