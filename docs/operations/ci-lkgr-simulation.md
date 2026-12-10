# CI: an LKGR "next" branch, simulated

A replay of 2026-12-03's merges through a Chromium-style last-known-good-revision (LKGR) branch, to decide whether to
adopt one. The founder adopted it on 2026-12-05, with the re-run and culprit finder started together and PR CI kept as
the pre-merge gate; how it runs is in [ci-next-branch.md](ci-next-branch.md). The simulator (`simulate.mjs`) and its
inputs (`inputs.json`) were removed after adoption and last lived in commit `e2409e570` (`node simulate.mjs --day 2026-12-03 --flake 0.07 --break 0.06 [--together]` reproduces a row below, and the script's header states the model).

## The proposal

- Agents merge into `next` after **targeted** tests (the files they touched, plus typecheck). No full pre-merge run.
- CI runs the full suite on the tip of `next`: one run going and one pending (a GitHub concurrency group without
  cancel-in-progress, so a newer tip replaces an older pending one). Each run covers every commit since the last one.
- `main` only fast-forwards, and only to a tip whose full run was green. `deploy.yml` keeps deploying `main`; the
  commit it deploys already has a green run, so main needs no second run of its own.
- A red run re-runs its failing files alone. If they pass, it was a flake: `main` fast-forwards to that tip. If they
  fail again, a culprit finder runs the failing files at each commit of the blame range (from `main` to the red tip)
  in parallel, and the culprit is reverted on `next`.

## Today (measured)

| | 2026-12-02 | 2026-12-03 |
|---|---|---|
| Merges to main (first parent) | 113 | 72 |
| Full runs on GitHub (PR attempts, push, dispatch) | 202 + 95 + 32 = 329 | 116 + 55 + 26 = 197 |
| Local `scripts/sprite-ci` runs (this machine only, 13 to 17 sprites each) | 85 | 108 |
| **Full runs in all** | **414** (3.7 per merge) | **305** (4.2 per merge) |
| Last PR push (or direct push) to green push CI on main, p50 / p90 | 12.5 / 25.8 min | 16.3 / 33.0 min |

Sources: `git log --first-parent origin/main` (committer time, UTC); `gh api .../actions/workflows/ci.yml/runs`
(2026-12-01 to 12-05, 723 runs); `~/.local/state/sprite-test/ci/` (276 runs, 2026-12-02 to 12-04). Other machines'
sprite-ci runs are not counted, so today's total is a floor.

Rates that feed the model:

- **CI duration**: successful first-attempt push runs on main, 180 s and over (shorter ones are docs-only runs that
  skip the heavy jobs): n = 207, p50 6.6 min, p90 8.2 min, max 10.3 min. Queueing for a runner was 0 s at p90.
- **Flake rate per full run**: 16 of 231 push runs on main failed their first attempt (6.9%), nearly all in one
  `v2-tests` shard, and the next commit passed without a fix. The model uses 7%. The sprite pool is flakier: 36 of
  275 local runs failed on a commit that also passed (13% at least; 30 of 37 re-run commits failed and then passed),
  so 13% is the high case.
- **Break rate per merge** (a change that passes its targeted tests but fails the full suite): not measurable today,
  because a full run gates every merge. Upper bound: 27 of 243 PRs (11%) had a red PR run followed by a green one on
  a new commit, which counts flakes followed by an unrelated push too. The model uses 6% (about half of those escape
  targeted tests), with 3% and 11% as the low and high cases.
- **Re-run, culprit finder, revert**: 3, 4 and 1 minutes (one file's run on a warm sprite, including its camelfsd
  build; the culprit finder runs one targeted job per commit of the blame range at once).

## Results

5,000 trials per row (seeded, reproducible). Time to main is from a commit's merge into `next` to `main`
fast-forwarding past it; reverted commits are counted as reverts, not in time to main. A stall is a stretch while
`main` is held behind a red run.

**2026-12-03 (72 merges), the day asked for:**

| Case (flake, break) | Full runs | vs today | Batch p50 / p90 / max | Time to main p50 / p90 / p99 | Red runs (flaky) | Reverts | Stalls (minutes) |
|---|---|---|---|---|---|---|---|
| Base: 7%, 6% | 43 | 7.1× (4.6× GitHub only) | 1 / 3 / 13 | 10.7 / **32.1** / 68 min | 10.6 (2.4) | 4.2 | 5.5 (76) |
| Base, re-run and culprit finder at once | 43 | 7.1× | 1 / 3 / 12 | 10.5 / **25.4** / 53 min | 9.5 (2.5) | 4.3 | 5.7 (63) |
| Low break: 7%, 3% | 42 | 7.3× | 1 / 3 / 13 | 10.0 / 21.5 / 45 min | 6.7 (2.6) | 2.1 | 4.4 (43) |
| High break: 7%, 11% | 45 | 6.8× | 1 / 3 / 13 | 12.7 / **57.9** / 128 min | 17.1 (2.0) | 7.8 | 6.5 (132) |
| High break, at once | 45 | 6.8× | 1 / 3 / 13 | 12.0 / **40.6** / 87 min | 15.2 (2.2) | 7.9 | 6.9 (109) |
| High flake: 13%, 6% | 43 | 7.1× | 1 / 3 / 13 | 10.9 / 32.3 / 69 min | 12.7 (4.5) | 4.2 | 7.4 (82) |

**2026-12-02 (113 merges), a busier day, as a check:**

| Case (flake, break) | Full runs | vs today | Time to main p50 / p90 / p99 | Red runs (flaky) | Reverts | Stalls (minutes) |
|---|---|---|---|---|---|---|
| Base: 7%, 6% | 70 | 5.9× (4.7× GitHub only) | 10.5 / 26.7 / 57 min | 16.7 (4.0) | 6.7 | 9.0 (120) |
| Base, at once | 70 | 5.9× | 10.3 / 22.5 / 45 min | 15.2 (4.1) | 6.8 | 9.3 (101) |
| High break: 7%, 11% | 73 | 5.7× | 12.0 / 42.5 / 92 min | 26.5 (3.4) | 12.4 | 11.0 (207) |
| High break, at once | 73 | 5.7× | 11.4 / 33.4 / 69 min | 23.9 (3.6) | 12.4 | 11.7 (172) |

Checks on the model: with no flakes and no breaks, time to main is p50 9.2 and p90 13.8 min (waiting for the run in
progress, then a run of its own); with every run flaky it adds the 3-minute re-run.

What the numbers say:

- **Full runs: passes the bar easily.** 42 to 45 a day against 305 (4.6× counting GitHub alone). Batches are small
  (p50 1, p90 3) because a run takes 7 minutes and merges mostly arrive slower than that; the 13-merge batches are
  the 17:00 to 19:00 UTC burst (48 merges in 3 hours).
- **Time to main: passes only if breaks are rare and the culprit finder starts at once.** At a 6% break rate the
  sequential policy misses (p90 32.1 min); starting the re-run and the culprit finder together brings it to 25.4.
  At 11% it misses either way (40 to 58 min). Flakes barely matter (32.1 against 32.3 min at 13%), because a
  re-run clears them in 3 minutes.
- **Breaks are what hurt.** Each real break holds `main` for its run, the re-run, the culprit finder and the revert's
  own run (about 20 minutes), and the run already started on the next tip is red too. On 12-03 that is 4 to 8
  reverts and 1 to 2 hours a day of `main` not moving, while merges keep landing on `next`. Every revert is a PR an
  agent has to land again.
- **Targeted runs** (re-runs plus culprit-finder jobs): 30 to 80 a day, each one file on one sprite: cheap next to a
  13-to-17-sprite full run.

## Recommendation

The break rate decides it, and today's process cannot measure it. Before adopting:

1. Land the cheaper changes first: targeted tests before a push with PR CI as the single full gate (`AGENTS.md`),
   and the sprite-ci speedups. Together they remove the local sprite-ci runs (108 of 305 full runs on 12-03) without
   changing who can break `main`.
2. Measure the break rate in shadow: for a week, record each PR's targeted-test result next to its first full PR
   run. The share that passes targeted tests and fails the full run, minus the 7% flake rate, is the break rate.
3. Adopt LKGR if it is 6% or less, with the re-run and culprit finder started together. Above that, the gain in full
   runs costs too much time to main and too many reverts.

What the model leaves out: two breaks that interact; a flake in a re-run (counted as a pass); merges arriving
sooner than today, since agents would no longer wait for PR CI (that raises batch sizes, which helps full-run counts
and hurts blame ranges); and the cost of relanding a revert.
