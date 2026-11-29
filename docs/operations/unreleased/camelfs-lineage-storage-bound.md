### camelFS repositories no longer fill their storage

A busy repository used to grow its Cloudflare-side index without bound (every commit cached the
whole file tree, every changed file a blob, every command a receipt) until it hit the platform's
10 GB limit, after which every write to that repository failed. Cached trees, commits and blobs
are now pruned oldest-first to a per-repository budget (they stay in object storage and are read
back on demand), command receipts expire after a day, and stopped workspace rows after a week.
Operators can read a repository's storage footprint at
`GET /v2/internal/camelfs/lineages/{lineage}/storage` (`?prune=1` runs a maintenance pass now);
the service logs `camelfs_lineage_storage` at warn above 5 GB and error above 8 GB.
