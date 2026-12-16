# CI on Sprites 2

`scripts/sprite-test` runs one command on a fresh fork of `rt-golden`. `scripts/sprite-ci` uses the same
workflow for each CI job. Forks share a starting checkpoint. Each gets its own disk and services, so jobs
can run independently and changes never flow back to the golden sprite.

## Set up the golden sprite

Use these scripts after the `camelai` organization switches to Sprites 2. The switch affects new sprites.
Existing sprites stay on their original version, and the standalone `sprite` CLI loses access to the
organization. These scripts leave the old pool alone. See [Fly's migration guide](https://docs.fly.io/sprites/sprites-2/move-from-sprites-1/).

Check `fly version` (flyctl **0.5.34 or later**) and sign in with `fly auth login`. For automation, flyctl
also accepts `SPRITE_TOKEN` or `FLY_API_TOKEN`. The scripts leave authentication to flyctl. They look for `fly`
or `flyctl` on PATH, then `~/.fly/bin/fly` (or `$FLYCTL_INSTALL/bin/fly`). Set `FLY_BIN` to select an executable.
The client also needs Bash, Git, Perl, jq and flock. Refresh requires curl for `fly sprites api`.
Set `SPRITE_ORG` to select a different organization.

After the switch, a maintainer runs the following from the repository root. Check that the name is free
before the first refresh. Use a trusted commit because npm install scripts run on the shared golden sprite.

```sh
fly sprites list -o camelai --prefix rt-golden --quiet
scripts/sprite-test --refresh-golden --ref origin/next
scripts/sprite-test --stats
```

- Refresh creates `rt-golden` if absent. It refuses to use an existing sprite without the
  `camelrun-ci-golden-v1` label. **Run one refresh at a time per organization.** A local lock covers
  publication. On other machines a new refresh could start between provisioning and checkpoint creation.
- Refresh provisions the toolchain on the Sprites 2 Ubuntu image, configures Docker, and fills
  `~/.cache/camelrun-ci/nm` using the committed tree at `--ref` (default `HEAD`). Each package's cache key
  includes its lockfile, `package.json`, `.npmrc` and the Node major version.
- Refresh writes the checkpoint ID `rt-<commit SHA>-<random nonce>` to `~/.cache/camelrun-ci/checkpoint`
  on the golden. It creates the snapshot with that exact ID using `fly sprites api` and the Sprites 2
  `/checkpoint` endpoint. After Fly confirms creation and lists the ID, refresh atomically renames the
  marker to `published` on the golden. A failed setup or checkpoint leaves the previous publication in place.
- Jobs and `--stats` read `published` on the golden, which can wake it. Each checks the ID against
  `fly sprites checkpoint list --json`. Jobs use `fly sprites fork -o ORG -s rt-golden --checkpoint ID --name NAME`
  and check the fork's copy of `checkpoint` before running. Sprites 2 can omit checkpoint comments.
  If the marker or checkpoint is missing, run a trusted refresh even if other checkpoints exist.

## Run a job

```sh
scripts/sprite-test --dir v2 -- npm run typecheck
scripts/sprite-test --dirty -- npm run test:ui
scripts/sprite-test --dir conformance --pull results.json -- npm run ci
```

Each job gets a unique `rt-job-<random>` fork. The client sends a compressed Git archive of `--ref` (default
`HEAD`) or the working tree with `--dirty`. The archive excludes sensitive filenames such as `.env`,
`.dev.vars*`, private keys and credentials, even when tracked. Keep secrets out of commands and explicit
`--env` values. The fork moves matching cached `node_modules` into the checkout, runs `npm ci` for missing
keys and streams the job log back to the client. Use `--no-deps` to skip dependency setup.

Each `fly sprites exec --stdin` receives a NUL-terminated script, keeping arguments below Fly's 8,192-byte
limit. The start request appends a base64 job line and the Git archive. Each detached job renews
`sprite-env keep-awake --for 5m` every minute and releases the hold on exit. Systemd manages Ubuntu's
`docker.io` and its socket. For `--docker` startup failures, check `sudo systemctl status docker` and
`sudo journalctl -u docker` on a kept fork.

### Cleanup

The client downloads `--pull` artifacts via `fly sprites file pull` before destroying the fork. The default
destination is `~/.local/state/sprite-test/out/<run>/`. Failure and Ctrl-C also trigger cleanup. For debugging,
pass `--keep` and record the fork's name. You own its cleanup, and storage charges continue until deletion.
Forks use durable disks so a cold start preserves the files you need to inspect.

`scripts/sprite-test --stats` shows the golden, its published checkpoint and live forks. `--list` prints names.
After a killed client or a failed cleanup, use the same local account and organization to check for orphans.

```sh
scripts/sprite-test --reap --dry-run
scripts/sprite-test --reap
```

Reaping considers only recorded forks in `${XDG_STATE_HOME:-$HOME/.local/state}/sprite-test/forks/<org>/`.
It skips live clients and kept forks, and checks the recorded identity against Fly before deletion. A matching
name or inherited label alone never authorizes deletion. A client killed before it could record a fork may
leave an untracked sprite that requires manual investigation.

The old `--grow`, `--sprite`, `--gate` and `--reap DAYS|all` forms now exit 2. `SPRITE_POOL`, `SPRITE_SKIP`
and `SPRITE_LEASE_STALE` no longer control scheduling. See `scripts/sprite-test --help` for job options.

### Capacity and retries

Fly defaults to 10 creates per minute and 10 running sprites at once. Checkpoints, restores and forks share
a limit of 30 per minute. A fork counts against both operation limits. Clients sharing local state coordinate
through a lock per organization. They allow one create or fork every six seconds and one checkpoint or
fork every two seconds. Other hosts can consume the same capacity. On a 429, the client waits for the delay
in `Retry-After` or flyctl's message. If no delay is given, the client backs off. A job that exhausts
`SPRITE_WAIT_MINUTES` (default 30) while waiting for capacity exits 75.

## Run CI

Use `scripts/sprite-ci [ref]` when GitHub Actions is down or stalled, or when a reviewer asks for it.
Run targeted tests before a push. GitHub PR CI remains the pre-merge gate. `scripts/sprite-ci --list`
prints the job commands and shard plan. Use `--only typecheck,v2-test-1` to select jobs, `--shards N`
to change the default four E2E shards, or `--dirty` to snapshot work in progress once for all jobs.
`--keep` retains every fork created by the run, including the camelfsd build if needed. Combine it
with `--only` to limit manual cleanup.

- **Scheduling.** Independent jobs queue their forks immediately. Each can start as capacity allows.
  The summary lists each job's result, duration, sprite and log under `~/.local/state/sprite-test/ci/<run>/`.
  A failed job makes the CI run exit 1. If the only failures are capacity timeouts it exits 75.
  Interrupting CI asks active clients to clean up their forks.
- **camelfsd once.** Only the E2E shards wait for the binary. A dedicated job builds it once per source tree
  and pulls it into `~/.local/state/sprite-test/camelfsd/<tree>/`. Each shard receives it via
  `scripts/sprite-test --add`. A cache hit avoids the build. If the build or pull fails, the summary marks
  the shards `NOT RUN` and CI fails without creating those forks.
- **Shards by measured time.** The planner assigns the longest files first, each to the least-loaded shard.
  `scripts/test-file-durations.mjs` reports each file's time. The planner uses the mean of the last five
  passing runs in `~/.local/state/sprite-test/ci-durations.tsv`, falling back to `scripts/ci/v2-durations.tsv`
  and then the median file time.

### Updating the shard weights

GitHub CI and sprite-ci use `scripts/ci/plan-shards`. GitHub supplies all top-level v2 test files except
`onboarding-*`, which have their own job. Only sprite-ci supplies local timing history. To preview GitHub's plan
from the repo root (shard number, seconds, file count), run

```sh
printf '%s\n' v2/tests/*.test.ts | grep -v /onboarding- | scripts/ci/plan-shards 12 "$(mktemp -d)"
```

The TSV records path and median milliseconds from green CI runs 48861331546, 48859776055, 48857953990,
48851376594 and 48851195484 on 2026-12-11. To refresh it, use `gh run view ID --log` and take the interval
from each `▷ v2/tests/…` to the next in the same job, ending the last file at `ℹ duration_ms`.
This includes startup and teardown because files run serially. A stale weight only affects balance.

## Offline checks

Run `scripts/sprite-test-fly-args-check.mjs` and, on Linux, `scripts/sprite-test-lease-check`. Both use
temporary directories and need no Fly account. The second keeps its historical name and checks the job
runner and dependency cache. The first also checks these independent flyctl examples for a disposable
sprite. Restore replaces the filesystem and ends active sessions. Delete requires an inactive checkpoint.
The proxy line is an SSH `ProxyCommand` with the host supplied by SSH. The workflow itself uses neither SSH
nor restores.

```text
fly sprites list -o example-org
fly sprites exec -o example-org -s scratch --no-stdin -e CI=true -- printenv CI
fly sprites checkpoint list -o example-org -s scratch
fly sprites checkpoint create -o example-org -s scratch --comment before-upgrade
fly sprites checkpoint delete -o example-org -s scratch --yes v1
fly sprites restore -o example-org -s scratch --yes v2
fly sprites proxy -o example-org -s %h --ssh
```

<details>
<summary>Historical guide for the removed v1 tool scripts/sprite-ci.mjs</summary>

The following commands and pool instructions are obsolete. Use the Sprites 2 workflow above.

When GitHub Actions is down or stalled, `scripts/sprite-ci.mjs` runs CI's gates for one commit on the sprite pool
(`scripts/sprite-test`, the rt-pool sprites) and posts the result on that commit as a commit status named
`sprite-ci`. It is a fallback for reviewers and for whoever merges: it does not change branch protection, and the
existing workflows stay what they are. A required check that GitHub has not run still blocks a merge, so a merge on a
`sprite-ci` result alone is a deliberate admin decision, not something the status does by itself.

## Running it

From a checkout of the repository, with `gh` signed in and the sprite pool set up (as for `scripts/sprite-test`):

```bash
scripts/sprite-ci.mjs 818                 # PR #818's head: every gate, status posted on the head commit
scripts/sprite-ci.mjs 818 --comment       # also a PR comment with each gate's results; the status links to it
scripts/sprite-ci.mjs 5aa981b8 --gates=workers-unit,workers-integration --no-status
scripts/sprite-ci.mjs --list              # the gates and what each runs
```

- **Target:** a PR number or a commit. For a PR number it reads the head commit with `gh pr view` and fetches
  `pull/<n>/head`. GitHub takes a few seconds after a push to move a PR's head, so check the commit the script
  prints first; right after a push, pass the commit itself. When GitHub is unreachable, fetch the branch some other way and pass its commit instead.
- **Gates:** they run at the same time, each through `scripts/sprite-test` at that commit. The full suite takes 8
  sprites and Workers integration takes 3; the others take one each, so a whole run leases 16 sprites from the pool.
  A run takes about as long as its slowest gate, usually Workers integration's third shard (10 to 25 minutes).
- **Logs:** every gate's log is kept in `~/.cache/sprite-ci/<sha>/<gate>.log` (`--out=DIR` to change it). Each
  sprite also keeps its own log under `~/runs/` (fetch one with `scripts/sprite-test --fetch`).
- **Exit code:** 0 when every gate passed, 1 when any failed, 2 when the run could not start.
- **Options:**
  - `--gates=a,b` runs only some gates;
  - `--no-status` posts nothing;
  - `--context=NAME` posts under another status name.

## The gates

| Gate | What it runs | CI job it stands in for |
|---|---|---|
| `full` | the full Node suite, 8 shards (`scripts/sprite-test` with no command) | `ci.yml` test |
| `workers-unit` | `backends/workers/scripts/validate-sprite.sh unit` | `workers-tests.yml` unit |
| `workers-integration` | `validate-sprite.sh integration i/3`, 3 shards | `workers-tests.yml` integration |
| `checks` | the ECS deploy script test, `npm run typecheck`, `npm run test:ui`, the console and studio builds, Workers `check:reuse` | `ci.yml` checks, and the generated-copies step of `workers-tests.yml` |
| `docs` | CI's own script tests and the docs and OpenAPI tests, the same file list as CI | `ci.yml` docs |
| `python` | the Python SDK tests, in a virtualenv on the sprite | `ci.yml` python |

Not covered:
- the container image build and its publish to ECR (`ci.yml` image and publish);
- the `changes` selection, which narrows CI to the tests a change affects; sprite-ci always runs every gate in full;
- the reuse of a tree CI already tested.

The tests in `tests/sprite-ci.test.ts` check that each Workers gate names a `validate-sprite.sh` mode that exists, and
that the `docs` gate runs CI's file list. When CI gains or changes a required job, add or change its gate in
`GATES` in the script.

## Reading the result

A gate's exit code is its verdict. From its log, the script also takes:
- the TAP totals (`# pass`, `# fail`, `# cancelled`), summed over shards and runs;
- the top-level `not ok` tests;
- each shard's exit line, with its time and sprite.

The full suite retries a failing file once. A test that failed and then passed on that retry leaves the gate passing,
and the summary notes it as `(n retried)`.

The status description is at most 140 characters, GitHub's limit. Failed gates come first:
`1/7 gates failed: workers-integration FAILED 99/2, full 2886/0, ...`.

With `--comment`, a PR comment lists:
- every gate, with its pass/fail counts and each shard's exit, time and sprite;
- every failing test;
- where the logs are.

When the run finishes, the status is posted as `success` or `failure`; it is set to `pending` while it runs. If
`gh` cannot reach GitHub, the script still prints the full report and says the status was not posted.

Each gate's latest result for a commit is kept next to its log (`<gate>.json`), so the report and status always
cover every gate that ran on that commit. For a gate that failed on something outside the change (a flake, a sprite
under load), rerun just that gate with `--gates=<gate>`: the new status combines it with the other gates' earlier
results. The same rerun posts a status GitHub could not take earlier. A rerun marks its gates failed until they
finish, so a rerun cut short never leaves an earlier pass standing.

When Node dies with `SIGSEGV`, the Workers sprite harness records core classifications in `sigsegv.txt`.
`segv-triage.py` uses GDB to identify a platform startup kill from a self-directed `SI_TKILL` and V8 startup
frames on the stack. It flags positive signal codes and frames that indicate a re-raised signal as faults.
A Workers unit or integration gate reruns the failed files once if all failures are `SIGSEGV`, there is at
least one new Node core per failed file by count, and all new Node cores classify as platform startup kills.
The gate logs `SEGV_RETRY` and uses the retry result to decide whether it passes.

A failure on one sprite that does not reproduce elsewhere is usually load on that sprite, often in the Docker tests.
Before calling it noise, rerun that gate pinned to one sprite (`SPRITE_NAME=rt-pool-30 scripts/sprite-test ...`)
against the base commit as well, and compare the two.

</details>
