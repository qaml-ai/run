### camelFS: shallow forks (`shallow: true`)

`POST /v2/repos/:repoId/fork` and `CamelfsLineageDO.forkLineage` now take `shallow?: boolean` on the Cloudflare camelFS
backend (`v2/worker/src/camelfs/lineage-do.ts`).

- A shallow fork initializes the target lineage with a single root commit (`parents: []`) pointing at the resolved tree
  with no parent history, and hands over only pending source objects reachable from that tree (plus the root commit)
  instead of the entire source outbox.
- When `targetLineage` is supplied to `forkLineage`, shallow forks are idempotent and retry-safe for the same source
  lineage, resolved source commit, target ref, and tenant (`409 cas_conflict` on mismatch; pin `atCommit` for retries
  if `sourceRef` can advance). `POST /v2/repos/:repoId/fork` always generates a new repository, so REST calls are not
  idempotent.
- The Worker `CamelFsClient` (`v2/worker/src/camelfs.ts`) refuses `shallow: true` on standalone `camelfsd` with
  `501 shallow_fork_unsupported`; `camelfsd` itself ignores unknown fork fields.
- Non-shallow paths are preserved except for two hardening fixes: passing captured source metadata into handover maps a
  deleted-source race to `409 fork_source_deleted` instead of `404 not_found`, and `createLineage` re-checks existence
  after storage admission so concurrent creates return cleanly instead of failing on SQLite `UNIQUE`.
- No config change.
