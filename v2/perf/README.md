# Performance budgets

CI fails a change that makes camelRun's Workers slower to start or bigger. The CI job `v2-perf`
(`.github/workflows/ci.yml`, and `scripts/sprite-ci` as `v2-perf`) runs `npm run perf:budget` (`scripts/perf-budget.ts`) and
writes its numbers to the job summary.

## What is measured

- **Cold start** of the main Worker (`startup-baseline.json`). `wrangler deploy --dry-run --outfile` builds the
  production bundle once, then `wrangler check startup --worker <bundle>` profiles its startup `runs` times (5). The
  number is the median of the profiles' spans, in ms. `wrangler check startup` without a prebuilt bundle fails on this
  config ("The detected framework (Hono) cannot be automatically configured"), so the bundle is always prebuilt.
- **Bundle size** of each Worker (`bundle-baseline.json`): Wrangler's `Total Upload: … KiB / gzip: … KiB` from
  `wrangler deploy --dry-run`. The ingress bundle includes the console, so build it first (`npm run build:console` at
  the repo root).

## The rules

Cold start fails when the head's median is:

1. above `ceilingMs`, whatever else; or
2. more than `tolerance` (10%) above `medianMs`, unless the base measured in the same run is above that limit too.
   The baseline is measured on GitHub's `ubuntu-latest` runner, where CI runs it. A pool sprite is slower (about 314
   ms against 187 ms), so `scripts/sprite-ci` runs are judged by this rule, and a main that has drifted would
   otherwise fail every PR. In that case the head is judged against the base alone; or
3. more than `tolerance` above the base measured in the same run.

In CI the base is the PR's base commit (on a push to main, the previous main). The job checks it out next to the
head, builds its bundle, and runs base and head interleaved (base, head, base, head…) on the same runner, so machine
noise hits both. Startup on one machine still moves between rounds of 5: on a GitHub runner the base and head of a
no-op change measured 185.5 and 186.8 ms (runs from 180 to 196 ms); on a pool sprite two identical trees measured 322
and 341 ms. 10% keeps that from failing PRs, and a round over budget is measured again (`runs`
+ 1 more, an odd total) and judged on all runs before the job fails. `scripts/sprite-ci` compares with the merge base of the ref and
`origin/main`, which `scripts/perf-base.sh` fetches from GitHub on the sprite.

Bundle sizes are deterministic, so they are judged against the baseline alone: raw and gzip within `tolerance`, gzip
under `ceilingGzipKiB`. Ceilings sit well under Cloudflare's limits (10 MB compressed on Workers Paid; 1 s startup
CPU).

Many changes each under 10% can still add up. The baseline does not move by itself: once main is 10% over it, the
next PR that grows the number fails, and someone has to decide.

## Updating a baseline on purpose

When a change is worth the cost (or makes things faster and you want to keep the gain):

1. Measure on the machine the baseline names. In CI that is the `v2-perf` job; its summary prints every number.
2. Write the new numbers. Either edit the JSON by hand from the job summary, or run
   `npm run perf:budget -- --write-baseline --measured-on "github ubuntu-latest"` (from `v2/`, with the console built). It
   rewrites `medianMs`, the bundle sizes, `measuredOn`, `measuredAt` and `commit`, and keeps `tolerance`,
   `ceilingMs` and `ceilingGzipKiB`.
3. Commit the JSON in the same PR as the change, and say in the PR why the cost is worth it, with the before and
   after numbers.

Raise a ceiling only with a reason written in the PR. Do not raise `tolerance` to quiet a noisy run: rerun the
measurement and look at the per-run numbers in the summary.
