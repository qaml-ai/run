# CI on the sprite pool (sprite-ci)

> **Partly v1.** Parts of this page describe the v1 runtime (Node, Postgres, ECS, v8-exec), deleted on 2026-11-21. The v2 runtime is described in [Architecture](architecture.md), [Sandbox](sandbox.md) and [Running your own copy](self-host.md).

## Sprites 2 prerequisites

Use this version of the pool after the `camelai` organization switches to Sprites 2. Check `fly version`
(flyctl **0.5.34 or later**) and sign in with `fly auth login`. For automation, flyctl also accepts
`SPRITE_TOKEN` or `FLY_API_TOKEN`. The scripts leave authentication to flyctl. They look for `fly` or
`flyctl` on PATH, then `~/.fly/bin/fly` (or `$FLYCTL_INSTALL/bin/fly`). Set `FLY_BIN` to select an executable.

The switch affects new sprites. Existing sprites stay on their original version, and the standalone
`sprite` CLI loses access to the entire organization. Use `fly sprites list -o camelai --json` for inventory.
Keep old pool members out of circulation during the transition. Set `SPRITE_SKIP` to include their names
**and** the usual exclusions (it replaces the default list). Avoid pinning them with `--sprite`.
The job expects the current Sprites 2 Ubuntu image with systemd. See [Fly's migration guide](https://docs.fly.io/sprites/sprites-2/move-from-sprites-1/).

`scripts/sprite-test --stats` probes only running, non-skipped sprites. A suspended sprite can still hold a
job's lease. `--grow N` creates and warms new pool members. Check the organization's capacity before a full
CI run. Fly defaults to 10 creates per minute and 10 running sprites at once, and a full run needs more
than 10 simultaneous leases. The local auto-grow cap (`SPRITE_POOL`, default 72) cannot raise Fly's limits.

Every pool operation sends its script over `fly sprites exec --stdin` to stay within the 8,192-byte
argument limit. A NUL byte ends the script. Only `start` appends a base64 job line and the compressed
Git archive. The operation name and its short arguments stay on the command line. Each detached job renews
`sprite-env keep-awake --for 5m` every minute. Finish and stale takeover release the hold. Docker comes
from Ubuntu's `docker.io` package. Systemd manages the daemon and its socket. Check `sudo systemctl status docker`
and `sudo journalctl -u docker` inside the sprite for startup errors. Artifacts return via `fly sprites file pull`.

### Offline checks

Run `scripts/sprite-test-fly-args-check.mjs` and, on Linux, `scripts/sprite-test-lease-check`. Both use
temporary directories and need no Fly account. The first also checks these examples for manual operations
outside the pool. They are independent examples for a disposable sprite. Restore replaces the filesystem
and ends active sessions. Delete requires an inactive checkpoint. The proxy line is an SSH `ProxyCommand`
with the host supplied by SSH. The pool itself never takes checkpoints, restores or connects over SSH.

```text
fly sprites list -o example-org
fly sprites exec -o example-org -s scratch --no-stdin -e CI=true -- printenv CI
fly sprites checkpoint list -o example-org -s scratch
fly sprites checkpoint create -o example-org -s scratch --comment before-upgrade
fly sprites checkpoint delete -o example-org -s scratch --yes v1
fly sprites restore -o example-org -s scratch --yes v2
fly sprites proxy -o example-org -s %h --ssh
```

## `scripts/sprite-ci` (current)

`scripts/sprite-ci [ref]` runs every job of `ci.yml` at once on the warm pool, one sprite per job, and prints a
summary (`scripts/sprite-ci --help`). GitHub PR CI is the pre-merge gate (`AGENTS.md`). Use sprite-ci when GitHub
Actions is down or stalled, or when a reviewer asks for it. Agents run targeted tests before a push, not sprite-ci.

- **All or none.** A run leases a sprite for every job before any job starts (`scripts/sprite-test --gate`). If the
  pool cannot give it all of them, it releases them and retries every 30 s, for up to `SPRITE_WAIT_MINUTES` (30).
  Before this, each job waited on its own: one run had its 17 jobs queued onto 4 sprites (`fa9ed7fd5`, 1,314 s), and
  40% of sprite jobs queued. Runs from one machine lease one at a time (`~/.local/state/sprite-test/ci-gang.lock`).
- **camelfsd once.** The E2E shards need a camelfsd binary. It is built once for each camelfsd source tree (job
  `camelfsd`, one Go build), cached in `~/.local/state/sprite-test/camelfsd/<tree>/`, and sent to every shard inside
  its tree (`scripts/sprite-test --add`). A run whose camelfsd source is unchanged builds nothing. If the build
  fails, the shards do not run, and the summary says so.
- **Shards by measured time.** The E2E files are split so that each shard gets about the same measured time:
  longest first, each onto the least-loaded shard. Before this, node's `--test-shard=i/N` took every Nth file. Times
  come from the shards themselves: `scripts/test-file-durations.mjs` is a node:test reporter that prints one line
  per file, and sprite-ci keeps each file's last 5 passing times in `~/.local/state/sprite-test/ci-durations.tsv`.
  Files with no local time use `scripts/ci/v2-durations.tsv`, and new
  files use the median file time. `scripts/sprite-ci --list` prints the plan.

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

The rest of this page describes `scripts/sprite-ci.mjs`, an earlier tool that has since been removed.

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
