# DeepSeek swarm runner

Runs N sandboxed bash agents on camelRun's native `/v2` API, one npm package each. Every agent audits its package in
its own container (`npm view`, `npm pack`, `grep`) and answers with one JSON object. The runner grades each answer
against the npm registry, sums what the runs cost, times them, and writes a terminal live view and a static results
page.

Design: `~/camelrun-reports/deepseek-swarm-demo-design.md` (not in the repo). Zero dependencies: Node 20 or later,
built-in `fetch` and `node:test`.

| File | What it is |
| --- | --- |
| `swarm.mjs` | The CLI and `runSwarm()` |
| `comparison.mjs`, `pricing.json` | The COMPUTED comparison and the list prices it uses |
| `packages-1000.txt`, `generate-packages.mjs` | The pinned workload and the script that made it |
| `record-demo.sh` | Records `--live` with asciinema, if installed |
| `lib/` | HTTP client with backoff, pool, grading, metrics, safety stops, live view, report, stub server |
| `test/` | `node --test v2/scripts/deepseek-swarm/test/*.test.mjs` (stub server only, no network; also run in CI `checks`) |

## Run it

Rehearse with no network at all (a built-in stub server stands in for camelRun and the registry; the numbers are fake
and the report says so):

```sh
node v2/scripts/deepseek-swarm/swarm.mjs --dry-run --n 50 --live --report /tmp/swarm-dry
```

Real runs read the key from a file: JSON `{"apiKey": "..."}` or the raw key. A key is never accepted as a flag and
never printed or written to the report.

```sh
KEY=~/.config/camelrun-eval/v2-tenant           # a pilot operator tenant's key file, never prod
BASE=https://run-v2-pilot.camelai.dev

# 10 agents: the first real run. Also try the alternative model on the same 10 and pick by success rate, then cost.
node v2/scripts/deepseek-swarm/swarm.mjs --base $BASE --key-file $KEY --n 10 --concurrency 10 --ramp-per-sec 2 \
  --max-total-usd 1 --live --report out/n10 --cleanup
node v2/scripts/deepseek-swarm/swarm.mjs --base $BASE --key-file $KEY --n 10 --model openrouter/deepseek/deepseek-v4.1-flash \
  --max-total-usd 1 --report out/n10-v41 --cleanup

# 50 agents
node v2/scripts/deepseek-swarm/swarm.mjs --base $BASE --key-file $KEY --n 50 --concurrency 50 --ramp-per-sec 5 \
  --max-total-usd 3 --live --report out/n50 --cleanup

# 1,000 agents: only on an explicit go, after the prerequisites below, with prod health watched
node v2/scripts/deepseek-swarm/swarm.mjs --base $BASE --key-file $KEY --n 1000 --concurrency 250 --ramp-per-sec 25 \
  --max-total-usd 40 --watch-url https://run.camelai.com/v2/health --live --report out/n1000 --cleanup
```

`node comparison.mjs out/n50/results.json --n 1000` reprints the comparison from a saved run.
`./record-demo.sh demo.cast <flags>` records the live view (`agg demo.cast demo.gif` makes a GIF).

### Options

| Flag | Default | Meaning |
| --- | --- | --- |
| `--n` | 10 | Agents to run (the first N lines of the packages file) |
| `--concurrency` | 25 | Agents in flight at once, client side |
| `--ramp-per-sec` | 5 | New agents started per second, at most |
| `--model` | `openrouter/deepseek/deepseek-v4-flash` | Cheapest DeepSeek in the catalog ($0.091 / $0.182, cache read $0.0182 per 1M). The alternative `openrouter/deepseek/deepseek-v4.1-flash` ($0.15 / $0.60, cache read $0.003) is the better-tested tool caller |
| `--instance-type` | `standard-1` | Sandbox VM size |
| `--spend-limit-usd` | 0.05 | Per-run spend limit (`spendLimitUsd` on the run) |
| `--max-total-usd` | 5 | Global kill switch (see stop rules) |
| `--max-steps` | 30 | Per-run model turn cap |
| `--watch-url` | none | Another tenant's or a public health URL to watch |
| `--live` | off | Terminal dashboard; plain lines when stdout is not a TTY |
| `--report <dir>` | none | Write `results.json`, `results.html` and `run.log` |
| `--packages <file>` | `packages-1000.txt` | `name@version` per line |
| `--cleanup` | off | `DELETE /v2/agents/:id` for every agent at the end |
| `--start-mode` | `two-step` | See "How it drives camelRun" |
| `--dry-run` | off | Use the stub server; no network |
| `--project-n` | 1000 | N for the projected rows (only when larger than the measured N) |

