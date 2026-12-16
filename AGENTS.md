# Working in camelRun (for coding agents)

camelRun (qaml-ai/run) is the agent runtime behind https://run.camelai.com. Since 2026-11-21 the runtime is
**camelRun v2** in `v2/`: Cloudflare Workers and SQLite Durable Objects (no Postgres, no D1), R2, Queues and
Cloudflare Containers. The agent loop is pi-durable (`@earendil-works/pi-*` from npm). camelFS (repos, refs, files
and workspace shells) runs natively on Cloudflare since 2026-11-25. The Node/Postgres/ECS v1 backend was deleted on
2026-11-21. Main is production, and PRs go to `next`: `main` only fast-forwards to a `next` commit whose full CI run
passed (`promote.yml`), and then `.github/workflows/deploy.yml` deploys the v2 Workers (`camelrun-v2-prod`, ingress,
ops-mcp, svg-renderer, codemode-sandbox) and, when changed, the camelFS container image. Every commit on next must be
deployable. Test before merging. See [docs/operations/ci-next-branch.md](docs/operations/ci-next-branch.md).
A green Deploy run is not proof of a deploy: check that its `deploy` job ran (not skipped) and that
`curl -s https://run.camelai.com/v2/version | jq -r .commit` is or contains your commit.

## Build and test

Use disposable Sprite forks by default. **If Sprites are unavailable** (including missing flyctl, missing Fly
credentials or a fork service outage), run the same checks locally in the current workspace, including on GPT Cloud.
Proceed without asking for Fly setup or a waiver. Passing local checks count toward push and merge requirements.
A failing test still needs investigation. GitHub PR CI remains required.

Node 22+ and Go 1.24+ (for `v2/camelfsd`). Everything that matters runs from `v2/`:

```sh
cd v2
npm ci
npm run typecheck        # tsc --noEmit over worker, ingress, svg-renderer, codemode-sandbox, sdk, tests
npm run test:go          # camelfsd Go suite
npm run test:ts          # Worker and ingress E2E in workerd (Miniflare) against a compiled camelfsd
npm run build:worker     # wrangler deploy --dry-run; also build:ingress, build:svg-renderer, build:codemode-sandbox
```

- **One file alone**: `node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/<file>.test.ts`
  from `v2/`. The E2E suites compile `camelfsd` first (`go build ./cmd/camelfsd`).
- **Repo root**: `npm run typecheck` (console SPA, `packages/cli`, `plugins/`), `npm run test:ui` (console), `npm run test:sdk` (SDK and CLI against the API stub), `npm run test:smoke` (packed tarballs and wheel), `npm run build:console`,
  `npm run test:v2` (= the v2 suite; root `npm test` runs the same).
- **CI** (`.github/workflows/ci.yml`): `checks` (typecheck, UI tests, `scripts/ci` tests), `v2-build` (gofmt/vet/go test, console
  build, typecheck and bundle every v2 Worker), `v2-tests` (the E2E suite in 12 shards), `conformance` and the `ci`
  gate that requires all of them. Docs-only changes skip the heavy jobs except when they change an onboarding document the
  ingress serves from `console/dist` (`docs/SKILL.md` or `docs/llms-full.txt`).
- **Onboarding (must pass)**: `v2/tests/onboarding-*.test.ts` (`npm run test:onboarding` in `v2/`) walks a brand-new
  user end to end against the real Worker and ingress with only the outside world faked: Hosted MCP OAuth as Codex,
  ChatGPT and Claude do it (discovery on both hosts, registration, PKCE, sign-up at Google or GitHub, consent, tokens,
  `tools/list`, a first agent and run, refresh, the OAuth errors, repeated authorizations), console and API sign-up
  to a first run with Turnstile, rate limits, new-tenant quotas, starter credit and disposable-domain rules on, the
  Managed Agents and OpenAI Agents facades, and spend limits with parallel delegates. CI runs it as its own job,
  "Onboarding (must pass)", which the `ci` gate requires. Any change touching auth, OAuth, MCP, signup, billing or
  spend limits runs it before pushing, on a fresh Sprite fork or locally if Sprites are unavailable.
  Do not merge while it is red. Never skip or loosen one of its assertions to get a change in
  (a `todo` names the issue it waits for).
