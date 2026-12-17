# Ready to file — do not paste this preface

File against `southpolesteve/vite-plugin-cloudflare-chunks` only after a person has read the notes below. Suggested title:

`Benchmark: camelRun API Worker (Hono, Durable Objects, pi-ai, zod, ~5 MB)`

## Sensitive or easy to overshare

- Do not attach `dist/worker/wrangler.json`, `v2/worker/wrangler.jsonc`, or any generated wrangler file. The Vite build copies the dev config's `vars` into `dist/worker/wrangler.json`. Those are dev placeholders already in the public repo; a benchmark issue does not need them.
- Do not paste minified bundles or chunk source. `v2/worker/src/canary.ts` hardcodes a Cloudflare account id (`DEFAULT_ACCOUNT_ID`), so it is inside the bundle. The repository is public, which means the id is already in source. The issue body below does not repeat it.
- The production wrangler config contains a D1 `database_id`. This benchmark did not load that config. Leave it out.
- Chunk filenames include public npm package names and versions (`@earendil-works/pi-ai` 1.7.0, `@anthropic-ai/sdk` 0.129.0, and so on). Those versions are in the public lockfile. Fine to publish. There are no private `@company/*` packages in the table.
- Nothing here was deployed. The numbers are a local Vite 8 rebundle of `worker/src/index.ts`, not the esbuild output production uploads.

## Issue body

