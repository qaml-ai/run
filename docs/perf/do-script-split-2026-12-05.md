# Durable Objects in their own Worker scripts: does cold activation get faster? (2026-12-05)

Prototype and measurement on branch `perf/do-script-split`. Not for merge: the founder decides with the data.

## Answer

**Yes, for the camelfs Durable Objects. No, for AgentDO.**

- When an isolate is cold, a DO hosted in today's ~4.3 MB script takes **~170 ms longer** to reach than a DO in a
  small script. That held for every cold sample: front → DO RPC, a new version forcing the isolate cold, PDX, a median
  of 12 per cell. `CamelfsLineageDO` and `CamelfsContainerDO` need only **~250 KiB** once 4 imports are fixed. In their
  own script, their cold activation falls to the floor of an empty DO, which saves about 170 ms.
- AgentDO needs **3.6 MB** of the 4.3 MB: pi-ai, the provider SDKs, pi-durable, zod and the browser-session engine. An
  AgentDO-only script measured the same as today's (222 against 228 ms).
- **No hop cost was measured**: 27 ms median from the front to a warm DO in the same script, and 27 ms to one in
  another script.
- **What costs time is the size of the script's code, not what the main module imports.** The full module set,
  uploaded with a main module that statically imports only the camelfs DOs, was as slow as the full script (231 against
  224 ms). Lazy `import()` chunks do not stop production from paying for them. A separate script is the only lever
  found, and the startup CI budget (`v2/perf`, `wrangler check startup`) understates the production cost (see below).

**Recommendation:** split out a `camelfs` script, and only that one, for now. Leave AgentDO, TenantDO and the others in
the main script. A second test deployment must first prove the two transfer risks below; the pilot does not do that,
and production certainly does not. TenantDO is the next candidate (2.4 MB → ~0.5 MB with one more lazy import). Its
cold isolates sit on every request's auth path, but its namespace holds the most valuable data, so move it only after
camelfs has gone through cleanly.

**Update 2026-12-06:** `TenantDO` (with `SignupGuardDO`) was split out into `camelrun-v2-prod-tenant` (see
[docs/operations/tenant-do-split-runbook.md](../operations/tenant-do-split-runbook.md)). Production measurements (16
fresh tenants each, `Server-Timing` `cfWorker` ms, p50/p90):

- First hit: 517/697 → 228/385 ms
- Re-wake after 170 s idle: 250/474 → 96/112 ms
- Immediate re-hit: 38/51 → 34/44 ms

Throwaway A/B (n=30): re-wake 280/542 → 100/130 ms.

## 1. What each DO class's cold isolate needs

`v2/scripts/do-closure.mjs` builds one re-export entry per class with `split-build.mjs`'s exact esbuild settings. It
walks each entry's static import closure in the metafile and gives the size by package. `--why <entry> <pkg>` prints
the import chain, and `--cut <entry> <module>` estimates the closure if that module loaded lazily.