- **Vendor conformance** (`conformance/`, `docs/compatibility.md`): the `@anthropic-ai/sdk` and `openai` SDKs' own
  generated tests, and Anthropic's Terraform provider acceptance tests, run against a local Worker. CI fails when a
  vendor's pass count drops below `conformance/baseline.json`; the baseline only goes up (`npm run check -- --raise`
  in `conformance/`). A failure camelRun means to keep is documented in `conformance/gaps.json`. After a facade change,
  run `scripts/sprite-test --dir conformance --pull results.json -- npm run ci` and copy the pulled `results.json`
  back. If Sprites are unavailable, run `npm run ci` in `conformance/` locally. In either case, run `npm run report`
  there and commit both files.
- **When Sprites are available, use disposable Sprites 2 forks.** Send test files, suites, typechecks, builds and `npm ci` to
  `scripts/sprite-test`. It uses `fly sprites fork` to give each job its own copy of the latest published
  `rt-golden` checkpoint in the `camelai` org. It pulls requested artifacts and destroys the fork on exit.
  Check `fly version` (flyctl >= 0.5.34) and sign in with `fly auth login` or use flyctl's `SPRITE_TOKEN`
  or `FLY_API_TOKEN` support. The scripts find `fly` on PATH or in `~/.fly/bin`. Set `FLY_BIN` to override it.
  See [setup and cleanup](docs/operations/sprite-ci.md).

  ```sh
  scripts/sprite-test --dir v2 -- npm run typecheck
  scripts/sprite-test --dir v2 --setup '(cd camelfsd && go build -o bin/camelfsd ./cmd/camelfsd)' -- \
    node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/<file>.test.ts
  scripts/sprite-test --dirty -- npm run test:ui     # the working tree (secrets stay here)
  scripts/sprite-ci [ref]                            # one fork per CI job when GitHub CI is down
  ```

  Use `--ref` for a commit (default HEAD) or `--dirty` for work in progress. Concurrent jobs queue their forks
  to respect Fly's limits. Each fork reuses matching dependencies and runs `npm ci` on a cache miss. A maintainer
  runs `scripts/sprite-test --refresh-golden --ref origin/next` for initial setup and toolchain or cache updates.
  Use only a trusted commit for this shared checkpoint. `scripts/sprite-test --stats` shows the golden and live
  forks. After a killed client, preview this machine's orphaned forks with `scripts/sprite-test --reap --dry-run`
  before using `--reap`. `--keep` leaves a fork for manual cleanup.
- **CI costs money. Spend it once.** Before you push, run only **targeted** tests.
  Run the test files your change touches or that cover the code it touches, plus `npm run typecheck` (in `v2/`, and at
  the root when you touched the console, `packages/cli` or `plugins/`). Don't run `scripts/sprite-ci` before a push:
  GitHub PR CI is the single full pre-merge gate. Keep `scripts/sprite-ci` for when GitHub Actions is down or
  stalled, or when a reviewer asks for it.
  Push when the change is ready: batch fixes into one push, never push to "see what CI says", and rebase once rather
  than on every `next` commit. A red CI run means read its log and fix locally, not push again and hope. Don't rerun a
  failed job to get it green; a flaky test is fixed.
