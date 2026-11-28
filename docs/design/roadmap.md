# Roadmap: camelRun v2 on Cloudflare

The plan, by track: what shipped, what is open, and what gets simpler next. First written 2026-11-16 on
`camelfs/files-model` (#1206) for the AWS camel-fs plan; rewritten 2026-11-28 for `main`, where everything now
lands. The ledger ([camel-fs-v0-limitations.md](camel-fs-v0-limitations.md), rows L1–L137) is the record of the AWS
generation that this plan replaced; most of its open rows describe code that no longer runs.

## Target (as built)

- **camelRun v2** (`v2/`) is the whole runtime: agents, money, files, voice and codemode on Cloudflare Workers,
  SQLite Durable Objects, R2, Queues and Containers. Six Durable Object classes: `TenantDO` (tenant data, keys,
  credit ledger, usage), `AgentDO` (one per agent: history, runs, inputs, schedules, children), `VoiceCallDO`,
  `CamelfsLineageDO` (refs and objects), `CamelfsContainerDO` (workspace shells) and `CodemodeSandbox`.
- The agent loop is **pi-durable** (`@earendil-works/pi-*` from npm). Codemode runs in a dedicated Worker on
  `@earendil-works/pi-codemode/cloudflare`.
- **camelFS** is native Cloudflare: refs in `CamelfsLineageDO` SQLite with an async R2 outbox for objects; shells
  in Cloudflare Containers running `v2/camelfsd`'s container daemon (read-only lazy FUSE lower layer, tmpfs upper
  layer, kernel overlayfs; a checkpoint walks only the upper layer).
- **camel-bots** keeps Discord audio and its own UI; the platform keeps the agent side of voice.
- No AWS: the Node/Postgres/ECS backend was deleted on 2026-11-21 and the camel-fs AWS tier (DynamoDB, S3, ECS,
  Firecracker host) was destroyed on 2026-11-25.

## Rules for the work

- One owned path per job: no fallbacks, no second implementation kept "just in case".
- Write a limitation down with its number before fixing it; the fix cites it with measured numbers.
- No caches, TTLs or proactive limits by default. Measure first. (2026-11-25 removed the default 25-step cap and
  raised the artificial limits that were left.)
- Schema and key changes are expand/contract: two deploys. Every `wrangler*.jsonc` with Durable Objects uses
  deferred code updates so a deploy never restarts an active object.
- Small verified commits or PRs into `main`. Production deploys are run by a human with Wrangler.

## Tracks

### 1. The v1 to v2 cutover (done)