| Entry | Static closure, as on main | After this branch's import fixes | Biggest parts |
|---|---:|---:|---|
| `index` (today's script) | 4,314 KiB | 4,314 KiB | pi-ai + SDKs 1,040, zod 444, genai 435, src/pi 306, pi-durable 276 |
| AgentDO | 3,622 | 3,620 | the same set minus the HTTP routes and compat facades |
| ChannelDO | 3,708 | 3,707 | imports `agent-do.ts` through `channels/agents.ts` |
| VoiceCallDO | 3,673 | 2,873 | |
| TenantDO | 2,379 | 2,379 (**~490** with `model-availability` lazy) | pi-ai + genai via `model-availability.ts` → `model-catalog-data.ts` / `pi/models.ts` |
| **CamelfsLineageDO** | 2,517 | **254** | was pi-ai via `getTenantStub` from `tenant-do.ts` |
| **CamelfsContainerDO** (+ both gateways) | 2,445 | **154** | same |
| **camelfs script** (both) | 2,518 | **254** | |
| AgentCoreDO | 24 | 24 | |
| DurableTaskDO | 20 | 20 | |
| SignupGuardDO | 9 | 9 | |

The import fixes (all in `v2/worker/src`; behaviour unchanged):

- `camelfs/lineage-do.ts`, `camelfs/container-do.ts`, `channels/channel-do.ts` and `voice-call-do.ts` import
  `getTenantStub` from `tenant-rpc.ts`, where it is defined, instead of the re-export in `tenant-do.ts`. They import
  `getAgentStub` from `agent/shared.ts` instead of `agent-do.ts`. On their own these took camelfs from 2.5 MB to 254 KiB.
- `pi/model-ids.ts` is new: `expandModelAlias`, `concreteModelId`, `getProviderLookupCandidates` and
  `DEFAULT_MODEL_ID`, which are pure. `pi/models.ts` re-exports them, and `tenant/*.ts` import them from there. This is
  needed, but not enough, for TenantDO: `model-availability.ts` (the retired-model check) still pulls the catalog. Making
  that lazy is an `await import()` in `prepareAgentUpsert`, `patchSettings` and `normalizeDefinitionConfig` (which is
  sync today), so it is left as a follow-up.
- In a single script these fixes gain nothing: `index` still loads everything (`--cut index model-availability`: 4,281 →
  4,280 KiB).

`v2/tests/do-script-split.test.ts` keeps the camelfs entry under 400 KiB and free of pi-ai, pi-durable, genai, zod,
`tenant-do.ts`, `agent-do.ts` and `pi/models.ts`.

## 2. Startup per script (`wrangler check startup`)

The probe's `startup.sh` (removed after the split shipped; last in commit `471aa918e`): 11 interleaved runs per script on one throwaway sprite (8 vCPU), median. These
are sprite numbers: compare the rows with each other, not with CI's GitHub runner.

| Script | Uploaded | Static closure | Startup median (min–max) |
|---|---:|---:|---:|
| today's script (`big`: `index` + a probe DO) | 5.3 MB | 4.3 MB | **229.4 ms** (215.7–238.1) |
| AgentDO only | 3.2 MB | 3.6 MB | 175.9 ms (172.9–193.9) |
| camelfs only | 136 KiB | 254 KiB | **25.6 ms** (25.1–31.9) |
| camelfs, real config `wrangler.pilot-camelfs.jsonc` | | | 26.7 ms (25.6–28.8, 5 runs) |
| empty DO (floor) | 8 KiB | | 21.8 ms (20.5–23.3) |

Cloudflare's own upload response (`startup_time_ms`) gave 32 ms for big, 38 for agent-only, 2 for camelfs and 0 for
trivial. It gave **3 ms for the "thin" variant** (§3), which production then measured as slow as big. So startup CPU
alone does not predict production cold cost.

## 3. Cold activation on Cloudflare (probe Workers)

The pilot was not used: the coordinator held off the pilot transfer for now (see §5), and the probes isolate the
variable more cleanly. The setup is five throwaway Workers (the go-ahead covered four; the AgentDO-only probe was the fifth) (`dosplit-probe-*`), workers.dev only, with no routes,
secrets, containers or customer data, deleted afterwards:

- `front` holds DO bindings with `script_name` to the four others, plus a `LOCAL` probe DO in its own script.
- `big` is `worker/src/index.ts` exactly as deployed (split build, 5.3 MB uploaded) plus `ProbeDO`.
- `camelfs` is the camelfs DO classes plus `ProbeDO` (136 KiB).
- `agent` is AgentDO plus `ProbeDO` (3.2 MB). In the second batch it was replaced by **`thin`**: big's full module set
  uploaded, but with the camelfs entry as main module, so the static closure is ~250 KiB.
- `trivial` is `ProbeDO` alone.

`ProbeDO.ping()` reports whether the call was its isolate's first and its instance's first. The front times
`stub.ping()` with `performance.now()`, so the numbers are RPC wall time inside Cloudflare, excluding the front's own
cold start. Every sample in the cold rows was confirmed `isolateFirst: true`.

**A cold isolate forced by a new version** (all four probes re-uploaded, 15 s wait, order shuffled per round, 12
rounds per batch, two batches):

| Probe | Existing DO, cold isolate: median (p25–p75) | Fresh DO id, cold isolate: median (p25–p75) |
|---|---:|---:|
| big (today) | 228 (227–246) / 224 (223–244) ms | 476 (411–546) / 528 (471–602) ms |
| AgentDO only (batch 1) | 222 (205–266) | 396 (372–476) |
| thin: full upload, camelfs main module (batch 2) | 231 (213–303) | 362 (343–439) |
| camelfs only | **54 (48–63) / 55 (53–58)** | **191 (157–259) / 210 (171–264)** |
| trivial | 54 (51–60) / 52 (45–62) | 204 (191–301) / 208 (171–307) |

"Fresh DO id" is a new DO's first call. Its isolate was also cold, so it landed on another machine. It costs ~150 ms
more than "existing" for every probe, and that part is placement, not code size.

**Cold after idling 150 s** (the eviction case; nothing called the probes for 150 s before each round; 12 rounds; in
this batch `agent` is the thin variant):

| Probe | Existing DO: median (p25–p75) | Isolate cold? | Fresh DO id: median (p25–p75) |
|---|---:|---|---:|
| big (today) | 254 (241–317) ms | 12/12 | 423 (399–516) ms |
| thin: full upload, camelfs main module | 220 (214–237) | 12/12 | 387 (361–481) |
| camelfs only | **97 (95–102)** | 12/12 | **202 (162–265)** |
| trivial | 62 (60–67) | 0/12 (the isolate stayed warm) | 170 (157–281) |

After 150 s idle, the isolates of big, thin and camelfs were cold in every round; trivial's stayed warm. The DO
instance itself was new each time. Evicted and re-activated, an existing camelfs DO answered **157 ms faster** than
today's script (97 against 254 ms).

**Warm hop** (`/hop`, 30 sequential calls per request to one warm DO, the first call dropped, the two kinds of request
interleaved):

| | Same script (`LOCAL`) | Other script (`TRIVIAL`) |
|---|---:|---:|
| 1 DO id, 580 calls | 28 ms median, p90 36 | 19 ms median, p90 27 |
| 8 DO ids, 696 calls | **27 ms median, p90 36, p99 44** | **27 ms median, p90 32, p99 38** |

The difference with one id is where that DO happened to be placed. Over 8 ids each, the two are the same. A
cross-script DO binding is the same RPC as a same-script one; there is no extra hop.

### What it means for camelRun's real paths

- An evicted **Lineage or Container DO** comes back ~170 ms faster. Both sit on every workspace boot and on the
  `read-all` and exec paths (§5 of the worker profile), and isolates for them are cold more often than for AgentDO,
  which keep-resident (#1578) holds warm.
- A **fresh agent's PUT → first command**: the AgentDO part is unchanged. The camelfs part (lineage create, container
  DO) drops by ~170 ms whenever those isolates are cold. On a hot path where the camelfs isolate is already warm on
  that machine, nothing changes.
- **AgentDO's own** 350–600 ms reactivation does not improve by moving it; it shrinks only by making AgentDO's own
  code smaller (lazy provider SDKs, ~1 MB, the profile's item 1).
- One caveat cuts the other way. Today any DO class can warm the one isolate that every class shares on a machine.
  After a split, a camelfs isolate is warmed only by camelfs traffic. The probes cannot measure how often that leaves a
  camelfs isolate cold; production can, by adding the `isolateFirst` probe to Lineage and Container as an analytics
  field before and after.

## 4. Mechanics checked

**Moving existing DO data (Cloudflare docs read 2026-12-05):**

- The current way is the `exports` field's transfer. It takes four deploys:
  1. Source: switch from `migrations` to `exports`, a one-way change for that script.
  2. Target: an `expecting-transfer` entry with `transfer_from`, and no binding yet.
  3. Source: a `transferred` tombstone with `transferred_to`, keeping the class in its code. Cloudflare "atomically
     reassigns the namespace", and the source binds the class with `script_name`.
  4. Target: a normal entry and binding once step 3 has fully rolled out.

  The pinned Wrangler 4.157.0 has `exports` and `expecting-transfer` in its config schema.
- The legacy `migrations[].transferred_classes` (`from`, `from_script`, `to`) is still documented. It is one migration
  on the destination, and the docs say bound Workers "automatically forward to the updated destination class".
- **SQLite-backed classes:** neither page restricts transfers to KV-backed storage. The `exports` flow takes
  `"storage": "sqlite"` on the receiving entry, so SQLite is the expected case. Not yet proven on our data.
- **Containers-backed classes: not documented.** Neither the migration pages nor the Containers docs say whether a
  Container application follows its class's namespace in a transfer. The `containers` entry is declared by the script
  that exports the class. The prototype config gives the target its own application (`camelrun-v2-pilot-camelfs`), so
  existing running containers are lost on transfer. That is acceptable: workspace state is checkpointed through
  Lineage, and the container's own DO storage (bound VM, network policy, egress-secret props, control token) moves with
  the namespace. It must be proven on a throwaway pair.
- **Gradual deployments:** migrations "cannot be gradually deployed", and `exports` lifecycle changes are not applied
  by `wrangler versions upload`. Every transfer step is a full `wrangler deploy`.
- **Rollback:** "Rollbacks cannot cross a lifecycle change." After step 3 the way back is the same four-step transfer
  in reverse (camelfs → main), not `wrangler rollback`. Before step 3, the pending transfer is cancelled by redeploying
  the target without the `expecting-transfer` entry, and nothing has moved.

**Bindings and RPC:** the main script binds `CAMELFS_LINEAGE_DO` and `CAMELFS_CONTAINER_DO` with `script_name`
(camelRun already does this for `CodemodeSandbox`). The camelfs script binds `TENANT_DO` with `script_name:
"camelrun-v2-pilot"`. The container's outbound gateways (`CamelfsBlobGateway`, `CamelfsEgressGateway`) are reached
through `ctx.exports`, so they must live in the camelfs script, and they do in `entry-camelfs.ts`. No service binding is
needed. DO RPC works across scripts unchanged (§3).

**The camelfs script's configuration** (`v2/worker/wrangler.pilot-camelfs.jsonc`, the transfer's step 2, dry-run
builds clean):

- R2 `CAMELFS_BUCKET`, and the camelfs vars copied from the pilot.
- In production, also `ANALYTICS` (Analytics Engine).
- Secrets VAULT_SECRET, CAMELFS_SIGNING_KEY and CAMELFS_CONTAINER_TOKEN must be set on the new script; they cannot
  be copied, only re-entered from the source of truth.
- Vars are now duplicated between two configs: `scripts/check-worker-config.ts` should compare them.

**Deploy ordering and version skew:**

- Deploy the callee first: camelfs, then main.
- The skew is not new. Both deployed configs already set `durable_objects.code_update_strategy: deferred` (up to 24 h),
  so the front and its DOs already run different versions. The code already guards against it (`isMissingRpcMethod`,
  the abuse-skew and BYOK-prefetch-skew tests).
- A split adds one more independent version, the camelfs script's. RPC contract changes between main and camelfs keep
  following the expand/contract rule already in AGENTS.md.
- `deploy.yml` needs a camelfs deploy step before `camelrun-v2-prod`. The container image deploy moves to the camelfs
  script.

**Local dev and tests:** nothing has to change. The code is the same, and only the deployed configs differ:
`worker/wrangler.jsonc` (local, tests) can keep every class in one script, as the E2E suite expects. A cross-script
test already exists (`tests/pi-phase1-2.test.ts` runs two Workers in Miniflare with a `script_name` DO binding), and
`wrangler dev -c main -c camelfs` runs both if wanted. The new `do-script-split.test.ts` guards the closure.

**Startup budget CI (`v2/perf`):**

- Today it budgets only `index`'s startup. With a split it should budget each deployed script, with a ceiling for
  camelfs of about 40 ms on a GitHub runner.
- It should also budget each script's **total upload size**, not just the static closure. §3 shows production pays for
  uploaded modules that are never imported. #1579's code split helped `wrangler check startup` (and does keep
  top-level execution off the cold path), but most of its production cold-start gain may not be real. That is worth
  checking on its own.

