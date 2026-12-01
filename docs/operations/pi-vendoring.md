# Vendored Pi

> **Partly v1.** Parts of this page describe the v1 runtime (Node, Postgres, ECS, v8-exec), deleted on 2026-11-21. The v2 runtime is described in [Architecture](architecture.md), [Sandbox](sandbox.md) and [Running your own copy](self-host.md).

camelRun runs on [Pi](https://github.com/earendil-works/pi) (MIT) built from a commit of its main branch, not from an
npm release, so a fix or change on Pi's main reaches us without waiting for a release. The built packages live in
`vendor/pi/` and `package.json` installs them from there:

| Tarball | Package | Why |
|---|---|---|
| `pi-durable.tgz` | `@earendil-works/pi-durable` | the agent loop, journal, tasks and compaction |
| `pi-ai.tgz` | `@earendil-works/pi-ai` | providers, model catalog, message types |
| `chord.tgz` | `@earendil-works/chord` | contexts, documents and SQLite for pi-durable |
| `pi-codemode.tgz` | `@earendil-works/pi-codemode` | a dependency of pi-durable |
| `pi-telemetry.tgz` | `@earendil-works/pi-telemetry` | a dependency of pi-durable, pi-ai and chord |
| `pi-schema.tgz` | `@earendil-works/pi-schema` | a dependency of pi-durable, pi-ai, pi-agent-core and chord: JSON Schema builders and validation |
| `pi-agent-core.tgz` | `@earendil-works/pi-agent-core` | devDependency: we import only its types (`AgentMessage`, `AgentTool`, `StreamFn`) |

Each package's version is Pi's with the commit appended (`1.4.0-main.a14cdf90f0a7`, and `-camel.<n>` with our patches, below;
the vendored packages say `1.4.0-main.a14cdf90f0a7`, with no patches), which tells the lockfile, pi-ai's `User-Agent` and
telemetry a vendored build from the npm release. `vendor/pi/PI_COMMIT` names the commit, its date, and the upstream changes since the commit vendored before it.
`vendor/pi/LICENSE` is Pi's MIT notice. `package.json` `overrides` pin every `@earendil-works/*` package, also the ones
only Pi's packages depend on, to these tarballs, so nothing of Pi comes from npm (`package-lock.json` resolves each to
`file:vendor/pi/…` with its integrity hash).

What uses them: `npm ci` (CI, the Docker image, which copies `vendor/pi` before installing, and self-hosting from
source). The published SDKs (`@camelai/run` and the packages built on it) do not depend on Pi, so nothing of it is
published to npm. The self-host image is the runtime image, which has Pi installed.

## Bumping Pi

1. Pick a commit on Pi's main (its full sha) and run, from a clean checkout:

   ```sh
   scripts/vendor-pi.sh <sha>
   npm install
   ```

   The script fetches only that commit into a temporary directory outside the repository, installs Pi's dependencies
   with its own lockfile (`npm ci`, no install scripts), builds the seven packages, packs each into `vendor/pi/`, and
   rewrites `PI_COMMIT` and `LICENSE`. It stops when one of them depends on a Pi package it does not ship (add it to the
   list in the script, to `overrides`, and to the table above) or when a package's license is not MIT. `npm install`
   updates `package-lock.json` with the new tarballs' integrity.

   Set `PI_KEEP_CATALOG=1` to build pi-ai with the model data already vendored. If the new Pi commit adds a provider or
   model API, set `PI_CATALOG_ADDITIONS` to a directory containing the relevant provider JSON from the matching Pi release.
   The build keeps the existing models and prices and validates the combined catalog.
2. Review the upstream changes: the `changes` link in `PI_COMMIT`, and the `[Unreleased]` sections of
   `packages/durable/CHANGELOG.md` and `packages/ai/CHANGELOG.md` there. Look for breaking changes, new document or task
   versions (below), and new dependencies (their licenses must be permissive, see `CONTRIBUTING.md`).