- **Merging: PRs target `next`** (`gh pr create --base next`; it is the default branch). A PR merges into `next` when
  its targeted tests pass on Sprite forks or locally if Sprites are unavailable, **and** PR CI is green at its
  exact head commit. Merge by squash, so each PR is one commit on `next`. Full CI on `next`'s tip gates promotion
  to `main`. Nobody pushes to `main` or `next` directly.
  - "No checks reported" from `gh pr checks` means CI has not started. It is not green; never merge on it.
  - Before merging, check the diffstat (`gh pr diff <n> --name-only`, `git diff --stat origin/next...HEAD`) for
    files the change should not touch: an agent working from a stale tree can revert others' work.
  - A red tip on `next` is triaged by `ci-red.yml`: a revert PR of the culprit against `next` (merge it, then reland
    the change with a fix), or a comment on the "CI flakes on next" issue. "Promotion from next to main is stalled"
    means `main` has not moved for over an hour or 2 CI runs: fix that before landing more.
  - **Urgent fix**: a PR to `next` like any other; it reaches `main` with the next green run. **Break-glass** (an
    incident, a human decides): a PR against `main` that still needs green PR CI, then merge the "Merge main into
    next" PR that `sync-next.yml` opens. Steps in `docs/operations/ci-next-branch.md`.
- Release notes in `docs/operations/unreleased/` are gathered elsewhere: no relative links in them (write the path in
  backticks).

## Continuing the work

Start here when you pick this repo up on a fresh machine.

**Branches**

