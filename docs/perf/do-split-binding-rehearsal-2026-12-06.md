# Binding the camelFS classes through main during the transfer (rehearsal, 2026-12-06)

**Question.** In the four-deploy transfer of `CamelfsLineageDO` and `CamelfsContainerDO` to `camelrun-v2-prod-camelfs`
(`docs/operations/do-script-split-runbook.md`), a new VM boot fails for the ~20 s between step 3 (main commits) and
step 4 (camelfs binds the classes). The cause: the step-2 camelfs version has no `CAMELFS_LINEAGE_DO` /
`CAMELFS_CONTAINER_DO`. The idea was to bind both in step 2 with `script_name` pointing at main, so they resolve
through the source until the commit. Does that close the window?

**Answer: no.** The Container binding cannot be deployed that way. Binding only the Lineage through main deploys and
commits fine, but the window stays, with the same failures. The retry in `perf/do-split-transfer-resilience`
(retryable `503 camelfs_binding_pending`, reset, and an API boot retry for 60 s) is the fix to rely on.

## What Wrangler and Cloudflare said

| Attempt | Result |
| --- | --- |
| `f2-via-main`: both classes bound with `script_name` = main (`wrangler deploy --dry-run`) | **Wrangler refuses**: "The container … is referencing the durable object CamelfsContainerDO, which appears to be defined on the … Worker instead (via the 'script_name' field). You cannot configure a container on a Durable Object that is defined in another Worker." |
| Same, the Container binding under another name (`CAMELFS_CONTAINER_DO_VIA_MAIN`) | **Same refusal.** Wrangler finds the binding by class name (wrangler 4.157.0), so an alias does not help. The step-2 version must declare the container application (`transfer_container_parity_mismatch` otherwise), so the conflict cannot be avoided. |
| `f2-via-main-lineage`: only `CAMELFS_LINEAGE_DO` through main | **Accepted** by Wrangler and Cloudflare (no 100406). Same output as today's f2: `Transfer pending` for both classes, then the expected "Container application settings were not fully applied". Step 3 then committed normally; Cloudflare noted the tombstone is "referenced by: dosplit-rehearsal-camelfs-…". |
| Run 1: `f2-via-main-lineage`, then `CAMELFS_CONTAINER_DO` through main added with the script settings API (`PATCH …/workers/scripts/<camelfs>/settings`, every other binding `inherit`) | **Cloudflare accepted the binding** (no 100406). But the version it created **dropped the `expecting-transfer` entries**: step 3 was refused with `transferred_pending_not_found` ("no phase-1 transfer hint exists"). The PATCH silently cancels a pending transfer. |

## Run 1 found a hazard for the real cutover

In run 1, after step 3 was refused, the driver still ran step 4 (the committed camelfs config, live exports and local
bindings). Cloudflare **accepted it and created new, empty `CamelfsLineageDO` and `CamelfsContainerDO` namespaces in the
camelfs script**, next to main's live ones. Every later attempt to transfer into it was refused
(`phase_one_transfer_target_class_provisioned`: "this script already has a provisioned namespace … for that class").

In production that would split new objects from their data. Untangling it would need a `deleted` state, which the runbook
forbids. So:

- **Run step 4 only after step 3 printed `Transferred (committed)` for both classes.** The same applies to r4 after r3.
  The driver now stops there.
- **Between steps 2 and 3, change nothing on `camelrun-v2-prod-camelfs`** outside `wrangler deploy` with the step's
  config: no settings or binding edits in the dashboard or API, and no secret changes. Whether `wrangler secret put`
  also drops the hint was not tested.

## Run 2: the window, measured

Throwaway Workers `dosplit-rehearsal-{main,camelfs}-b12061526` (workers.dev only), their own R2 bucket, DO namespaces and
container application, on the production image by digest (`…@sha256:850f79c8…`), with dummy secrets and `standard-1`.

The steps: f0 (migrations, as production today), f1, then three transfers with a 20 s gap between the commit and the
binding deploy:
- **A**: f2-via-main-lineage, f3, f4;
- **R**: the reverse, r2, r3, r4;
- **B**: today's f2, f3, f4.

The load ran throughout:
- reads of three seeded lineages at 4/s, with SHA-256 checks;
- one write per second;
- a command every 5 s in a VM booted before the transfer;
- every 3 s, a **new VM on a new workspace**, so its Lineage and Container objects are new and wake on the newest
  version. That is the failure case. Each such VM is stopped right after.

| Phase | Commit end → bind end | New-VM boots | Failed | Failures, from the commit's end | Codes |
| --- | --- | --- | --- | --- | --- |
| A: Lineage through main | 25.6 s | 35 | 8 | +2.2 s … +23.2 s | 8 `compute_not_configured` |
| R: reverse (r3 → r4) | 31.2 s | 37 | 9 | +2.1 s … +26.1 s | 9 `compute_not_configured` |
| B: today's f2 (baseline) | 26.5 s | 35 | 10 | −0.7 s … +26.3 s | 9 `compute_not_configured`, 1 `invalid_vm` |

- **The window is the commit-to-bind gap.** Boots fail from ~2 s after the commit until the binding deploy lands, then
  stop. That matches the 2026-12-05 rehearsal (21 s). Binding the Lineage through main changes nothing: a Lineage
  object in the window has the Lineage binding but still no Container binding.
- **Everything else was clean**: 1,264 reads (0 failed, 0 hash mismatches), 281 writes (0 failed) and 62 commands in
  the running VM (0 failed).
- **Read latency**: p50 142 ms, p95 230 ms over the whole run.
- **Not answered**: whether a `script_name` binding to main keeps resolving to the namespace's new owner after the
  commit. The Lineage binding through main was never the thing that failed, so no request exercised it after step 3.

## What to do

- Keep f2 as it is; `f2-via-main` and `f2-via-main-lineage` stay rehearsal-only steps in `scripts/do-split-configs.mjs`.
- Land the retry (`perf/do-split-transfer-resilience`) before the cutover. With it, a boot in the window answers 503
  `camelfs_binding_pending` and is retried for up to 60 s, so callers wait instead of failing. It was not part of this
  rehearsal; running B again with it is the check before the cutover.
- Add the two rules above to the runbook (this branch adds them to step 4).

## Cleanup (both runs)

Deleted, then checked through the API:
- both Workers (`workers/scripts/<name>/settings`: 10007, not found);
- every DO namespace with a `dosplit-rehearsal-` script (none listed);
- the container applications (run 1 `cd9a94b8…`, run 2 `70da6ca3…`; none listed);
- the R2 buckets after deleting their objects (run 1: 7,543; run 2: 1,355); `r2/buckets/<name>`: 10006, not found.

Both throwaway sprites were destroyed.

Run 1 hung for ~27 minutes after its last step. A background job of a non-interactive shell ignores SIGINT, so the
driver's `kill -INT` never stopped the load generator. In that time its probe kept booting and stopping VMs. It was
stopped by hand, then the teardown ran. The driver now uses SIGTERM.

Reproduce: `scripts/dosplit-rehearsal/binding-rehearsal.sh` (header), on a throwaway sprite with `CLOUDFLARE_API_TOKEN`.
`PATCH_CONTAINER=1` repeats run 1's settings-API step.
