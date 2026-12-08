### Workers: experimental location cache for camelFS blobs (off)

An experiment, off unless `CAMELFS_BLOB_CACHE` is set: a workspace VM's own blobs that its lineage does not hold
(files over 256 KiB, or older ones pruned from the lineage's SQLite) can be read through a cached entrypoint of the
camelfs script (`CamelfsObjectCache`, Workers Caching on it only) instead of R2. The cache is asked only after the
VM's lineage confirmed it owns the blob, so a hash the lineage does not reference is still answered 404, identical to
a missing one, without consulting it. Nothing changes while the variable is unset.

#### Config changes

- New var `CAMELFS_BLOB_CACHE` (`off` by default; `tenant` shares cached blobs among one tenant's VMs, `global` among
  everyone's) and `CAMELFS_BLOB_CACHE_LOG` (`on` logs `camelfs_blob_read`, the R2 reads per blob gateway call). See
  `v2/config/settings.json` and the deploy guide.
- `worker/wrangler.production-camelfs.jsonc` exports `CamelfsObjectCache` with `cache.enabled` (only that entrypoint
  caches; the container DO calls it by loopback only when the variable is set).
