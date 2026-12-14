# CI: the `next` branch and promotion to `main`

Adopted on 2026-12-05 from the simulation in [ci-lkgr-simulation.md](ci-lkgr-simulation.md) and **live since
2026-12-06**: `next` exists, is the repository's default branch, and open PRs were retargeted to it. PRs merge into `next`;
`main` is production and only ever fast-forwards to a `next` commit whose full CI run passed. `deploy.yml` deploys
`main` as before.

```
PR ──(targeted tests + green PR CI)──▶ next ──(full CI on the tip, green)──▶ main ──▶ deploy.yml
                                         │
                                         └─(red)──▶ ci-red.yml: re-run, bisect, revert PR or flake log
```

## The pieces

| Workflow | Runs on | Does |
|---|---|---|
| `ci.yml` | PRs, pushes to `next` and `main`, `workflow_call` | The full suite. On `next`: one run going and one waiting (no cancel-in-progress; a newer tip replaces the waiting run). Each run compares with `main`, so a run covers every commit since the last promotion. |
| `promote.yml` | CI succeeded on `next` (`workflow_run`) | `git push origin <head sha>:main`: that exact commit, only if `main` is its ancestor and it is still on `next`. Never a force push. Then it dispatches `deploy.yml` and, if the provider changed, `terraform-provider-mirror.yml`. |
| `ci-red.yml` | CI failed on `next` (`workflow_run`) | The red-tip triage below. |
| `lkgr-stall.yml` | Every 15 minutes and after each CI run on `next` | The stall alarm below. |
| `sync-next.yml` | A push to `main` (only a break-glass fix pushes there) | Brings `main` back into `next`: a fast-forward, or a PR merging `main` into `next`. |