## How it drives camelRun

Per package, checked against `v2/worker/src/index.ts` (`upsertKeyedAgent`, `startAgentRun`) and `v2/docs/API_V2.md`:

1. `PUT /v2/agents/swarm-<tag>-<i>` with `{ model, builtins: ["bash"], sandbox: { instanceType }, instructions,
   spendLimitUsd }`.
2. `POST /v2/agents/<agt_id>/runs` with `{ prompt, wait: false, whileRunning: "queue", spendLimitUsd, maxSteps,
   idempotencyKey }`. Retries are safe: the idempotency key is per agent.
3. Poll `GET /v2/agents/<agt_id>/runs/<run_id>` every `--poll-ms` (jittered) until the run is `completed`, `failed`,
   `cancelled` or `input_required`. No SSE: 1,000 open streams cost more than polling.
4. Grade (below), then optionally `DELETE /v2/agents/<agt_id>`.

Why two calls and not one: `PUT /v2/agents/:key` with a `prompt` and `wait: false` does start a run in one call
(`--start-mode inline`), but on that path the initial run gets no per-run spend limit (`index.ts` passes one only for
the Managed Agents and OpenAI facades), and the agent's own `spendLimitUsd` is not a per-run cap (it bounds delegated
children). The second call is what makes `--spend-limit-usd` real.

Client side: a concurrency pool with paced starts, and retries on 429, 5xx and network errors with full-jitter
exponential backoff (500 ms base, 30 s cap, 6 retries) that honours `Retry-After`. camelRun has no batch API and one
TenantDO serialises a tenant's operations, so pacing is the runner's job.

## Grading (no LLM)

The task prompt is the design doc's: audit `<name>@<version>` with bash and reply with one JSON object
`{name, version, fileCount, unpackedSize, hasInstallScripts, usesChildProcess, usesEval, networkCalls, riskScore, oneLine}`.

The runner fetches `registry.npmjs.org/<name>/<version>` and compares `dist.fileCount`, `dist.unpackedSize` and
whether `scripts.preinstall|install|postinstall` exists. A run is a success only when the reply is valid JSON and all
three match. `riskScore` and `oneLine` are shown, never graded.

Failure buckets: `429` (camelRun said 429 and backoff did not clear it), `5xx` (5xx or network after retries),
`container_start_timeout` (also `container_port_timeout`, `container_start_failed`), `bad_json`, `wrong_answer`,
`model_error` (includes a model host's own rate limit), `spend_limit`, `other` (aborted, timed out, registry
unreachable, anything else).

## Stop rules (on by default)

The runner stops launching new agents, says so on the terminal and in the report, and waits for the agents already
running when:

- `429`, `5xx` and `container_start_timeout` results are more than 5% of the last 20 results (2 or more of 20; the
  denominator is 20 even before 20 results exist, so 2 early failures stop it);
- total spend (finished runs plus what running runs have spent so far) is above `--max-total-usd`. This one is a kill
  switch: running runs are aborted too (`POST /v2/agents/:id/abort`);
- `--watch-url` answers non-2xx, or slower than 3x its baseline (the median of 5 probes before launch, at least 50 ms),
  probed every 5 s without credentials. If the baseline probes fail, nothing launches;
- Ctrl-C: the first stops launching and waits; the second aborts the running agents. The report is written either way.

