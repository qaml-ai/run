### camelFS: a purged tenant's files leave R2

camelFS now records which tenants hold each stored file, tree and commit (a new Durable Object, the object index). An
operator can purge a suspended tenant: its lineages are deleted, and after a grace period (24 hours by default) the
objects no other tenant holds are deleted from R2. Content another tenant also stored stays, and stays readable. A
writer that stores the same bytes while their deletion is in flight keeps them: its owner is recorded before it puts
or deduplicates, and waits for that deletion to finish.

- Nothing is deleted until the backfill of existing lineages has completed, and a sweep is a dry run until the purge
  is approved (`confirmDelete: "delete <tenant>"`).
- Operator API: `POST /v2/admin/camelfs-gc`; driver: `v2/scripts/camelfs-gc.mjs`; design and runbook:
  `docs/operations/camelfs-object-gc.md`.
- A fork into another tenant is refused (`fork_cross_tenant_refused`); every fork camelRun makes stays in its tenant.
- Config changes: new Durable Object binding `CAMELFS_OBJECT_INDEX_DO` (class `CamelfsObjectIndexDO`, in the camelfs
  script; optional: without it nothing is ever deleted from R2).
