# Historical v1 ops archive

## Limitation V2-OPS-1

The v2 ops collectors read only the live TenantDO registry. They omit v1-only
accounts, pre-cutover usage and purchases, and original signup dates for users
whose v2 tenant has a different ID. Historical account links return 404.

The read-only merge in `worker/src/ops-v1-history.ts` addresses V2-OPS-1 using
`MEDIA_BUCKET` key `ops/v1-history.json`. It never imports data into TenantDOs.
The source snapshot is `camelai-agent-runtime-control-final-retirement`, taken
at `2026-11-22T00:40:46Z`. Uploading the archive and deploying this code are
separate operator actions.

The archive has version 1, export and cutoff timestamps in milliseconds, a
source snapshot name, tenant registrations and snapshots, and optional signup
sources. Plain JSON and gzip bytes are accepted. A bucket-specific isolate
cache lasts five minutes, including missing or invalid archives. Missing,
unreadable or malformed archives leave live ops results unchanged.

Accounts match by exact tenant ID, then by normalized email for self-serve
accounts, then by GitHub or Google sign-in and normalized login for self-serve
accounts. Live identity fields win; missing fields and earlier signup dates
come from history. Live signup-source records win after historical IDs are
matched to live IDs.

Usage rows use the same UTC lookback as TenantDO snapshots. Matching day/model
rows on or before the cutoff day are added: the two runtimes served separate
runs, including on the partial cutoff day. Later collisions use the live row.
Ledger IDs and nonempty reference IDs prevent duplicate purchases and refunds.

Optional daily agent and end-user counts are distinct within each day only.
The maximum daily count in each window is a conservative lower bound for that
window; summing days would count repeat users and agents more than once. No
window count is inferred from an unscoped snapshot count when daily counts are
absent. Historical and live window counts are added; the archive has no cross-
runtime agent or end-user identities for deduplicating those counts.

Live balances, grants and spending used to calculate outstanding credit stay
live. Retired accounts have zero live balances and resources. Their past agent
creation still contributes to signup funnels, and their usage and purchases
still contribute to historical reports. Health checks count only live
TenantDOs and ignore retired accounts when warning about credit balances.

## Validation limitation V2-OPS-2

The requested concurrent test command stalled before the first ops API request
when the two existing integration tests used Wrangler's default local
listeners. The ops API test passed alone. Giving each test an OS-assigned HTTP
port and disabling its unused inspector let all 16 tests finish in seven
seconds. Both integration fixtures use those isolated listeners.

## Limitation V2-OPS-3

The usage dashboard labels `usageDaily.runsCount` as model responses. The v1
archive copies the number of individual model responses. The v2 agent engine
settles a run's combined usage once, and TenantDO increments that count once,
even when the run made several model requests. The dashboard also includes
separately metered images, voice and compactions in that count.

The fix passes an explicit response count with usage settlement and leaves the
charge and its idempotency key unchanged. Pi counts committed assistant
responses within the current run's transcript boundary, excluding interrupted
attempts. Stateless runs count their completed model responses. Auxiliary
settlements pass zero. The dashboard excludes historical auxiliary model rows.

Already settled v2 rows retain their old counts. This change does not rewrite
production usage or infer historical response counts from terminal run events.
An old active run without a provable transcript boundary retains the legacy
one-per-settlement fallback; counting its whole conversation would overcount.
