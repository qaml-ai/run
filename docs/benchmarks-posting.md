# Posting benchmark numbers

How a weekly performance post goes from the benchmark workflow to a tweet. A person does every step that publishes
anything. No workflow, bot or agent posts on its own, and none has credentials for a social account: do not add one.

The rule: **every number in a post is copied from the output of `benchmarks/claims/check.mjs`**, never typed by hand.
We retracted a draft that set camelRun boot times measured on the pilot environment against a vendor run from an older
week. Each number was real; the comparison was not. The checker exists so that cannot be written again.

## 1. The workflow opens a results pull request (Monday, automatic)

[`.github/workflows/agent-sandbox-bench.yml`](../.github/workflows/agent-sandbox-bench.yml) runs every Monday at 06:17
UTC against production camelRun, Claude Managed Agents and the OpenAI Agents API
([method](../benchmarks/agent-sandbox/README.md)). It opens a pull request `benchmarks: agent sandbox results <time>`
that adds:

- the raw results JSON, `benchmarks/agent-sandbox/results/<time>.json`, with its provenance: the Actions run
  (`runner.ci`, `runner.github_run_url`), the benchmark code commit (`git_commit`, `git_dirty`), and the production
  camelRun build it measured (`camelrun_build`: the Worker version id and the deploy commit from `GET /v2/version`,
  read before and after the run);
- the regenerated [docs/benchmarks.md](benchmarks.md) and its chart;
- a draft claim, `benchmarks/claims/<ISO week>.json` (for example `2026-W50.json`).

The pull request body is the draft post. It lists the provenance and whether the run is postable, a table per surface
pair (camelRun against the vendor with the same SDK) for this run and the previous one, links to the Actions run and
to the results JSON at the commit that adds it, the command that reproduces the run, and the text the checker renders
from the draft claim, or why it refuses.

## 2. Review the pull request

Close and reopen it first: a pull request opened by the workflow's token does not start CI by itself. The
`benchmark-claims` CI job checks every claim file. "No checks reported" means CI has not started, not that it passed.

Then read it as the reviewer of a number that will be public:

- **Not postable** in the body means the checker will refuse any claim on this run (not run in CI, uncommitted code,
  a non-production camelRun, an unknown camelRun build, or camelRun deployed in the middle of the run). Do not work
  around it. Fix the cause and run the workflow again (Actions → Agent sandbox benchmark → Run workflow).
- Read the failed runs in docs/benchmarks.md. A case where some samples failed can only be quoted with its pass count.
- Compare with the previous run. A large move on one surface is a question to answer before posting: a deploy, a
  vendor incident, a change in the benchmark. The table is for review only. A post may compare surfaces within one
  run, never one week's number with another week's.

## 3. Write the claim

Edit the wording of `benchmarks/claims/<week>.json` in the pull request. A claim file holds one claim or an array:

```json
{
  "run": "benchmarks/agent-sandbox/results/<time>.json@<commit that adds it>",
  "text": "Median seconds to a working sandbox, {date}: camelRun {median(camelrun-anthropic,plain,cold)}s vs Claude Managed Agents {median(anthropic,plain,cold)}s"
}
```

Write words; let placeholders write the numbers. The text may not contain a digit outside a placeholder, so write
"five runs" as `{runs} runs` and leave dates, versions and URLs to `{date}`, `{camelrun_commit}` and `{run_url}`.

| Placeholder | Renders |
|---|---|
| `{median(surface,case,phase)}`, `{p90(...)}`, `{min(...)}`, `{max(...)}` | Seconds, one decimal, from passing samples. `phase` is `cold` (new environment) or `warm` (second session) |
| `{ok(surface,case,phase)}` | Passing samples, such as `4/5`. Required for any cell the text quotes that had a failed sample |
| `{ratio(a,b,case,phase)}` | How many times faster `a`'s median is than `b`'s, one decimal |
| `{runs}`, `{date}`, `{run_url}`, `{camelrun_commit}` | Runs per case, the run's date, its Actions run, the production camelRun commit (10 characters) |
| `{startup_ms}`, `{bundle_gzip_kib(worker)}`, `{bundle_raw_kib(worker)}`, `{measured_on}`, `{date}` | v2/perf baselines (below) |

Surfaces are `camelrun-anthropic`, `anthropic`, `camelrun-openai` and `openai`; cases are in
[cases.mjs](../benchmarks/agent-sandbox/cases.mjs).

`check.mjs` reads the file with `git show <commit>:<path>`, so it renders what was committed and reviewed, not a
local copy. The commit must be on the branch or on main. It refuses the claim when:

- the text has a digit it did not produce itself;
- the values come from more than one run (`run_id`), or from more than one v2/perf measurement;
- the run was not measured by CI (`runner.ci` is not `github-actions`, or no `github_run_url`), or `git_dirty` is
  not `false`;
- a camelRun surface's `base_url` is not production (`https://run.camelai.com`), the camelRun build is unknown, or it
  changed during the run;
- a quoted cell had failed samples and the text does not state its pass count with `{ok(...)}`;
- a v2/perf baseline's `measuredOn` is not a GitHub runner.

Run it yourself with `node benchmarks/claims/check.mjs benchmarks/claims/<week>.json`. CI runs it on every claim file,
along with its tests (`node --test benchmarks/claims/check.test.mjs`).

## 4. Merge: the approval

Merge the pull request once CI is green and the claim renders. Merging is the approval of the numbers and of the
claim's wording. If the week is not worth a post, merge the results and delete the claim file in the pull request,
or close it.

## 5. Post it by hand

On an up-to-date main:

```sh
node benchmarks/claims/check.mjs benchmarks/claims/<week>.json
```

Copy the text it prints exactly into the post. Wording around it may change only in ways that add no number or
comparison; if the wording needs to change, change the claim (in a pull request) and render it again. Link the
results page ([docs/benchmarks.md](benchmarks.md) on GitHub) or the Actions run, so anyone can check the numbers and
rerun the benchmark. The chart is `docs/benchmarks/agent-sandbox.svg`.

## v2/perf claims

The same shape works for the Worker performance budgets ([v2/perf/README.md](../v2/perf/README.md)) against the
committed baseline JSON:

```json
{
  "run": "v2/perf/startup-baseline.json@<commit>",
  "text": "camelRun's Worker starts in {startup_ms} ms of CPU (median, measured on {measured_on}, {date})"
}
```

The baseline's `measuredOn` must name a GitHub runner (`github ...`): numbers from a laptop or a sprite are refused.
`bundle-baseline.json` does not record `measuredOn` yet, so bundle-size claims are refused until
`npm run perf:budget -- --write-baseline` writes it there too.

## Corrections

If a posted number turns out wrong, reply to the post with the correction and the reason, and fix the cause here
(the benchmark, the checker or the process) in a pull request. The claim file stays in git history as the record of
what was posted.
