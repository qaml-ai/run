# camelFS object index, tenant purge and the R2 sweep

camelFS stores every file, tree and commit once in R2 under its content hash (`objects/<aa>/<hash>`, and
`chunks/v1/<aa>/<hash>` for the chunk index of a blob of 16 MiB or more), in one bucket every lineage and tenant
shares. Two tenants that write the same bytes share one object. Deleting a lineage only clears its Durable Object
SQLite, so before this change a deleted tenant's file contents stayed in R2 forever.

The object index (`v2/worker/src/camelfs/object-index.ts`, Durable Object class `CamelfsObjectIndexDO` in the
camelfs script, binding `CAMELFS_OBJECT_INDEX_DO`) records which tenants hold each object. A purged tenant's objects
that no other tenant holds are deleted from R2 after a grace period. Nothing is deleted until the backfill of the
lineages that existed before the index has completed, and nothing is deleted without an explicit approval.

## Design

### The race

Tenant A is being purged and is the only holder of object H. Tenant B writes the same bytes at the same moment.
Deduplication means B may never upload H: the gateway (`storeVerifiedBlob`) sees H in R2 and skips the upload. If the
sweep then deletes H, B's commit names an object that no longer exists.

### Options compared

| | (a) global per-object owner index (chosen) | (b) tenant-keyed mark-and-sweep with a grace period |
|---|---|---|
| What is stored | hash → set of owner tenants, in 16 Durable Object shards by the hash's first hex digit | nothing new on writes; a purge marks the purged tenant's objects, then a sweep checks every live lineage |
| Race above | closed by ordering: a writer records its owner in the shard **before** it puts or deduplicates. The sweep marks an object `deleting` and deletes it in the same shard (one thread); a `register` that arrives meanwhile waits for the deletion to finish, then the writer puts the bytes again. | needs a write barrier anyway: a lineage scanned before B deduplicates H does not show H. Without a serialization point the gap between "check" and "delete" stays open (R2's Workers API has no conditional delete). |
| Cost per purge | 16 shard calls to unregister, one sweep page per 200 objects | a scan of every live lineage (30,599 lineage objects in production on 2026-12-08), each walking its history |
| Hot-path cost | registration only for objects that go to R2 now: large files on a checkpoint or write, alongside the TenantDO admission call the path already waits for; small files, trees and commits register when the outbox flushes, in the background | none |
| Lineage/agent deletion within a live tenant | not freed (owners are tenants); see follow-ups | possible, at the cost of a full mark |
| Existing data | one backfill, then every write keeps the index current | every sweep is a full mark |

Option (a) was chosen: it is the only one of the two whose race is closed without trusting timing, its per-purge cost
is small, and its hot-path cost is a call made in parallel with one that is already there.

### Protocol

- **Owner** = the lineage's tenant (`lineage_meta.tenant_id`). A fork shares its parent's objects without registering
  them, which is safe because a fork stays in its tenant: `forkLineage` refuses a fork into another tenant
  (`fork_cross_tenant_refused`), except from the shared `default` owner, which is never purged. A shallow fork
  (`shallow: true`) keeps the same-tenant rule, skips unreachable source history, and registers its synthesized root
  commit and any handed-over reachable pending objects under the tenant when its outbox flushes.
- **Register before R2** (`CamelfsLineageDO.gcRegister`): outbox flush (before each put; the call's share is registered
  up front, one call per shard), `write()` large files (in parallel with `beginAbuseStorageWrites`), checkpoint large
  files and daemon-held blobs (in parallel with `admitObjects`, before the puts, `/delta_blob` copies and the gateway
  upload whose head deduplicates). A lineage remembers what it registered (`gc_registered`) and does not call again.
  A failed registration fails the write (it is retried like any storage failure): fail closed.
- **Purge** (`POST /v2/admin/camelfs-gc` `purge-tenant`; the tenant must be manually suspended, and the backfill
  complete: a purge deletes the tenant's lineages, and objects of theirs from before the index are only known once
  they were backfilled): the control instance
  deletes the tenant's lineages (its repositories, plus every lineage that ever registered for it), marks the tenant
  dead in every shard (it can never register again), and condemns each object left with no owner. After the grace
  period (default 24 h) it sweeps: a **dry run** unless the purge was approved.
- **Sweep**: an object is deleted only if it is condemned, past its grace, still has no owner, and the control
  instance answers that the backfill is complete and this purge is approved. The check and the `deleting` mark happen
  with no await between them. A deletion an eviction cut short is finished by the next sweep or by the next `register`
  of that hash. Deleted hashes are logged in `gc_deleted` (hash, owner, bytes, time).
- **Grace period**: covers a purged tenant's own in-flight writes that registered before the purge (their put may
  land after; without the grace it would recreate a deleted object). It is not what protects other tenants: the
  ordering does that.
