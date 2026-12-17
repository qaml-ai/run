# Chunking the API Worker (2026-12-06)

Local benchmark of [vite-plugin-cloudflare-chunks](https://github.com/southpolesteve/vite-plugin-cloudflare-chunks) 0.4.1 against camelRun's API Worker. Nothing was deployed. No Cloudflare account, secret, or CI job was used.

The production Worker is not a Vite project. Deploys build it with `v2/scripts/split-build.mjs` (esbuild code splitting) and upload the modules as they are (`no_bundle`). The plugin only measures Vite 8 / Rolldown, so this run added a local Vite 8 harness that bundles the same entry, `v2/worker/src/index.ts`, through `@cloudflare/vite-plugin` 1.72.1. That harness is not part of the build and is not committed.

Tool versions: Vite 8.4.1, Rolldown 1.3.4, workerd 1.20261103.1, Node 22.23.5. Compatibility date 2026-11-05, flags `nodejs_compat` and `enhanced_error_serialization`. The harness read `v2/worker/wrangler.jsonc` (the dev config). It did not read the production config.

## Headline

1. A camelFS-only script starts in a few milliseconds. The API Worker it shares today takes about 185 ms longer than an empty Worker, because a cold isolate still loads 4,261 KiB.
2. Splitting npm packages into their own chunks made the cold graph 367 KiB larger and about 11 ms slower. It is not a startup win.
3. Stable chunk names are the cache win. After a one-line zod change, 95% of the bytes were unchanged with stable names, against 56% when chunk filenames carry a content hash.

## What a cold isolate loads today (esbuild, this machine)

`node scripts/split-build.mjs --report` from `v2/`, then gzip of each emitted file:

| | Raw | Gzip (sum of per-file gzip) |
|---|---:|---:|
| All modules (23) | 5,330.1 KiB | 1,417.3 KiB |
| Static import closure of `index.js` (9 modules) | 4,261.1 KiB | 1,089.3 KiB |

`cf-chunks-startup` on that directory, 9 runs, workerd 1.20261103.1: median 202.9 ms, empty Worker 17.5 ms, net **+185.3 ms** (min 194.5, p95 230.6). This is process start plus module evaluate. It is not `wrangler check startup`, and it was not interleaved with the Vite runs below.

Largest cold-path packages, esbuild `bytesInOutput` in that static closure:

| Package | KiB |
|---|---:|
| `@earendil-works/pi-ai` | 477.2 |
| zod | 443.6 |
| `@google/genai` | 434.8 |
| `openai` | 388.1 |
| `@earendil-works/pi-durable` | 275.6 |
| `@anthropic-ai/sdk` | 174.3 |

Of the pi-ai 477 KiB, **305.0 KiB is provider JSON**. The largest files are `amazon-bedrock.json` 98.8 KiB, `huggingface.json` 47.1, `fireworks.json` 28.5, `openai.json` 25.5, `azure.json` 18.7. The production default model is Azure.

pi-ai + genai + openai + anthropic = **1,474 KiB** of the 4,261 KiB cold closure. zod is another 444 KiB.

Code behind a dynamic `import()` stays out of that closure. The lazy pieces at or above 8 KiB include the disposable-domain list (168.6 KiB), ajv (102.1), the Anthropic compat routes (76.7), `@modelcontextprotocol/sdk` (74.1), postal-mime (70.1), and the OpenAI compat routes (61.4).

## Vite strategy matrix

`CF_CHUNKS_CASE=reference`, then a no-op rebuild, a one-line edit in the Worker `fetch` handler, a one-line edit in `serveHostedTenantMcp` (dynamic `import()` of `hosted-mcp.ts`), and a one-line edit of a zod English error string plus a zod `package.json` version bump from 4.6.7 to 4.6.8. Each edit was reverted before the next. No-op was 100% for every strategy. Builds were deterministic.

Sizes are from the plugin's reference reports. Static raw is the static import graph (the plugin's JSON; the CLI prints only the gzip).

| Strategy | Chunks | Total raw | Total gzip | Static raw | Static gzip | Build |
|---|---:|---:|---:|---:|---:|---:|
| baseline | 21 | 4,941.6 KiB | 1,315.5 KiB | 3,914.2 KiB | 1,000.2 KiB | 494–541 ms |
| monolith | 1 | 4,980.6 KiB | 1,323.4 KiB (+0.6%) | 4,980.6 KiB | 1,323.4 KiB (+32.3%) | 819 ms |
| vendor-split | 30 | 4,998.3 KiB | 1,340.8 KiB (+1.9%) | 4,343.8 KiB | 1,129.4 KiB (+12.9%) | 372 ms |
| adaptive-100k | 27 | 4,999.1 KiB | 1,342.1 KiB (+2.0%) | 4,281.3 KiB | 1,109.5 KiB (+10.9%) | 473 ms |
| adaptive | 30 | 4,998.9 KiB | 1,343.3 KiB (+2.1%) | 4,281.1 KiB | 1,110.7 KiB (+11.1%) | 452 ms |
| per-package | 31 | 4,999.1 KiB | 1,343.5 KiB (+2.1%) | 4,281.2 KiB | 1,110.9 KiB (+11.1%) | 425 ms |