- `next` takes PRs and `main` follows it (production; fast-forward only, after a green full run). Before 2026-12-05
  work landed on main directly: since 2026-11-21 as single commits with a `v2:`, `v2(pi):`, `feat(v2):` or
  `fix(v2):` prefix (78 such commits between 2026-11-21 and 2026-11-28), or as a small PR merged by rebase (#1285,
  #1286). The cutover itself landed as 47 PRs into main from `camelfs/*` branches between 2026-11-18
  and 2026-11-20.
- `camelfs/files-model` is retired. Its last commit is #1227 (2026-11-17); its 22 PRs after #1157 were never merged
  into main, and the AWS tier they built was decommissioned on 2026-11-25. Do not branch from it. Its two docs
  (#1205, #1206) live on main now, rewritten for the current state.
- The 21 open PRs are all from 2026-11-12 or earlier and target the deleted v1 code. Treat them as history; anything
  still wanted is redone against `v2/`.

**Read first, in this order**

1. `v2/README.md`: the architecture (TenantDO, AgentDO, VoiceCallDO, CamelfsLineageDO, CamelfsContainerDO,
   CodemodeSandbox), the pilot, the production route and the deploy checklist.
2. `v2/docs/API_V2.md` (the `/v2` HTTP and WebSocket protocol) and `v2/docs/CAMELFS_CONTRACT.md` (Worker to camelfsd).
3. `docs/design/roadmap.md`: what shipped per track, what is open, and what gets simpler next.
4. `docs/design/camel-fs*.md` and `docs/design/camel-fs-v0-limitations.md`: the design and ledger of the AWS
   camel-fs generation (v0, rows L1–L137). That generation is retired; read them for the reasoning, not the state.

**Where it stands (2026-11-28)**

- `run.camelai.com/*` and `agents.camelai.dev/*` hit the ingress Worker (`v2/ingress`), which forwards `/v2`, the
  compatibility APIs and `/mcp` (v2 Hosted MCP) to the production Worker. Ingress serves the console and `/ops`
  and answers `410 V1_OPERATION_RETIRED` on `/v1` and `/clients`.
  The production default model is `azure/gpt-6-luna`.
- The agent engine is pi-durable only (Phase 5 and 6, 2026-11-24): the legacy turn loop, tools, providers and the
  QuickJS-wasi sandbox are gone. Codemode runs in its own Worker (`v2/codemode-sandbox`) on
  `@earendil-works/pi-codemode/cloudflare`. Compaction is pi-durable's native `CompactionTask`; `tool_search` is on by
  default; MCP tool discovery is deferred to run start.
- camelFS is `CAMELFS_BACKEND=cloudflare` in every deployed config: refs and objects in `CamelfsLineageDO` (SQLite
  write-through, async R2 outbox), workspace shells in `CamelfsContainerDO` (Cloudflare Containers,
  `scheduling_policy: durable_object`, image `v2/camelfsd/Dockerfile.cf-container`: read-only lazy FUSE lower layer,
  tmpfs upper layer, kernel overlayfs; a checkpoint walks only the upper layer). The AWS store and the Firecracker VM
  driver were removed from `v2/camelfsd` on 2026-12-05.
- v1 data moves into v2 through `POST /v2/agents/:idOrKey/import-history` (2026-11-27) and the admin `migrate-pi`
  sweep (2026-11-24). Camel Bots builders were staged and switched to v2 on 2026-11-19.
- Voice runs on `VoiceCallDO`: client-held OpenAI Realtime (WebRTC) and ElevenLabs calls, Azure OpenAI Realtime GA
  (2026-11-25), a per-call `spendLimitUsd`.
- The live theme on 2026-11-27/28 is Durable Object memory on long histories: `AgentDO.getHistory` reads one page,
  recovered-run settlement is isolated to its run, streaming deltas stay in memory, R2 images stream through the
  provider fetch, and poisoned images are quarantined and retried.
- The previous generation's AWS code (the top-level `camelfsd/`, `jobhost/`, `infra/`, its tests and CI job) was
  removed on 2026-11-28. `docs/operations/` and `docs/design/camel-fs*.md` still describe the retired Node/ECS and AWS
  runtime: read them for the why; `v2/README.md` and `v2/docs/` are current.

**Doing the work**

- Deploys use the v2 package's pinned Wrangler: `npm exec -- wrangler deploy --dry-run -c worker/wrangler.production.jsonc`
  builds the release; the same command without `--dry-run` ships it. Configs: `worker/wrangler.production.jsonc`,
  `worker/wrangler.pilot.jsonc`, `worker/wrangler.chiridion-staging.jsonc`, plus `ingress/`, `svg-renderer/` and
  `codemode-sandbox/`. Production changes go through a human.
- DO SQLite schemas are created in each object (`CREATE TABLE IF NOT EXISTS`) and extended with guarded
  `ALTER TABLE ... ADD COLUMN`; there is no migrations directory. Key or shape changes are expand/contract: two deploys.
- The ledger rule stands for what still exists: a limitation you hit in v2 is written down with its number before it
  is fixed, and the fix cites it. Measure before adding a cache, a TTL or a limit.

## Where things are written down

- [v2/README.md](v2/README.md): the v2 architecture, pilot, production route and deploy checklist;
  [v2/docs/](v2/docs/API_V2.md) for the wire protocols.
- [docs/](docs/README.md): the product docs as users read them (also served as llms.txt); `docs/reference/` for the API.
- [docs/operations/README.md](docs/operations/README.md): the operations docs. Most pages date from the Node runtime.
- [CONTRIBUTING.md](CONTRIBUTING.md): the CLA and licenses (only permissive production dependencies).
- `docs/operations/unreleased/`: a note per user-visible change, gathered into release notes at a release.

## Conventions that matter

- **Pi comes from npm**: `@earendil-works/pi-ai`, `pi-durable`, `pi-codemode`, `pi-mcp` and `chord`, pinned together in
  `v2/package.json`. Bump them together and run the v2 suite; `vendor/pi/` and `scripts/vendor-pi.sh` are gone.
- **Never print a secret**: no tokens, keys or `.env` values in output, logs, tests, commits or PR text.
- **One compatibility date** (2026-11-05, `worker/wrangler.production.jsonc`): every `wrangler*.jsonc`, the workerd
  self-host build and every test's Miniflare/wrangler setup use it, and `tests/config-docs.test.ts` fails on drift.
  Move them all at once, with the full suite run. See `v2/docs/COMPATIBILITY_DATE.md` for the upcoming defaults.
- **Durable Object deferred code updates**: every `wrangler*.jsonc` with `durable_objects` MUST set `"code_update_strategy": { "mode": "deferred", "max_delay": 86400 }` so deploys never kill or restart active Durable Objects (or their containers) until they hibernate/sleep.
- **Settings stay documented**: a change that adds or changes a setting, binding or secret updates
  `v2/config/settings.json` and `docs/operations/deploy-your-own-cloudflare.md` in the same PR, and its note in
  `docs/operations/unreleased/` gets a "Config changes" line. `v2/tests/config-docs.test.ts` fails when they drift.
- **Production changes go through a human**: no applies, restores or writes against production from an agent.
- **Reliability helpers**: use `v2/worker/src/lib/reliable.ts` for timeouts, cleanup, retries, outbound fetch,
  dedupe, error codes and logs. No dependencies (we chose not to adopt Effect). `tests/reliability-guards.test.ts`
  fails on a new raw `fetch(` or `Promise.race` timeout in `worker/src`, and on an `ApiError` code or status missing
  from `lib/error-codes.ts`; when you migrate a call site, lower its allowlist count.
  - Deadline: `await withTimeout((signal) => stub.load(id, { signal }), 5_000, "load agent")` (throws `DeadlineError`).
  - Cleanup: `const stack = cleanup({ timeoutMs: 10_000 }); stack.defer(() => worker.dispose(), "dispose worker"); await stack.run();` (or `await using stack = cleanup()`).
  - Retry: `await retry(() => push(batch), { attempts: 5, baseMs: 200, maxMs: 5_000, retryOn: isRetryableFetchError, signal, label: "outbox push" })` (throws `RetryError` with `cause` and `attempts`).
  - Outbound fetch: `const res = await fetchChecked(url, { timeoutMs: 10_000, maxBytes: 1 << 20, label: "openrouter prices" }); res.json()` (status checked first, body capped, `FetchError` with `kind`, `status`, `diagnostic`, `cause`; `stream: true` returns the unread `Response`).
  - Dedupe: `const prices = singleFlight<string, Prices>(); await prices.run("all", loadPrices)`.
  - Error codes: `throw apiError("agent_not_found", \`No agent '${id}'\`)` (status from `API_ERROR_CODES`).
  - Logs: `logEvent("outbox_retry", { agentId, attempt, error })` (one JSON line, redacted by `lib/redact.ts`).
- **Spend limits never fail work early.** A run's or agent's `spendLimitUsd` is checked against spend that actually
  happened, as it arrives. Do not reserve budget up front, do not hand a child or sibling a share of a parent's
  budget that someone else is holding, and never start a run with a limit of $0 while real spend is under the limit.
  Overspending the limit somewhat is accepted; only clear runaway spend (about 2× the limit) is stopped. Why: up-front
  reservations made parallel `delegate` calls start with a $0 limit and fail before calling a model ("Run spend limit
  exceeded ($0.000000 >= $0.000000)"), which hit paying customers in December 2026 (#1511, #1651). Account funding
  (`insufficient_credits`, monthly caps for platform billing) is a separate check and is still enforced.
- **Onboarding must not break.** Signup, hosted MCP OAuth (discovery, client registration, PKCE, consent, token,
  `initialize` / `tools/list` / `tools/call`), the first agent and first run, and the spend-limit rule above are
  covered by tests that must stay green. A change in auth, OAuth, MCP, signup, billing or spend limits adds a test for
  the case it changes. A bug in these paths is an incident: fix it on `main` through break-glass
  ([docs/operations/ci-next-branch.md](docs/operations/ci-next-branch.md)).
- **REST / Console / MCP parity.** Every new public `/v2` REST route ships with a hosted MCP tool (mapped in
  `v2/worker/src/mcp-parity.ts`) unless explicitly held back for security (secret minting, billing charges, team admin,
  external importers) or N/A. Every new user-facing web console action calls a public `/v2` REST route rather than a
  console-only endpoint. `v2/tests/mcp-parity.test.ts` enforces both rules as a one-way ratchet: missing routes,
  missing MCP tools/actions, console-only calls, and stale allowlist entries or caps fail CI. `mcp-parity.ts` is never
  imported by runtime Worker modules (0 bytes in the bundle).
- **Issues are read.** An open issue that matches a production failure is worked before new features. A daily
  triage labels such issues `prod-impact`.
- Code and docs here are written plainly: short sentences, the facts and the numbers. Match the file you are in.