- **Backfill** (`gcBackfillStep`, driven by `v2/scripts/camelfs-gc.mjs backfill`): every lineage Durable Object listed
  by the Cloudflare API walks every commit reachable from its refs, commit index and running VMs, their trees and
  files, plus its outbox, hot cache, object cache and blob index, and registers them for its tenant. The method only
  exists in the new code, so a lineage that answers it already registers every later write itself. The driver lists
  again after its pass and backfills what is new (a fork made during the pass), then marks the backfill complete with
  the full list; the control instance refuses unless every listed object id finished its backfill after the backfill
  started. Until then no sweep deletes anything.

### Rollback

The index is only complete while every lineage runs code that registers. A rollback of `camelrun-v2-prod-camelfs` to
a version from before this change lets lineages write without registering: after one, run
`POST /v2/admin/camelfs-gc {"op":"backfill-reset"}` (no sweep deletes until a new backfill completes) and backfill
again once the index is deployed. A rollback that keeps the index needs nothing.

### What is not covered

- Objects of deleted agents, repositories and lineages of a **live** tenant stay (owners are tenants). Follow-up:
  lineage-family owners, or the orphan run below after a backfill.
- Environment snapshots are Cloudflare container snapshots, not objects in this bucket.
- Media (`MEDIA_BUCKET`), skills and run files are other buckets.
- A chunk index is deleted with its blob; a ranged read that was streaming the blob while it was deleted could write
  the chunk index again (hashes only, no content).
- There is no account deletion flow in camelRun: a purge is the storage part of one.

## Operating it

The commands need an ops Access service token in `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` (hosted: they call
`/ops/v2/admin/camelfs-gc` through the ingress), or `CAMELRUN_ADMIN_KEY` (or `CAMELRUN_ADMIN_KEY_FILE`) for a Worker
reached directly, and for `backfill` and `orphans`
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. From `v2/`:

```sh
node scripts/camelfs-gc.mjs status                      # backfill state, purges, per-shard counts
node scripts/camelfs-gc.mjs backfill --concurrency 4    # resumable (state file); marks complete when every lineage is done
node scripts/camelfs-gc.mjs preview-tenant <tenantId>   # what a purge would delete (nothing changes)
node scripts/camelfs-gc.mjs purge-tenant <tenantId> --grace-hours 24   # suspended tenants only; sweep is a dry run
node scripts/camelfs-gc.mjs sweep-dry-run <tenantId>    # eligible objects, bytes, samples (nothing changes)
node scripts/camelfs-gc.mjs approve <tenantId> --yes-delete <tenantId>  # REAL deletion of that purge's objects
node scripts/camelfs-gc.mjs orphans --out orphans.json  # R2 objects no live lineage holds (nothing changes)
```

The HTTP form is `POST /v2/admin/camelfs-gc` with `X-Admin-Key` and `{ "op": ... }`; a real sweep needs
`"confirmDelete": "delete <owner>"`.

**Orphans** (objects no live lineage holds, e.g. of agents deleted before the index): after a complete backfill,
`orphans` lists them; `orphans-condemn --run <id> --file orphans.json` condemns them under `orphans:<id>` (a writer
that registers one later revives it); after the grace period the sweep is a dry run until
`approve orphans:<id> --yes-delete orphans:<id>`.

## Latency

`v2/scripts/bench-camelfs-commit.ts` measures the checkpoint after a command (its `commit.timing`), `write()` and the
outbox flush in workerd with a fake daemon; run it on two commits with the same sprite. Production's
`camelfs_commit_timing` log event carries the same timing for every command.