## 5. Production: what's still needed, risk and rollback

**Update (2026-12-05, later):** the throwaway transfer rehearsal ran (0 failed requests in 1,358 under load, data
intact, the running container and its application kept, rollback by reverse transfer works). The production plan,
commands and results are in `docs/operations/do-script-split-runbook.md`; it supersedes this section where they differ
(the container application keeps its name `camelrun-v2-prod`, and `wrangler.pilot-camelfs.jsonc` is gone). `pi/model-ids.ts`
was dropped when the branch was rebased (main had refactored `pi/models.ts`); it only mattered for a TenantDO split.

Before production, in order:

1. **A throwaway test deployment of the transfer** (a second test environment, or a tiny pair of scripts), not the
   shared pilot:
   - a SQLite DO with data, and a Containers-backed class with a running container and DO storage;
   - run the 4 `exports` steps while a load generator calls both classes;
   - record request errors and latency during step 3 and after, and whether container storage and the application
     survive;
   - try the reverse transfer as the rollback rehearsal.

   This is the only way to answer "without downtime".
2. Land the import fixes and `entry-camelfs.ts` with its test (harmless in one script).
3. The camelfs production config:
   - copied from `wrangler.pilot-camelfs.jsonc`;
   - with `ANALYTICS` and the digest-pinned image;
   - with a `check-worker-config` comparison of the duplicated vars;
   - with the three secrets entered by a human;
   - and a camelfs step in `deploy.yml`.