- 2026-11-18: v2 persistent Firecracker workspaces and the isolated production route for `/v2` (#1230, #1231).
- 2026-11-19: a Workers ingress in front of the legacy routes (#1244); idle v1 agents fenced before cutover
  (#1239); existing agents staged and verified as v2 copies (#1236); Camel Bots builders staged and switched
  (#1248, #1246); legacy decisions, volumes, billing callbacks, end-user details, credit history and hosted MCP
  served from private Workers (#1245–#1269).
- 2026-11-20: live Worker and compatibility code reconciled back into main (#1282, #1283); per-agent cutover
  admission (#1278); large v1 histories copied in bounded chunks (#1279).
- 2026-11-21: Phase 4, pure v2. The ingress routes `run.camelai.com/v2*` straight to `camelrun-v2-prod` and answers
  `410 V1_OPERATION_RETIRED` on `/v1`, `/clients` and `/mcp`; the v1 ECS runtime, console server, studio, sandbox,
  migrations and sprite scripts were removed (two commits, about 450k lines).
- 2026-11-24: the dead v1 bridge, dual-engine plumbing and v1 repo leftovers deleted.
- Open: v1 history backfill into pi-durable, through `POST /v2/agents/:idOrKey/import-history` (2026-11-27) and the
  admin `migrate-pi` sweep (2026-11-24). Finish the backfill, then delete the importer.

### 2. Pi-only engine (done; memory bounds in progress)

- 2026-11-23: pi-durable runtime modules and the remote codemode sandbox Worker (Phase 1 and 2); dual-engine
  `AgentDO` with lazy legacy migration (Phase 3); BYOK zero-balance bypass and R2 infra-credit settlement.
- 2026-11-24: Phase 5, 100 % `PiAgentEngine`, legacy turn loop, tools, providers and QuickJS-wasi deleted
  (-5,492 lines); Phase 6, native `CompactionTask`, `wrapTool`, `tool_search`, per-turn entry metadata (-1,029
  lines). Compaction follows the model's `contextWindow` from pi-ai; the compaction header no longer busts the
  prompt cache on every tool call; model catalog and pricing derive from `@earendil-works/pi-ai`.
- 2026-11-25: prefix-preserving compaction with a warm-cache idle alarm; `compactOnIdle`.
- 2026-11-27/28, Durable Object memory on long histories: `AgentDO.getHistory` reads only the requested page over
  partial indexes; a run persists its baseline entry and settles in bounded 8-entry pages, isolated from recovered
  runs; `text_delta` and active run progress stay in memory (`persistWithinMs=10s`); ephemeral tool and queue
  events, a pruned events table; R2 images stream through the provider fetch instead of base64 in DO memory;
  poisoned images are quarantined on policy or format rejection and the turn retries.
- Next: keep every `AgentDO` read bounded to a page; measure DO memory and wake time on the largest migrated
  histories; the `run_recovery_boundary_missing` fallback should go to zero once every run has a baseline.

### 3. camelFS native on Cloudflare (done; measurements open)

- 2026-11-23: git-native repo refs, leases, diff, restore CAS and bounded file tools; forks pinned to the commit
  at `atSeq`.
- 2026-11-25: `CamelfsLineageDO` (SQLite write-through, async R2 outbox) and `CamelfsContainerDO`; transparent
  dual-format object decoding so the AWS S3 objects copied into R2 needed no repack; a byte-for-byte parity script;
  every deployed config on `CAMELFS_BACKEND=cloudflare`; the AWS stack (136 resources) destroyed and
  `infra/camelfs/` deleted. The ops health probe reads the R2 and DO bindings.
- Constraint: `/workspace` writes in one container session must fit the guest's memory and scratch.
- Still in the tree, unused by any deployed config: `v2/camelfsd`'s `--backend=aws` store and Firecracker VM driver;
  the previous generation's top-level `camelfsd/`, `jobhost/`, `tests/camelfs-*`, `tests/jobhost*` and
  `infra/job-hosts/`, which CI still builds and tests.
- Next: measure the Cloudflare path the way the ledger measured the AWS one (first command on a cold container,
  warm command, checkpoint of a small edit, a 2 GB workspace), and write the numbers down; then decide what to do
  with the unused drivers and the previous-generation code.

### 4. Voice (done on v2; later items open)

- 2026-11-21: client-held `VoiceCallDO` (OpenAI Realtime over WebRTC, ElevenLabs ConvAI), `ask_agent` on v2
  agents, sealed per-agent tokens.
- 2026-11-22: a per-call `spendLimitUsd` across realtime turns, `ask_agent` runs and ElevenLabs duration.
- 2026-11-24/25: ElevenLabs admin diagnostics and reset; Azure OpenAI Realtime GA; the retired
  `/v2/voice/sessions` broker deleted.
- Later, unchanged from the first plan: a `voice` field on the agent so a session needs only the agent; a browser
  example and SDK helper for the WebRTC and signed-URL handshakes; provider SIP for phone agents.

### 5. API surface and media (shipped 2026-11-21 to 11-25)

- Repo read-all, models, usage, voice search, image moderation, `edit_file` CAS; oversized attachments resized
  through Cloudflare Images; `POST /v2/runs/text` with images and a model.
- `/v2/media` upload-once with WebP/GIF conversion; an SVG renderer Worker (`v2/svg-renderer`) with fitted text and
  non-Latin fonts; raster images from tool results preserved.
- R2-backed skills store and tenant-scoped skills; an R2-backed OAuth 2.1 authorization server; hosted MCP with
  RFC 9728 metadata, pagination and v1 tool parity; structured single and batch `ctx.decide` on `/v2/decisions`.
- BYOK key scopes, custom provider headers and `apiStyle`, OpenAI Codex support; `openai/*` through
  `/v1/responses`; default model `azure/gpt-6.2-sol` (11-19) then `azure/gpt-6.1-terra` (11-22), `azure/gpt-6-luna`
  on a dedicated endpoint; `/v2/images` on `gpt-image-2.5-flare`.
- Ops: the `/ops` dashboard on v2 behind Cloudflare Access, units and per-agent stats audited (11-22).

### 6. Per-turn Postgres (closed)

The Node backend ran about 215 Postgres queries per turn and had been cut to tens. v2 has no Postgres: tenant and
agent state are SQLite in their Durable Objects. Nothing left to do.

### 7. Harness health (reset)

- The sprite pool and its scripts went with the Node code on 2026-11-21. CI is GitHub Actions only: `checks`,
  `v2-build`, `v2-tests` (4 shards, 2026-11-24), `camelfsd`, and the `ci` gate. v2 Workers build with `minify`.
- Next: the `camelfsd` job tests the previous generation's daemon against DynamoDB Local; decide with track 3
  whether it stays. `docs/operations/` and `infra/README.md` still describe the Node/ECS runtime; rewrite or
  remove them.

## After v0: what got simpler

The 2026-11-16 list, with where each item stands.

1. **Retire the Node backend**: done 2026-11-21, by fenced per-agent cutover (track 1). Of its preconditions, voice
   had a home (track 4), per-turn SQL became moot (track 6), the memory and startup qualification is the open work
   in track 2, and observability parity is the `/ops` dashboard (track 5).
2. **One lifetime rule: reachable from a ref**: in flight. `DeleteLineage` purges a lineage's refs and unreferenced
   objects; there is no separate collector yet for objects in R2 that no commit reaches.
3. **No second copies of files**: in flight. Media uploads once to R2 and tool images reference it; repo files are
   content-addressed objects. Not measured.
4. **No import or sync layer**: done. A container mounts the commit's tree directly as its lower layer.
5. **One storage number**: open. Nothing meters repo or media bytes per tenant yet.
6. **Search on the daemon**: done. `grep` is a camelfsd repo call ([CAMELFS_CONTRACT.md](../../v2/docs/CAMELFS_CONTRACT.md)).
7. **Fewer round trips on every write**: to re-measure on Cloudflare. The AWS numbers (945 ms per job result, 69.6
   ms p50 per ref write) no longer apply; `v2/docs/BENCHMARK_CLOUDFLARE.json` has the first edge, tenant, agent and
   codemode timings (`npm run bench:cf`).
8. **Keep a small-script engine next to the shell**: done. Codemode runs in the `CodemodeSandbox` Worker; `bash`
   runs in the workspace container.

What changed from "what stays": money is no longer in Postgres. Billing and admission are transactional in
`TenantDO` SQLite (`credit_ledger`, `usage_daily`), with R2 infra-credit settlement.

## Order

1. Finish the v1 history backfill and delete the importer (track 1).
2. Bound and measure `AgentDO` on the largest histories (track 2).
3. Measure the Cloudflare camelFS path and write the numbers down (track 3); then remove the unused drivers and the
   previous-generation code and CI job (track 7).
4. Storage metering and reachability collection (items 2 and 5 above).
5. Rewrite `docs/operations/` for v2.
