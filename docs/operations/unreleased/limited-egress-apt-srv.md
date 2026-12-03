### Environment builds with system packages are ~25 s faster under limited networking

An environment's apt stage, which reaches only the Debian mirror through the egress gateway, spent about 28 s before
its first request: apt looked up an SRV record (`_https._tcp.deb.debian.org`) that the platform's DNS leaves
unanswered under limited egress, and waited for the resolver to give up. The daemon's apt calls now set
`Acquire::EnableSrvRecords=false` (and the image sets it for apt run inside a sandbox), so the apt index fetch (10.2 MB)
takes about 1.3 s on limited networking instead of 30 s, against 1.7 s with direct internet. Needs the new camelFS
container image; the daemon protocol is unchanged.

The gateway's own throughput was not the problem: on the pilot a 13 MB download through it runs at 140-220 MB/s, and
pip and npm installs take as long as with direct internet. `v2/scripts/egress-bench.ts` measures a deployment (direct
against limited sandboxes); the same cases run on local workerd and Docker with `CAMELFS_TEST_EGRESS_BENCH=1` in
`v2/tests/camelfs-outbound-container.test.ts`.