4. The four deploys, by a human, at low traffic. Step 1 (`migrations` → `exports` on `camelrun-v2-prod`) is one-way
   but otherwise a no-op, so it can go out a day early. Watch the Lineage and Container error rates and `read-all`
   latency between steps.

**Downtime:** the docs promise an atomic reassignment at step 3 and say nothing about in-flight requests or running
containers. Expect running workspace containers to be stopped once: their application changes. Lineage data and the
R2 outbox move with the namespace. Whether requests error during the commit is unknown until step 1 above is done.

**Rollback plan:**

- Before step 3: redeploy the target without `expecting-transfer`. Nothing has moved.
- After step 3: transfer back. The source keeps the class in its code until the cleanup deploy, so the reverse
  transfer needs no code change. Do not delete the tombstone or the source's class code until the split has run cleanly
  for a week.
- No step deletes data. Never use a `deleted` state.

**Risk:** moderate. It is the platform's newer lifecycle API, applied to our two most stateful-yet-hot classes, with
undocumented Containers behaviour. The reward is ~170 ms off each cold Lineage or Container activation. The probes'
"fresh DO id" column suggests the same 170–300 ms on a new workspace's first container DO.

## Files (branch `perf/do-script-split`)

- `v2/scripts/do-closure.mjs`: closures per class, `--why`, `--cut`.
- Probe Workers, `build.mjs`, `build-thin.mjs` and `startup.sh` (removed after the split shipped; last in commit `471aa918e`). The probes were
  uploaded through the Cloudflare API.
- `v2/worker/src/entry-camelfs.ts`, `v2/worker/wrangler.pilot-camelfs.jsonc`: the prototype camelfs script, not
  deployed. `split-build.mjs` takes `--entry` and `--outdir`.
- `v2/worker/src/pi/model-ids.ts` and the import fixes; `v2/tests/do-script-split.test.ts`.