```markdown
## Project Profile
- **Framework / stack:** Hono Worker with Durable Objects and Workflows. The production build is esbuild (`scripts/split-build.mjs`, dynamic `import()` chunks, `no_bundle`). This benchmark pointed Vite 8 at the same entry (`worker/src/index.ts`) through a local harness. The harness is not the deployed pipeline.
- **Package manager:** npm
- **Vite version:** 8.4.1
- **`@cloudflare/vite-plugin` version:** 1.72.1
- **`vite-plugin-cloudflare-chunks` version:** 0.4.1
- **Rolldown:** 1.3.4
- **workerd:** 1.20261103.1
- **Using `cf` CLI or `wrangler`:** wrangler 4.157.0 in the app. The Vite plugin's own dependency is wrangler 4.171.0. Compatibility date 2026-11-05 (`nodejs_compat`, `enhanced_error_serialization`).
- **Approx dependency count:** Vite transformed 1,290 modules. Direct runtime dependencies include hono, zod 4.6.7, jose, and the `@earendil-works/pi-*` 1.7.0 set. The cold graph is dominated by pi-ai, `@google/genai`, `openai`, `@anthropic-ai/sdk`, and zod.

## Results (`npx cf-chunks-report`)

### Environment: `worker`
- Rolldown: `1.3.4`

| Strategy | Chunks | Total Raw | Total Gzip | Static Graph Gzip | Entry Chunks | Vendor Chunks | Build Time | Workerd Startup |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `baseline` | 21 | 4941.6 KiB | 1315.5 KiB (baseline) | 1000.2 KiB (baseline) | 530.2 KiB | 106.7 KiB | 494 ms | 195.17 ms (+175.55 ms net, baseline) |
| `monolith` | 1 | 4980.6 KiB | 1323.4 KiB (+0.6%) | 1323.4 KiB (+32.3%) | 4980.6 KiB | 0.0 KiB | 819 ms | 208.62 ms (+188.78 ms net, +7.5%) |
| `vendor-split` | 30 | 4998.3 KiB | 1340.8 KiB (+1.9%) | 1129.4 KiB (+12.9%) | 532.5 KiB | 2498.0 KiB | 372 ms | 207.66 ms (+187.97 ms net, +7.1%) |
| `vendor-split-entries-aware` | 30 | 4998.3 KiB | 1340.8 KiB (+1.9%) | 1129.4 KiB (+12.9%) | 532.5 KiB | 2498.0 KiB | 472 ms | 206.9 ms (+185.84 ms net, +5.9%) |
| `vendor-split-stable-names` | 30 | 4999.0 KiB | 1341.6 KiB (+2.0%) | 1129.9 KiB (+13.0%) | 532.6 KiB | 2498.1 KiB | 499 ms | 220.18 ms (+200.33 ms net, +14.1%) |
| `adaptive-100k` | 27 | 4999.1 KiB | 1342.1 KiB (+2.0%) | 1109.5 KiB (+10.9%) | 532.5 KiB | 2498.5 KiB | 473 ms | 208.28 ms (+188.35 ms net, +7.3%) |
| `adaptive` | 30 | 4998.9 KiB | 1343.3 KiB (+2.1%) | 1110.7 KiB (+11.1%) | 532.5 KiB | 2498.3 KiB | 452 ms | 204.38 ms (+185.35 ms net, +5.6%) |
| `adaptive-entries-aware` | 30 | 4998.9 KiB | 1343.3 KiB (+2.1%) | 1110.7 KiB (+11.1%) | 532.5 KiB | 2498.3 KiB | 443 ms | 219.97 ms (+199 ms net, +13.4%) |
| `adaptive-stable-names` | 30 | 4999.3 KiB | 1344.0 KiB (+2.2%) | 1111.2 KiB (+11.1%) | 532.6 KiB | 2498.3 KiB | 506 ms | 225.69 ms (+204.2 ms net, +16.3%) |
| `per-package` | 31 | 4999.1 KiB | 1343.5 KiB (+2.1%) | 1110.9 KiB (+11.1%) | 532.5 KiB | 2498.4 KiB | 425 ms | 208.48 ms (+188.77 ms net, +7.5%) |

| Strategy | No-op | Entry Edit | Route Edit | Dependency Update |
|---|---:|---:|---:|---:|
| `baseline` | 100% (21/21) | 89.3% (20/21) | 82.5% (19/21) | 56.2% (13/21) |
| `monolith` | 100% (1/1) | 0% (0/1) | 0% (0/1) | 0% (0/1) |
| `vendor-split` | 100% (30/30) | 89.3% (29/30) | 88.2% (28/30) | 15% (8/30) |
| `vendor-split-entries-aware` | 100% (30/30) | 89.3% (29/30) | 88.2% (28/30) | 15% (8/30) |
| `vendor-split-stable-names` | 100% (30/30) | 89.3% (29/30) | 98.9% (29/30) | 96.4% (29/30) |
| `adaptive-100k` | 100% (27/27) | 89.3% (26/27) | 88.2% (25/27) | 62.6% (18/27) |
| `adaptive` | 100% (30/30) | 89.3% (29/30) | 88.2% (28/30) | 62.6% (21/30) |
| `adaptive-entries-aware` | 100% (30/30) | 89.3% (29/30) | 88.2% (28/30) | 62.6% (21/30) |
| `adaptive-stable-names` | 100% (30/30) | 89.3% (29/30) | 98.9% (29/30) | 94.8% (29/30) |
| `per-package` | 100% (31/31) | 89.3% (30/31) | 88.2% (29/31) | 62.6% (22/31) |

Each case reports bytes unchanged versus its strategy’s reference. A changed no-op rebuild can indicate unstable build inputs.

<details><summary>Top chunks for <code>adaptive</code> (30 total)</summary>

| Chunk | Role | Raw | Gzip | Modules |
|---|---|---:|---:|---:|
| `pkg/pkg-earendil-works--pi-ai-v1.7.0-jNXqVGQB.js` | chunk | 1387.9 KiB | 256.6 KiB | 370 |
| `assets/agent-do-nV3M-fxs.js` | chunk | 659.2 KiB | 201.6 KiB | 91 |
| `assets/billing-stripe-BsjPS7at.js` | chunk | 541.6 KiB | 157.1 KiB | 82 |
| `index.js` | entry | 532.5 KiB | 158.1 KiB | 58 |
| `pkg/pkg-earendil-works--pi-durable-v1.7.0-Duqn4kPJ.js` | chunk | 279.3 KiB | 83.9 KiB | 67 |
| `pkg/pkg-modelcontextprotocol--sdk-v1.32.2-CZtJixb0.js` | chunk | 248.6 KiB | 64.1 KiB | 82 |
| `pkg/pkg-anthropic-ai--sdk-v0.129.0-BQmh279N.js` | chunk | 230.0 KiB | 60.8 KiB | 124 |
| `assets/disposable-email-domains-WQ_mZz3u.js` | chunk | 148.3 KiB | 58.2 KiB | 1 |
| `assets/routes-C1VrAjyu.js` | chunk | 140.8 KiB | 43.6 KiB | 9 |
| `assets/routes-DMv4250W.js` | chunk | 138.1 KiB | 42.8 KiB | 8 |
| `pkg/pkg-ajv-formats-v3.0.1-_-CdIIZv.js` | chunk | 125.8 KiB | 37.1 KiB | 71 |
| `assets/routes-BUQZcI0N.js` | chunk | 87.0 KiB | 25.7 KiB | 9 |
| `pkg/pkg-postal-mime-v2.7.6-CPOdxZUz.js` | chunk | 63.3 KiB | 21.1 KiB | 10 |
| `assets/hosted-mcp-BQ3e9aSz.js` | chunk | 56.6 KiB | 18.0 KiB | 1 |
| `assets/vault-routes-Bwrs3nmQ.js` | chunk | 55.8 KiB | 17.7 KiB | 7 |

</details>

Static raw (from the reference JSON, not printed by the CLI): baseline 3914.2 KiB, adaptive 4281.1 KiB (+367 KiB), adaptive-100k 4281.3 KiB, per-package 4281.2 KiB, vendor-split 4343.8 KiB, monolith 4980.6 KiB.

The dependency update was a one-character change in zod's English locale (`Too big:` → `Too big :`) plus `package.json` version 4.6.7 → 4.6.8, then reverted. The route edit was a one-line header check in a dynamically imported handler. The entry edit was a one-line header check in the Worker `fetch`.

## Runtime Smoke Test
- **Tested with:** the plugin's `workerd test` harness (`CF_CHUNKS_BENCH_STARTUP=1`, and a separate interleaved 11-round run of baseline / adaptive / monolith). Every reported strategy returned `ok: true` (the entry module evaluated, no startup exception).
- **Outcome:** Pass for module init. HTTP routes were not requested. There is no `dist/client`. `vendorEntriesAware` did not actually run: the plugin logged `preserveEntrySignatures: "strict"` (set by `@cloudflare/vite-plugin` 1.72.1) and fell back to pure-vendor groups, so `*-entries-aware` matches the non-aware strategy byte for byte. `stableChunkNames` is ignored on `baseline`.

## Recommended Strategy & Observations
- **Best strategy for this Worker:** `baseline` for cold-start size. Static gzip 1000.2 KiB and static raw 3914 KiB, against 1111 KiB gzip and 4281 KiB raw for adaptive. An interleaved local workerd run (11 rounds, same empty baseline of 18.7 ms) put baseline at median 191.6 ms (net +172.9 ms), monolith at 198.0 ms (net +179.4), adaptive at 203.1 ms (net +184.4). adaptive was slower than baseline in 10 of 11 rounds. The Workerd Startup column in the table above is 9-run samples taken at different times and should not be used to rank strategies; a later baseline sample was +175.6 ms and an adaptive-stable-names sample was +204.2 ms, which is noise, not a 16% regression.
- **Cache reuse:** stable names are the large effect. `adaptive-stable-names` keeps 98.9% of bytes on the lazy-route edit (baseline keeps 82.5%) and 94.8% on the zod edit (baseline 56.2%, hashed adaptive 62.6%, hashed vendor-split 15%). Entry edits stay at 89.3% for every split, because `index.js` itself changes. Stable names do not shrink the cold graph, and this plugin will not apply them to `baseline`.
- **Notes / edge cases / friction:**
  - The Worker is ~5 MB with the heavy modules (pi-ai 1388 KiB raw under adaptive, plus pi-durable, the MCP SDK, and the Anthropic SDK) statically reachable from the entry. adaptive pulls packages that a lazy route also imports onto the cold graph. That is the +367 KiB.
  - zod (hundreds of KiB on our esbuild cold path) was not emitted as its own chunk. The edited locale string landed inside `pkg-modelcontextprotocol--sdk`. A small dependency edit still rewrites every chunk whose filename hash or import specifier changes, unless `stableChunkNames` is on.
  - `vendor-split` without stable names is the worst cache result we measured (15% bytes kept on a one-line dependency edit) because one vendor chunk's content hash rewrites its importers.
  - Builds are all under a second (372–819 ms). Build time is not the decision.
  - We also timed our existing esbuild split of the same entry: 23 modules, 5330 KiB raw, static closure 4261 KiB, workerd net +185.3 ms (9 runs, not interleaved with the Vite runs). Production does not use Vite today.
```