`baseline` is Rolldown's own splitting: dynamic `import()` becomes a chunk, same idea as `split-build.mjs`. It is the smallest cold graph. adaptive / adaptive-100k / per-package add **367 KiB raw** to that graph. vendor-split adds **430 KiB**. The extra bytes are packages that a lazy route also imports (`@modelcontextprotocol/sdk` is 248.6 KiB of its own chunk under adaptive; under baseline it sits inside the 332 KiB `hosted-mcp` chunk and stays lazy). Total upload gzip grows 2%, which is inside the bundle budget's 10% tolerance. The cold graph is what gets worse.

Byte retention versus each strategy's reference (content hashes, which is what `cf-chunks-report` prints):

| Strategy | Entry edit | Lazy-route edit | zod one-line edit |
|---|---:|---:|---:|
| baseline | 89.3% (530 KiB, `index.js` only) | 82.5% (863 KiB: `index.js` + 333 KiB hosted-mcp) | 56.2% (2,165 KiB) |
| monolith | 0% | 0% | 0% |
| vendor-split | 89.3% | 88.2% (589 KiB) | 15.0% (4,251 KiB) |
| adaptive, adaptive-100k, per-package | 89.3% | 88.2% (589 KiB) | 62.6% (1,870 KiB) |
| adaptive + stable names | 89.3% | **98.9%** | **94.8%** |
| vendor-split + stable names | 89.3% | **98.9%** | **96.4%** |

The entry edit only rewrites `index.js` (~530 KiB) for every split. The monolith rewrites the whole file.

The route edit rewrites the hosted-mcp chunk and, when filenames are content hashes, also `index.js`, because the dynamic import specifier contains the hash. Stable names stop that cascade: only the hosted-mcp chunk changes. Under adaptive that chunk is 57 KiB (the MCP SDK is its own chunk and does not change). Under baseline it is 333 KiB.

The zod edit is the one that shows cache behavior. Under baseline, zod lives inside shared app chunks, so one error-string change rewrites the 913 KiB `agent-do` chunk, the hosted-mcp chunk, several route chunks, and `index.js` (hash cascade). The 2,335 KiB `billing-stripe` chunk did not change. Under adaptive, the 1,388 KiB pi-ai chunk stays, and the edited string landed in the MCP SDK chunk (248.6 KiB); hash cascades still rewrote `index.js`, `agent-do` (659 KiB), and the route chunks. vendor-split without stable names is the worst: the vendor chunk's new hash rewrites almost every importer (15% kept). Stable names turn both adaptive and vendor-split into "one chunk changed."

`vendorEntriesAware` did not run. `@cloudflare/vite-plugin` 1.72.1 sets `preserveEntrySignatures: "strict"`, which Rolldown rejects together with `includeDependenciesRecursively: false`. The chunks plugin logged the fallback and emitted the same bytes as adaptive and vendor-split. The plugin also refuses `stableChunkNames` on `baseline`, so the cache win above is only available on a strategy that enlarges the cold graph.

### Local workerd startup, interleaved

11 rounds, order baseline → adaptive → monolith each round, one workerd invocation per cell, same empty-Worker baseline (18.7 ms). Median of the 11 wall times:

| Strategy | Median | Net vs empty | Min–max |
|---|---:|---:|---:|
| baseline | 191.6 ms | +172.9 ms | 181.3–210.7 |
| monolith | 198.0 ms | +179.4 ms | 187.4–231.5 |
| adaptive | 203.1 ms | +184.4 ms | 194.6–212.4 |

adaptive was slower than baseline in 10 of 11 rounds, by **11.5 ms** at the median. The ranges overlap, so this is a small effect. The monolith holds 1,066 KiB more raw than baseline and was 6.4 ms slower at the median. Local workerd is mostly charging for the static graph, not for lazy chunks that happen to be in the directory.

The plugin's own Workerd Startup column (9 runs, not interleaved, and baseline was measured again later) moves by more than the gap between strategies. Do not rank strategies by that column. The sizes above are deterministic. The interleaved medians are the startup numbers to keep.