The logic is in `scripts/ci/lkgr.mjs` (tests: `scripts/ci/lkgr.test.mjs`, run in CI's `checks` job). Every
subcommand takes `--dry-run`. The v2-tests job names its failing files through `scripts/ci/failed-files-reporter.mjs`
(artifact `failed-files-ci-<shard>`).

Promotion pushes with `GITHUB_TOKEN`, and GitHub starts no workflow from a `GITHUB_TOKEN` push. That is why `main`
gets no second CI run, and why `promote.yml` dispatches Deploy itself. Do not give it a PAT or app token without
also dropping `main` from `ci.yml`'s push trigger, or every promotion runs the full suite twice.

## Deploys and how to tell whether one shipped

`deploy.yml` has two jobs:

- **`plan`** finds the last real deployment (the latest successful Deploy run whose `deploy` job passed its
  "Smoke check production" step), diffs it with the commit to deploy, and picks the Workers that changed. It stops
  there when the commit is superseded (`main` has moved past it), already included in what production runs, or
  changes nothing deployable. Its job summary says which, and why.
- **`deploy`** (`needs: plan`, environment `production`) checks out that commit and ships it, then runs the smoke
  check. When `plan` decided not to deploy, this job is **skipped**, in the UI and in the API. A green run whose
  `deploy` job was skipped did not change production.

The run title is the commit it deploys: `Deploy <main sha>`. Ignore the run's branch and head SHA: a `workflow_run`
run (CI succeeded on `main`, for example after a break-glass merge) runs the default branch's copy of `deploy.yml`, so
GitHub lists it under `next` and `next`'s tip, while it checks out and deploys the `main` commit that CI ran on. A run
dispatched by `promote.yml` runs `main`'s copy (`--ref main`) and deploys `main`'s head. A hand-run Deploy from any
other ref fails in `plan`. Since the two triggers run different copies of the file, a change to `deploy.yml` reaches
promotion deploys only once it is on `main`.

To check that a fix is live, do not go by a green run. Check both:

```sh
gh run view <run id> -R qaml-ai/run --json jobs --jq '.jobs[] | "\(.name): \(.conclusion)"'   # deploy: success, not skipped
curl -s https://run.camelai.com/v2/version | jq -r .commit                                    # the deployed main commit
```

`/v2/version` reports the commit built into the live `camelrun-v2-prod` bundle. A secret change can clear
`.tag` without changing `.commit`. Deploying only ingress, the console or another Worker also leaves it unchanged. The fix is live
when that commit is the fix's commit or contains it (`git merge-base --is-ancestor <fix sha> <commit>`).

## A red tip

`ci-red.yml` starts one round of targeted runs at once (the simulation's recommendation: the re-run and the culprit
finder together cut p90 time to `main` from 32 to 25 minutes at a 6% break rate). Each targeted run is `ci.yml`
called with a `label`: only the jobs that failed, and of v2-tests only the files that failed (the whole v2 suite if a
shard failed without naming files, e.g. a timeout).

- the failing tests **twice at the red tip** (a break must reproduce twice);
- once at the **last green commit** (`main`);
- once at **each commit of the batch** before the tip (the first-parent commits in `main..tip`; all of them up to 6,
  else 6 evenly spaced).

Then:

| Result | Verdict | Action |
|---|---|---|
| The tip passed at least once | flake | A comment on the issue "CI flakes on next": the test, the commit, the runner, the runs. If nothing newer is on `next`, the red run's failed jobs are re-run once, and a green attempt promotes the tip. |
| Failed twice at the tip, passes at `main`, first fails at one commit | break | A branch `lkgr/revert-<sha>` reverting that commit, a PR of it against `next` (CI dispatched on it), and a comment on the culprit's PR. A later red run that finds the same culprit only comments on the open revert PR. |
| Also fails at `main` | preexisting | The issue "CI on next needs a human". |
| The first failing commit is not adjacent to the last passing one (a sampled batch) | range | The same issue, with the candidate commits. |
| A tested commit passes after one that failed | ambiguous | The same issue. |

Nothing is pushed to `next` directly: a revert is a PR, merged like any other. The triage uses the default branch's
`ci.yml` against older commits; a commit before the reporter existed re-runs the whole v2 suite.

Every flake and every revert is recorded, which gives the break rate the simulation could not measure: reverts per
merge. Above 6% the simulation says time to `main` misses its bar; look at that number weekly.

## The stall alarm

`lkgr-stall.yml` opens the issue "Promotion from next to main is stalled" when `next` has commits `main` lacks and
`main` has not taken them for **more than an hour or more than 2 completed CI runs on `next`**, counted from the later
of `main`'s last update and the oldest pending commit. One issue at a time; it closes itself when `main` catches up.

## Landing changes

- **Normal**: a PR to `next`. Merge when the targeted tests are green on the pool and PR CI is green at the PR's
  exact head commit. Merge by squash (or a merge commit), so each PR is one first-parent commit on `next` and the
  triage reverts a whole PR. Promotion to `main` follows when the tip's full run passes, usually within 10 to 25
  minutes.
- **Urgent fix**: the same PR to `next`. It is promoted with the first green run on a tip that contains it. If a red
  tip holds `main` back, merge the triage's revert PR (or fix forward on `next`) first.
- **Break-glass (incidents only, a human decides)**: when `next` cannot be made green in time.
  1. Branch from `main`, fix, and open a PR **against `main`**.
  2. Wait for PR CI (the full suite) to be green at its head commit. Break-glass does not skip CI.
  3. Merge it. The push to `main` runs CI on `main`, and `deploy.yml` deploys on green as before.
  4. `sync-next.yml` then fast-forwards `next` to `main`, or opens "Merge main into next (break-glass sync)". Merge
     that PR with a merge commit. Until `next` contains `main`, `promote.yml` refuses to move `main` (its run fails
     with the reason) and the stall alarm fires.

## Speed: what `next` changes and what it does not

`next` raises **throughput**, not the latency of one change. A single PR still pays its PR CI run plus one full run
before it reaches `main`, about the same as merging to `main` and waiting for `main`'s CI. What it saves is the
repetition: on a busy day several merges share one full run on `next` (the simulation estimated about 7× fewer full
runs), and an agent merges as soon as its own checks pass, without rebasing and re-running behind every other merge.
To get one urgent fix out faster, use the urgent or break-glass paths above. Shortening PR CI itself (more shards,
or affected-tests-only runs for small fixes) is the remaining lever.

## Repository settings

State on 2026-12-06: all four steps are done. The organization setting "Allow GitHub Actions to create and approve
pull requests" was turned on for `qaml-ai` (it affects every repository in the organization), then the repository
setting in step 3.

Made by a repository admin when this is rolled out (an agent does not change repository settings):

1. Create `next` from `main`: `gh api -X POST repos/qaml-ai/run/git/refs -f ref=refs/heads/next -f sha=$(gh api repos/qaml-ai/run/commits/main --jq .sha)`.
2. Make `next` the default branch, so PRs target it by default and the `workflow_run` and scheduled workflows run from
   it: `gh api -X PATCH repos/qaml-ai/run -f default_branch=next`.
3. Let workflows open PRs (the revert and sync PRs; without it they fall back to an issue with a compare link):
   `gh api -X PUT repos/qaml-ai/run/actions/permissions/workflow -f default_workflow_permissions=read -F can_approve_pull_request_reviews=true`.
   The same switch also lets workflows approve PRs; no workflow here does.
4. Retarget open PRs: `gh pr list -R qaml-ai/run --base main --state open --json number --jq '.[].number' | xargs -n1 gh pr edit -R qaml-ai/run --base next`.

`main` has no branch protection or rulesets today, so `GITHUB_TOKEN` can push to it. If protection is added later,
it must let `github-actions[bot]` fast-forward `main` (or promotion moves to an app token, see above).
