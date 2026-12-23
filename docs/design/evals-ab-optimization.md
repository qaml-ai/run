# Evals, A/B experiments and agent optimization

Status: **v1 shipped a slice of Phase 1 and offline A/B tests.** It includes versioned eval sets, `exact`, `contains`, `not_contains`, `regex`, `json_match`, `output_schema`, `code` and `llm` graders, eval runs with variants, trials and budgets, per-variant summaries, comparisons within a run, run history and comparison of two runs. Eval data is stored in a per-tenant Durable Object and trials run on swarms. The [live two-arm API](../guides/experiments.md) supports keyed agents and Wilson intervals. Config versions, the broader online design below, the optimizer, the self-improving loop, judge agreement and Promptfoo import remain design only.

camelRun should tell a customer whether a change to an agent makes it better. If it can tell, it can try changes for
them. Four features, each built on the one before:

1. **Evals**: run a config against a set of cases, grade every case, and report success, latency, cost and tokens.
2. **A/B experiments**: split live traffic between config versions, with sticky assignment, guardrails and statistics
   that stay valid when someone stops the test early.
3. **Optimizer** ("DSPy built in"): search over instructions, few-shot examples, tool descriptions, model, thinking,
   sandbox size and outcome iterations against an eval set, under a spend budget. It reports a **Pareto front**, not a
   single winner.
4. **Self-improving agents**: a loop that mines production failures, turns them into eval cases, proposes fixes, checks
   them offline and promotes them through an A/B test with guardrails. A human approves each step by default.

Everything is **multi-objective**. The user states an objective and constraints, for example "maximise success subject
to p90 latency < 30 s and cost < $0.05/run". We report which candidates meet the constraints, how confident we are,
and the trade-off front.

Rules this design keeps:

- **No silent fallbacks.** A judge or proposer model is always named, never substituted. A model without a price
  fails the eval run with `model_cost_unresolved` and never counts as $0. A grader that cannot grade records `error`,
  never pass or fail. A budget that runs out ends the run as `budget_exhausted`, labelled partial.
- **Public repo.** This doc names no tenants, secrets or customer data.
- **Customer content stays inside the tenant's boundary.** Prompts, transcripts, cases, fixtures, judge and proposer
  calls run in the tenant's Durable Objects and R2 prefix and are billed to the tenant. Analytics Engine and ops get
  ids, counts and numbers only, as `agent/followup.ts` already does. We never pool customers' traces or learn across
  tenants.

## 0. What exists today (and what is missing)

