### camelFS: shallow forks (`shallow: true`)

`POST /v2/repos/:repoId/fork` and `CamelfsLineageDO.forkLineage` now take `shallow?: boolean` on the Cloudflare camelFS
backend (`v2/worker/src/camelfs/lineage-do.ts`).

- A shallow fork initializes the target lineage with a single root commit (`parents: []`) pointing at the resolved tree
  with no parent history, and hands over only pending source objects reachable from that tree (plus the root commit)
  instead of the entire source outbox.
- When `targetLineage` is supplied to `forkLineage`, shallow forks are idempotent and retry-safe for the same source
  lineage, source commit, target ref, and tenant (`409 cas_conflict` on mismatch).
- Non-shallow forks are unchanged; standalone `camelfsd` answers `501 shallow_fork_unsupported` when `shallow: true`.
- No config change.