3. `npm run typecheck`, then the Pi suites one file at a time (`pi-durable-*`, `agent-host`, `compaction`,
   `landed-compaction`, `close-turn-at-load`, `history-pages`, `stream-deltas`, `loop-reliability`), then `npm test`
   and `AGENT_HOSTING=inline npm test`.
4. Open a PR with the sha, the upstream changes that matter to us, and a release note in `docs/operations/unreleased/`.

## Our patches

`vendor/pi/patches/*.patch` are changes of ours to Pi, one feature each, written against the vendored commit in Pi's
style (its tests, changelog entry and docs in the patch) so each can go upstream as it is. The script applies them in
name order with `git am` on top of the commit before it builds, and stops when one does not apply: on a bump, rebase it
onto the new commit, or delete it once upstream has the change. `PI_COMMIT` lists each applied patch with its git blob
hash, and every package is versioned `<upstream version>-main.<short sha>-camel.<number of patches>` (just
`-main.<short sha>` without patches), so a build of ours never passes for an npm release.

To change a patch: check Pi out at the vendored commit, `git am vendor/pi/patches/*.patch`, edit and amend the commit,
run Pi's checks and the package's tests there (`npm run check`; from `packages/durable`,
`node ../../node_modules/vitest/dist/cli.js --run test/<file>.test.ts`, after `npm run build` in `telemetry`, `chord`,
`codemode` and `ai`), then `git format-patch --no-signature --zero-commit -o vendor/pi/patches <commit>..HEAD` and run
the script again.

Retries need no patch: `settings.retry` is read at every use, so its getters return the host's decision for the
response that just failed (`src/pi-durable/agent.ts`), and the attempts made again are marked `retried` in Pi's journal
and left out of the history. Nor does ending a run after a tool round: every call of a round whose run ends returns
`control.terminate` (an `afterTool` hook), and when a call of it settled before that was decided, the conversation's
turn limit ends the round instead. A fork reads its source's context on a read-only viewer Harness
(`src/pi-durable/fork.ts`), as Pi's README has a reader do. No patch is applied today.

The script also drops the six packages' entries from `package-lock.json` and `node_modules`, so the `npm install` after
it records the new tarballs' integrity instead of reusing the cached ones.

pi-ai's build generates its model catalog from upstream sources (models.dev, OpenRouter, Vercel AI Gateway) when the
script runs, so two runs at the same commit can differ in catalog data: the tarball keeps the snapshot it was built
with, and the lockfile's integrity keeps everyone on it. Models we price ourselves keep their overrides
(`src/pi-catalog.ts`). A rebuild that must not change models or prices (adding or dropping a patch at the same commit) runs
the script with `PI_KEEP_CATALOG=1`: pi-ai is built with the catalog of the tarball vendored now.

## Versions that cannot be rolled back

Pi versions its documents and tasks (`pi.live`, `pi.tool`, `pi.generation`, and others). A newer Pi reads and migrates
what an older one stored, but an older one cannot read a newer version: it fails to open the session ("Document … has
newer version …"), and leaves a newer task blocked (`task_too_old`). Before merging a bump, compare the `version:` of
each `defineDoc`/`defineTask` in `packages/durable/src/harness/` with the commit vendored before. When one moved:

- the deploy cannot be rolled back: every session a new node touched fails to load on the old code until the new
  code serves it again. Roll forward instead.
- the old code writes before it refuses: loading an agent whose turn is open (its node died or handed it off
  mid-turn), the host repairs or closes that turn in the journal (`src/agent-host.ts`, before `Harness.open`), then
  Pi's open fails. That turn ends instead of resuming on the next owner.
- during the rolling deploy, a session a new node touched and an old node loads next fails that load, and its open
  turn, if any, fails. Old nodes take new agents only until the new deployment is up (then they retire), and an agent
  unloads after 5 minutes idle, so it needs a slow rollout or a new node that dies or drains mid-turn. An ECS rollback
  (circuit breaker or deployment alarm) turns it into an outage for those sessions until the next deploy, and fails
  their running turns.

Say so in the PR and the release note, and deploy when someone can roll forward at once.