This local workerd does **not** reproduce the production probe on `perf/do-script-split-v2` (`docs/perf/do-script-split-2026-12-05.md` on that branch): a full upload whose main module only imported the camelFS classes was as slow in production as the full script. That probe was not re-run. It is the measurement that says a separate Worker script is what changes cold Durable Object activation, and that unused modules in the same upload are not free in production.

## The camelFS script (branch `perf/do-script-split-v2`, commit `2226d554`)

Measured with the same esbuild settings as `split-build.mjs`, standalone entry, then the same `cf-chunks-startup` (9 runs).

| Build | Static raw | Static gzip | workerd median | Net vs empty |
|---|---:|---:|---:|---:|
| API Worker, main, static closure | 4,261.1 KiB | 1,089.3 KiB | 202.9 ms | +185.3 ms |
| camelFS classes only, **main** (still `import { getTenantStub } from "../tenant-do.ts"`) | 495.8 KiB | 75.4 KiB | 45.7 ms | +28.3 ms |
| `entry-camelfs.ts` on the branch (import from `tenant-rpc.ts`) | 149.3 KiB | 45.6 KiB | 22.1 ms | +3.6 ms |

The main camelFS-only bundle still contains **307.3 KiB of pi-ai** and 30.4 KiB of `model-catalog-data.ts`. The branch bundle contains neither. `git diff` of `lineage-do.ts` and `container-do.ts` against the branch is those two import lines.

The branch's `scripts/do-closure.mjs` builds every class in one esbuild invocation and walks the static closure. Re-run here, it reports `script:camelfs` at **265 KiB** and `index` at **4,262 KiB**. The 265 KiB figure counts shared chunks whole, so it is larger than the standalone script (149.3 KiB) that a separate Worker would actually upload. Both numbers are from this machine. The index closure does not shrink: the import fix pays off only in a script that does not also export the API.

`do-closure` on that branch, for context: TenantDO 2,369 KiB, AgentDO 3,612 KiB, ChannelDO 3,698 KiB, VoiceCallDO 2,864 KiB. None of those is a small script.

Vite was not re-run on the 149 KiB entry. It is one file, under the plugin's 100 KiB gzip line, where `monolith` is the strategy it already recommends. Gzip 45.6 KiB.

## Ranked changes worth making

1. **Put `CamelfsLineageDO` and `CamelfsContainerDO` in their own script, with the `tenant-rpc.ts` import.** That is PR #1633. On this machine the standalone script is 149.3 KiB and +3.6 ms net, against the API Worker's 4,261 KiB and +185.3 ms net. The branch's own production probe (not re-run here) measured about 170 ms off cold activation and no extra hop. The import fix alone does not shrink the API Worker (`index` stays 4,262 KiB in `do-closure`).

2. **Do not switch the API Worker to adaptive, vendor-split, or per-package chunking for startup.** They add 367–430 KiB to the cold graph and about 11 ms in the interleaved workerd test. Total gzip grows 2%. vendor-split without stable names keeps only 15% of bytes when zod changes.

3. **Stable chunk names are the cache improvement, and they belong in `split-build.mjs` if anywhere.** Measured on the Vite adaptive build: a lazy-route edit keeps 98.9% of bytes (vs 82.5% for content-hashed baseline) and a one-line zod edit keeps 94.8% (vs 56.2%). The plugin will not apply stable names to `baseline`, and getting them through adaptive costs the 367 KiB. An esbuild `chunkNames` change that hashes module identity instead of bytes was not built or timed. It is the experiment that matches the evidence, and it is unmeasured.

4. **The cold graph is the provider SDKs, their model JSON, and zod.** 1,474 KiB of pi-ai + Google + OpenAI + Anthropic, including 305 KiB of provider JSON (98.8 KiB of it Bedrock), and 444 KiB of zod. A zod one-liner invalidated 2,165 KiB of the Vite baseline because zod is inside the shared app chunks. Loading those providers on first use is still the largest cold-path cut inside the API script. The 2026-12-05 profile estimated 20–25 ms for the SDKs and ~10 ms for zod; this run did not re-profile by package, so those milliseconds stay that document's estimate.

5. **Leave TenantDO and AgentDO in the API script.** Their closures are 2,369 KiB and 3,612 KiB on the branch's `do-closure` run. The branch's production probe already found an AgentDO-only script no faster than today's.

## What was not done

- No `wrangler deploy`, including `--dry-run` against the production config. Per-file gzip sums are not wrangler's "Total Upload" line.
- No HTTP route smoke. Every strategy's workerd startup test imported the entry and evaluated it (`ok: true`, no init error). Routes were not requested.
- `entries-aware` could not be turned on (see above).
- The esbuild stable-name change was not implemented. No application code was changed.
