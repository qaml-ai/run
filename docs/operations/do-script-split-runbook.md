# Runbook: move camelFS's Durable Objects into their own Worker script

`CamelfsLineageDO` and `CamelfsContainerDO` move from `camelrun-v2-prod` to a new script, `camelrun-v2-prod-camelfs`.
A cold Lineage or Container isolate then loads ~260 KiB instead of ~4.3 MB, which made it ~160 ms faster on Cloudflare
(`docs/perf/do-script-split-2026-12-05.md`). The data stays where it is: Cloudflare reassigns the two namespaces (same
namespace ids), and the container application (`camelrun-v2-prod`, whose id is the `CamelfsContainerDO` namespace id)
goes with them.

A human runs this. An agent never deploys, migrates or transfers production Durable Objects.

## What is in the repository

- `v2/worker/wrangler.production.jsonc` and `v2/worker/wrangler.production-camelfs.jsonc` are the **end state**: main
  declares its classes with `exports`, keeps `transferred` tombstones for the two classes and binds them with
  `script_name`; the camelfs script owns them, binds them locally, binds `TenantDO` back, and declares the container
  application with the image production runs, pinned by digest.
- `v2/scripts/do-split-configs.mjs` derives each deploy's config from those two files (`--step f1|f2|r2|r3|cancel`;
  f3 and f4 are the committed files). The rehearsal used the same script.
- `npm run check:config` (`checkCamelfsPair`) fails when the camelfs vars drift from main's, when a var the camelfs code
  reads is missing, or when the bucket, dataset, runtime or end state differ. `tests/do-script-split.test.ts` keeps the
  camelfs script's static closure under 400 KiB (264 KiB on 2026-12-05) and its env names listed.
- `.github/workflows/deploy.yml` deploys camelfs, then main. It only works once the transfer is done, so **the PR is
  merged after step 4**, and production deploys are paused from step 1 to the merge.

## Before you start

**When:** the lowest traffic on the two classes is 05:00–12:00 UTC (7 days to 2026-12-05: ~39k requests in the 11:00
UTC hour, against ~65k at 19:00). Allow 30 minutes. Steps 3 and 4 go back to back.

**From:** a checkout of the PR's head, rebased on main, with CI green on that exact commit, `npm ci` done in `v2/`, and
a Cloudflare API token with Workers, Durable Objects and Containers write on account `85bbd288051330fb51ee1c86031a299b`.
All commands run from `v2/`.

```sh
export SHA=$(git rev-parse HEAD)
A=85bbd288051330fb51ee1c86031a299b
cf() { curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/accounts/$A/$1"; }
step() { node scripts/do-split-configs.mjs --main worker/wrangler.production.jsonc --camelfs worker/wrangler.production-camelfs.jsonc --step "$1"; }
```

