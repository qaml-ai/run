camelFS blob traffic now passes through each container's own Durable Object.
Containers receive no blob URL or credential. The DO checks durable lineage
ownership before reading R2; both former public blob routes are removed.
Repository reads, listings, grep, and snapshots refuse unsafe symlink traversal.

Operators must replace existing containers together with the Worker and remove
the obsolete blob secret. Rollout ordering is in `v2/docs/CAMELFS_SECURITY.md`.
