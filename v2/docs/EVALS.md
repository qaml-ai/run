# Evals and offline A/B tests

An eval set is a named, versioned list of cases. Each case has a prompt and can include an expected answer,
graders and tags. Edit the set with a PUT. Each content change creates a new version. An eval run records
the exact version it used.

A variant is the agent config to evaluate. Supply a config inline or copy an existing keyed agent's current
config and apply overrides. The keyed agent stays unchanged. An eval with one variant reports that variant's
results. An offline A/B test runs the same cases against two to five variants, with the first as the baseline.
Prompt cases run in ephemeral agents, one swarm per variant. Recorded cases replay the selected turn
without invoking live tools. Both paths grade the final answer and retain a text excerpt and metrics.

## Save and Test

**Save** writes a draft or a versioned set. **Test** runs a saved version without changing
the original agent or assigning traffic. Tests cost money and prompt cases can invoke live tools.
The `lifecycle` label is **Tested** while a completed run is retained for that version. Otherwise it is **Draft**.
A completed test can include failing cases. Inspect the run’s `status` and per-case results.
An edited improvement needs a fresh test. **Apply** changes its target and marks it **Applied**.
Only **Go live** on an [experiment](../../docs/guides/experiments.md) assigns live traffic.

## Authentication

Use the base URL `https://run.camelai.com` and the header `Authorization: Bearer <API key>`. All routes are
tenant-scoped. Use `Content-Type: application/json` for requests with a JSON body.

Set and run reads, including comparisons, require `agent:read`. Creating or deleting a set, starting a run
and cancelling a run require `agent:run`. A run with a variant copied from an existing agent (`agent`) also requires
`agent:admin`: it runs that agent's tools and MCP servers, with their credentials, under the settings you give, which
is the same power as editing or forking the agent. A set with any recorded cases requires
`agent:read`, `agent:run` and `agent:admin` to start, even for inline variants. Selecting replay skills
also requires `skills:read` on an API key. Errors use this shape.

```json
{
  "error": {
    "code": "model_cost_unresolved",
    "message": "Could not resolve the price of a model."
  }
}
```

## Suggested evals from traffic

Open an agent’s session in **Sessions** and select its **Evals** tab (for a definition, use the API
with `definitionSlug` below). Enter an **Agent goal** if you want a judge to check it, then select
**Suggest evals**. On that tab, **All suggested evals** links to all open drafts across the account.
Generation and review make no model calls, start no trials and leave your agent unchanged.

For example, scan a support agent with a tenant key that has both `agent:read` and `agent:run`.

```http
POST /v2/evals/suggestions
Content-Type: application/json

{"agent":"support","goal":"Only report a refund after confirming it."}
```

Use an agent ID or key, or replace `agent` with `definitionSlug`. The optional goal is up to 512
characters. It becomes a proposed rubric. It does not establish that any past run met that goal.

