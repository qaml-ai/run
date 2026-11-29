# camelFS security fixes, 2026-11-29

## Limitations ledger

- V2-L1 (critical): containers receive a platform-wide blob token and the object route
  does not check lineage membership. The authorized pentest read tenant B's private
  blob with tenant A's token (HTTP 200). Fixed in code: scoped HMAC capability,
  lineage-owned blob index, retired unscoped route. Deployment pending.
- V2-L2 (high): live repo reads follow committed symlinks outside the workspace,
  including `/etc/passwd`, `/etc/shadow`, and `/proc/self/environ`. Fixed in code:
  descriptor-relative no-follow reads, walks, grep, and snapshot payload reads.
  Immutable reads return stored link bytes; live reads refuse links. Deployment pending.
- V2-L3 (high): the container daemon accepts unauthenticated control requests and
  tenant commands run as root in its PID namespace. Tenant code can read the daemon's
  memory and change its mount. Open pending the separate container isolation fix.

## Blob ownership

`blob_index` and `indexed_blob_trees` are new per-lineage SQLite tables. They are
populated when that lineage writes, imports, reads, forks, or mounts a trusted
tree. The index survives cache pruning and retains historical ownership. Existing
lineages lazily backfill from their current refs; older snapshots are indexed when
read or mounted. No global bucket lookup establishes ownership. A missing or
foreign hash returns the same empty 404. Successful responses are `private, no-store`.

The container receives only `HMAC-SHA256(key, "camelfs-blob-v2:" + lineage)`.
The dedicated key is `CAMELFS_INTERNAL_SECRET`; when absent, the key is derived
from `VAULT_SECRET` with the new `camelfs-blob-v2-key` label. No development fallback
is accepted without either configured secret.

## Human-operated rollout: A+B

1. Pause tenant runs/container starts and drain/checkpoint existing sessions before
   rotating secrets. **Replace `CAMELFS_INTERNAL_SECRET` together with the Worker
   deployment. Do not let old Worker/DO code issue mount payloads with the new key:**
   it would expose the replacement as another raw global token. Keep starts paused
   until the new Worker and deferred DO code are active.
   Its previous value was sent verbatim to containers and must be treated as
   compromised. Reusing it permits forging the new capabilities. Use a fresh random
   key, or remove it and use the new VAULT-derived key. If the old configuration
   already used the derived token, that token does not reveal `VAULT_SECRET`;
   rotating the vault itself is not required by this finding and would affect
   unrelated encrypted credentials.
2. Deploy the A+B Worker first, without a container rollout. The old
   `/v2/internal/camelfs/objects/:hash` route now unconditionally returns 404.
   Old containers' blob requests fail closed until replaced. Purge any cached
   responses for that old URL space because it previously advertised public caching.
3. Roll out the A+B container image for the no-follow filesystem fixes. A+B does
   not depend on daemon authentication. A+B changes the mount URL and capability,
   which the existing daemon fetcher already consumes without a protocol change.
4. Drain/checkpoint trusted pending work and stop/recreate existing workspace
   containers; do not leave compromised tenant processes running. Durable Objects
   use deferred code updates, so a Worker upload alone does not prove all active
   lineage/container objects or images have been replaced. Coordinate a maintenance
   window if needed; do not change the deferred-update configuration.
5. Verify old URL rejection, two-lineage denial/own-blob success, link refusal on
   live workspaces, and normal file reads on newly booted containers. The secret
   rotation must precede this verification. Never roll back to the global route
   or restore the compromised key.

These are operator actions, not actions executed by this change.
