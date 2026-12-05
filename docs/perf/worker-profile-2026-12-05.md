# Where Worker and Durable Object time goes (2026-12-05)

A profiling pass over camelRun v2's hot paths: cold isolate startup, the request paths a run takes, and production CPU
per route. It ships two fixes (#1589, #1590) and names the next five hotspots with their expected gains.

Already known going in: cold start is about 146-161 ms on a GitHub runner after the code split (#1579); an evicted
AgentDO takes 350-600 ms to reactivate (keep-resident, #1578, mitigates it); a fresh run's `POST` to `run_started` is
about 120-230 ms.

## Summary

| # | Hotspot | Evidence | Expected gain | Status |
|---|---|---|---|---|
| 1 | Cold isolate parses 4.5 MB before any code runs | 103-106 ms of a 186 ms startup is before the first JS sample; provider SDKs are ~1 MB of it, zod 444 KiB, model JSON 306 KiB | 236 KiB and 7-10 ms shipped; ~20-25 ms more from lazy provider SDKs, ~10 ms from zod off the cold path | partly fixed (#1589) |
| 2 | `AgentDO.getRunState` was N+1 and the OpenAI Agents stream calls it ~19 times a turn | 1,339 SQL statements per streamed turn at 43 turns; `getRunState` 19% of the turn's JS | 1,339 → 340 statements, 191 → 123 ms workerd CPU per turn (-36%) | fixed (#1590); the full 64-run payload per re-read remains |
| 3 | Run execution in AgentDO alarms and `startRun` | Production: AgentDO alarms are 20% of sampled CPU (p50 15 ms, p90 56 ms, max 180 ms); `startRun` p50 32 ms, p90 97 ms; ~193 SQL statements per run locally | ~3-5 ms per run from caching per-event reads (below) | open |
| 4 | Run polling: `GET /v2/agents/:key/runs/:id` → `AgentDO.getRun` | Production: 396 `getRun` calls in ~13 min, p90 14 ms, max 110 ms; 13% of all CPU | most of it, by answering a finished run's poll without re-materializing it, or by steering clients to `wait: true` / SSE | open |
| 5 | `GET /v2/repos/:id/read-all` reads a repo with one Lineage RPC per file | Production: the largest single route, 22% of all CPU; p50 29 ms, p90 94 ms, max 108 ms per request, and a burst of `CamelfsLineageDO.read` RPCs behind each | most of the per-file RPC overhead, with one batched Lineage read | open |

Also worth fixing: `getState()` counts the whole history with `json_extract` on every call (O(history bytes): 5 ms at
10k entries, 6 ms at 2k entries of 20 KB), and it runs on every `GET /v2/agents/:key`, SSE connect and Managed Agents
session view; production histories are still short (`GET /v2/agents/:id` p90 1 ms), so it is a long-lived-agent risk
more than today's cost.

Not hotspots: the list endpoints (2-7 ms JS, 7-11 SQL statements each), SSE fan-out per delta (a 200-delta answer adds
~1 ms; each SSE subscriber costs ~5 ms, nearly all of it its connect and replay), and `authorizeAndPrepareRun`
(production p90 1 ms).

## Method

Everything heavy ran on a throwaway sprite (8 vCPU), never on the dev VM. Production data was read only: `wrangler
tail` kept route, outcome and CPU/wall time per event and dropped logs, headers, bodies and query strings as they
arrived (no customer content was stored or printed), and Analytics Engine was queried in aggregate.

- **Startup**: `v2/scripts/profile-startup.mjs` builds the production bundle as deploys do (split build, with source
  maps on `SPLIT_SOURCEMAP=1`), runs `wrangler check startup` 25 times and aggregates the `.cpuprofile`s by package,
  file and function, plus the static import closure of `index.js` by package.
- **Request paths**: `v2/scripts/profile-hot-paths.ts` starts the Worker from source with `unstable_startWorker` and
  its DevTools inspector, runs each scenario 3 times to warm up and 20 times under the V8 sampling profiler (100 µs),
  and reports sampled JS CPU per iteration (samples capped at 1 ms each, so a gap off-CPU is not charged to a frame),
  the workerd processes' CPU (user + system from `/proc`, which also counts Wrangler's proxy workers and the profiler),
  wall time, and top frames mapped through the dev bundle's source map. Local workerd runs the Worker and every
  Durable Object in one isolate, so one profile covers the front Worker, TenantDO and AgentDO. Models are `mock/echo`
  or a local fake Anthropic upstream on the tenant's own key.
- **SQL statements per request**: the same script with `--sql-counts`, against a local copy of the Worker patched to
  count `SqlStorage.prototype.exec` calls by statement (the patch is below; it is never committed).
- **Production**: `wrangler tail camelrun-v2-prod --format json`, three tails (4,225 events in the main sample, 761
  more to name the repo route), and the
  `camelrun_runs_prod` Analytics Engine dataset for run phases.

Local numbers are one machine's: compare scenarios with each other and before/after on one machine, not with
production's `cpuTime`.

## 1. Cold isolate startup

`wrangler check startup` on the production bundle, 25 runs on one sprite (main at `578178a`):

| | median |
|---|---:|
| Startup span (what `v2/perf` budgets) | 186 ms |
| Before the first JS sample: V8 parsing and compiling the loaded modules | 103-106 ms |
| Sampled JS (module top levels and the functions they call), incl. idle/program | 76-79 ms |
| A trivial `nodejs_compat` Worker, same machine | 17-19 ms |

More than half of startup happens before any of our code runs, and it scales with the code a cold isolate loads:
about 23 ms per MB here. So the biggest lever is loading less, then running less at top level.

What a cold isolate loads (static import closure of `index.js`, minified):

| Package / source | KiB |
|---|---:|
| zod | 444 |
| @google/genai (pi-ai's Google provider) | 435 |
| openai (pi-ai's OpenAI providers) | 388 |
| pi-ai model data JSON | 306 |
| @earendil-works/pi-durable | 276 |
| worker/src/compat (before #1589) | 408 |
| worker/src/pi | 306 |
| @anthropic-ai/sdk (pi-ai's Anthropic provider) | 174 |
| worker/src/tenant | 168 |
| pi-ai api + other | 170 |
| everything else | ~1,460 |
| **Total** | **4,534** (4,298 after #1589) |

Sampled self time per startup (mean of 25):

| Where | ms | What it is |
|---|---:|---|
| Top level of the largest chunk (pi-ai, genai, pi-durable, tenant) | 19.4-20.3 | Module bodies: class and object literals, the model JSON, provider SDK setup. Minified ESM has no per-module frame, so this cannot be split further by profile |
| Top level of the second chunk (zod, worker/src/pi, browser-session, agent) | 5.4-5.9 | Same |
| `index.js` top level | 2.5-4.9 | Route registration (`registerOpsRoutes` 0.9 ms, hono `#addRoute`) |
| zod functions | 7.9-8.4 | Schema construction at import: the voice API (47 calls), MCP input requests, run attachments. **Fixed in #1589** |
| `model-catalog-data.ts` `buildCatalog` | 1.9-2.5 | The model catalog and its index, built at import from pi-ai's model tables |
| pi-durable `defineSignal`, pi-schema `compile` | 2.1 + 1.7 | pi's own schema compilation at import |
| AgentCore `compile` of its operation table | 1.5 | Regexes for every AgentCore operation. **Fixed in #1589** (module now lazy) |
| node built-ins (process, zlib, streams) | ~3 | `nodejs_compat` modules initialised on import (`lib/crc32.ts` imports `node:zlib`; the SDKs import the rest) |
| GC | 1.3-1.9 | |

**Shipped (#1589):** the OpenAI Agents routes (~140 KiB, pulled in by the `OpenAIAutomationWorkflow` class the entry
exports) and the AgentCore routes, importer and memory handlers (~85 KiB, pulled in for `isAgentCorePath`) now load
on first use, and the zod schemas are built on first use (`lib/lazy.ts`). Cold-loaded code 4,534 → 4,298 KiB.
Startup 184.2 → 174.1 ms (median of 11, interleaved, sprite) and 171.8 → 164.7 ms on CI's GitHub runner (-4.1%).
`tests/cold-load.test.ts` keeps those modules out of the static closure.

**Next, by expected gain:**

1. **Provider SDKs on first use** (~1 MB: genai 435, openai 388, anthropic 174 KiB; ~20-25 ms). Blocked today on
   pi-ai's `api/*.lazy` wrappers breaking the single-bundle test builds (esbuild's lazy init of `models.js`). Two ways
   round it: alias the provider modules to our own `import()` shims in `split-build.mjs` only (the deployed build), or
   fix the wrappers upstream through pi-ai's public API. Google alone (435 KiB, ~10 ms) is the best first step: the
   production default model is Azure OpenAI.
2. **zod off the cold path** (444 KiB, ~10 ms). After #1589 nothing builds a schema at import, but three modules still
   import zod statically (`mcp.ts`, `run-files.ts`, `voice/schema.ts`). Replacing those few schemas with plain
   validators, or loading them with `import()` where the caller is already async, removes zod from cold isolates.
3. **Model data JSON** (306 KiB) and `buildCatalog` (2 ms): build the catalog on first lookup, and keep only the
   fields camelRun reads.

## 2. Request hot paths (local workerd)

Per iteration, main before #1589/#1590, 20 iterations after 3 warm-ups. JS is sampled V8 CPU; workerd is the
processes' CPU and includes Wrangler's local proxy workers (about 10 ms per request on its own, see the GET rows) and
the profiler.

| Scenario | JS CPU | workerd CPU | wall p50 / p90 | SQL statements |
|---|---:|---:|---:|---:|
| Fresh agent: `PUT /v2/agents/:key` + `POST …/runs` (`wait`) | 51.4 ms | 107 ms | 85 / 108 ms | 333 |
| Follow-up run on an existing agent (`wait`) | 24.5 ms | 50 ms | 40 / 51 ms | 193 |
| `POST …/runs` alone (no wait) | 23.2 ms | 53 ms | 70 / 76 ms | 193 |
| Streamed run, 200 deltas, no subscriber | 25.9 ms | 62 ms | 96 / 104 ms | 198 |
| Streamed run, 200 deltas, 3 SSE subscribers | 40.7 ms | 107 ms | 128 / 143 ms | 250 |
| `GET /v2/agents` (60 agents) | 2.7 ms | 12.5 ms | 8 / 12 ms | 11 |
| `GET /v2/agents/:key/events` (JSON page) | 1.8 ms | 11.5 ms | 7 / 9 ms | 7 |
| `GET /v2/agents/:key/history?limit=50` | 2.6 ms | 12.5 ms | 8 / 9 ms | 9 |
| `GET /v2/agents/:key` | 2.1 ms | 12.5 ms | 7 / 8 ms | 11 |
| `/anthropic` session turn: `events.stream` + `events.send` to idle | 40.9 ms | 85 ms | 67 / 76 ms | 293 |
| `/anthropic` `sessions.list` | 4.5 ms | 18 ms | 12 / 14 ms | 26 |
| `/anthropic` `sessions.events.list` | 6.6 ms | 24 ms | 15 / 19 ms | 29 |
| `/openai/v1` session turn: `sessions.stream` to the final answer | 72.0 ms | 158 ms | 136 / 191 ms | 554 |
| `/openai/v1` `sessions.list` | 4.5 ms | 22 ms | 13 / 16 ms | 52 |

Where a run's time goes (follow-up run, JS self time per run): SQLite `exec` 6.2 ms, runtime work outside JS frames
(RPC, streams) 4.9 ms, pi-durable 3.3 ms, the RPC stub calls' own serialization (`tenant-rpc.ts` pass-through
`Reflect.apply`) 1.5 ms, chord 1.0 ms, `request.json`/`Response` ~1.5 ms. Inclusive: pi's run tracker 2.4 ms, history
index catch-up 2.1 ms, run-report delivery 2.0 ms, `startAgentRun` 1.7 ms, `authorizeAndPrepareRun` 1.0 ms.

A fresh agent costs about twice a follow-up run. The difference is the new AgentDO's schema (`ensureSql`: the
`CREATE TABLE`/`INDEX` block, the `PRAGMA table_info` checks, pi-durable's migrations; 333 against 193 statements) and
the TenantDO's agent upsert. Production agrees: `AgentDO.initAgent` is p50 11 ms, p90 46 ms, max 67 ms of CPU.

### The N+1 in `getRunState` (fixed, #1590)

The OpenAI Agents stream re-reads the session's runs, pending inputs and new history on every lifecycle event and
every 2 s. Each re-read called `AgentDO.getRunState`, which listed up to 64 recent runs plus the open ones by id and
then materialized each with two queries (its row, its inputs). Per streamed turn at 5-6 runs: 109 `SELECT * FROM runs
WHERE id = ?` and 109 inputs queries out of 554; `getRunState` was 13.7 of the turn's 72 ms of JS. It grows with the
session: at 43 turns a turn ran 1,339 statements.

`getRunState` now reads whole rows in its two list queries and every listed run's inputs in one `json_each` query.
Same machine, a streamed turn while the session grows to 43 turns:

| | SQL statements / turn | JS CPU | workerd CPU | wall p50 / p90 |
|---|---:|---:|---:|---:|
| main | 1,339 | 87 ms | 191 ms | 175 / 239 ms |
| #1590 | 340 | 62 ms | 123 ms | 113 / 124 ms |

`/openai/v1` `sessions.list`: 96 → 11 statements, 20.5 → 12.3 ms. The Managed Agents session views and
`GET /v2/agents/:key/runs` read the same function.

What remains on that path: each re-read still ships up to 64 full run records (text, tool calls, usage) over RPC and
parses them (`readState` self time 5.8 ms per turn in the facade). Reading only the runs that changed since the last
re-read (a `since` cursor on `getRunState`) would remove most of it.

### SQL per run

Of a follow-up run's 193 statements, repeated reads within one run dominate the count:

| Statement | per run |
|---|---:|
| The queue head: `SELECT id, status, started_at FROM runs WHERE status = ? AND batched_into IS NULL …` | 12-15 |
| `SELECT * FROM tenant_profile WHERE id = 1` (TenantDO) | 7-18 |
| The alarm schedule: seven `MIN(...)` queries (`app_webhook_deliveries`, `run_reports`, `settlements`, `schedules`, `vm_session`, unsettled runs, pending channel replies) | 4-5 × 7 |
| Run row and its inputs (`materializeRunRecord`) | 4 × 2 |
| pi-durable bookkeeping (`pi_durable_metadata`, `pi_record_ids`, `pi_tasks`, `pi_conversations`) | ~25 |

None is slow alone (each is an indexed point read), but SQLite `exec` is the largest single item in a run's JS
profile. `scheduleNextAlarm` recomputing all seven sources on every call, and the TenantDO re-reading its profile row
per RPC, are the cheapest to cache (per event, or until a write). Expected: ~50 fewer statements and ~3-5 ms per run.

### Message count scan in `getState`

`AgentDO.getState()` returns `messageCount`, computed with `SELECT COUNT(*) FROM pi_entries WHERE conversation_id = 1
AND json_extract(record, '$.kind') IN (…)`: a scan that parses every history record. Measured in SQLite (node:sqlite,
same engine): 0.06 ms at 200 entries, 0.5 ms at 2,000, 5.2 ms at 10,000 (2 KB each), 6.4 ms at 2,000 entries of 20 KB.
It runs on every `GET /v2/agents/:key`, on every SSE connect (`sse-bridge.ts` calls `getState()` only for
`activeRunId`), and on Managed Agents and OpenAI session views. pi's tables are pi's (no indexes of ours on them), so the
fix is ours: keep a running count when entries are appended (or reuse the history index's stats), and give the SSE
bridge a call that returns `activeRunId` alone.

### Streaming fan-out

A 200-delta answer costs about as much as a 3-chunk mock answer (25.9 vs 24.5 ms JS per run): deltas are not
persisted one by one, and their fan-out is cheap. Each SSE subscriber adds about 5 ms of JS per run, nearly all of it
its connect and replay (`replay` in `sse-bridge.ts`: the WebSocket upgrade to the AgentDO, `getState`, two `getEvents`).

## 3. Production

### CPU by route (`wrangler tail`, two tails, 4,225 events over about 13 minutes of traffic)

CPU time is per invocation in ms; the front Worker's `fetch` excludes the Durable Objects it calls.

| Entrypoint | Event | n | CPU p50 | p90 | max | total |
|---|---|---:|---:|---:|---:|---:|
| Worker | `GET /v2/repos/:id/…` (nearly all `read-all`) | 231 | 2 | 43 | 108 | 3,286 |
| AgentDO | alarm (run execution, maintenance) | 117 | 15 | 56 | 180 | 2,876 |
| AgentDO | `rpc:getRun` | 396 | 0 | 14 | 110 | 1,897 |
| AgentDO | `rpc:startRun` | 29 | 32 | 97 | 110 | 1,162 |
| Worker | `GET /v2/health` | 321 | 0 | 9 | 26 | 676 |
| AgentDO | `rpc:initAgent` | 25 | 11 | 46 | 67 | 499 |
| AgentDO | `rpc:getHistory` | 72 | 2 | 12 | 83 | 333 |
| TenantDO | `rpc:claimNewCustomerAlerts` | 77 | 3 | 6 | 11 | 274 |
| Worker | `GET /v2/agents/:id/runs/:id` | 336 | 0 | 1 | 14 | 223 |
| TenantDO | `rpc:getOpsRollup` | 59 | 3 | 7 | 11 | 217 |
| Worker | `GET /v2/agents/:id/history` | 142 | 1 | 2 | 3 | 194 |
| CamelfsLineageDO | `rpc:read` | 569 | 0 | 1 | 33 | 150 |
| TenantDO | `rpc:authorizeAndPrepareRun` | 213 | 0 | 1 | 6 | 63 |

All events: CPU p50 0 ms, p90 8 ms, p99 61 ms, max 180 ms. By entrypoint: AgentDO 50%, the front Worker 39%,
CamelfsLineageDO 5%, TenantDO 4%.

- **Runs** (AgentDO alarms and `startRun`) are 28% of all CPU, as expected: hotspot 3.
- **Run polling** is the largest avoidable AgentDO item: clients poll `GET /v2/agents/:id/runs/:id` (336 in the
  sample), and each poll is an AgentDO `getRun` that materializes the run (p90 14 ms, 13% of all CPU; finished runs
  with long text and tool-call lists cost the most). Hotspot 4: cache a finished run's serialized record, and point SDK users at `wait: true` or the
  event stream.
- **Repo reads** are the front Worker's biggest item. A third, shorter tail named the route: `GET
  /v2/repos/:id/read-all` (25 requests in 6.5 minutes, CPU p50 29 ms, p90 94 ms, max 108 ms). It lists the repo,
  then reads each file with its own `CamelfsLineageDO.read` RPC (16 at a time) and returns every file's content in one
  JSON body. Hotspot 5: one batched Lineage read for the listed paths.
- **`GET /v2/health`** (an uptime check, 321 in the sample) is p90 9 ms; cheap, but 5% of the sample.
- **`authorizeAndPrepareRun`** (TenantDO) is p90 1 ms: the run start's tenant hop is not where `POST` → `run_started`
  time goes; that is the AgentDO's `startRun` (p50 32 ms) and, for an evicted object, its reactivation.

### Run phases (Analytics Engine, `camelrun_runs_prod`, 2 days to 2026-12-05)

Terminal run events with the speed columns (`blob15 != ''`), p50 / p95 in ms:

| Runs | n | duration | first token | VM boot | first tool |
|---|---:|---:|---:|---:|---:|
| No VM | 1,664 | 8,018 / 191,876 | 3,941 / 128,006 | — | — |
| With a VM | 66 | 12,779 / 33,498 | 11,289 / 33,498 | 1,180 / 11,411 | 11,289 / 33,498 |

A run's wall time is the model's and the VM's, by two to three orders of magnitude over the Worker's CPU. Worker CPU
matters for cost, for cold starts on the request path, and for the per-request latency of the APIs above, not for run
duration.

## Reproducing

From `v2/`, on a sprite (`sprite-run --dir v2 --setup 'npm ci' -- …`, or a kept one for several runs):

```sh
# Startup: 25 profiles, by package/file/function, and what a cold isolate loads.
WRANGLER_DOCKER_BIN=/bin/true node scripts/profile-startup.mjs --runs 25
# Base against head on one machine (the v2/perf rule).
WRANGLER_DOCKER_BIN=/bin/true node --experimental-strip-types scripts/perf-budget.ts --only startup --base-dir ../base/v2 --runs 11
# Request paths: every scenario, or some (--only a,b), profiles and summaries in .perf/hot/.
node --experimental-strip-types scripts/profile-hot-paths.ts --iterations 20
```

`WRANGLER_DOCKER_BIN=/bin/true` lets the dry run pass on a machine without Docker (it only checks the container
image's Dockerfile). For SQL statement counts, patch a local copy (never commit it) so the Durable Objects count
`exec` and the Worker answers `/__sqlcounts`, then pass `--sql-counts`:

```ts
// worker/src/index.ts, first line
(globalThis as any).__patchSql = (ctx: any) => { const proto = Object.getPrototypeOf(ctx.storage.sql); if (proto.__patched) return; proto.__patched = true; const orig = proto.exec; const counts = ((globalThis as any).__sqlCounts ??= {}); proto.exec = function (q: string, ...a: unknown[]) { const k = String(q).replace(/\s+/g, " ").trim().slice(0, 150); counts[k] = (counts[k] ?? 0) + 1; return orig.call(this, q, ...a); }; };
// worker/src/index.ts, first line of the default export's fetch, after `pathname`
if (pathname === "/__sqlcounts") return Response.json((globalThis as any).__sqlCounts ?? {});
// worker/src/agent-do.ts and worker/src/tenant-do.ts, first line of the class body
__sqlPatch = (globalThis as any).__patchSql?.(this.ctx);
```

For production CPU by route, pipe `wrangler tail camelrun-v2-prod --format json` through a filter that keeps only
`entrypoint`, the event kind, the method, the path with ids replaced, `outcome`, `cpuTime` and `wallTime`, and drops
everything else (logs, exceptions' text, headers, bodies, query strings) before writing anything.
