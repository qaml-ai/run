# Agent sandbox benchmark

How long does a hosted agent take to get a working sandbox? This benchmark measures it the way a customer feels it:
**from the API call that creates an environment until the agent's first shell command has returned the right
output**, on three products, through each vendor's own official SDK:

| Surface | Vendor | SDK | Endpoint | Model |
|---|---|---|---|---|
| `anthropic` | Claude Managed Agents | `@anthropic-ai/sdk` | `https://api.anthropic.com` | `claude-haiku-5-5` |
| `camelrun-anthropic` | camelRun | `@anthropic-ai/sdk` | `https://run.camelai.com/anthropic` | `claude-haiku-5-5` |
| `openai` | OpenAI Agents API | `openai` | `https://api.openai.com/v1` | `gpt-6-luna` |
| `camelrun-openai` | camelRun | `openai` | `https://run.camelai.com/openai/v1` | `gpt-6-luna` |

camelRun serves both vendors' APIs, so it runs twice: once with the exact client code used against Claude Managed
Agents, once with the exact client code used against OpenAI. Only the base URL and the key differ. Each camelRun
surface is compared with the vendor whose SDK it shares, on the same model.

The published results are in [docs/benchmarks.md](../../docs/benchmarks.md). Raw data for every run is in
[`results/`](results/).

## What is measured

Each **case** is an environment configuration and one shell command ([`cases.mjs`](cases.mjs)):

| Case | Environment | Command |
|---|---|---|
| `plain` | no packages, open network | `echo plain-$((40+2))` |
| `apt_small` | Debian package `units` | `units -t '1 mile' km` |
| `apt_large` | Debian package `texlive-latex-base` (large, many dependencies) | `pdflatex --version` |
| `pip` | no packages, open network | `pip install --target <new dir> requests numpy pandas`, then import them |
| `npm` | no packages, open network | `npm install express lodash typescript` in a new project, then require them |
| `git` | no packages, open network | full-history `git clone https://github.com/pallets/flask.git` |

The `apt` cases use each vendor's environment `packages` field (Anthropic `packages.apt`, OpenAI `packages.system`),
so they measure the vendor's environment build. The others measure boot plus the sandbox's network and CPU for the
work agents most often do in a fresh sandbox.

Every case runs **twice per repetition**:

1. **New environment** (`cold`): the clock starts before the `environments.create` call. Then: create a session on
   it, send the prompt, and stop the clock when the tool result containing the expected output arrives.
   - Anthropic SDK: `environments.create` → `sessions.create` → open `sessions.events.stream` → `events.send` →
     the first `agent.tool_result` event whose content contains the expected text.
   - OpenAI SDK: `agents.environments.create` → poll `environments.retrieve` every 500 ms until it is no longer
     `pending` (the API has no other way to wait) → `sessions.create` → `sessions.stream` → the first
     `agent.session.turn.item.done` tool item (such as `command_execution`) whose output contains the expected text.
2. **Second session** (`warm`): a new session on the same environment, same command. The clock starts before
   `sessions.create`.

A run **passes** only when the command's real output contains the expected text. Every expected value is computed by
the shell (`$((40+2))`) or printed by the installed program, so it never appears in the prompt: a model that repeats
the command or invents an answer cannot pass. A run that fails or times out (20 minutes) is reported as a failure
and left out of the timing statistics; the tables show how many runs failed.

The default is **5 repetitions** of every case on every surface, one case at a time per surface (camelRun's two
surfaces share one account, so higher concurrency would load camelRun twice as hard as the others). The surfaces
run in parallel with each other. Each repetition goes through all cases in order before the next starts, so every
case's samples spread over the whole run.

Reported per surface, case and phase: **min, median, p90 and max** in seconds, and how many runs passed. p90 is
nearest-rank: with 5 samples it is the slowest run. Each sample also records intermediate marks (environment created,
environment ready, session created, first tool call, command OK, turn done), in ms from its start.

### Fresh environments, not cached builds

Each repetition creates a **new** environment. The `apt` cases use limited networking (package managers plus one
host unique to the run: Anthropic `limited` with `allow_package_managers`, OpenAI `restricted` with that host in
`allowed_domains`), so every repetition's environment configuration is new on every vendor and no vendor can serve a
build it made for an earlier repetition. That is what a customer gets the first time they create an environment
with a given configuration. camelRun keys its builds by configuration, so without the unique host camelRun would
answer repetitions 2 to 5 from its cache; the benchmark deliberately does not measure that.

## Caveats (read these before quoting a number)

- **The model is in the loop.** Time includes the model deciding to call the shell tool and the vendor's agent loop
  around it. The two SDK pairs use different models (`claude-haiku-5-5`, `gpt-6-luna`, both the cheapest current
  tier), so compare camelRun with the vendor on the same SDK, not across SDKs. The `marks.tool_use_ms` field separates
  the model's share from the sandbox's.
- **Images differ.** Each vendor's base image already contains different software. Claude Managed Agents' image, for
  example, already ships texlive, so its `apt_large` case installs little. That is a real advantage for that package
  and is reported as measured; it says little about other packages.
- **Regions and network.** No vendor reports where its sandbox ran. The results record the client's location and
  which vendor edge (Cloudflare colo) it reached. Downloads in `pip`, `npm` and `git` depend on each sandbox's path to
  PyPI, the npm registry and GitHub.
- **Safety filters.** OpenAI's shell tool refuses some commands (it rejects `rm -rf`, for example). The commands avoid
  them; a refused command would show as a failure with the vendor's message.
- **Small samples.** 5 runs per case is enough to see large differences and not enough for small ones. Weekly runs
  build a history; compare medians across weeks before concluding anything from one run.
