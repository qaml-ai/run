camelFS blob reads now require a lineage-specific capability and durable lineage
ownership. The old unscoped blob endpoint is disabled. Repository file reads,
listings, grep, and snapshot reads no longer follow symlinks outside the workspace.

Operators must rotate the previously exposed `CAMELFS_INTERNAL_SECRET` and replace
existing containers. Rollout ordering is in `v2/docs/CAMELFS_SECURITY.md`.