**1. Pause production deploys** (a merge to main would deploy main's old `migrations` config):

```sh
gh workflow disable deploy.yml --repo qaml-ai/run
```

**2. Check the pinned image is the one production runs.** The digest in `wrangler.production-camelfs.jsonc` must equal
the deployed one, or the transfer would roll out an older image:

```sh
v=$(cf workers/scripts/camelrun-v2-prod/deployments | jq -r '.result.deployments[0].versions[0].version_id')
cf workers/scripts/camelrun-v2-prod/versions/$v | jq -r '.result.resources.script_runtime.containers[0].images.camelfs'
grep -o 'camelrun-v2-prod-camelfscontainerdo-camelfs@sha256:[0-9a-f]*' worker/wrangler.production-camelfs.jsonc
```

If they differ, put the deployed digest in the config, commit, and let CI pass again.

**3. Prepare the camelfs script's secrets.** They cannot be copied from `camelrun-v2-prod`, only re-entered from their
source. Write them to a file outside the repository, readable only by you, and never print it:

| Name | Value | Why |
|---|---|---|
| `VAULT_SECRET` | `camelrun-v2-prod`'s, from AWS Secrets Manager `camelrun/v2/production/worker` (us-west-2) | egress secret substitution opens vault values |
| `CAMELFS_SIGNING_KEY` | the same source | camelfs tokens |
| `BUILDER_CUTOVER_CREDIT_TENANT_ID` | `camelrun-v2-prod`'s dashboard var | first-party tenants in the abuse checks |
| `APP_RUNTIME_CREDIT_TENANT_IDS` | `camelrun-v2-prod`'s dashboard var | the same |

The last two are plain vars on `camelrun-v2-prod`; on the camelfs script they go in as secrets so that every deploy
keeps them (the code reads both the same way). `CAMELFS_CONTAINER_TOKEN` is test-only and not set in production.
`scripts/check-deployed-config.ts` fails a CI deploy while any of the four is missing on `camelrun-v2-prod-camelfs`.

```sh
umask 077
SECRETS=$HOME/camelfs-prod-secrets.json   # {"VAULT_SECRET": "...", "CAMELFS_SIGNING_KEY": "...", ...}; build it with jq
```

**4. Record the baseline** (the verification query below, for the last hour).

## The four deploys

Each is a full `wrangler deploy`: `exports` changes cannot go out with `wrangler versions upload` or gradually, and
`wrangler rollback` cannot cross them. Deploy times in the rehearsal: 4–6 s each.

### Step 1: main moves from `migrations` to `exports` (one-way)

```sh
npx wrangler deploy -c "$(step f1)" --tag "$SHA"
```

Nothing moves. The container entry is the pinned digest production already runs, so no image rolls out. After this,
`camelrun-v2-prod` cannot go back to `migrations`; every later main config uses `exports`. Step 1 can go out a day early.

### Step 2: camelfs announces it will receive the two classes

```sh
npx wrangler deploy -c "$(step f2)" --secrets-file "$SECRETS" --tag "$SHA"
```

Expect `Transfer pending: CamelfsContainerDO ← camelrun-v2-prod` and the same for `CamelfsLineageDO`, then **this error,
which is expected**: `The Worker version was deployed, but its Durable Object-managed Container application settings
were not fully applied.` The namespace is not the target's yet, so Wrangler cannot reach its application; the version
(with the container declaration Cloudflare requires on the receiving side) is deployed. Do not re-run it. Check:

```sh
npx wrangler secret list --name camelrun-v2-prod-camelfs | jq -r '.[].name'   # the four names
```

Nothing has moved. To stop here, see "Cancel before step 3".

### Step 3: main commits the transfer

```sh
npx wrangler deploy -c worker/wrangler.production.jsonc --tag "$SHA"
```

Expect `Transferred (committed): CamelfsContainerDO → camelrun-v2-prod-camelfs` and the same for `CamelfsLineageDO`.
The original transfer also reported `[tombstone_class_still_in_code]` for both. The production API entry now omits them.

### Step 4: camelfs binds the classes (immediately after step 3)

```sh
npx wrangler deploy -c worker/wrangler.production-camelfs.jsonc --tag "$SHA"
```

Expect `[transfer_receive_cleanup_complete]` for both, and no error: the container application's settings apply now.

**The window between steps 3 and 4.** The receiving version cannot bind the two classes before it owns them
(Cloudflare refuses a binding to a class that is not provisioned yet), so a Lineage or Container object that first
wakes in this window cannot reach the other class: a new VM boot on such a workspace fails with `compute_not_configured`
or `invalid_vm`, until that object idles and wakes on the step-4 version (~15 s after step 4 in the rehearsal). Objects
already awake at step 3 keep the version they started on (deferred code updates), so running VMs, reads and writes are
unaffected. Keep the window short: run step 4 straight after step 3 prints its version id.

### After step 4

1. Verify (below), and watch for 30 minutes.
2. Merge the PR (rebase). Re-enable deploys: `gh workflow enable deploy.yml --repo qaml-ai/run`. The first CI deploy
   redeploys both scripts with `--containers-rollout=none` (camelfs first), which keeps the deployed image.
3. `shred -u "$SECRETS"`.
4. Keep the tombstones and the two classes' code in `camelrun-v2-prod` (they are what a rollback needs). Never use a
   `deleted` state on either script.

## Verification

Health:

```sh
curl -fsS https://run.camelai.com/v2/health | jq .ok
curl -fsS https://run.camelai.com/healthz | jq .ok
```

Who owns the namespaces (both camelfs classes must show `camelrun-v2-prod-camelfs`, with the same ids as before:
Lineage `00277979d5be4ecbb7d106a55ae0f66a`, Container `5832dcc4c4934d4f98227d95162b5d3d`), and the application:

```sh
cf "workers/durable_objects/namespaces?per_page=1000" | jq -c '.result[] | select(.script|test("^camelrun-v2-prod")) | {id,script,class}'
cf containers/applications/5832dcc4c4934d4f98227d95162b5d3d | jq -c '.result | {name, health}'
v=$(cf workers/scripts/camelrun-v2-prod-camelfs/deployments | jq -r '.result.deployments[0].versions[0].version_id')
cf workers/scripts/camelrun-v2-prod-camelfs/versions/$v | jq -c '.result.resources.script_runtime.containers'
```

Durable Object requests, errors and wall time per 5 minutes and script (GraphQL Analytics; before and after the move
the namespace ids stay the same, so the series continue):

```sh
q='query($a:String!,$s:Time!,$e:Time!){viewer{accounts(filter:{accountTag:$a}){durableObjectsInvocationsAdaptiveGroups(limit:200,filter:{datetime_geq:$s,datetime_leq:$e,namespaceId_in:["00277979d5be4ecbb7d106a55ae0f66a","5832dcc4c4934d4f98227d95162b5d3d"]},orderBy:[datetimeFiveMinutes_ASC]){dimensions{datetimeFiveMinutes scriptName namespaceId} sum{requests errors} quantiles{wallTimeP50 wallTimeP99}}}}}'
jq -n --arg q "$q" --arg a $A --arg s "$(date -u -d '-1 hour' +%FT%TZ)" --arg e "$(date -u +%FT%TZ)" '{query:$q,variables:{a:$a,s:$s,e:$e}}' \
  | curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'content-type: application/json' https://api.cloudflare.com/client/v4/graphql -d @- \
  | jq -r '.data.viewer.accounts[0].durableObjectsInvocationsAdaptiveGroups[] | [.dimensions.datetimeFiveMinutes, .dimensions.scriptName, .dimensions.namespaceId[0:8], .sum.requests, .sum.errors, .quantiles.wallTimeP50] | @tsv'
```

Expect the rows to switch `scriptName` to `camelrun-v2-prod-camelfs` after step 3, errors at the baseline, and wall
time no worse. A workspace end to end: the hourly canary's `bash` check (`v2/docs/MONITORING.md`), or an agent's bash
tool call on an existing workspace and on a new agent (a new VM).

## Cancel before step 3

Nothing has moved; this removes the pending record and main keeps both namespaces (Cloudflare documents it; it was not
part of the rehearsal):

```sh
npx wrangler deploy -c "$(step cancel)" --tag "$SHA"
gh workflow enable deploy.yml --repo qaml-ai/run   # only after main's config on main matches what is deployed (step 1 is one-way)
```

If step 1 went out, main's committed config must stay on `exports`: land the f1 config (`step f1` output) as
`wrangler.production.jsonc` before re-enabling deploys, or deploys fail on `migrations`.

## Rollback after step 3: the reverse transfer

The same four-deploy flow, camelfs → main. The generated r2 and r4 configs build the full `src/index.ts` entry
with both classes and their outbound gateways. The normal production entry `src/entry-api.ts` omits them.
The original rehearsal had zero failed requests under load and kept the data intact.

```sh
npx wrangler deploy -c "$(step r2)" --tag "$SHA"   # main receives; expect the same "settings were not fully applied" error as step 2
npx wrangler deploy -c "$(step r3)" --tag "$SHA"   # camelfs commits: "Transferred (committed): ... → camelrun-v2-prod"
npx wrangler deploy -c "$(step r4)" --tag "$SHA"   # main binds again; run straight after r3
```

- **r2 must be a plain deploy.** With `--containers-rollout=none`, Wrangler keeps the deployed version's container
  metadata (none on main after step 3), and Cloudflare refuses the transfer (`transfer_container_parity_mismatch`).
- From r2 to r4, `CAMELFS_CONTAINER_DO` is unbound in main (Wrangler refuses a container on a class bound to another
  script, and Cloudflare refuses a second, local binding before the class is provisioned). For those minutes the API
  treats Containers as absent: instance types and environment builds answer as unsupported, and after r3 a new VM boot
  fails with `compute_not_configured` until r4. Workspaces keep working through `CAMELFS_LINEAGE_DO`.
- Then land the r4 config (`step r4` output) as `wrangler.production.jsonc` and drop the camelfs deploy step before
  re-enabling deploys. The camelfs script stays (it holds only tombstones).

## Version skew

- Two scripts now ship separately: deploy.yml deploys the callee first (camelfs, then main). RPC between them (API →
  Lineage, Lineage/Container → `TenantDO`) follows the expand/contract rule as before; the deferred code-update
  strategy (up to 24 h, both scripts) already made objects and the front run different versions.
- In the transfer itself, objects awake at a commit keep running the version they started on; new objects get the
  receiving script's version. The f3–f4 and r2–r4 windows above are the only gaps found.

## Production transfer (2026-12-06)

Four full `wrangler deploy`s of commit `6b87c2d06` (the PR head with main at `e81ad06df` merged in), with the configs
from `scripts/do-split-configs.mjs`. Production deploys were paused (Deploy workflow disabled) throughout.

| Step | UTC | Result |
|---|---|---|
| f1 main `migrations` → `exports` | 18:35:45 | main version `5565f572` |
| f2 camelfs announces the transfer | 18:36:04 | the expected "container settings not fully applied" error; the four required secrets/vars present on `camelrun-v2-prod-camelfs` |
| f3 main commits the transfer | 18:36:26–35 | main version `d75ef82a`; `Transferred (committed)` for both classes |
| f4 camelfs binds the classes | done 18:36:39 | camelfs version `6ca9496b` |

- The f3–f4 window was ~4 s (21 s in the rehearsal).
- Namespaces `00277979d5be4ecbb7d106a55ae0f66a` (Lineage) and `5832dcc4c4934d4f98227d95162b5d3d` (Container) are now
  owned by `camelrun-v2-prod-camelfs`. The container application kept its id, and the image digest
  (`sha256:850f79c820b1…`) did not change.
- Afterwards: health 200, 0 Worker errors and 0 Durable Object errors.

Differences from the plan:
- Step f1 needed no extra commit: it is derived from the committed end state, and f3 and f4 deployed the committed
  `wrangler.production.jsonc` and `wrangler.production-camelfs.jsonc` verbatim, so the merge deploys what production
  already runs.
- "After step 4" says to rebase-merge the PR, but PRs in this repository are squash-merged. The squashed commit has the
  same tree, so the first CI deploy after the merge redeploys the same configs. Because the PR changes
  `v2/package.json`, that deploy also redeploys ingress, the SVG renderer and the codemode sandbox (unchanged code). It
  does not roll out a container image (no `v2/camelfsd/` change).

## Rehearsal (2026-12-05)

Throwaway Workers `dosplit-rehearsal-main-r12052152` (the real camelfs classes, a stand-in `TenantDO` and an HTTP
driver, removed after the split shipped; last in commit `471aa918e`) and `dosplit-rehearsal-camelfs-r12052152` (the real `entry-camelfs.ts`),
workers.dev only, their own R2 bucket and DO namespaces, a container application on the production image's digest,
`standard-1` containers. The source started on `migrations`, as production is. Steps: f0 (source as today), f1–f4, a
VM stop and boot, r2–r4, then f2–f4 again. A load generator ran throughout: reads of three seeded lineages at 4/s (each
reading six files, two of them 300 KiB R2 blobs, and checking their SHA-256), a write per second to three more
lineages, and a container command every 5 s on a VM booted before the transfer.

| | Result |
|---|---|
| Requests during the transfer | 1,358 over 308 s (1,032 verified reads, 266 writes, 60 container commands): **0 errors** in every step and window |
| Read latency (6 files) | p50 253–342 ms and p95 ≤ 476 ms in every step window; max 630 ms (between f2 and f3); baseline p50 320, p95 433 |
| Write latency | p50 146–172 ms, p95 ≤ 259 ms in every window |
| Data | every seeded file of 7 lineages hash-identical after forward, reverse and forward; 273 write commits for 266 acknowledged writes (none lost; the rest were from a first load run whose log was discarded) |
| Running container | survived the commit: a file written to its tmpfs before step 3 was there after it; its stop checkpointed through the new owner, and the next VM booted from that commit with the file |
| Container application | kept its id (= the namespace id) and name in both directions; no new application, no image rollout |
| New VM boots | fine after step 4 and after r4; in the f3–f4 window (21 s) and r3–r4 window, a boot on a newly woken workspace failed as described above, and recovered within ~15 s of the next step |
| R2 | 984 objects in the rehearsal bucket, written by the outbox under both owners |

What the rehearsal changed in this plan: the receiving side must declare the container application
(`transfer_container_parity_mismatch` otherwise), which forces the binding gaps above; the receiving deploy's
container-settings error is expected; `max_instances` is not allowed on a Durable Object-managed container.

Deleted afterwards: both Workers (with their three DO namespaces), the container application
`ac2a3585de8947b8aa55e045e5b786fe`, and R2 bucket `dosplit-rehearsal-r12052152` with its 984 objects.