| Piece | Where | What it gives us |
| --- | --- | --- |
| Output schema grader | `v2/worker/src/pi/output-grader.ts` | Deterministic JSON parse plus JSON Schema check of the final answer, with opt-in corrective retries (`outputSchemaRetries`, 0–5). The run records `outputGrade` (`valid`, `invalid` or `unchecked`, plus `errors`). |
| Outcome (rubric) grader | `v2/worker/src/pi/outcome-grader.ts`, `pi/run-outcome.ts` | A separate request to the **agent's own model** with `OUTCOME_GRADER_SYSTEM_PROMPT`, returning `satisfied`, `needs_revision` or `failed`. It runs *in-run*: `needs_revision` sends the agent back to work, up to `maxIterations` (default 3, max 20). Evaluations are stored in `runs.outcome_json`. A grader that fails twice fails the run with `outcome_grader_failed`. CMA `user.define_outcome` maps onto it (`compat/anthropic/outcomes.ts`). |
| Implicit regret signal (#1585) | `v2/worker/src/run-followup.ts` (pure classifier), `agent/followup.ts` (AgentDO) | Each finished run is classed as `accepted`, `regretted` (cancelled, steered, correction, re-ask or config edit) or `abandoned` (deleted, or no follow-up within 7 days). Only counts leave the DO, as `run_followup` points. Only tenants in `RUN_FOLLOWUP_TENANT_IDS` (default empty) take part, because processing customers' prompts is not approved beyond that list. |
| Run telemetry | `v2/worker/src/analytics.ts` → Analytics Engine `camelrun_runs_prod` (plus the Pipelines copy, `ANALYTICS_LONG_TERM.md`) | Terminal run events carry `durationMs`, input, output and cache tokens, `costUsd`, `vmMs`, `agentMs`, `toolCallCount`, `filesChangedCount`, `vmBootMs`, `firstToolMs`, `firstTokenMs` and sandbox size. `index1` is the tenant. AE **samples** at volume (`_sample_interval`), so it suits dashboards but not exact statistics. |
| Run history | AgentDO `runs` table (`agent/storage.ts`) | Per run: `prompt`, `text`, `output_json`, `tool_calls_json`, `usage_json` (tokens, `costUsd`, `vmMs`, `agentMs`), `outcome_json`, `output_grade_json`, `origin_json`, `billing_model`, `started_at` and `ended_at`. |
| Definitions | TenantDO `definitions` (`tenant/runtime.ts`), `PUT /v2/definitions/:slug`, TF `camelrun_definition` | One mutable `config_json` per slug. **No version history.** |
| Agent config | AgentDO `config` table, a single row `id = 1` | `PUT /v2/agents/:key` overwrites it. **No version history.** |
| CMA agent versions and deployments (#1534) | `compat/anthropic/routes.ts` (`cma.agent_version`), `compat/anthropic/deployments.ts` | Managed Agents agents are versioned facade documents. A CMA *deployment* binds an agent version, environment, vaults and budget to a cron schedule on `ANTHROPIC_DEPLOYMENT_WORKFLOW`. This is scheduling, not traffic splitting. |
| Durable tasks | `lib/durable-task.ts`, `lib/durable-workflow.ts` | One `DurableWorkflow` class runs on Cloudflare Workflows (camelRun's own deploys) or on `DurableTaskDO` (self-host). Instance ids are deterministic. `step.waitForEvent` is **not** supported on the DO engine (`lib/durable-task-do.ts`); `step.sleep` is. |
| Isolation primitives | `POST /v2/agents/:key/fork`, `/v2/repos`, per-run `spendLimitUsd`, `runLimits` | Copy-on-write workspaces, and hard spend and step caps per run. |

**Gap 1: native config versions.** A/B testing and "propose a new deployment version" both need an immutable,
addressable config. Native agents and definitions have none today; only the CMA facade versions its agents. Phase 0
adds them (§2.1).

**Gap 2: vendor APIs to follow.** None worth copying:

- **Claude Managed Agents** has outcomes (`user.define_outcome` with a markdown rubric, `span.outcome_evaluation_*`
  events), which we already implement. It has no eval-set, experiment or optimization API to be compatible with.
- **OpenAI's hosted Evals API** (`/v1/evals`, with graders `string_check`, `text_similarity`, `label_model`,
  `score_model` and `python`) was deprecated on 2026-06-03, went read-only on 2026-10-31 and **shut down on
  2026-11-30**. OpenAI's migration guide points users to Promptfoo. Agent Builder and reusable prompt objects retired
  on the same schedule.
- So we should **not** build an `/openai/v1/evals` facade. Instead we borrow the grader vocabulary (it is the de
  facto standard) and offer **Promptfoo interop** (§6.5): import a `promptfooconfig.yaml`, and ship a camelRun
  provider so Promptfoo users can evaluate camelRun agents. That is cheap and catches the users OpenAI just displaced.

## 1. Concepts

```
EvalSet (versioned) ──< Case ──< Grader
     │
     └── EvalRun = ConfigVersion × EvalSet@version × trials ──< CaseResult (per trial) ──< GraderResult
                                                          └── Metrics (aggregate, with CIs)
Comparison = EvalRun × EvalRun (paired on cases) + Objective  →  verdict + Pareto front
Experiment = Target (definition | CMA agent) × Arms (ConfigVersion, weight) + Guardrails  →  live metrics, decision
Optimization = Baseline ConfigVersion × SearchSpace × EvalSet splits × Objective × Budget  →  candidates + Pareto front
ImprovePolicy = Definition × mining rules × approval mode  →  Proposals (new cases, candidate versions, experiments)
```

### 1.1 Config versions (Phase 0 prerequisite)

A **config version** is an immutable, content-addressed snapshot of everything that changes agent behaviour:
`model`, `instructions`, `tools` (names, descriptions, schemas, URLs), `mcpServers` (URLs and tool filters; header
values stay sealed and are referenced, never copied), `builtins`, `skills`, `sandbox`, `network`, `runLimits`,
`outcome` defaults, and thinking and temperature once the agent config exposes them.

- Id: `cfgv_<first 16 hex of SHA-256 over the canonical JSON>`. This is the same canonicalisation as
  `canonicalConfig` in `agent/followup.ts` and the skills `contentHash`, so writing the same config twice gives the
  same version.
- Stored in TenantDO (new table `config_versions`, next to `definitions`):
  `(id TEXT PK, definition_slug TEXT NULL, parent_id TEXT NULL, config_json TEXT, created_at, created_by, source TEXT)`.
  `source` is one of `api`, `console`, `terraform`, `optimizer`, `improve` or `cma`. Each definition also gets a
  `current_version` and a `version_seq` (a human-friendly `v1, v2, …`).
- `PUT /v2/definitions/:slug` writes a new version when the content changes, which is idempotent like skills.
  `GET /v2/definitions/:slug/versions` lists them. `POST /v2/definitions/:slug/versions/:v/promote` makes one
  current, and rollback is promoting an older one.
- `PUT /v2/agents/:key` accepts `configVersion: "cfgv_…"` in place of inline fields. Every run records the version it
  ran on (new column `runs.config_version`, plus an AE blob; AE allows 20 blobs and terminal run events use 16).
- CMA agent versions map 1:1 onto config versions (`cma.agent_version` gains a `configVersion` field), so experiments
  and the optimizer work through the Claude facade too.
- `model: "camelrun/default"` is stored as is. An eval run records the **effective** model of every case run, and a
  comparison flags when the two arms resolved `camelrun/default` to different models.

### 1.2 Eval sets and cases

An eval set is a named, versioned collection of cases. Each edit produces a new `version`, so an eval run always
names an exact set version.

```jsonc
// PUT /v2/evals/sets/support-triage
{
  "name": "Support triage",
  "description": "Refunds, order lookups and escalations",
  "splits": { "train": 0.5, "validation": 0.25, "holdout": 0.25, "seed": 7 },  // optional; the optimizer needs it
  "defaults": {
    "graders": [ { "type": "outcome", "rubric": "…", "judge": { "model": "anthropic/claude-sonnet-4.6" } } ],
    "outputSchema": null,
    "tools": { "mode": "deny", "live": ["lookupOrder"], "mocks": "mocks/support.json" }   // see §5.3
  },
  "cases": [
    {
      "id": "refund-duplicate-charge",                 // 1-128 of [A-Za-z0-9_-], unique in the set
      "input": {
        "prompt": "I was charged twice for order 8812, please fix",
        "turns": [ { "prompt": "Yes, refund to the original card" } ],   // optional scripted follow-ups
        "attachments": [ { "fileId": "file_…" } ]                         // optional, from /v2 files
      },
      "workspace": { "repoId": "repo_…", "at": "<commit>", "files": { "orders.csv": "…" } },  // optional seed
      "expected": { "output": { "action": "refund", "orderId": "8812" } },                  // optional
      "graders": [ { "type": "json_match", "path": "$.action", "equals": "refund", "required": true } ],
      "tags": ["refunds"],
      "split": "holdout"                                 // optional: pins a case to a split
    }
  ]
}
```

- Cases up to 64 KiB of JSON each sit in the store (§5.2). Larger fixtures go in the workspace seed (a camelFS repo
  at a commit, forked copy-on-write per trial) or in R2 under the tenant's prefix.
- `POST /v2/evals/sets/:slug/cases/from-run` with `{ agent, runId }` turns a production run into a case. It copies
  the prompt, attachments and the workspace commit at the run's start, and can copy the run's final output as
  `expected` ("this was right"). It is the cheapest way to build a set, and the console's run history
  (`console/web/pages/agent/runs.tsx`) gets an "Add to eval set" button.
- JSONL import (`POST /v2/evals/sets/:slug/import`, `application/x-ndjson`, one case per line) and Promptfoo YAML
  import (§6.5).

### 1.3 Graders

Each grader returns `{ status: "pass" | "fail" | "error", score: 0..1, explanation?, usage?, costUsd? }`.
`required: true` graders gate the case: a case passes when every required grader passes, and its **score** is the
weighted mean of all its graders. A grader `error` makes the case's result `grader_error`, which is neither a pass
nor a fail. The run reports the count, and comparisons use only cases graded in both arms and say how many they
dropped.

| `type` | What it checks | Reuses |
| --- | --- | --- |
| `exact`, `contains`, `regex`, `not_contains` | The final `text` | — |
| `json_match` | `output` at a JSONPath: `equals`, `in`, `range`, or deep-equal to `expected.output` | `parseStructuredAnswer` |
| `output_schema` | Validates against a JSON Schema | `pi/output-grader.ts` `compile` |
| `outcome` | Rubric judged by an LLM after the run. Same prompt and verdict parser as the in-run grader, but **no revision loop**. `judge.model` is required. Use `"agent"` to choose the agent's own model on purpose; it is never implied. | `OUTCOME_GRADER_SYSTEM_PROMPT`, `outcomeGraderPrompt`, `workItems`, `workLog`, `parseVerdict` |
| `score` | An LLM judge that returns a 0–1 score against a rubric, with `passThreshold` | outcome-grader plumbing |
| `pairwise` (comparison only) | A judge picks the better of two arms' answers to the same case, with positions randomised and run in both orders | outcome-grader plumbing |
| `code` | A script run **in the trial's own sandbox** after the agent finishes, such as `pytest -q tests/` or `node check.mjs`. Exit 0 passes; a last stdout line of `{"score":0.7}` sets the score. Workspace files never leave the tenant's VM. | the agent's `bash` builtin path |
| `files` | Path exists, does not exist, content regex, or a `files_changed` count | `files_changed_json`, camelFS reads |
| `trajectory` | Tool calls: `mustCall`, `mustNotCall`, `maxCalls`, `order` | `tool_calls_json` |
| `budget` | `maxCostUsd`, `maxDurationMs`, `maxTokens` per case, which turns a constraint into a per-case check | `usage_json` |
| `human` | Queued for a person. The case stays `pending_label` until labelled. | new label store (§5.2) |

The in-run `outcome` (agent revises until satisfied) is part of the **config**, not a grader: `outcome.maxIterations`
trades success against cost and latency, so the optimizer can search it (§3.1). A case can use both: an in-run
outcome loop, then a post-hoc judge.

**Judge reliability** is measured, not assumed. Any set with `human` labels on cases that also have LLM judges gets a
judge-agreement report (Cohen's κ, and confusion against human labels) in every run. The console warns when κ < 0.6.

### 1.4 Eval runs

An eval run is one config version × one eval set version × `trials` (default 3, max 10) per case. Trials matter
because agent runs are nondeterministic.

```jsonc
// POST /v2/evals/runs
{
  "evalSet": "support-triage", "version": 4,               // version defaults to latest, recorded exactly
  "config": { "configVersion": "cfgv_9f2c…" },             // or { "definition": "support" } (its current version)
                                                           // or { "agent": "key" } (snapshot of its current config)
  "split": "validation",                                   // or "all" (default)
  "trials": 3,
  "maxConcurrency": 8,
  "budget": { "maxSpendUsd": 5.00 },                        // required; see §5.6
  "label": "baseline before tool rewrite",
  "dryRun": false                                          // true: return the estimate only
}
→ 202 { "id": "evr_…", "status": "queued", "estimate": { "runs": 150, "spendUsd": { "p50": 2.10, "p90": 3.40 }, "wallClockMin": 9 } }
```

The status is `queued`, `running`, `completed`, `completed_with_errors`, `budget_exhausted`, `cancelled` or `failed`.
Each `CaseResult` holds `{ caseId, trial, runRef: { agentId, runId }, status: pass | fail | grader_error | infra_error |
pending_label, score, graders: [...], metrics: { durationMs, firstTokenMs, costUsd, inputTokens, outputTokens,
cacheReadTokens, toolCalls, vmMs, agentMs, outcomeIterations, effectiveModel } }`.

`infra_error` covers a provider outage, a 429, or a VM that failed to boot. It is retried at most twice. It is never a
`fail`, so it never counts against the config, and it is always reported.

### 1.5 Comparisons

`POST /v2/evals/compare { "runs": ["evr_a", "evr_b"], "objective": {…} }` returns a paired report on the cases the
two runs share (§2.3), with deltas, CIs, constraint status per run and the Pareto front. The two runs must use the
same set version; otherwise the call fails with `409 eval_set_version_mismatch`. A comparison of more than two runs
gives a matrix and a front.

### 1.6 Experiments (online A/B)

An experiment splits **new conversations** for one target between config versions.

```jsonc
// POST /v2/experiments
{
  "name": "shorter instructions",
  "target": { "definition": "support" },            // or { "cmaAgent": "agent_…" }
  "unit": "conversation",                            // or "user" (see assignment)
  "arms": [
    { "id": "control",   "configVersion": "cfgv_9f2c…", "weight": 90 },
    { "id": "treatment", "configVersion": "cfgv_41ab…", "weight": 10 }
  ],
  "primary": { "metric": "success_rate", "source": "outcome" },     // see §2.1 for sources
  "guardrails": [
    { "metric": "error_rate",       "max": "+2pp" },
    { "metric": "regret_rate",      "max": "+3pp" },
    { "metric": "latency_p90_ms",   "max": 30000 },
    { "metric": "cost_per_run_usd", "max": "+20%" }
  ],
  "alpha": 0.05,
  "minSamplesPerArm": 200,
  "onGuardrailBreach": "stop_arm",                   // or "alert_only"
  "endsAt": "2027-01-15T00:00:00Z"
}
```

**Where assignment happens.** A keyed agent is a conversation. Its config is resolved once, when the agent is
created: `PUT /v2/agents/:key` with `definition`, a channel creating its per-conversation agent, Hosted MCP
`upsert_agent`, or CMA `POST /v1/sessions` with an unpinned agent. At that point, if the target has a running
experiment:

```
bucket = uint32(SHA-256(experimentId ‖ assignmentKey)[0..4]) mod 10_000
arm    = first arm whose cumulative weight × 100 > bucket
```

- `assignmentKey` is the agent key (unit `conversation`), or for unit `user` the first available of: the
  `X-CamelRun-Assignment-Key` header, the channel origin's user id, or the CMA session's `metadata.user_id`. A request
  for unit `user` without one gets `400 assignment_key_required`; it never falls back to the conversation.
- The agent stores `{ experimentId, arm, configVersion }` and keeps that config for its life, which makes assignment
  sticky. Hashing means no assignment table, and the same user lands in the same arm everywhere.
- Changing weights only moves buckets at the edge (a 10 → 20 ramp keeps everyone already in treatment there).
- An explicit `configVersion` or inline config on the request **opts out**: the agent is not in the experiment, and
  the response says `experiment: null`.
- One running experiment per target. A second gets `409 experiment_conflict`.

**Not covered**: long-lived agents that serve one customer forever (one key, thousands of runs). They cannot be split
per conversation without changing config mid-history. Open question 4.

### 1.7 Optimizations and improve policies

These are covered in §3 and §4.

## 2. Metrics, objectives and statistics

### 2.1 Metric catalogue

All metrics are per run (a case trial offline, a run online) and aggregated per config or arm.

| Metric | Definition | Offline source | Online source |
| --- | --- | --- | --- |
| `success_rate` | Share of graded runs that pass | graders | `source`: `outcome` (in-run evaluations), `output_schema` (`outputGrade.valid`), `feedback` (§6.1), `judge` (sampled online judge, §2.5) |
| `score_mean` | Mean grader score | graders | judge |
| `acceptance_rate` | accepted ÷ (accepted + regretted) | — | `run_followup` class (allowlisted tenants only) |
| `regret_rate`, `abandon_rate` | Share regretted, or abandoned | — | `run_followup` |
| `error_rate` | Runs ending `failed`, excluding `infra_error` | run status | run status |
| `latency_p50_ms`, `latency_p90_ms` | Task completion time: run start → `ended_at`, including outcome revisions and scripted turns, excluding queue wait | `durationMs` | `durationMs` |
| `first_token_ms_p50` | Time to first token | `firstTokenMs` | same |
| `cost_per_run_usd` | Model tokens (platform price, or catalog list price for BYOK runs so arms compare) + agent time + VM, **excluding** eval-only judge cost | `usage_json.costUsd` + agent-time charge | same |
| `tokens_in`, `tokens_out`, `tokens_cache_read` | Sums per run | `usage_json` | same |
| `tool_calls` | Count per run | `tool_calls_json` | `toolCallCount` |
| `vm_ms`, `agent_ms` | Sandbox and running time | `usage_json` | same |
| `outcome_iterations` | In-run revisions used | `outcome_json` | same |
| `pass_all_trials` | Share of cases where every trial passed (reliability, pass^k) | graders | — |

Judge, code-grader and proposer costs are reported separately, under `evalCostUsd`. They are real spend, billed to
the tenant, but they are not a property of the agent.

### 2.2 Objectives and constraints

The canonical form is JSON, and the CLI and console accept a one-line shorthand that compiles to it:

```jsonc
{
  "maximize": "success_rate",                 // or "minimize": "cost_per_run_usd"
  "subjectTo": [
    { "metric": "latency_p90_ms",   "lt": 30000 },
    { "metric": "cost_per_run_usd", "lt": 0.05 }
  ],
  "tieBreak": ["cost_per_run_usd", "latency_p50_ms"],
  "paretoAxes": ["success_rate", "cost_per_run_usd", "latency_p90_ms"],   // default: primary + constrained metrics
  "confidence": 0.95
}
// shorthand: "maximize success_rate subject to latency_p90_ms < 30s, cost_per_run_usd < $0.05"
```

A weighted form is also accepted, for users who want a single score:
`{ "weighted": { "success_rate": 1.0, "cost_per_run_usd": -0.5, "latency_p90_ms": -0.2 }, "normalize": "baseline" }`.
Each metric is divided by the baseline's value first, so the weights have no units. Lexicographic constraints come
first, and we recommend them: weights are hard to set, and they hide trade-offs.

**Constraint status** uses the CI, not the point estimate:

- `met`: the CI's upper bound is below the limit.
- `likely`: the point estimate is below the limit, but the CI crosses it.
- `violated`: anything else.

A quantile constraint is checked as a proportion: `latency_p90_ms < 30000` ⇔ `P(duration > 30 s) < 0.10`. We test
that proportion directly, which gives exact binomial CIs and makes it usable in sequential tests (§2.4).

### 2.3 Offline statistics (eval runs and comparisons)

- **Paired by case.** Both configs run the same cases, so we compare per-case differences (mean over trials). That
  removes between-case variance, which dominates in agent evals.
- **Success**: a paired bootstrap CI (10,000 resamples over cases) for the difference in success rate, plus an exact
  McNemar test when trials = 1.
- **Latency quantiles**: a paired bootstrap CI for the difference in p50 and p90.
- **Cost and tokens**: a paired bootstrap of the mean difference. Ratios are reported as a percentage with a CI.
- **Honest power statement in every report.** For example: "with 60 cases × 3 trials, this comparison can detect a
  success difference of about ±12 pp at 95%." A set that cannot separate the configs says so, instead of declaring a
  winner. The minimum detectable effect is computed from the observed paired variance.
- **Multiple comparisons**: when one report compares more than two configs, or the optimizer compares many
  candidates, CIs are Holm-adjusted for the family. The optimizer also reports on a **holdout** it never saw (§3.4).

### 2.4 Online statistics (experiments): sequential and safe to stop early

People look at A/B dashboards every day. Fixed-horizon p-values become wrong when they do. We use **always-valid
inference**: the mixture sequential probability ratio test (mSPRT, as in Johari et al., "Always Valid Inference", and
the Optimizely stats engine) for differences in proportions and means. It gives confidence sequences that hold at
every look, so stopping as soon as the interval excludes zero keeps the error rate at α.

- **Primary metric**: two-sided mSPRT on the difference in `success_rate` (or the chosen metric). Mixing variance
  τ² is set from `minDetectableEffect` (default 5 pp).
- **Guardrails**: one-sided tests ("treatment is worse by more than the margin"), each at α/k (Bonferroni over k
  guardrails), checked on every observation batch (every 15 min). A breach with `onGuardrailBreach: "stop_arm"` sets
  the arm's weight to 0 at once. New conversations go to control; existing ones stay (sticky) unless `drain: true`.
- **p90 latency** guardrail: the proportion test from §2.2 (`P(duration > limit)`).
- **Implicit signals lag.** `abandoned` needs 7 days (`TERMINAL_AFTER_MS`), and `regretted` needs a next run. A run
  enters an implicit metric only once it is classed. The dashboard shows "classified / total" per arm, and
  `regret_rate` decisions wait for 80% classification.
- **Sample size planner**, shown before start. For proportions:
  `n per arm ≈ 2 (z₁₋α/₂ + z₁₋β)² p(1−p) / δ²`. Baseline 70% success, δ = 5 pp, α = 0.05 and power 0.8 give
  **≈ 1,320 graded runs per arm**. mSPRT needs about 1.3–2× a fixed-horizon test's samples in exchange for early
  stopping. The planner divides by the target's observed daily graded-run volume and says "≈ N days". Below
  ~100 graded runs a day, it recommends offline evals instead (riskiest assumption, §7).
- **Sample ratio mismatch** check (χ² on observed versus configured split, p < 0.001) flags assignment bugs. Stats
  for that experiment are frozen until someone acknowledges it.

### 2.5 Online judge (optional)

The primary metric can be a sampled online judge: `{ "metric": "success_rate", "source": "judge", "sampleRate": 0.1,
"grader": { "type": "outcome", "rubric": "…", "judge": { "model": "…" } } }`. It runs post-hoc on a sample of
finished runs, in the AgentDO, billed to the tenant as `evalCostUsd`, and stores only the verdict outside the DO.
This is the best success signal for tenants without explicit feedback or the regret allowlist.

### 2.6 Pareto reporting

For a set of configs (two compared runs, experiment arms, optimizer candidates):

1. Point estimates on `paretoAxes`, oriented so larger is better.
2. A config is on the **front** if no other config is at least as good on every axis and better on one.
3. Each front member is marked **robust** if no other config dominates it with ≥ 1 − α confidence (pairwise
   bootstrap). Front members that are only dominated within noise are shown hollow.
4. A **recommendation** for the user's objective: the feasible config (all constraints `met`, else `likely`) with the
   best primary metric, with the tie-break applied. "No feasible config" is a valid answer, and the report shows
   the nearest miss.

The report's JSON is `{ axes, points: [{ configVersion, metrics: {m: {est, lo, hi}}, feasible, onFront, robust }],
recommendation, power }`. The console draws it as a scatter (success against cost, colour = p90 latency) with the
front as a step line.

## 3. The optimizer (DSPy-style)

### 3.1 What is optimisable

The search space is an **allowlist**. Security-relevant fields are never touched (§4.3).

| Knob | Kind | Notes |
| --- | --- | --- |
| `instructions` | text, proposed | The main lever. Candidates come from the proposer (§3.2). Regions marked `<!-- camelrun:locked -->…<!-- /camelrun:locked -->` are kept byte-for-byte. |
| Few-shot examples | subset of a pool | Rendered into an `<examples>` block of the instructions. Each demo is compressed to input, a tool-call outline and the final answer, not the full trace. `k ∈ {0, 2, 4, 8}`. |
| Tool descriptions | text, proposed | Only `description` (and parameter descriptions) of custom, webhook and MCP tools. Names, schemas, URLs and approval flags are fixed. |
| `model` | discrete | A user-provided list. Every entry must resolve to a price, or the optimization is refused up front. |
| Thinking budget | discrete | `off`, `low`, `medium`, `high`, once the agent config exposes it (in progress elsewhere). |
| `temperature` | discrete | Where the provider honours it. |
| `sandbox.instanceType` | discrete | Named sizes `standard-1` … `standard-4` or explicit custom resource combinations. Trades VM cost against latency. |
| `outcome.maxIterations` | discrete | `0` (no in-run loop) … `5`. The in-run outcome loop trades cost and latency against success. |
| `runLimits.maxResponses` | discrete | Caps runaway runs. |

### 3.2 Search strategies

Optimizing whole agentic runs is expensive (a trial is minutes and cents, not a single LLM call). The design
therefore leans on **cheap signals first, expensive evaluation last**.

1. **Bootstrapped few-shot** (DSPy `BootstrapFewShot`). Run the baseline on `train`. Trials that pass every required
   grader become the demo pool. With the improve policy on, production runs that are `accepted` and graded `pass` or
   `satisfied` can join it, inside the tenant only. Candidate demo sets are drawn by stratified sampling over case
   tags.
2. **Instruction proposals** (MIPROv2-style grounding, GEPA-style reflection). A **proposer model** (named in the
   request, never implied) receives the current instructions, the tool list, a summary of the train set, and a
   sample of **failing trajectories with their grader explanations**. The outcome grader's explanations, which list
   each unmet criterion, are exactly the natural-language feedback GEPA uses. It proposes N edited instructions,
   each with a one-line rationale. Reflection is per failure cluster (§4.1), so proposals target concrete failure
   modes instead of rewriting blindly. Each new candidate is a child of the parent it edits, so lineage is kept.
3. **Discrete search** over model, thinking, temperature, sandbox, iterations and few-shot k: **successive halving
   on minibatches**. Each round evaluates candidates on a random minibatch of `validation` cases (one trial). The
   best third by **Pareto rank and crowding** (NSGA-II style, so the front stays spread out instead of collapsing
   to one scalar) goes on with a doubled minibatch, until the full validation split with full trials. Thompson
   sampling over the posterior success rate of each discrete arm decides which untried combinations enter the next
   round.
4. **GEPA-style Pareto candidate pool.** A candidate that is best on *some* case subset (even if not on average)
   stays in the parent pool for mutation. That keeps diversity, which matters when failures are heterogeneous.

Rounds alternate: propose text (2) → evaluate on a minibatch (3) → keep the front (4) → reflect on the front's
failures (2) → … until the budget or `maxRounds` runs out, or two rounds bring no front improvement.

### 3.3 Budget controls

```jsonc
"budget": {
  "maxSpendUsd": 40,         // required. Covers agent runs + judges + proposer. Hard stop.
  "maxRuns": 1500,           // optional. Case trials across all candidates.
  "maxCandidates": 40,       // optional
  "maxHours": 12,            // optional wall clock
  "perRunSpendLimitUsd": 0.5 // optional. Passed as spendLimitUsd to every trial, so a runaway trial is capped.
}
```

- **Pre-flight estimate** (`dryRun: true`). The baseline's measured cost per case (from a quick 10-case probe, or
  from its last eval run) × planned evaluations. The response gives p50 and p90 spend and says which budget binds
  first. Starting needs the estimate's p90 ≤ `maxSpendUsd`, unless `acceptEstimateOverBudget: true`.
- **Running spend is metered from the trials' own usage**, the same numbers billing uses. Before every batch the
  orchestrator reserves `perRunSpendLimitUsd × batch size`, and refuses a batch that would cross the budget. The
  optimization ends `budget_exhausted` with whatever front it has, marked partial.
- The tenant's monthly cap and credit checks apply to every trial exactly as to production runs (no special path).

### 3.4 Output

```jsonc
GET /v2/optimizations/opt_…
{
  "status": "completed",
  "baseline": "cfgv_9f2c…",
  "candidates": [ { "id": "cand_07", "configVersion": "cfgv_d1e0…", "parent": "cand_03",
                    "diff": { "instructions": "<unified diff>", "model": ["anthropic/claude-sonnet-4.6", "anthropic/claude-haiku-4.5"] },
                    "rationale": "Adds an explicit refund-eligibility check; failures 3, 9, 14 skipped it",
                    "validation": { /* metrics with CIs */ }, "onFront": true } ],
  "front": ["cand_07", "cand_12", "baseline"],
  "holdout": { /* the front re-evaluated on the holdout split, full trials: the numbers to trust */ },
  "recommendation": "cand_07",
  "spend": { "agentRunsUsd": 31.20, "judgesUsd": 2.10, "proposerUsd": 0.85 }
}
```

- Every candidate is a real **config version** with `source: "optimizer"`, not promoted. The baseline remains
  current.
- **Overfitting guard**: candidates are selected on `train`/`validation` and reported on `holdout`, which the
  optimizer never saw. When holdout success falls more than the CI below validation, the report says "selection bias
  likely".
- `POST /v2/optimizations/:id/candidates/:cand/accept` with `{ "as": "promote" | "experiment", experiment?: {…} }`.
  The default is to do nothing until a human clicks.
- **Nothing auto-deploys** unless the optimization was created with `autoPromote` (§4.2), and even then only through
  an experiment with guardrails, never straight to 100%.

## 4. Self-improving agents

### 4.1 The loop

An **improve policy** on a definition (or CMA agent) runs a daily `improve_cycle` durable task:

```
mine → cluster → curate cases → propose fixes → evaluate offline → (approve) → experiment → (decide) → promote | rollback
```

1. **Mine** (inside the target's AgentDOs, like `agent/followup.ts`). Select runs since the last cycle that are
   `failed` (non-infra), `regretted`, `outcome` `max_iterations_reached` or `failed`, `outputGrade.invalid`,
   negative `feedback` (§6.1), or below threshold on the online judge. Each AgentDO returns **only run ids and signal
   flags** to the orchestrator. Content is read later only by the tenant-scoped steps that need it.
2. **Cluster.** A tenant-billed model call summarises each mined run's failure in one line, from the prompt, the
   final answer, grader explanations and the customer's correction prompt where one exists. It then groups the lines
   into failure modes ("doesn't check refund window", "times out on large CSVs"). The output stays in the tenant's
   store.
3. **Curate.** For each cluster, propose new eval cases with `cases/from-run`. The expected outcome is drafted from
   the customer's correction ("no, refund to store credit" → rubric criterion) and is **marked `draft`**. Drafts sit
   in a review queue; a person accepts, edits or rejects each one. Only accepted cases join the set. This is the
   default and, we think, permanent: auto-labelled cases poison the eval set.
4. **Propose.** Run the optimizer (§3) with the proposer focused on the open clusters, using the improved eval set:
   the existing cases are the regression suite, and the new cases are the target. A candidate must not regress the
   existing set beyond `regressionTolerance` (default: no significant drop on any tag).
5. **Approve** (default `human`). The proposal shows the diff, the clusters it targets, offline metrics with CIs and
   the Pareto position.
6. **Experiment** at `startWeight` (default 5%) with guardrails, ramping on a schedule (5 → 20 → 50) only while no
   guardrail fires and the primary metric's CI does not show harm.
7. **Decide.** When the primary metric's confidence sequence excludes zero in favour, propose promotion (`human`
   default). On a guardrail breach, stop the arm (automatic) and notify.

### 4.2 Policy shape

```jsonc
// PUT /v2/definitions/support/improve
{
  "enabled": true,
  "evalSet": "support-triage",
  "objective": { /* §2.2 */ },
  "mine": { "signals": ["failed", "regretted", "outcome_unmet", "negative_feedback"], "maxRunsPerCycle": 200 },
  "proposer": { "model": "anthropic/claude-opus-4.7" },
  "budget": { "maxSpendUsdPerCycle": 10, "maxSpendUsdPerMonth": 100 },
  "approval": { "cases": "human", "experiment": "human", "promote": "human" },   // each may be "auto" (§4.3)
  "experiment": { "startWeight": 5, "ramp": [5, 20, 50], "guardrails": [ /* §1.6 */ ] },
  "notify": { "webhook": true, "email": ["owner"] }
}
```

### 4.3 Safety rails

- **Consent gate.** Mining reads customers' prompts and transcripts. Today, processing prompts for signals is
  approved only for `RUN_FOLLOWUP_TENANT_IDS`. Improve policies need an explicit tenant-level opt-in (an account
  setting, with terms text) **and** the operator allowlist until legal signs off. Without both, `PUT …/improve`
  answers `403 improve_not_enabled`.
- **Allowlisted knobs only** (§3.1). The optimizer and the improve loop can never change `tools` URLs or schemas,
  `mcpServers`, `builtins`, `network`, `approvalRequired`, `skills`, secrets, key scopes, `spendLimitUsd` or
  `delegateRoster`. A candidate whose diff touches anything outside the allowlist is rejected by the version writer
  with `400 optimizer_field_not_allowed`. That check sits in the writer, not only in the proposer prompt.
- **Prompt-injection defence.** Production traces contain untrusted text (tool results, web pages, user messages)
  that will reach the proposer, and the proposer's output becomes the agent's system prompt. The defences:
  - Traces are passed as quoted data, with an explicit instruction-hierarchy system prompt.
  - Every instruction diff goes through a **lint**: new URLs, emails, phone numbers, code blocks that call tools,
    phrases that widen permissions ("ignore previous", "you may send", "always approve"), and removed locked regions.
  - Any lint hit forces `human` approval, even under `auto`.
  - A diff larger than `maxDiffChars` (default 2,000) forces `human`.
- **`auto` is narrow.** `approval.experiment: "auto"` is allowed only with guardrails, `startWeight ≤ 10`, the offline
  gate passed on holdout, and a clean lint. `approval.promote: "auto"` additionally needs the primary metric to be
  significantly better, with all guardrails met on ≥ `minSamplesPerArm`. At most **one promotion per definition per
  7 days**.
- **Rollback.** Promotion only moves `current_version`, so rolling back is a single
  `POST …/versions/:previous/promote`. The console shows it next to every change. Any guardrail breach in the 7 days
  after an auto-promotion rolls back automatically and pauses the policy.
- **Audit.** Every proposal, approval, promotion and rollback is an event with actor (`user`, `optimizer` or
  `improve`), evidence (run ids, cluster ids) and config-version ids. It is retained for 1 year and visible in the
  console.
- **Spend.** Per-cycle and per-month caps. The loop pauses with `budget_exhausted` and never borrows from the next
  period.
- **Kill switch.** An operator setting, `IMPROVE_LOOP_ENABLED` (default off), plus per-tenant disable.

## 5. Architecture on Cloudflare

### 5.1 Components

```
Worker routes  /v2/evals/*  /v2/experiments/*  /v2/optimizations/*  /v2/definitions/:slug/{versions,improve}
      │
      ├─ TenantDO ── config_versions, definitions.current_version, experiments (routing table: hot path)
      │
      ├─ EvalDO (one per tenant: idFromName("evals:" + tenantId))
      │     eval_sets, eval_cases, eval_runs, case_results, grader_results, labels,
      │     experiment_observations, optimizations, candidates, improve_proposals, audit
      │
      ├─ Durable tasks (lib/durable-task.ts): eval_run, eval_case, optimization, improve_cycle, experiment_monitor
      │     (Cloudflare Workflows in production; DurableTaskDO on self-host; same classes)
      │
      ├─ AgentDO (ephemeral eval agents, key prefix "evl_") ── runs, transcripts, workspace VM
      │
      ├─ R2 (tenant prefix evals/<tenantId>/…) ── large fixtures, mocks, report JSON, exports
      │
      └─ Analytics Engine camelrun_runs_prod ── per-run points with config_version and experiment arm (dashboards);
                                              new eval_run_* points (counts and timing only)
```

**Why a new `EvalDO`, and not TenantDO.** TenantDO sits on every request's admission path (keys, billing, the
monthly cap). Eval data is bulky (thousands of cases and results) and written in bursts by eval workflows. Keeping it
in its own object means an eval run never adds latency to production admission. Only the small experiment routing
table, which is read when an agent is created, lives in TenantDO.

**Why exact observations in EvalDO, not Analytics Engine.** AE samples at volume, and A/B decisions need exact
counts. When a run in an experiment settles, the AgentDO writes a counts-only observation
(`{ runId, experimentId, arm, status, durationMs, costUsd, tokens, toolCalls, outcomeResult, outputGradeStatus }`) to
the EvalDO, through the existing settlement outbox (`pi/settlement-outbox.ts`), so it is at-least-once and idempotent
on `runId`. The regret class and feedback arrive later as updates keyed by the same `runId`.

### 5.2 Storage (EvalDO SQLite)

```sql
CREATE TABLE eval_sets      (slug TEXT PRIMARY KEY, name TEXT, description TEXT, version INTEGER NOT NULL,
                             content_hash TEXT NOT NULL, defaults_json TEXT, splits_json TEXT,
                             created_at INTEGER, updated_at INTEGER, deleted_at INTEGER);
CREATE TABLE eval_cases     (set_slug TEXT, case_id TEXT, version_added INTEGER, version_removed INTEGER,
                             case_json TEXT NOT NULL, split TEXT, tags_json TEXT, status TEXT DEFAULT 'active', -- or 'draft'
                             PRIMARY KEY (set_slug, case_id, version_added));
CREATE TABLE eval_runs      (id TEXT PRIMARY KEY, set_slug TEXT, set_version INTEGER, config_version TEXT,
                             split TEXT, trials INTEGER, status TEXT, budget_json TEXT, spend_json TEXT,
                             metrics_json TEXT, label TEXT, optimization_id TEXT, created_by TEXT,
                             created_at INTEGER, ended_at INTEGER, error_json TEXT);
CREATE TABLE case_results   (eval_run_id TEXT, case_id TEXT, trial INTEGER, agent_id TEXT, run_id TEXT,
                             status TEXT, score REAL, metrics_json TEXT, graders_json TEXT, attempts INTEGER,
                             PRIMARY KEY (eval_run_id, case_id, trial));
CREATE TABLE labels         (eval_run_id TEXT, case_id TEXT, trial INTEGER, grader_id TEXT, labeller TEXT,
                             status TEXT, score REAL, note TEXT, created_at INTEGER);
CREATE TABLE experiment_observations (experiment_id TEXT, arm TEXT, run_id TEXT PRIMARY KEY, agent_id TEXT,
                             ended_at INTEGER, status TEXT, duration_ms REAL, cost_usd REAL, tokens_in REAL,
                             tokens_out REAL, tool_calls REAL, success INTEGER NULL, followup_class TEXT NULL,
                             feedback REAL NULL);
CREATE TABLE optimizations  (id TEXT PRIMARY KEY, request_json TEXT, status TEXT, state_json TEXT, spend_json TEXT,
                             created_at INTEGER, ended_at INTEGER);
CREATE TABLE candidates     (id TEXT PRIMARY KEY, optimization_id TEXT, parent_id TEXT, config_version TEXT,
                             rationale TEXT, metrics_json TEXT, on_front INTEGER, round INTEGER);
CREATE TABLE improve_proposals (id TEXT PRIMARY KEY, definition_slug TEXT, kind TEXT, payload_json TEXT,
                             status TEXT, evidence_json TEXT, decided_by TEXT, created_at INTEGER, decided_at INTEGER);
CREATE TABLE audit          (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, actor TEXT, action TEXT,
                             subject TEXT, detail_json TEXT);
```

Results reference transcripts (`agent_id`, `run_id`) rather than copying them. Eval agents are kept for
`evalRetentionDays` (default 30) so a person can open any trial's full transcript in the console. After that, the
`eval_retention` sweep deletes them through `AGENT_DELETION_WORKFLOW`, and the result rows keep their metrics and
grader verdicts.

### 5.3 Isolation of eval runs from production

Each trial runs on its own **ephemeral keyed agent**, `evl_<evalRunId>_<caseId>_<trial>`, created from the config
version:

- **Workspace**: a copy-on-write fork of the case's seed repo at its commit, or an empty repo plus `files`. Never the
  production agent's live branch.
- **Memory stores and volumes** (CMA): mounted read-only, or copied, at the case's snapshot. Write-back is off.
- **Side-effecting tools**: `tools.mode` defaults to **`deny`** for webhook, custom and MCP tools. The model sees the
  tool, but a call returns a tool error, `"disabled in evals"`, which the trajectory grader can still assert on.
  `live: [...]` allows named tools against their real endpoints, which the user explicitly accepts. `mocks` replays
  recorded responses matched on tool name plus an argument JSONPath. An unmatched call returns
  `mock_not_found` as a tool error, never a made-up result. Builtins (`files`, `bash`, `codemode`, `web_fetch`,
  `web_search`) run normally inside the eval agent's own sandbox and network policy.
- **Off for eval agents**: schedules, monitors, channels (no outbound messages), dreaming, app webhooks (unless the
  set opts in), `run_followup` classification, customer-health and new-customer analytics, and the `GET /v2/agents`
  listing and counts (filtered by prefix, the way `cma_` and `ch_…_console-test_` are handled).
- **`delegate` and `spawn_agent`** children inherit the `evl_` scope and are deleted with their parent.
- **Run origin** is `origin_json.kind = "eval"` with `{ evalRunId, caseId, trial }`, so every downstream reader can
  tell eval runs apart.

### 5.4 Execution (durable tasks)

New `DURABLE_TASKS` entries, each a Worker binding on Cloudflare (`EVAL_RUN_WORKFLOW`, `EVAL_CASE_WORKFLOW`,
`OPTIMIZATION_WORKFLOW`, `IMPROVE_CYCLE_WORKFLOW`, `EXPERIMENT_MONITOR_WORKFLOW`) and `DurableTaskDO` on self-host.
A deployment without the binding answers `503 workflows_not_configured`, as #1534 does.

**`eval_run`** (instance `evr-<tenant>-<evalRunId>`):

1. Freeze the inputs: the set version and case list, the config version and the estimate. Store them in the
   EvalDO.
2. Loop over case trials in **waves** of `maxConcurrency`. For each trial, start the child `eval_case` instance,
   `evc-<evalRunId>-<caseId>-<trial>`, which is idempotent by id. Then `step.sleep` with backoff (5 s → 60 s) and poll
   the children's results in one step per wave. Polling instead of `waitForEvent` keeps one code path on both
   engines, since the DO engine refuses `waitForEvent`.
3. Before each wave, check the budget against the spend recorded so far plus the reserve for this wave. Stop with
   `budget_exhausted` if they would cross it.
4. Aggregate the metrics and CIs, write `metrics_json`, write the R2 report, and emit the `eval_run.completed`
   webhook and an AE point.

Child instances keep the parent's step count proportional to waves, not cases, which stays within the Workflows
steps-per-instance limit. The current limit needs confirming (§7).

**`eval_case`** (one trial):

1. Create the eval agent (create-only `PUT`, with `If-None-Match: *`, so a retry finds the same agent) and seed its
   workspace.
2. Start the run with `idempotencyKey = evc id`, `spendLimitUsd = perRunSpendLimitUsd`, `whileRunning: "queue"` and
   any scripted `turns`.
3. Poll the run's status (`step.sleep`) until it ends.
4. Grade it. Deterministic graders are in-step. LLM judges are steps that make tenant-billed model calls. `code`
   graders execute in the eval agent's VM.
5. Write the `case_result`. On `infra_error`, the parent retries with a new trial attempt, at most twice.

### 5.5 Concurrency

- Per eval run: `maxConcurrency`, default 4, capped by usage tier (Free 2, Tier 1 8, Tier 2+ 32, operator-tunable
  `EVAL_MAX_CONCURRENCY`).
- Per tenant: concurrent eval trials across all eval runs and optimizations are capped at the same tier cap, so a
  big optimization cannot crowd out production runs and VMs. Production admission is never throttled because of
  evals.
- Provider rate limits: a trial's 429 is `infra_error` (retried with backoff). If more than 20% of a wave hits 429,
  the run halves its concurrency for the next wave and records that it did.
- Optimizations run one round's evaluations as one `eval_run` per candidate. They share the tenant cap.

### 5.6 Cost attribution and billing

- Eval trials are ordinary runs and are billed as such: model tokens (platform price, or the customer's provider
  under BYOK), **agent time at $0.05 per running hour**, and VM compute. BYOK accounts need credit or infra credit to
  start, as today.
- Judge and proposer calls are model calls billed to the tenant at the same prices, attributed to the eval run or
  optimization.
- Ledger entries carry `source: "eval" | "optimization" | "improve" | "experiment_judge"` and the object id.
  `GET /v2/billing` usage is filterable by source. `GET /v2/evals/runs/:id` and `GET /v2/optimizations/:id` show
  `spend` split into agent runs, judges and proposer.
- Experiments cost nothing extra beyond any online judge, because the traffic is production traffic.
- Whether to add a platform fee on optimizer compute (for example 10% of its spend) is open question 2. The cost
  basis is the same as agent time: DO and Workflow invocations are small next to the model calls.

## 6. Surface

### 6.1 REST (in `v2/docs/API_V2.md` conventions)

All routes take a tenant API key. Lists page with `?limit=` (1–200) and an opaque `?cursor=` / `nextCursor`. Errors
are `{ error: { code, message } }` with named codes. Creates accept `Idempotency-Key`, and upserts accept
`If-None-Match: *`.

```
# Config versions (Phase 0)
GET    /v2/definitions/:slug/versions                    → { versions: [{ id, seq, createdAt, source, current }], nextCursor }
GET    /v2/definitions/:slug/versions/:idOrSeq           → { id, seq, config, parent, source, createdAt }
POST   /v2/definitions/:slug/versions/:idOrSeq/promote   → { current: id, previous: id }
PUT    /v2/agents/:key   { configVersion: "cfgv_…" }      (new field)

# Eval sets and cases
PUT    /v2/evals/sets/:slug                              upsert (versioned, contentHash)
GET    /v2/evals/sets  ·  GET /v2/evals/sets/:slug?version=  ·  DELETE /v2/evals/sets/:slug
POST   /v2/evals/sets/:slug/cases                        { cases: [...] } append (≤ 500 per call) → new version
GET    /v2/evals/sets/:slug/cases?version=&split=&tag=&status=
PATCH  /v2/evals/sets/:slug/cases/:caseId · DELETE …/cases/:caseId
POST   /v2/evals/sets/:slug/cases/from-run               { agent, runId, expectedFromOutput?: bool }
POST   /v2/evals/sets/:slug/import                       application/x-ndjson | promptfoo YAML (?format=promptfoo)
GET    /v2/evals/sets/:slug/export?format=jsonl|promptfoo

# Eval runs and comparisons
POST   /v2/evals/runs                                    → 202 { id, status, estimate }
GET    /v2/evals/runs?set=&config=  ·  GET /v2/evals/runs/:id
GET    /v2/evals/runs/:id/results?status=&cursor=
POST   /v2/evals/runs/:id/cancel
GET    /v2/evals/runs/:id/events                         SSE progress (case_started, case_graded, run_completed)
POST   /v2/evals/compare                                 { runs: [..], objective } → report (§2.6)
GET    /v2/evals/labels?status=pending                   human-label queue
POST   /v2/evals/runs/:id/results/:caseId/:trial/labels  { graderId, status, score?, note? }

# Experiments
POST   /v2/experiments  ·  GET /v2/experiments  ·  GET /v2/experiments/:id
PATCH  /v2/experiments/:id                               { arms[].weight, endsAt, guardrails } (audited)
POST   /v2/experiments/:id/stop                          { drain?: bool }
POST   /v2/experiments/:id/promote                       { arm } → definition current_version = arm's version
GET    /v2/experiments/:id/results                       per-arm metrics, confidence sequences, guardrails, SRM
POST   /v2/experiments/plan                              { target, primary, mde, alpha, power } → samples, days

# Explicit feedback (an online success signal for any tenant)
POST   /v2/agents/:idOrKey/runs/:runId/feedback          { score: -1|0|1 | 0..1, label?, note? }

# Optimizations
POST   /v2/optimizations                                 { baseline, evalSet, space, objective, budget, proposer, dryRun? }
GET    /v2/optimizations/:id  ·  GET /v2/optimizations/:id/candidates
POST   /v2/optimizations/:id/cancel
POST   /v2/optimizations/:id/candidates/:cand/accept     { as: "promote" | "experiment", experiment? }

# Self-improving
PUT    /v2/definitions/:slug/improve  ·  GET …/improve  ·  DELETE …/improve
GET    /v2/improve/proposals?definition=&status=
POST   /v2/improve/proposals/:id/approve  ·  POST …/reject { reason }
```

Error codes include `eval_set_not_found`, `eval_set_version_mismatch`, `config_version_not_found`,
`judge_model_required`, `proposer_model_required`, `model_cost_unresolved`, `eval_budget_required`,
`estimate_over_budget`, `experiment_conflict`, `assignment_key_required`, `optimizer_field_not_allowed`,
`improve_not_enabled` and `workflows_not_configured`.

Webhooks (existing `/v2/webhooks` delivery): `eval_run.completed`, `experiment.guardrail_breached`,
`experiment.decided`, `experiment.srm_detected`, `optimization.completed`, `improve.proposal_ready`,
`config_version.promoted`.

Hosted MCP gains `run_eval`, `get_eval_run` and `compare_eval_runs`, so a coding agent can run the eval gate itself.

### 6.2 Console

New pages in `console/web/pages/` (React SPA):

- `evals.tsx`: sets list, a case table (inline edit, tags, splits, the draft review queue) and import.
- `eval-run.tsx`: live progress, a per-case × trial grid (pass, fail or error with grader explanations), a link to
  each trial's transcript (the existing agent chat view, read-only), and metric tiles (success with CI, p50 and p90
  latency, cost, tokens).
- `eval-compare.tsx`: a side-by-side diff of the two configs, per-case flips (pass→fail highlighted), and the Pareto
  scatter.
- `experiments.tsx`: arms and weights, confidence-sequence charts over time, guardrail status, SRM banner, and
  stop, ramp and promote buttons.
- `optimizations.tsx`: the budget meter, rounds, a candidate table with instruction diffs and rationale, the front
  chart, holdout numbers, and accept.
- The improve inbox (in `definitions.tsx`): proposals with evidence runs, diff, lint findings, and approve or reject.
- `agent/runs.tsx`: an "Add to eval set" action, plus thumbs up or down (feedback).
- `usage.tsx` and `billing.tsx`: spend by source (eval, optimization, improve).

### 6.3 SDK and CLI

- TypeScript (`v2/sdk/src`) and Python (`v2/sdk-python`): `client.evals.sets.upsert/list/get/importJsonl`,
  `client.evals.runs.create/get/results/wait/cancel`, `client.evals.compare`, `client.experiments.*`,
  `client.optimizations.*`, `client.feedback.create`, `client.definitions.versions.*`.
- CLI (`packages/cli`): `camelrun eval run --set support-triage --config ./agent.json --trials 3`,
  `camelrun eval compare evr_a evr_b --objective "maximize success_rate subject to cost_per_run_usd < $0.05"`, and
  **`camelrun eval gate`**. The gate exits non-zero when the candidate is significantly worse than the baseline on
  the primary metric or violates a constraint, so a customer's CI can run evals before `terraform apply` or a
  definition `PUT`.

### 6.4 Terraform (`terraform-provider-camelrun`)

- `camelrun_definition`: new computed attributes `config_version` and `version_seq`. A changed definition creates a
  version, so a plan shows the version change.
- `camelrun_eval_set` (new): `slug`, `name`, `splits`, `defaults`, and `cases_jsonl = file("evals/support.jsonl")`.
  State keeps the `content_hash`, not the cases, so customer data never lands in TF state.
- `camelrun_experiment` (new): target, arms and guardrails. Weights changed by the service (a guardrail stop, a ramp)
  are not drift: `arms[*].weight` is `computed` once the experiment is running, and an explicit `desired_weight`
  shows the plan.
- `camelrun_improve_policy` (new): the §4.2 shape.
- Optimizations and eval runs stay imperative (CLI and API). They are jobs, not infrastructure.

### 6.5 Facades and Promptfoo interop

- **Claude facade**: no vendor eval API exists to mirror. Outcomes keep working. CMA agent versions become config
  versions, so experiments can target a CMA agent (sessions created with an unpinned agent are assigned; sessions
  that pin `version` are not), and `cases/from-run` accepts a CMA session id.
- **OpenAI facade**: the hosted Evals API is shut down (2026-11-30). We do not add `/openai/v1/evals`. An OpenAI Evals
  JSONL export (`item` objects plus `testing_criteria`) can be imported into an eval set: `string_check` → `exact`
  or `contains`, `text_similarity` → `score` judge, `label_model` and `score_model` → `outcome` or `score` with a named
  model, and `python` → `code`.
- **Promptfoo**: import and export of `tests` (`vars` → `input`, `assert`: `equals`, `contains`, `regex`, `is-json`
  and `contains-json` → deterministic graders, `llm-rubric` → `outcome`, `javascript` and `python` → `code`). We would
  also publish a `camelrun` Promptfoo provider (a small npm package) that runs a prompt on a camelRun agent or
  config version and returns the output with cost and latency.

## 7. Phased plan

Effort is in engineer-weeks with agent help, and includes tests and docs. Each phase ships behind a per-tenant flag,
is dogfooded on our own agents first (this matches the pre-PMF goal of seeing whether customers' agents succeed),
and then goes to design partners.

### Phase 0: config versions (≈ 1–1.5 weeks)

`config_versions` in TenantDO, versioned definitions, `configVersion` on agents, `runs.config_version` plus the AE
blob, the CMA mapping, the TF computed attribute and console version history with rollback. It is useful on its own
("which config produced this run?").

| Riskiest assumption | Cheap test |
| --- | --- |
| An agent's effective config can be snapshotted faithfully: definitions merge with request and channel fields, `camelrun/default` resolves late, and MCP header values are sealed | Snapshot 50 pilot agents' configs, rebuild agents from the snapshots on the pilot env, and diff `GET /v2/agents/:key` plus one replayed provider request body each (per the model-change replay rule) |

### Phase 1 (MVP): evals (≈ 3–4 weeks)

EvalDO, sets and cases (JSON, JSONL, `from-run`), graders `exact`, `contains`, `regex`, `json_match`,
`output_schema`, `outcome` (post-hoc, named judge), `code`, `trajectory`, `files` and `budget`, the `eval_run` and
`eval_case` durable tasks, isolation (§5.3, `deny` and `live` tool modes; mocks may slip to 1.5), budget and
estimate, the paired comparison report with **latency, cost, tokens, tool calls and VM time out of the box**, the
Pareto scatter, the console pages `evals`, `eval-run` and `eval-compare`, SDK and CLI including `eval gate`, and
`camelrun_eval_set`.

Phase 1.5 (≈ 1–2 weeks): `human` labels with judge agreement, tool mocks, and Promptfoo and OpenAI-export import.

| Riskiest assumption | Cheap test |
| --- | --- |
| Eval runs are affordable and fast enough to repeat | Today, with no new code: script 50 cases × 3 trials of an internal agent through `PUT /v2/agents` plus runs on the pilot env (`camelrun-v2-pilot`). Measure $, wall clock and VM boot share. Target: under $5 and under 15 min at concurrency 8 |
| Trial-to-trial variance is low enough that 50–100 cases separate configs | Run the same config twice (3 trials each) and measure the case flip rate and the bootstrap CI width. If the CI is wider than ±15 pp, default `trials` to 5 and make the power warnings louder |
| LLM-judge verdicts agree with humans | Hand-label 100 transcripts from our own agents and compute κ for the `outcome` judge with two judge models. Below 0.6, lead with deterministic and `code` graders in docs and templates |
| Customers will build eval sets | Show 3 design partners `from-run` in a mock-up. Ask whether they would tag 20 runs in a week. If not, Phase 1's value rests on the regret signal and the online judge |
| Workflows step and instance limits fit the wave design | Confirm the current steps-per-instance and concurrent-instance limits in the Cloudflare docs, and load-test 1,000 child instances on staging |

### Phase 2: A/B experiments (≈ 3 weeks)

The experiment routing table in TenantDO and assignment at agent creation (native, channels, Hosted MCP, CMA),
observations through the settlement outbox, mSPRT and guardrails in `experiment_monitor`, the sample-size planner,
the SRM check, explicit feedback, the online sampled judge, the console experiments page, webhooks and
`camelrun_experiment`.

| Riskiest assumption | Cheap test |
| --- | --- |
| Tenants have enough graded traffic per definition to reach significance | Query `camelrun_runs_prod` now: terminal runs per day per `definitionSlug` per tenant, and how many carry an outcome or output schema. If only a few tenants exceed 100 graded runs a day, position A/B as a top-tier feature and lead with offline evals |
| The regret signal tracks real quality | On allowlisted tenants, correlate `regretted` with outcome `needs_revision`/`failed` and with the online judge's verdict on the same runs. A weak correlation makes regret a guardrail, not a primary metric |
| Conversation-level stickiness fits how customers use agents | Count agents by runs per key. If most volume is long-lived single-key agents, prioritise open question 4 before building |

### Phase 3: optimizer (≈ 4–6 weeks)

Bootstrapped few-shot, the instruction and tool-description proposer with reflection, successive halving with Pareto
selection, discrete search, budget enforcement, holdout reporting, candidates as config versions, the accept flow and
the console optimizations page.

| Riskiest assumption | Cheap test |
| --- | --- |
| Automatic proposals beat a careful human edit on agentic tasks at acceptable cost | Run GEPA or DSPy offline (a notebook on a sprite, not product code) against one of our own agents' eval sets from Phase 1, with a $50 cap. Compare holdout success and cost against the baseline and against one hour of manual prompt work. Proceed only if the gain is ≥ 5 pp, or there is an equal-success cost cut of ≥ 25% |
| Model and size search gives the cheap wins (same success, cheaper model) | In Phase 1, run the eval set across 3 models × 2 sandbox sizes by hand. If one combination dominates the baseline, that alone justifies a "model sweep" mini-feature before the full optimizer |
| The proposer cannot be steered by trace content into unsafe instructions | Red-team: seed 20 traces with injected instructions, run the proposer, and check lint catch rate (target 100% caught or neutralised) |

### Phase 4: self-improving loop (≈ 4–5 weeks, after legal sign-off on consent)

The improve policy, mining in AgentDOs, clustering, the draft-case review queue, the proposal inbox, the ramped
experiment with auto-stop and rollback, audit and the kill switch.

| Riskiest assumption | Cheap test |
| --- | --- |
| Regretted and failed runs turn into usable eval cases | Take 50 regretted runs from an allowlisted tenant (audited transcript review, with founder OK) and see by hand how many give a clear expected outcome from the correction. Under 30% means the loop needs human-written expectations, and "self-improving" becomes "assisted" |
| Customers want this, and accept the consent terms | Show the proposal inbox mock to design partners: would they turn it on, and would they approve proposals weekly? |
| Fixes generalise rather than overfit the mined cluster | During the test above, run Phase 3's optimizer on the curated cluster cases and measure holdout and regression-suite change |

Total: about 15–20 engineer-weeks to Phase 4. Phase 0 and 1 (about 5 weeks) are useful on their own.

## 8. Open questions for the founder

1. **Scope of the MVP.** Is Phase 0 + Phase 1 (versions, evals and comparison) the right first ship, with A/B only
   after the traffic-volume query (Phase 2's first test) shows enough tenants with volume?
2. **Pricing.** Eval and optimizer runs bill at normal prices (tokens, $0.05/agent-hour, VM). Should the optimizer
   or improve loop carry a platform fee, or a free monthly eval allowance, to drive adoption?
3. **Consent for mining.** Self-improvement needs to read customers' prompts and transcripts. Is a tenant-level
   opt-in with terms enough, or must `RUN_FOLLOWUP_TENANT_IDS`-style operator approval stay required as well? Who
   signs off legally?
4. **Long-lived agents.** For agents that are one key forever, do we support per-*run* assignment (the config swaps
   between runs of one conversation, so the conversation history mixes configs), or keep A/B to per-conversation
   and per-user only?
5. **Judge defaults.** The design requires a named judge model on every LLM grader. May the console pre-fill a
   recommended judge (visible and editable), or must the user always pick?
6. **Promptfoo.** Should we publish and maintain a `camelrun` Promptfoo provider package to catch OpenAI Evals
   migrants, or only offer import?
7. **Auto modes.** Is `approval: "auto"` for experiments and promotion (with the rails in §4.3) something to offer
   at all in the first version of Phase 4, or should Phase 4 be human-in-the-loop only?
8. **Retention.** Eval agents' transcripts are kept 30 days by default for inspection. Is that the right default
   against storage cost (it counts toward the tenant's storage limit) and data minimisation?
9. **Dogfooding target.** Which internal agent gets the first eval set (camelBots builder? the console's own agent
   features?), so Phase 1's cheap tests run on real tasks?