A run longer than `--run-timeout-sec` (600) is aborted and counted as `other`.

## MEASURED vs COMPUTED

Every published number is one or the other, and a figure never mixes them.

- **MEASURED**: from this run's `RunRecord.usage` and the runner's clock, raw data kept in `results.json`. Total cost
  is the sum of `usage.costUsd` (8 decimals). `usage.vmUsd` is already inside `costUsd` (`types.ts` RunUsage,
  `pi/engine-billing.ts`), so it is shown as a part, never added on top. Also: tokens (in, cache read, cache write,
  out), `firstToolMs` p50/p95/max, `vmBootMs` and the `vmBootSource` split, wall time from first submit to last done,
  the ramp curve, success rate and buckets. The total is cross-checked against `GET /v2/usage?days=1&by=agent&limit=1000`
  and the delta printed (the ledger settles asynchronously, so a small delta right after a run is normal).
- **COMPUTED**: the measured per-agent token counts and running time priced at published list prices
  (`pricing.json`: each entry has `source`, `checkedAt: "2026-12-06"` and `verify`). Rows: Claude Managed Agents +
  Sonnet 5.5, Claude Managed Agents + Haiku 5.5, E2B + Sonnet 5.5 tokens, and the same at the projected N. E2B's wall
  time is a floor from its published limits (100 concurrent on Pro, 5 creates/s): `max(N / 5 s, ceil(N / 100) x the
  measured median run)`. No wall time is invented for Managed Agents.
- **Projected**: any N above the measured N. The headline names the exact measured N and model; a 1,000 figure from a
  50-agent run is labelled projected and COMPUTED.
- Haiku 5.5 is close to DeepSeek per token, and the comparison shows it. The caveats on the page: token counts are
  DeepSeek's (Claude may take more or fewer turns), and model quality is not equal.

## Operator prerequisites

- **Pilot, not prod** (`run-v2-pilot.camelai.dev`), with a dedicated operator tenant, until a human says otherwise.
  Pilot and prod share one Cloudflare account, so a large pilot run can affect prod's container capacity: watch prod
  health with `--watch-url`.
- **A funded or internal tenant.** Starter credit covers only the default model; DeepSeek on platform OpenRouter needs
  credit or `billingMode: internal` (or a BYOK OpenRouter key; VM and agent time are still billed).
- **Concurrency.** A tenant's `concurrency_limit` defaults to 250 busy agents (`tenant/runtime.ts`); past it runs get
  `429 concurrency_limit_exceeded` with no server-side queue. 1,000 at once needs an operator to raise it:
  `PATCH /v2/admin/ops/account` with `{ "tenantId": "...", "concurrencyLimit": 1000 }` (`ops-api.ts`). Not needed for
  10 or 50.
- **Cloudflare Containers quota.** 1,000 `standard-1` VMs is about 500 vCPU and 4 TiB of memory. The account quota is
  unverified; check it before a 1,000 run.
- **Cold image pulls** (6 to 13 s for about a quarter of boots in prod) will show in p95 `firstToolMs`. Report it.
- **Model hosts.** v2 sends OpenRouter no host filter (`provider.ignore`/`only`) for DeepSeek; see the PR's follow-up.
  Run 10 on each model before scaling.

## The packages file

`packages-1000.txt` is the top 1,000 npm packages by last-month downloads, pinned to the version that was `latest` when
it was generated (date in its header), without packages over 20 MB unpacked (none were, on 2026-12-06) and without
the old packages whose registry manifest has no `dist.unpackedSize`/`dist.fileCount` (39, listed in the header): they
cannot be graded. Candidates come from `npm-high-impact`'s
most-downloaded list, ranked by `api.npmjs.org` download counts; versions and sizes from `registry.npmjs.org`.
`node generate-packages.mjs` rebuilds it (public reads only; it paces itself under api.npmjs.org's rate limit and
takes several minutes). Commit the result so reruns audit the same workload.