- **Production, unmodified.** camelRun runs against production `https://run.camelai.com` on an ordinary account, with
  the same settings any customer gets. Nothing in camelRun is configured, warmed or special-cased for this benchmark,
  and that is a rule for changes to it.
- **The OpenAI Agents API has no environment delete.** Environments it creates are recorded as leftovers in the
  results (`cleanup.leftovers`); camelRun's OpenAI-compatible API mirrors that. Sessions and agents are deleted on
  every surface, and Anthropic environments are deleted.

## Cost and caps

A full run (6 cases × 2 phases × 5 runs × 4 surfaces = 240 short sessions) uses roughly 2 to 4 million model tokens
at $0.10 per million input tokens (most of them cached prompt prefixes), well under $5 in model cost. Sandbox runtime
is billed separately by each vendor (minutes per session).

- `--max-usd` (default 10) stops starting new work when the estimated model spend reaches it. Sessions whose vendor
  reports no token usage (the OpenAI Agents API does not today) count $0.02 each against the cap.
- `--max-minutes` (default 150) stops starting new work after that long, and every session times out after
  `--session-timeout-minutes` (default 20). The workflow job itself times out after 180 minutes.

## Reproduce it with your own keys

Requires Node 22+ and an API key for each surface you run.

```sh
cd benchmarks/agent-sandbox
npm ci --ignore-scripts
export BENCH_ANTHROPIC_API_KEY=...   # Claude Managed Agents (Anthropic API key with Managed Agents access)
export BENCH_OPENAI_API_KEY=...      # OpenAI Agents API
export BENCH_CAMELRUN_API_KEY=...    # camelRun (an account API key from run.camelai.com)
node bench.mjs                       # all surfaces, all cases, 5 runs; writes results/<UTC time>.json
node report.mjs                      # regenerates docs/benchmarks.md and docs/benchmarks/agent-sandbox.svg
```

Subsets: `--surfaces=anthropic,camelrun-anthropic --cases=plain,apt_small --runs=3`. Models:
`BENCH_ANTHROPIC_MODEL`, `BENCH_OPENAI_MODEL` (add the model's list price to `PRICES` in `bench.mjs`; an unknown
model is refused rather than priced by guess). Another camelRun deployment: `BENCH_CAMELRUN_URL`. Keys can also come
from a file: `--keys-file=path/to/.env` (`KEY=value` lines), `--camelrun-key-file=path.json` (`{"apiKey": ...}`).
Keys are never printed or written to the results.

## The scheduled run

[`.github/workflows/agent-sandbox-bench.yml`](../../.github/workflows/agent-sandbox-bench.yml) runs every Monday at
06:17 UTC and on demand (Actions → Agent sandbox benchmark → Run workflow, with the number of runs, cases and spend
cap as inputs). It runs against production camelRun, Anthropic and OpenAI on a GitHub-hosted runner, uploads the raw
JSON as an artifact (kept 90 days), regenerates the page, pushes a `bench/agent-sandbox-results-<run id>` branch and
opens a pull request into main. It never pushes to main: a person reads the numbers and merges.

The pull request is the draft post: its body (`post.txt`, written by `report.mjs`) compares this run with the previous
one per surface pair and links the Actions run, the results JSON at its commit and the reproduce command. It also adds
the week's draft claim (`benchmarks/claims/<ISO week>.json`) and the text
[`benchmarks/claims/check.mjs`](../claims/check.mjs) renders from it, or why it refuses. Merging approves the numbers.
Nothing is posted automatically: [docs/benchmarks-posting.md](../../docs/benchmarks-posting.md) has the rest.

It needs three repository secrets (Settings → Secrets and variables → Actions):

| Secret | What |
|---|---|
| `BENCH_ANTHROPIC_API_KEY` | An Anthropic API key with Managed Agents access, in a workspace used only for this benchmark |
| `BENCH_OPENAI_API_KEY` | An OpenAI API key with Agents API access, in a project used only for this benchmark |
| `BENCH_CAMELRUN_API_KEY` | A camelRun API key for an ordinary account used only for this benchmark |

Give each its own spend limit at the vendor as well (a workspace or project limit of a few dollars a week is plenty).
Pull requests opened with the workflow's `GITHUB_TOKEN` do not start CI by themselves: close and reopen the pull
request to run the checks. If the repository does not allow Actions to create pull requests, the branch is still
pushed and the run prints a warning.

## Files

- [`bench.mjs`](bench.mjs): the runner. Writes `results/<UTC time>.json` (schema below) as it goes, so a cancelled
  run keeps its partial data.
- [`cases.mjs`](cases.mjs): the cases, the system prompt and the user prompt.
- [`sweep.mjs`](sweep.mjs): deletes what a killed run left behind (agents named `agent-sandbox-bench-*`, their
  sessions, and Anthropic-SDK environments). The workflow runs it when a run fails or is cancelled.
- [`report.mjs`](report.mjs): statistics, the SVG chart and the results section of `docs/benchmarks.md`.
  `node report.mjs --check` fails when the page is out of date.
  It also writes `post.txt` (the results PR body; gitignored), and with `--post-only --results-ref=<commit>` only that
  and the week's draft claim.
- [`../claims/check.mjs`](../claims/check.mjs): renders a claim into postable text, or refuses it.
- `results/*.json`: one file per run: `started_at`, `finished_at`, `git_commit`, `git_dirty`, `runner` (platform,
  `ci`, `github_run_url`, vendor edges reached), `camelrun_build` (`GET /v2/version` before and after the run: the
  production Worker version id and the commit it was deployed from), `config` (runs, cases, models, list prices), `sdk_versions`, `surfaces` (model requested and
  reported back), `case_definitions`, `samples` (one per session: surface, case, phase, repetition, start time,
  pass/fail, ms, marks, vendor-reported usage and cost, error), `skipped`, `cleanup` and `spend`.