Scans also use [declared goals](API_V2.md#goals) automatically. A clean example with a recorded hit
gets a **Preserve** reason naming the goal. A completed run that missed an applicable goal gets a
**Prevent** reason. Misses and other failures take priority over hits. A definition scan checks each
agent's ID and key as well as account-wide goals. Only enabled goals last updated by the time the run
started can count as misses. Scans exclude failure counters. Conditional tool checks and runs with
more than 64 tool calls can provide hits but lack conclusive evidence of a missed tool goal.
Customer event goals use one draft per run. A miss counts after the event window closes. A later
event linked to the run can correct that miss on rescan while the draft is unedited. A proposed
rubric checks how the answer addresses the goal. It cannot verify external actions or conversions.

The response reports `created` and `coverage`. A scan considers the newest 50 completed or failed
runs started in the last seven days. `scanned` counts indexed runs, `truncated` indicates more,
and `analyzed` counts usable examples. Deleted agents, swarm trials, batched inputs, admission
failures and empty or oversized prompts are excluded. Agent scans also report admission refusals
separately. When available, the scan matches examples from the tenant’s issues report by run ID.
For definitions, those examples come from the account-wide report. Issue examples are sampled.
Check `issues`, `issuesTruncated`, delivery drops and freshness lag before interpreting a quiet scan.

- **Prevent** cases flag failures, tool errors or loops, issue examples including recoveries, and
  unsuccessful or retried schema and rubric checks. A tool error can lead to a perfectly good recovery.
  Check the evidence before forbidding a claim.
- **Preserve** cases use completed runs without those signals. A short answer can suggest an exact
  or JSON check. Completion alone does not prove correctness. Pair a failed lookup case with a
  confirmed refund case so a blanket refusal cannot pass both.
- A draft includes the number of matching runs and up to five example links with response counts and
  output tokens when available. Runs with the same task, config and signal can share a draft. Rescans
  can refresh unedited evidence. Editing freezes the draft. Changing the target, config or goal can
  yield a different suggestion.

Treat traffic as untrusted. Inspect prompts, answers and rubrics for sensitive information or instructions
before saving. Recognized credentials and emails are masked or omitted, but automatic redaction is incomplete.
A draft retains proposed case content in the tenant eval store. Deleting the source agent or purging the
source run from the user index makes the draft unavailable. Accepted cases stay in the versioned set.
Drafts prefer a deterministic `tool_call` check on the last recorded tool and its outcome. For a run
with nested codemode calls, the check uses the outer codemode call. A failed call can be the point of
the test. Add a rubric to check how the agent explains the failure. Drafts keep explicit goals,
outcome rubrics and missed-goal checks, and can suggest a judge when no deterministic check fits.

Each draft’s one-line `summary` shows the agent, run, turn and graders. Click **Accept** to add it to `defaultSlug`
(`suggested-<source agent ID>`), creating the set if needed. **Edit** lets you choose a different set,
edit graders or change **Start at** from turn 1 to a later decision. Only calls from the selected turn
onward count. Check the graders when changing turns and save edits before accepting. Editing the prompt
changes the task description for judges and leaves the recorded input intact.

| Review step | Request |
| --- | --- |
| List drafts | `GET /v2/evals/suggestions` with optional `agent` or `definitionSlug`. Pass `nextCursor` as `cursor` for the next page. |
| Inspect | `GET /v2/evals/suggestions/:id` returns the case, evidence, coverage and revision. Reads need `agent:read`. |
| Edit | `PUT /v2/evals/suggestions/:id` with `{revision,case}`. Keep the case ID, agent ID and run ID. You can change `case.source.turn`. Supply explicit graders. Code graders are forbidden. Use the returned revision for the next decision. |
| Dismiss | `POST /v2/evals/suggestions/:id/dismiss` with `{revision}`. The draft body is removed and its fingerprint stays dismissed. |
| Accept | `POST /v2/evals/suggestions/:id/accept` with `{"revision":2}`. Optionally set `slug` to choose a destination and `expectedVersion` to require a particular version (0 to require a new set). |

All writes also require `agent:run`. Acceptance appends to the latest set version, preserving existing
cases and defaults. The reply includes `accepted: {slug,version,caseId}`. Repeat the same acceptance after
a lost reply to get the same receipt. A stale revision, version mismatch or case ID collision returns 409.
Review both the draft and set again before retrying.

**Accept** only adds the case. Select **Test** to run the entire set at that version or pass the
returned slug and version to `POST /v2/evals/runs` as `evalSet` and `version`.

## Improve an agent or definition

Open an agent’s session in **Sessions**, select its **Evals** tab and choose **Improve** (for a
definition, use the API below).
Select **Suggest changes**. Review the risk, expected benefit, source runs and patch. Choose **Test**
to compare saved changes and **Apply** to write a reviewed change.

All improvement calls require a tenant key with `agent:admin` and `agent:read`. Testing also needs
`agent:run`. Definition access and listing across targets need `definitions:read`. Test, Apply or
Undo on a definition also needs `definitions:write`. Hosted MCP uses the same actions with
`id` at the top level and the usual agent-management grant for OAuth.

1. `POST /v2/improvements/generate` with `{"agent":"support"}` or `{"definitionSlug":"support"}`.
   Returns `created` and the same recent traffic `coverage` as suggested evals. The scan also
   checks the newest 50 saved **Prevent** drafts and accepted suggestions for that target.
   Optional `goal` filters these saved suggestions by their original free-text goal. Each
   scan is explicit and uses fixed templates without model calls. One failed tool call can
   suggest checking arguments before a retry. An output schema miss can suggest an existing
   skill tagged for JSON. A suggestion is a hypothesis, even when it links to several failures.
2. `GET /v2/improvements?agent=support` lists drafts and applied changes. Substitute
   `definitionSlug` or omit both for the account. Pass `nextCursor` as `cursor` to continue.
   `GET /v2/improvements/:id` includes `revision`, `configHash`, `kind`, `patch`, `reason`,
   `benefit`, `risk` and up to five run links. Where available, `evidence[].suggestionId`
   points to `GET /v2/evals/suggestions/:id` and `accepted` gives the set, version and case.
3. `POST /v2/improvements/:id/save` with `revision` and `patch` replaces the proposed override
   and clears its test. Use one field of the original kind. Arrays replace the whole field.
   Change instructions, edit one description in a schema-only tool list, append one existing
   skill when skills are enabled, or choose another available catalog model from the same
   provider with compatible inputs and reasoning support. The generator skips unsafe patches
   including URLs and recognized secrets. Keep credentials, endpoints, permissions and limits
   out of edits. To drop the suggestion, POST `{"revision":1}` to `/v2/improvements/:id/dismiss`.
4. Add `"protected"` to the `tags` array of each case that must keep working.
   Pick a set, version, trial count and total budget. For example, to test two changes independently
   against the unchanged baseline, send the following request.

```http
POST /v2/improvements/imp_123/test
Content-Type: application/json

{"revision":2,"evalSet":"support","version":4,"trials":2,
 "budget":{"maxSpendUsd":1},"others":[{"id":"imp_456","revision":1}]}
```

Testing returns 202 with `evalRunId` and advances the revision of every candidate. Omit
`others` for one change or include up to three more from the same target and base. Version
defaults to the latest and trials to one. **Tests are billed.** The baseline and candidates
share a snapshot of the target's eval settings. For a case with `source`, all variants use
the same recorded prefix and tool results. The baseline uses the recorded instructions
and tools with the target model. Each candidate applies its patch at the same turn.
Selecting skills requires `skills:read` on an API key.
Prompt cases start fresh and may invoke live tools and code graders.
As with inline evals, trials omit recursive delegation suites and do not inherit the target's
repository or native credential bindings. Configured tool and MCP headers can still be used.
Inspect or cancel the run with the ordinary eval run routes.

Poll `GET /v2/improvements/:id`. The finished `result.ranking` compares each candidate by
improvement ID to `baseline`. Fewer passes on any protected case puts a candidate last and
blocks apply. Next come pass-rate lift (a fraction), lower mean agent cost and lower median
latency. Check `passed`, `planned`, `diverged`, `errored` and `skipped`. Missing grades give
null lift. Incomplete results, pending costs and small samples can be `inconclusive`. Each case
gets one vote for the direction of change, grouping cases from the same source agent together.
The two-sided sign test uses 5% divided by the number of challengers. Even unanimous wins need
at least six independent cases for one challenger. A tie describes observed results only.
Tests on mined cases measure those regressions. They cannot establish lift on live traffic.

Review `result.experimentDraft` for the target, base hash, unchanged `control` override,
`candidate` patch and `evalRunId`. No traffic is assigned. Select **New experiment** to prefill a draft.
For **Apply**, confirm the replacement and audience shown in the detail, then send
`POST /v2/improvements/:id/apply` with the latest `revision`, matching `evalRunId`
and the returned `confirmation` as `confirm`.
The run must have completed with both arms fully graded and no protected regression.
You can explicitly apply an inconclusive result. Review the ranking before deciding.
A stale revision, changed configuration or expired test returns 409. Regenerate and retest
after drift. Applying to a definition affects new agents only. Applying to one agent affects
future runs for all its users.

When `canUndo` is true, **Undo** restores just the settings replaced by the last Apply.
Send `POST /v2/improvements/:id/undo` with the latest `revision`, `evalRunId` and
`confirm` from the applied change. An intervening edit invalidates Undo. Prior runs and
agents already created from a definition keep their results and configuration.

To [plan parallel work](#plan-parallel-work-for-a-proposed-change) from a tested suggestion,
pass its `id`, `target` and `patch` with `result.evalSet` and `result.version` to the planner.

## Eval sets

### `PUT /v2/evals/sets/:slug`

Use a slug of 1–100 characters from `[A-Za-z0-9._-]`, starting with a letter or digit. Case IDs must be unique
within the set and use 1–128 characters from `[A-Za-z0-9_.-]`.

The request requires `cases`. Supply `expectedVersion` for a conditional Save (0 creates, stale version returns 409). The set can also have a `name`, `description` and `defaults.graders`. Each case
requires `id` and `input.prompt`, and can include `source`, `expected.text`, `expected.output`, `graders` and `tags`.
When a case supplies `graders`, that list replaces the set's defaults.

```json
{
  "name": "Support routing",
  "defaults": { "graders": [{ "type": "exact", "caseSensitive": false }] },
  "cases": [
    {
      "id": "duplicate-charge",
      "input": { "prompt": "I was charged twice. Reply with the routing label only." },
      "expected": { "text": "billing" },
      "tags": ["billing"]
    }
  ]
}
```

Returns `201` on creation and `200` on update with an eval set. A PUT with identical content keeps the version.

```json
{
  "slug": "support-routing",
  "name": "Support routing",
  "description": null,
  "version": 1,
  "contentHash": "3e746b36754ff8e43b2d5798ca66d5f2a75dc5b1f4fb933f85da8ecddc77cd80",
  "defaults": { "graders": [{ "type": "exact", "caseSensitive": false }] },
  "cases": [
    {
      "id": "duplicate-charge",
      "input": { "prompt": "I was charged twice. Reply with the routing label only." },
      "expected": { "text": "billing" },
      "tags": ["billing"]
    }
  ],
  "createdAt": 1796860800000,
  "updatedAt": 1796860800000
}
```

### `GET /v2/evals/sets`

Lists sets with their current version and case count. The request has no body.

```json
{
  "sets": [
    {
      "slug": "support-routing",
      "name": "Support routing",
      "description": null,
      "version": 1,
      "caseCount": 1,
      "createdAt": 1796860800000,
      "updatedAt": 1796860800000
    }
  ]
}
```

### `GET /v2/evals/sets/:slug?version=N`

Returns the same eval set JSON as PUT. The request has no body. Omit `version` for the latest version.
The newest 20 versions stay readable, plus any version a kept run used, so you can run the same cases again.

A `code` grader's `env` values are write-only, like a run's `verify.env`: every read returns `"***"`. A PUT that
sends `"***"` back keeps the saved value of the same grader (same case, grader id, command and cwd); otherwise it
fails with `400 redacted_value_unmatched`. So a set read with GET can be sent back with PUT as it is.

### `DELETE /v2/evals/sets/:slug`

Deletes the set. Past runs stay readable, with the set versions they used. The request has no body.

```json
{ "deleted": true }
```

## Recorded cases and offline A/B tests

Any case with `source` replays a recorded decision, including cases accepted before this change.
Use the agent ID and run ID from your tenant. Choose a one-based `turn` from
[`replayPoints`](#replay-a-decision-from-a-recorded-run). For example, add this case to a set called
`refunds` after substituting your IDs and a valid turn.

```json
{
  "id": "lookup-timeout",
  "source": { "agentId": "agt_a", "runId": "run_b", "turn": 1 },
  "input": { "prompt": "Explain the outcome of the refund lookup." },
  "graders": [{ "type": "tool_call", "name": "lookup", "status": "failed" }]
}
```

In the console, open a session in **Sessions**, select its **Evals** tab and choose
**All suggested evals**. Open **Sets and runs**, select the set and choose **Test**.
For a self-improvement test, run a control and a proposed change together. The equivalent
`POST /v2/evals/runs` or hosted MCP `eval_run_start` request is:

```json
{
  "evalSet": "refunds",
  "variants": [
    { "name": "control", "agent": "support" },
    { "name": "candidate", "agent": "support",
      "overrides": { "instructions": "Describe lookup failures before giving next steps." } }
  ],
  "budget": { "maxSpendUsd": 1 }
}
```

- Every variant starts from the same visible transcript through the cut. Turn 1 includes the original
  user input. Turn 2 also includes the first tool round. The trial can only consume matching recorded
  results after the cut. When the original answer needed automatic schema corrections, the cut
  stays before the first draft. The case grades the new answer without feeding the model errors
  from the original draft. No trial writes to the source agent or applies a proposed change.
- The variant supplies the model (account default for an inline config without a model). Recorded
  instructions and tool declarations stay in effect unless explicitly replaced in `overrides` or
  inline `config`. For sets with recordings, use only `model`, `instructions`, `thinkingLevel`, `skills`,
  `builtins`, `builtinTools` and declarative `tools`. The [replay rules](#what-changes-in-a-trial)
  apply, including source key scope, model restrictions and tool matching.
- The set stores a pointer. Each trial reads the recording again and resolves selected skills then.
  The model sees the original context, which may include private details absent from the redacted
  suggestion. Use providers authorized for that data. If the agent or run is deleted, the user is
  purged, or history or the turn is unavailable, the trial returns `run_error` with
  `error.code: "replay_unavailable"`. Other cases continue. There is no live fallback.
- LLM judges see `input.prompt`, the new final answer and a work log labeled as replayed. The log
  includes matched tool names, outcomes and redacted result excerpts from the trial, excluding calls
  before the cut and unused rounds. It is limited to 12,000 characters overall and at most 2,000
  characters per result. Choose a judge provider authorized to see this data. A `code`
  grader reports a grader error because replay has no sandbox. Remove `source` in a new set version
  to run a prompt with a live agent and its tools.
- Read `results[].source` and `results[].replay.calls` in the run view or `eval_run_get`. An unmatched
  call ends the trial as `diverged` with `replay.divergence` and no grade. Compare each variant’s
  `summary[].diverged` alongside its pass rate. A case with no graded trials for any one variant
  appears in `comparison.ungradedCases`.

## Graders

Each grader requires a `type`. Optional `id` names it in results and uses 1–64 characters from
`[A-Za-z0-9_.-]`. By default the ID is the type, or `<type>-<n>` when a type repeats.
`weight` is 0–100 and defaults to 1. `required` defaults to `true`.

| Type | Fields | Check |
| --- | --- | --- |
| `exact` | `value?`, `trim?`, `caseSensitive?` | The final text equals `value`. Omit `value` to use `expected.text`. Trims whitespace by default. |
| `contains` | `value`, `caseSensitive?` | The final text contains `value`. |
| `not_contains` | `value`, `caseSensitive?` | The final text omits `value`. |
| `regex` | `pattern`, `flags?` | The final text matches a JavaScript regular expression. Flags can use `gimsuy`. |
| `json_match` | `path?`, `equals?` | The JSON value at `path` deep-equals `equals`. Use a path like `order.items[0].id` or omit it to compare the whole value. Omit `equals` to use `expected.output` at the same path. |
| `output_schema` | `schema` | The answer as JSON validates against this JSON Schema. |
| `tool_call` | `name`, `status` | Requires a recorded case. `ok` or `failed` requires at least one replayed call with that name and outcome. `absent` requires no call with that name. Checks all matched calls from the chosen turn onward, even if the judge log is truncated. |
| `code` | `command`, `timeoutSeconds?`, `env?`, `cwd?` | Runs the command as the verify step in the trial's own sandbox after the agent finishes. Exit 0 passes. A final stdout line such as `{"score":0.7}` sets the score. Otherwise it is 1 for a pass and 0 for a fail. Use at most one code grader per case. |
| `llm` | `rubric`, `judge: { model }`, `passThreshold?` | Uses the same prompt and verdict parser as the in-run outcome grader, plus a score from 0 to 1. Supply an explicit judge model. With `passThreshold` set (0–1), the score must meet or exceed it. Otherwise a `satisfied` verdict passes. |

The JSON graders use the run's structured `output` when present. Otherwise they parse the final text as JSON.

Each grader result has `id`, `type`, `status` (`pass`, `fail` or `error`), `score` (0–1, with 0 on error),
`required` and `weight`. It can also include an `explanation` and the grader's own `costUsd`.
A trial passes when every required grader passes. Its score is the weighted mean of all grader scores.
Any grader error makes the trial `grader_error`, including an error from an optional grader.

## Eval runs

### `POST /v2/evals/runs`

Choose `evalSet` and optionally `version`. The default is the latest version. Supply one to five `variants`.
Each needs a `name` and either an agent key in `agent` with optional `overrides`, or an inline `config`.

Both `overrides` and `config` accept `model`, `instructions`, `builtins`, `builtinTools`, `skills`,
`tools`, `mcpServers`, `thinkingLevel`, `network`, `webTools`, `sandbox`, `instanceType`, `keyScope`,
`language`, `browser` and `search`. These are a subset of the
[keyed agent config fields](API_V2.md#durable-keyed-agents-v2agents).

```json
{
  "evalSet": "support-routing",
  "version": 1,
  "variants": [
    {
      "name": "baseline",
      "agent": "support",
      "overrides": { "model": "openrouter/deepseek/deepseek-v4.1-flash" }
    }
  ],
  "trials": 1,
  "maxConcurrency": 4,
  "budget": { "maxSpendUsd": 1 },
  "trialSpendLimitUsd": 0.25,
  "trialTimeoutSeconds": 600,
  "label": "Routing check"
}
```

An inline variant uses this shape.

```json
{
  "name": "candidate",
  "config": {
    "model": "openrouter/deepseek/deepseek-v4.1-flash",
    "instructions": "Reply with a single routing label.",
    "builtins": []
  }
}
```

`budget.maxSpendUsd` is required. `trials` defaults to 1 per case and variant. `maxConcurrency` defaults to 4
trials at once across the run. `trialSpendLimitUsd` defaults to the variant's share of the budget.
`trialTimeoutSeconds` defaults to 600 seconds. `label` is optional.

Returns `202` with the run view. Use its `id` to poll. This example shows the first fields in that response.

```json
{
  "id": "evr_a",
  "evalSet": "support-routing",
  "evalSetVersion": 1,
  "status": "queued",
  "partial": false
}
```

#### Spend limits

Every agent and judge model must have a known price before the run starts. A model without one is refused
with `model_cost_unresolved` (503) before anything runs; it is never counted as $0. A model whose catalog price
is zero (an OpenRouter `:free` model) is valid.

The run's budget covers agent runs and LLM judges. When the set has LLM judges, 20% of the budget is held back
for them (they run after the trials) and the rest is split evenly between variants; without judges, all of it is
split between variants. Prompt trials run first, one swarm per variant. Recorded trials run one at a time from each
variant’s remaining share, then the judges run. Each trial’s spend limit defaults to that share (`trialSpendLimitUsd` lowers it). When a variant's spend reaches its
share, no new trial starts; trials already running finish, so final spend can pass the cap. As for every swarm,
trials still running are aborted if spend reaches twice the share. The judges get what is left of the whole
budget after the trials. Once a share or the budget runs out, the run ends `budget_exhausted` with
`partial: true`; trials that never started are `skipped`, and judges that could not run are grader errors.

### `GET /v2/evals/runs/:id`

Returns the run view, including a page of per-trial results by default (200, in variant, case and trial order;
`?resultsLimit=` up to 1,000). `resultsNextCursor` is set while more remain: pass it as `?resultsCursor=`. The
request has no body. Use `?results=false` to omit `results` when polling or reading only aggregate metrics.

```json
{
  "id": "evr_a",
  "evalSet": "support-routing",
  "evalSetVersion": 1,
  "status": "completed",
  "partial": false,
  "label": "Routing check",
  "trials": 1,
  "maxConcurrency": 4,
  "budget": { "maxSpendUsd": 1 },
  "spend": { "agentUsd": 0.001, "judgeUsd": 0, "totalUsd": 0.001 },
  "variants": [
    {
      "name": "baseline",
      "agent": "support",
      "model": "openrouter/deepseek/deepseek-v4.1-flash",
      "swarmId": "sw_a"
    }
  ],
  "summary": [
    {
      "name": "baseline",
      "model": "openrouter/deepseek/deepseek-v4.1-flash",
      "planned": 1,
      "n": 1,
      "passed": 1,
      "failed": 0,
      "graderErrors": 0,
      "runErrors": 0,
      "skipped": 0,
      "passRate": 1,
      "meanScore": 1,
      "costUsd": { "total": 0.001, "mean": 0.001 },
      "judgeCostUsd": 0,
      "inputTokens": 320,
      "outputTokens": 8,
      "latencyMs": { "p50": 980, "p90": 980 }
    }
  ],
  "comparison": null,
  "results": [
    {
      "variant": "baseline",
      "caseId": "duplicate-charge",
      "trial": 1,
      "status": "pass",
      "score": 1,
      "graders": [
        { "id": "exact", "type": "exact", "status": "pass", "score": 1, "required": true, "weight": 1 }
      ],
      "outputExcerpt": "billing",
      "metrics": { "durationMs": 980, "costUsd": 0.001, "inputTokens": 320, "outputTokens": 8, "cacheReadTokens": 0 },
      "runRef": { "agentId": "agt_a", "agentKey": "eval-a", "runId": "run_a" }
    }
  ],
  "error": null,
  "createdAt": 1796860801000,
  "endedAt": 1796860801980
}
```

`planned` counts cases times trials per variant. `n` counts trials graded `pass` or `fail`. Pass rate is
`passed / n` and mean score is over those same trials. Both are `null` when `n` is zero. `costUsd` is
agent spend, with the mean over trials that ran. `judgeCostUsd` reports LLM judge spend separately.
`latencyMs` reports p50 and p90 of trial duration in milliseconds.

Each trial result's `score` is `null` unless the trial passed or failed. `outputExcerpt` contains up to the
first 2,000 characters of final text. `runRef` identifies the trial run when available. Trial transcripts
are deleted with the ephemeral agents. A failed trial can include `error: { code, message }`.

### `GET /v2/evals/runs?evalSet=<slug>&limit=&cursor=`

Lists runs newest first. Use `evalSet` to filter history by set, `limit` to choose a page size, and the
returned `nextCursor` as `cursor` to fetch the next page. The request has no body. Each entry is the run
view with `results` omitted. An empty page looks like this.

```json
{ "runs": [], "nextCursor": null }
```

### `GET /v2/evals/runs/:id/comparison`

Returns the comparison for the variants of one run, with the run's `runId`, `status` and `summary`. The request
has no body. A one-variant run has `comparison: null` in the run view, and this route returns
`409 eval_comparison_unavailable` for it and for a run that has not ended yet.

```json
{
  "baseline": "baseline",
  "deltas": [
    {
      "variant": "candidate",
      "baseline": "baseline",
      "passRate": 1,
      "meanScore": 1,
      "costUsdMean": 0.001,
      "latencyP50Ms": -120,
      "latencyP90Ms": -120
    }
  ],
  "disagreements": [
    {
      "caseId": "duplicate-charge",
      "variants": {
        "baseline": { "passRate": 0, "meanScore": 0, "statuses": ["fail"] },
        "candidate": { "passRate": 1, "meanScore": 1, "statuses": ["pass"] }
      }
    }
  ],
  "ungradedCases": []
}
```

The deltas subtract the baseline metric from the variant's metric. A pass rate delta of `0.1` means 10
percentage points. A disagreement is a case with different pass rates across variants that each have at
least one graded trial of that case. `ungradedCases` lists cases where at least one variant has no graded trial.

### `POST /v2/evals/runs/:id/cancel`

Cancels the run and keeps finished trials. The request has no body. The response is the run view with
`cancelling: true` while running swarms stop and finished trials are graded; the status becomes `cancelled`
(with `endedAt`) once that is done. A run that has already ended is returned as it is.

```json
{ "id": "evr_a", "status": "running", "cancelling": true }
```

### `POST /v2/evals/compare`

Compares one variant from each of two runs on the same eval set version. List the baseline run first.
Omit `variants` to use the first variant of each run, or supply two names in the same order as `runs`.

```json
{ "runs": ["evr_a", "evr_b"], "variants": ["baseline", "candidate"] }
```

Returns the same comparison JSON as the within-run comparison. Variant labels use `<runId>:<variant>`.
Runs on different versions return `409 eval_set_version_mismatch`.

```json
{
  "baseline": "evr_a:baseline",
  "deltas": [
    {
      "variant": "evr_b:candidate",
      "baseline": "evr_a:baseline",
      "passRate": 0,
      "meanScore": 0,
      "costUsdMean": -0.0002,
      "latencyP50Ms": -120,
      "latencyP90Ms": -120
    }
  ],
  "disagreements": [],
  "ungradedCases": []
}
```

### Statuses

| Run status | Meaning |
| --- | --- |
| `queued` | Waiting to start. |
| `running` | The eval is in progress. |
| `completed` | The eval finished. Individual trials can pass or fail their checks. |
| `completed_with_errors` | The eval finished with trial or grader errors. |
| `budget_exhausted` | The run reached its spend cap. The view has `partial: true`. |
| `cancelled` | The run was cancelled. Finished trials stay readable. |
| `failed` | The eval run itself failed. See the run's `error`. |

All statuses except `queued` and `running` are terminal.

| Trial status | Meaning |
| --- | --- |
| `pass` | Every required grader passed. |
| `fail` | A required grader failed. |
| `grader_error` | A grader could not grade the answer. |
| `run_error` | The recording was unavailable, or the trial failed or timed out. |
| `diverged` | A call had no matching recorded result. Excluded from pass rate and mean score. |
| `skipped` | The trial never ran because the budget was reached or the run was cancelled. |

## Limits

| Limit | Reason |
| --- | --- |
| 200 cases per set | Each variant uses a swarm with one item per case and trial. A swarm holds up to 2,000 items. |
| 10 trials per case and variant | Repeats measure variation in agent runs. Beyond 10, cost grows faster than the additional signal. |
| 5 variants per run | Enough for an A/B/n comparison; more variants split the budget and concurrency too thin. |
| 2,000 trials per run (cases × trials × variants) | A swarm holds at most 2,000 items, and a run's results are aggregated in one Durable Object. Split a bigger study into several runs. |
| 2,000 LLM judgements per run (trials × `llm` graders) | Judges run in swarms of 100; the same bound keeps a run's grading in one object's memory. |
| 200 eval sets per account, 200 finished runs kept | Older finished runs and their results are deleted when a new run finishes. |
| `trialSpendLimitUsd` at most a variant's budget share | A trial cannot spend more than its variant may. |
| 64 KiB per case as JSON | Larger fixtures belong in workspace files. |
| 20 graders per case | Split cases that need more than 20 checks on one answer. |
| 100 concurrent trials | Matches the swarm concurrency cap. |
| 60,000 answer characters for the LLM judge | Bounds how much of the final answer goes into the judge prompt. |
| 2,000 characters per output excerpt | Stores the start of the final text in the trial result. |

## Run a two-model A/B test with curl

From the repository root, run these commands in Bash with curl and jq. Set `CAMELRUN_API_KEY` to a tenant API
key with both scopes. This uploads three support cases covering a duplicate charge, an order lookup and an
account-access request. The run compares Muse Ember against DeepSeek V4.1 Flash, with two trials per case
and variant. The account-access case also uses DeepSeek V4.1 Flash as its LLM judge.
The request bodies are in [the example directory](../../examples/evals/README.md).

```bash
base="${CAMELRUN_URL:-https://run.camelai.com}"
auth="Authorization: Bearer ${CAMELRUN_API_KEY:?Set CAMELRUN_API_KEY}"
json="Content-Type: application/json"

# Create the set or update it if it already exists.
set_view=$(curl -fsS -X PUT -H "$auth" -H "$json" \
  --data-binary @examples/evals/support-triage.set.json \
  "${base%/}/v2/evals/sets/support-triage") || exit 1
version=$(jq -er '.version' <<< "$set_view") || exit 1

# Use that exact version and start a run with a $1 budget.
run_body=$(jq --argjson version "$version" '. + {version: $version}' examples/evals/ab-run.json) || exit 1
run=$(curl -fsS -X POST -H "$auth" -H "$json" --data-binary "$run_body" \
  "${base%/}/v2/evals/runs") || exit 1
run_id=$(jq -er '.id' <<< "$run") || exit 1

# Poll the run without downloading per-trial results each time.
while jq -e '.status == "queued" or .status == "running"' >/dev/null <<< "$run"; do
  sleep 2
  run=$(curl -fsS -H "$auth" "${base%/}/v2/evals/runs/$run_id?results=false") || exit 1
done
jq '{id, status, partial, spend, summary, error}' <<< "$run"

# Read baseline deltas, case disagreements and cases left ungraded.
comparison=$(curl -fsS -H "$auth" "${base%/}/v2/evals/runs/$run_id/comparison") || exit 1
jq . <<< "$comparison"
```

## Hosted MCP tools

Tenant Hosted MCP (`/mcp` and `/v2/mcp`) exposes these eval tools over the same core validation, scope checks,
and code-grader `env` redaction (`"***"`) as the REST routes:

| Tool | Core route | Scope | Notes |
| --- | --- | --- | --- |
| `improvements` | `/v2/improvements` | [Improvement scopes](#improve-an-agent-or-definition) | Choose `generate`, `list`, `get`, `save`, `dismiss`, `test`, `apply` or `undo` with `action`. The `edit` alias for `save` still works. |
| `eval_suggestions` | `/v2/evals/suggestions` | `agent:read`, plus `agent:run` for writes | Choose `generate`, `list`, `get`, `edit`, `dismiss` or `accept` with `action`. Pass the route fields and any `id` at top level. The `save` alias for `accept` also works. |
| `eval_set_upsert` | `PUT /v2/evals/sets/:slug` | `agent:run` | Save a set (`cases` paged if > 40 KB) |
| `eval_set_delete` | `DELETE /v2/evals/sets/:slug` | `agent:run` | Delete a set and keep run history |
| `eval_set_get` | `GET /v2/evals/sets/:slug` / `GET /v2/evals/sets` | `agent:read` | Reads a set (`version?`, `cursor?`) or lists sets when `slug` is omitted |
| `eval_run_start` | `POST /v2/evals/runs` | `agent:run` (`agent:admin` for `agent` variants, plus replay scopes for recordings) | Test 1–5 variants with required `budget: { maxSpendUsd }` |
| `eval_run_get` | `GET /v2/evals/runs/:id` | `agent:read` | Returns status, spend, summary, comparison, and paged `results` (`results: false` while polling) |
| `eval_runs_list` | `GET /v2/evals/runs` | `agent:read` | Lists runs newest first (`evalSet?`, `limit?`, `cursor?`) |
| `eval_run_cancel` | `POST /v2/evals/runs/:id/cancel` | `agent:run` | Cancels an in-flight run (keeps finished trials) |
| `eval_compare` | `POST /v2/evals/compare` | `agent:read` | Compares one variant from each of two runs on the same set version |

All eval MCP replies are capped at 40 KB of pretty-printed JSON, placing identifiers, cursors (`resultsNextCursor` /
`nextCursor`), `summary`, and `comparison` before paged lists. Per-trial `outputExcerpt` (300 characters), grader
`explanation` (240 characters), and errors (300 characters) are clipped when needed, and `truncated` names any
shortened fields with where to read the full data (`GET /v2/evals/...`).

## Follow-ups

See [live experiments](../../docs/guides/experiments.md) for sticky traffic splitting and Wilson intervals.
Config versions, the optimizer, the self-improving loop, offline confidence intervals and
judge agreement are follow-ups. Promptfoo and JSONL import, trajectory, file and
budget graders, human labels, per-case workspace seeds, CLI commands, SSE
progress and eval-agent transcript retention are also follow-ups.

## Replay a decision from a recorded run

A replay asks a model to continue a transcript with different instructions, tools, skills or a different model.
For example, choose the turn after a refund lookup timed out to see whether revised instructions keep the
agent from claiming the refund succeeded. Choose the turn before the lookup to test tool selection.

1. Read `GET /v2/agents/:idOrKey/runs/:runId?include=replayPoints`. The run includes a `replayPoints` array.
   Turn 1 follows this run's user input. Later turns follow all results of a tool round, including parallel calls.
   Use the returned `turn` or the corresponding `atSeq` exactly as given.
2. Send `POST /v2/agents/:idOrKey/runs/:runId/replay`. Starting a replay requires tenant scopes
   `agent:read`, `agent:run` and `agent:admin`. Selecting skills also requires `skills:read` on an API key.

```json
{
  "turn": 2,
  "overrides": {
    "instructions": "Only confirm a refund when the lookup succeeded. Explain a timeout.",
    "builtins": [],
    "builtinTools": [],
    "tools": [{"name": "lookup", "description": "Read refund status", "parameters": {"type": "object"}}],
    "skills": ["support/refunds"],
    "model": "openrouter/deepseek/deepseek-v4.1-flash-1214"
  },
  "tools": "recorded",
  "trials": 2,
  "budget": {"maxSpendUsd": 1}
}
```

3. The response is HTTP 202 with `{"id":"evr_…"}`. Read `GET /v2/evals/runs/:id` until `endedAt` is set.
   Cancel with `POST /v2/evals/runs/:id/cancel`. Completed trials stay readable. Each POST starts a separate replay.
4. Compare `replay.original.text` and `replay.original.calls` with each trial's `outputExcerpt` and `replay.calls`.
   Text excerpts contain up to 2,000 characters. Calls are ordered names from the selected point onward.
   The run uses `evalSet: "@replay"` and has no graders. Check each result's status even when the run completed.

In hosted MCP, use `get_run` with `include: "replayPoints"` and pass any `nextReplayOffset` as `replayOffset`.
Call `replay_run` with `agent`, `runId` and the same body fields. Read or cancel with `eval_run_get` or
`eval_run_cancel`. In the console, open the agent's session in **Sessions**, select its **Runs** tab
and choose a settled run. In the run panel, open the **…** menu ("More actions for this run") and
select **Replay from a turn**.
The resulting link reopens the comparison.

### What changes in a trial

- Exactly one of `turn` and `atSeq` is required. Each trial starts with the visible text history through that point,
  including any active compaction summary. The continuation never sees future answers or tool results in advance.
- By default the trial uses the recorded prompt and tool declarations at the cut, with the agent's current
  model, thinking level and key scope. Set `overrides.instructions`, `model` or `thinkingLevel` to replace them.
  Arrays replace whole lists. A `skills` override resolves current skill markdown once and puts it in the prompt.
- Changing `builtins`, `builtinTools` or `overrides.tools` rebuilds a flat catalog from current agent settings
  and the supplied lists. There is no MCP discovery. Custom tools accept only `name`, `description` and
  `parameters`. Use empty arrays to clear lists. Top-level `tools` defaults to `"recorded"`. Live mode returns HTTP 400.
- The next recorded round must match by namespace, tool name and arguments. Object key order and parallel call
  order can differ. Array order matters. Duplicate calls consume distinct results in source order. Recorded
  errors and web results replay like any other result. Codemode matches only the complete recorded call with
  an unchanged catalog. An unmatched call, changed schema or incomplete batch ends the trial as `diverged`.
  `replay.divergence` gives the turn, reason and expected and actual call names. A direct answer can finish early.
- The trial runs through stateless model inference. It cannot invoke tools, mount a workspace, create an agent,
  or append to the original history or customer run index. The eval owner discards the private fixture on completion.
  Use only a model provider authorized to receive the transcript.
- A positive total `budget.maxSpendUsd` is required. Trials run sequentially, from 1 (default) to 10, with a
  600-second timeout per trial. New model responses incur normal charges, including the input tokens in the
  prefix. Reused results incur no tool charges. A response can cross the budget. For the example model see
  [OpenRouter pricing](https://openrouter.ai/deepseek/deepseek-v4.1-flash-1214). While `metrics.costPending` is
  true, read the eval run again later. Final OpenRouter cost comes from OpenRouter's billed data.

Replay supports settled, unbatched root runs with a complete text transcript. It rejects mixed or incomplete
rounds, sensitive calls, detected secrets and media. The run and active context scans each allow 1,500,000 bytes.
The complete private fixture must fit in one SQLite row (1,900,000 bytes with headroom). Provider-side search,
automatic model routers and custom model endpoints are unsupported. If the eval owner loses an in-flight
trial, the replay fails with `replay_interrupted` to avoid automatically charging for a second attempt.

## Plan parallel work for a proposed change

Send a proposal to `POST /v2/evals/work-breakdown` with `agent:read`. Pin the eval set version so
everyone checks the same cases. Use the same fields with hosted MCP `eval_suggestions` and
`action: "work_breakdown"`. Repeat with `cursor` set to `nextCursor` until it is null.

```json
{
  "id": "change_7",
  "target": { "agent": "support" },
  "patch": {
    "instructions": "Check the order status before promising a refund.",
    "skills": ["order-lookup"]
  },
  "evalSet": "support",
  "version": 4,
  "caseIds": ["timeout", "confirmed"]
}
```

In **Suggested evals → Plan parallel work**, paste the change with its `target`, `patch` and optional
`id`. Enter the set, version and optional comma-separated case IDs, then choose **Create breakdown**
and **Copy as JSON**. Use `{"definitionSlug":"support"}` as the target for a definition. Target and
change ID are labels supplied by the caller. The planner reads only the tenant's eval set and checks
case membership. Omit `caseIds` to require every case. Use public identifiers and omit credentials.

The response contains `target`, optional `id` and ordered `chunks`. The example yields independent
`instructions` and `skills` edits. Each has a scope, config paths, suggested model class, acceptance
check and deliverable. Give each worker access to the relevant source separately. The export omits
patch values, case contents and evidence. Return a patch and eval run ID per chunk. Compare cases
tagged `protected` against the baseline and reject any regression. The final `integrate` chunk
depends on all edits and requires the full set to pass.

The patch uses eval variant overrides. Arrays replace whole lists, so one worker owns `tools` and
another owns `skills`, including removals. Review `builtins` and `builtinTools` together as one access
policy. Policy and `model` tradeoffs and integration call for a stronger model. The planner never
dispatches work, runs evals, shares credentials, merges patches or changes the target.
