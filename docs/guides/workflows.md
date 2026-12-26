# Workflows

A workflow is a JavaScript script that orchestrates agent runs, parallel fan-out, bash commands, and tool calls with
every finished step cached. Running the same script and input again under the same `idempotencyKey` replays finished steps from
the cache without re-running them. Workflows run in the codemode sandbox Worker (`CODEMODE_SANDBOX` binding).

In [v3](../v3/README.md#workflows), use `/v3/sessions/{session}/workflows` for
an existing session or `/v3/workflows` for a managed host. The same scripts,
workflow IDs and task handles work across versions. The v3 MCP tools for a
session are `start_workflow`, `list_workflows`, `get_workflow`, `resume_workflow`
and `cancel_workflow`.

## Pass data to a workflow

Send `input` alongside `code` to `POST /v2/workflows`, `POST /v2/agents/:key/workflows` or Hosted MCP
`run_workflow`. The script reads it as `input`. For example, this request classifies a message.

```json
{
  "code": "return await camelrun.decide(input)",
  "input": { "input": "Can I get a refund?", "choices": ["billing", "support"] },
  "budgetUsd": 1
}
```

Any JSON value works, including `false`, `0` and `null`. Omit the field for `undefined`. Each replay starts
with the original value. Use a new `idempotencyKey` when you change the script or input, including the
order of object keys. Reuse with a different value returns `409 idempotency_conflict`.

The limit is 64 KiB (65,536 UTF-8 bytes of serialized JSON). The runtime stores input with the script and
replay state in a 2 MB SQLite row and copies it to the sandbox on every attempt. Larger inputs return
`413 payload_too_large`. Check the same request with `POST /v2/workflows/validate` or `validateOnly: true`
on MCP to catch `input_too_large` without running the script. Keep secrets out of code and input.

## Schedule a workflow

In the console, open the agent's session in **Sessions**, select its **Schedules** tab, then
**New schedule**. Choose **Workflow code** or **Repo file**,
enter a budget per run and optionally supply JSON input. To do the same through Hosted MCP, call
`add_schedule` with the following arguments. For REST, send the same body without `agent` to
`POST /v2/agents/coordinator/schedules`.

```json
{
  "agent": "coordinator",
  "id": "morning-report",
  "cron": "0 9 * * 1-5",
  "timeZone": "America/Chicago",
  "workflow": { "codeRef": "workflows/report.js", "input": { "team": "support" }, "budgetUsd": 2 }
}
```

Use either a `prompt` or a `workflow`. Inside `workflow`, choose `code` (the script body) or `codeRef`
(a file in the agent’s repo on its current branch). The schedule saves a copy when you create or replace
it. To pick up edits, submit the schedule again with the same `id`. You can also use `intervalSeconds`
or a one-time `runAt` in place of cron.

Each tick starts a new background workflow on that agent. Only the steps you write can call a model.
The host gets no prompt or completion turn. Check results at `GET /v2/agents/:key/workflows`.
`list_schedules` and `GET /v2/agents/:key/schedules` show the file path and budget when set. They omit
the source and input. Deleting the schedule leaves work already started running.

API keys need `agent:admin` and `agent:run`, plus `repo:read` to copy a file. Revoking the creator’s key
or OAuth grant disables the schedule at its next tick. A temporary permission check failure delays
the tick by one minute, including for one-time schedules. Scoped keys require a positive `budgetUsd`
per tick. Hosted MCP always requires it and accepts up to $50 per tick.

## Example: leader fanning out 100 workers

```sh
# 1. Define a minimal worker (no bash/codemode/files overhead for pure LLM work).
curl -X PUT "$CAMELRUN_URL/v2/definitions/classifier" \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" \
  -d '{ "model": "azure/gpt-6-luna", "instructions": "Classify the ticket and return JSON.", "builtins": [] }'

# 2. Run a 100-item phased workflow on an orchestrator agent.
curl -X POST "$CAMELRUN_URL/v2/agents/coordinator/workflows" \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" \
  -d '{
    "name": "Classify 100 tickets",
    "idempotencyKey": "classify-2026-12-09",
    "phases": [
      { "id": "wrph_map", "name": "classify", "description": "Parallel worker fan-out" },
      { "id": "wrph_agg", "name": "summarize", "description": "Count labels" }
    ],
    "budgetUsd": 1.00,
    "code": "const tickets = Array.from({ length: 100 }, (_, i) => `Ticket #${i}`); const results = await wf.phase(\"classify\", () => wf.map(tickets, (t) => wf.run({ definition: \"classifier\" }, t, { outputSchema: { type: \"object\", required: [\"label\"], properties: { label: { type: \"string\" } } } }), { concurrency: 25 })); return await wf.phase(\"summarize\", () => ({ total: results.length, costUsd: results.reduce((s, r) => s + r.costUsd, 0) }));"
  }'
```

With the SDK: `await agent.runWorkflow(code, { input, idempotencyKey, name, phases, budgetUsd })`.

## Without an agent: `POST /v2/workflows`

A local agent (Claude Code, Codex, a script) can start a workflow without creating an agent first. camelRun runs it on
a host agent it manages:

- **With `repo`**: the repository's coding agent `coder-<owner>--<repo>`, the same one Hosted MCP's `delegate_task`
  uses. Its clone is reused, `wf.bash` runs in it, and `wf.run` children on it get their own branches. The GitHub token
  is a credential a person stored (`PUT /v2/credentials/github-<owner>-<repo>`, or `github-<owner>`, or `github`; or
  name one with `credential`). A raw token is refused: never put one in a request or a script.
- **Without `repo`**: the account's `workflow-host` agent, with `builtins: []`: no bash and no VM, so a workflow of
  `wf.run` / `wf.map` workers boots no sandbox. A workflow that needs `wf.bash` names a `repo`, or runs on an agent of
  your own with `POST /v2/agents/:idOrKey/workflows`.
- Without repo, camelrun.agent has no tools (no web or shell), even with a model override. For lookups use camelrun.run({ config: { builtins: ["web_fetch", "web_search"] } }, prompt).
  Check `plan.warnings` in the validation response before starting the workflow.
- The first workflow creates its host agent, which needs the `agent:admin` scope; later ones need only `agent:run`.
  camelRun never changes a host afterwards (not while another workflow runs on it, and never an agent you created under
  the same key): a request that would need another model, another credential, or an agent not set up as the host is
  `409 workflow_host_conflict`. Run on such an agent with `POST /v2/agents/:idOrKey/workflows`.
- These routes take API keys. Connected apps (OAuth) start workflows through Hosted MCP.

```sh
curl -X POST "$CAMELRUN_URL/v2/workflows" \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" \
  -d '{
    "repo": "acme/app",
    "budgetUsd": 5,
    "idempotencyKey": "fix-flaky-tests-1",
    "notify": { "webhook": "https://example.com/hooks/camelrun" },
    "waitSeconds": 30,
    "code": "const ideas = await wf.map([\"unit\", \"e2e\"], (suite, i, itemWf) => itemWf.run({ config: { model: \"azure/gpt-6-luna\" } }, `Why is the ${suite} suite flaky?`)); const test = await wf.bash(\"npm test\", { timeoutSeconds: 600 }); return { ideas: ideas.map((r) => r.text), exitCode: test.exitCode };"
  }'
```

| Field | |
| --- | --- |
| `code` | The script (below). Required. |
| `input` | Optional JSON value available to the script as `input` (64 KiB). |
| `budgetUsd` | Most the workflow may spend, in USD (> 0), counting `wf.run` children, `wf.agent` runs and `wf.decide` calls. **Required** for scoped API keys (`400 budget_required`); the account key may omit it. At the budget the workflow pauses (`idle`); at 2x it stops. A key that had to give a budget may raise it on resume, not remove it. |
| `repo`, `credential`, `model` | The host agent (above); `model` is the model the host agent is created with, for `wf.agent` steps. |
| `idempotencyKey` | Replays finished steps under this key. The same key with **other code or input** is `409 idempotency_conflict` (replaying it would hand cached results to the wrong steps): use a new key for changed code or input. |
| `name`, `description`, `phases`, `timeoutSeconds`, `maxChildren` | As on the agent route. |
| `notify` | `{ webhook }`: one signed event per outcome (below). |
| `wait`, `waitSeconds` | Wait up to 45 s for the workflow (default: answer at once). It keeps running either way. |

The answer is the workflow record plus its handle `taskId: "workflow:<agentKey>:<workflowId>"`, `agentKey`, a
`cursor`, the first page of `newEvents`, and, while it runs, `nextPollSeconds` and a `hint`. `202` while running or
idle, `200` when completed or stopped, `422` when failed.

- `GET /v2/workflows/{taskId}?cursor=<n>&waitSeconds=<0-45>`: the record, after waiting up to `waitSeconds` for it to
  leave `running`. With `cursor`, the workflow's events after it (from its durable `workflow_events`), compacted to at
  most 50 events / 20 KB, the next `cursor`, and `moreEvents: true` when another page follows. Without `cursor` there are
  no `newEvents`, only the current `cursor` to start from. The handle goes in the path as is (percent-encode it if your client insists).
- `POST /v2/workflows/{taskId}/cancel`: stops it (`status: "stopped"`). Raising the budget of an `idle` workflow is
  `POST /v2/agents/:agentKey/workflows/:workflowId/resume`.
- `notify.webhook` (SSRF-checked when given and again at send time) receives `task.completed`, `task.failed`,
  `task.cancelled`, and `task.idle` each time the workflow pauses at its budget, with `data.taskId` the handle, `costUsd`,
  and a bounded `result` (8,000 JSON characters, else `resultTruncated`) or `error`. Events are written in the same
  transaction as the status, retried on 5xx, 429 and network errors, and signed with the account's notify secret
  (`GET /v2/webhooks/notify-secret`), like run and swarm notifications. A result can contain repository content.

### From Hosted MCP: `run_workflow`

Over Hosted MCP the same entry is the `run_workflow` tool, the way to run long work asynchronously from a local agent:
`run_workflow { code, input?, budgetUsd, validateOnly?, repo?, credential?, name?, phases?, notify?, idempotencyKey, waitSeconds }`.
`budgetUsd` is required there and at most $50 (as for `fan_out`: an unattended agent holds the key); `validateOnly: true`
is validate below. It returns at once with the `workflow:` handle; `task_status { taskId, cursor, waitSeconds }`,
`task_result`, `task_cancel` and `cancel_all` take it. The completion signal is `notify.webhook` (below); a workflow an
agent starts from inside its own run with `wait: false` also wakes that agent with a follow-up turn, exactly once per
outcome and once per budget pause. Poll until the status is `completed`, `failed`, `stopped` or `idle`. The
skill [camelrun-workflows](../skills/camelrun-workflows/SKILL.md) is the short version for agents.

To find a scheduled result, call `list_workflows { agent, status?, limit?, cursor? }`. Results come newest first.
Pass `nextCursor` as `cursor` for the next page. For the latest run of a particular schedule, pass its
`lastTaskId` from `list_schedules` to `task_status` as `taskId`.

### Validate first: `POST /v2/workflows/validate`

Takes the same body and spends nothing: the script is compiled in the codemode sandbox (never run) and checked.

```json
{
  "valid": false,
  "errors": [{ "line": 3, "code": "unknown_wf_method", "message": "wf.askHuman is not a workflow method ...", "fixHint": "a workflow cannot wait for a person yet; ..." }],
  "warnings": [{ "line": 2, "code": "dynamic_model", "message": "Model is dynamic; runtime check still applies", "fixHint": "use a literal model id string from GET /v2/models" }],
  "plan": { "hostAgentKey": "workflow-host", "wfRunCallSites": 2, "methods": ["map", "run"], "definitions": [], "models": ["azure/gpt-6-luna"], "budget": { "budgetUsd": 5, "required": true, "pausesAtUsd": 5, "stopsAtUsd": 10, "rule": "..." } }
}
```

- **Errors**: `syntax_error` (with the line as written), `unknown_wf_method` (for unknown `camelrun.*` or `wf.*` methods, with what to use instead),
  `unknown_model` (a literal model id in `camelrun.run` / `camelrun.agent` / `wf.run` / `wf.agent` / `{ config: { model } }` /
  `{ definition, model }` or `model` on the start request is unknown or unavailable to this account — with nearest valid
  model ids in `fixHint`),
  `secret_literal`, `budget_required`, `invalid_webhook_url`, `invalid_request` (another start option),
  `definition_not_found` (a `{ definition: "..." }` target that does not exist), `forbidden` (a definition that attaches
  credentials, a stored credential, or creating the first host, that the key may not), `github_credential_not_found`
  and `workflow_host_conflict`.
- **Warnings**: `dynamic_model` (a non-literal model expression that cannot be checked until run time). `Date.now()`,
  `new Date()`, and `Math.random()` are deterministic across replays via the sandbox's virtual clock and per-run seed.
  `Date.now()` only advances when a step result arrives, so use `camelrun.sleep()` (`wf.sleep()`) to wait rather than
  polling `Date.now()`.
- The checks after compiling are regular expressions over the source, not a parser: a convenience, not a guarantee.
  **The secret check is a footgun guard, not a security control**: it recognizes common token prefixes, and
  `"gh" + "p_..."` gets past it. Secrets belong in stored credentials.
- `plan.wfRunCallSites` counts `camelrun.run` / `wf.run` calls in the source, not children (a `map` multiplies them).
  There is no cost estimate: the budget rules are what bounds spend.

## The script

The body of `code` is an async function with `camelrun` (preferred) and permanent alias `wf` (`camelrun === wf`) in scope;
what it returns is the workflow `result`. Both namespaces produce identical `step_cache` keys, so cached steps replay
transparently across aliases. Inside `map`, `parallel`, `phase`, and `step` callbacks, use the scoped handle passed to the
callback (`itemWf`, `branchWf`, `phaseWf`).

| Call | What it does |
| --- | --- |
| `wf.run(target, promptOrInput, opts?)` | Runs another agent or an ephemeral worker in parallel with other steps. `target` is an existing agent key/id string, `{ definition, ...overrides }`, or an inline `{ config }` object. Returns `{ id, runId, agentId, agentKey, model, status, text, output, usage, costUsd, branch, collected?, filesChanged, error }`. Automatically retries a failed child once on a fresh ephemeral worker (`retries`, default `1`, `0–3`); if all attempts fail it throws a catchable JS error (or returns the failed record when `throwOnFailure: false`). |
| `wf.map(items, fn, { concurrency?, settle? })` | Runs `fn(item, index, itemWf)` across `items` with bounded concurrency (`default 25`, `max 100`), preserving input order. With `settle: true`, returns `{ ok: true, value } \| { ok: false, error }` per item instead of failing fast. **After an `await` inside `fn`, call `itemWf`**, not the outer `wf` (see below). |
| `wf.phase(nameOrId, fn)` | Wraps a logical stage of the workflow, emitting `workflow_phase_started` and `workflow_phase_ended` events (even if the stage throws or the workflow is stopped). |
| `wf.parallel(tasks, { concurrency?, settle? })` | Runs tasks together (`(index, wf) => ...`, prompt string, or `{ prompt, model?, ... }` for `wf.agent`). Optional `concurrency` (`1–100`) bounds in-flight work. |
| `wf.decide(request, { stepKey? })` | Classifies `{ input, choices, model? }`, `{ state, questions, model? }` or `{ items, model? }`. Completed steps replay from cache. Unavailable with a workflow roster. The default is `cloudflare/clef-2`. Alternatives include `cloudflare/clef`, `cloudflare/clef-omni`, `cloudflare/clef-flash`, `cloudflare/typesafe/jev-1.14.0`, `openrouter/typesafe/jev-1.14` and `openrouter/typesafe/jev-1.13`. |
| `wf.agent(prompt, { outputSchema?, model? })` | Runs the host agent with that prompt (or an ephemeral worker with the host agent's configuration and `model` when `model` overrides the host's model, cleaned up after caching); returns `{ id, status, text, output, model }`. Runs of the host agent itself serialize, so use `wf.run` / `wf.map` for parallel agent work. |
| `wf.bash(command, { timeoutSeconds?, cwd?, retryOnResume? })` | Runs a command in the agent's workspace (needs the `bash` builtin); returns `{ exitCode, stdout, stderr, commit? }`. Default timeout 60 s, max 1,170 s. Set `retryOnResume: true` only when the command is idempotent and safe to re-run if the agent restarts mid-command. |
| `wf.commit(message, { stepKey? })` | Points a checkpoint ref (`refs/checkpoints/<slug>`) at the branch head; returns `{ ref, commit, tree }`. |
| `wf.tool(name, args, { stepKey?, mutating? })` | Calls one of the agent's enabled tools directly. Delegation tools cache their results for replay. After `spawn_agent`, work in parallel and call `wait_agent` before reading or merging. On `timedOut: true` after 30 seconds, wait again in a new step. Use the completed result’s `headCommit` to re-read the files. In background workflows (`wait: false`), `ask_human`, approvals, signed-runtime MCP prompts, `client: true` / WebSocket tools, `async: true` webhooks, and external calls exceeding `15 s` (`slow_call`) park without holding the VM; in synchronous runs, interactive tools fail with `409 tool_requires_input`. All slow-capable calls are bounded by a hard per-call ceiling (`transportTimeout + 10 s`, rejecting with `tool_timeout`). |
| `wf.sleep(ms)` | In background workflows (`wait: false`), calls `> 2,000 ms` (up to `30 d`) park on a durable `"timer"` wait instead of holding a VM; calls `<= 2,000 ms` (and synchronous runs, up to `10,000 ms`) sleep inline. Replays return `{ sleptMs, requestedMs? }` without waiting. |
| `wf.step(name, fn)` | Caches what `fn(wf)` returns under `name`; nested steps are scoped to it. |

Any other name on `wf` throws with what to use instead (`wf.askHuman is not a workflow method: a workflow cannot wait
for a person yet; ...`).

**Inside `wf.map` / `wf.parallel`, use the item's own `wf` after an `await`.** Each item runs with its own scope
(`itemWf`, the third argument of a `wf.map` callback, the second of a `wf.parallel` task). The outer `wf` still works
in the callback's synchronous prefix (before its first `await`, as in `(n) => wf.run(...)`), but after an `await`, with
more than one item able to run at once in any enclosing `wf.map` / `wf.parallel`, nothing tells which item is calling: its steps would be keyed by the order items
finish, and a replay would re-run them or hand one item another's result. That call throws
`... on the outer wf after an await inside wf.map/wf.parallel is ambiguous ...: use the third argument itemWf after
await`. With `concurrency: 1` the order is fixed and the outer `wf` is allowed.

**Explicit step keys.** `wf.run`, `wf.agent`, `wf.bash`, `wf.tool` (third argument) and `wf.commit` (second argument)
take `{ stepKey }`: 1-128 letters, digits, `.`, `_`, `:` or `-`. A keyed step is cached under that name in its scope,
not its position or arguments, so adding steps before it does not move it. A key used twice in one scope in one run
fails the workflow with `workflow_duplicate_step_key` (the second step would replay the first's result); inside
`wf.map`, call `itemWf` so each item has its own scope, or put the item in the key. (`wf.run`'s `key` option is still
the child agent's key; the step's is `stepKey`.)

A step's cache key is its position in the script (per scope) and its arguments. Change the script and rerun with a new
`idempotencyKey`, or replay finds different steps where cached ones were. Without `idempotencyKey`, each call gets its
own durable scope (`wf:<workflowId>`): separate calls do not replay each other, while an automatic resume after an agent
restart replays its finished steps from that scope. Deterministic step keys also derive each `wf.run` child's
`idempotencyKey` (`wfstep:<hash>`) and ephemeral worker key (`wfw_<hash>`), so reruns and restarts reattach to existing
child runs instead of starting duplicate runs or re-forking repositories.

### Per-step models (fan-out + synthesis)

Each `camelrun.run` and `camelrun.agent` step (or permanent `wf.*` alias) can choose its own model. A common pattern
is to fan out N workers on a fast, cheap model and run final synthesis on a stronger model:

```js
const notes = await camelrun.map(
  docs,
  (doc, i, itemWf) => itemWf.run({ config: { model: "azure/gpt-6-luna", builtins: [] } }, `Summarize:\n${doc}`),
  { concurrency: 25 },
);
const synthesis = await camelrun.agent(
  `Synthesize these notes:\n${notes.map((n) => n.text).join("\n---\n")}`,
  { model: "openai/gpt-6.2-sol" },
);
return synthesis.text;
```

- **Where `model` is read:** `camelrun.run(target, input, { model })`, `{ config: { model } }`, `{ definition, model }`, and
  `camelrun.agent(prompt, { model })` (and their `wf.*` aliases). When `camelrun.agent` sets a model that differs from
  the host agent's model, camelRun runs that step on a short-lived ephemeral worker copying the host agent's
  configuration (including `spendLimitUsd`) with that model and cleans it up after caching the step. Passing a
  different `{ model }` when targeting an existing agent by key/id fails with `400 invalid_request` (use
  `{ config: { model } }` or `{ definition, model }` instead). Agents with `workflowRoster` refuse `model` overrides
  (`403 workflow_target_forbidden`).
- **Availability and `claude-*` policy:** Every explicit step `model` (including `claude-*`) is checked against the
  account's available models (`GET /v2/models`, plus run-path catalog aliases such as `openai-codex/*`,
  `openai-responses/*`, OpenRouter `:nitro`/`:floor`/`:online`/`:exacto`, and live-priced OpenRouter ids): platform
  defaults never use `claude-*`, and a workflow step may use a `claude-*` id only when the account's available-models
  list includes it (e.g. via the account's own Anthropic or OpenRouter key, or a configured platform key). Unknown,
  unavailable, or retired models fail `POST /v2/workflows/validate` with `unknown_model` (and nearest valid model ids in
  `fixHint`) and fail at step start before spending (`unknown_model`, `model_unavailable`, or `model_retired`). Dynamic
  non-literal model expressions emit a `dynamic_model` warning in `validate` and are still checked at runtime before
  spending.
- **Determinism (`step_cache`):** Explicit `model` is part of the `step_cache` key for both `camelrun.run` and
  `camelrun.agent` (and `wf.*` aliases produce identical cache keys); implicit/default models (the host model,
  definition default, `camelrun/default`, or alias target changes) are not. Replaying with the same explicit model hits
  the cache; changing an explicit step model runs it as a new step.
- **Spend & events:** `perModel` on the workflow record breaks down executed `{ steps, costUsd }` per model and counts
  against the single workflow `budgetUsd` (there are no per-model budgets). Step events (`workflow_child_started`,
  `workflow_child_ended`, `workflow_agent_started`, `workflow_agent_ended`) carry `model`.

### Ephemeral workers, defaults, and branch isolation

- **Minimal defaults (no parent bloat):** Ephemeral `{ config }` and `{ definition }` workers receive **only** the
  `builtins`, `builtinTools`, `tools`, `mcpServers`, `skills`, and `instructions` specified by the step or definition.
  They default to `builtins: []` and empty `instructions` — never inheriting the leader's `bash`, `files`, `codemode`,
  `delegate`, or system prompt unless requested. (Parent security policies — `network`, read-only `workspace`, and
  `webTools` restrictions — are still inherited so a child cannot widen the leader's policy.)
- **Definitions with credentials:** a `{ definition }` worker whose definition attaches stored credentials wields them,
  so a workflow started over REST may run one only with a key that has `credential:read` or `credential:write` (as
  `/v2/swarms` requires); otherwise the step fails with `403 forbidden` and validate reports it.
- **Automatic cleanup:** Ephemeral workers created by `wf.run` (and any forked repos they own) are deleted automatically
  right after their step result is written to `step_cache`. Pass `{ keepAgent: true }` to keep a worker and inspect its
  history or branch afterward.
- **Worker branches.** New `wf.run` workers, including those launched inside `wf.map`, inherit the host's camelFS
  repository on `refs/heads/sub/<slug>` at its current committed head (`branch: "new"`). Uncommitted changes stay
  on the host. Use `branch: "shared"` or `"inherit"` to share its branch, `branch: "none"` to skip inheritance,
  or `fork: true` / `forkRepo: true` for an isolated fork. Explicit target repositories take precedence.
  Existing agent targets keep their workspace. Without a host repo there is nothing to inherit. Read-only
  policies still apply and restricted workers reuse the source branch by default.
- **Durable admission queueing:** If the tenant hits its busy-agents concurrency limit, `wf.run` starts child runs with
  `admission: "queue"` so over-limit children wait durably in the tenant's FIFO admission queue instead of failing with
  `429`, and are cancelled cleanly with zero leaked slots if the workflow is stopped.

### Collect files from workers

Pass `collect?: string[]` and optionally `collectTo?: string` to the run inside each map callback.

```js
return await wf.map(["east", "west"], (region, i, worker) =>
  worker.run({ config: { builtins: ["files"] } }, "Write " + region + " totals to totals.csv", {
    collect: ["totals.csv"],
    collectTo: "reports/" + region
  })
)
```

After success, camelRun copies matching files by blob hash to the host branch before ephemeral cleanup.
Paths and globs (`*`, `?`, `**/`) are relative to the child workspace and cannot contain `..` segments.
By default the destination is `collected/<child>/<path>`. A directory in `collectTo` replaces that prefix
(`"."` means the host root). Give parallel workers distinct destinations. An existing destination fails with
`409 collect_path_conflict` without overwriting host files.

`WfRunResult.collected` lists the destination paths, or `[]` for no matches. Omitting `collect` omits the field.
A nonempty list requires a host repo and the same lineage. Forks, separate repositories and `branch: "none"`
fail with `400 collect_cross_lineage_unsupported`. After collection, cleanup deletes the ephemeral child
branch unless you set `keepAgent: true`.

## Results, lifecycle, and budget pause

The response is `200` for `completed` or `stopped`, `202` for `running` or `idle` (`wait: false`), and `422` for
`failed`:

```json
{
  "workflowId": "wf_...",
  "scope": "wf:classify-2026-12-09",
  "name": "Classify 100 tickets",
  "phases": [{ "id": "wrph_map", "name": "classify", "description": "Parallel worker fan-out" }],
  "status": "completed",
  "result": {},
  "output": {},
  "logs": [],
  "stepsExecuted": 100,
  "cachedSteps": 0,
  "costUsd": 0.12,
  "perModel": {
    "azure/gpt-6-luna": { "steps": 100, "costUsd": 0.12 }
  },
  "error": null,
  "startedAt": 1765240000000,
  "endedAt": 1765240012000,
  "resumeCount": 0,
  "resumedAt": null
}
```

A failure has `error: { code, message }`: `"workflow_failed"` for script or step errors, `"workflow_timeout"` for time
limits, `"workflow_budget_exceeded"` for budget caps (and `2×` runaway stops), `"workflow_child_limit_exceeded"` for the
per-workflow child cap, `"workflow_step_interrupted"` when a `wf.bash` step without `retryOnResume: true` was mid-flight
during a restart, `"workflow_resume_limit"` when the workflow exhausted its 5 automatic resumes, or
`"workflow_duplicate_step_key"` for an explicit `stepKey` used twice in one scope, or
`"workflow_interrupted"` for legacy rows recorded without a stored script. Every response carries `startedAt`, `endedAt`,
`resumeCount` (automatic resumes after restarts), and `resumedAt` (epoch milliseconds of the last resume, or `null`).

- **Endpoints:**
  - `POST /v2/agents/:idOrKey/workflows`: start a workflow (`code`, `input?`, `idempotencyKey?`, `wait?`, `name?`,
    `description?`, `phases?`, `budgetUsd?`, `timeoutSeconds?`, `maxChildren?`, `pauseOnBudget?`, `notify?`). The same
    `idempotencyKey` with other code or input is `409 idempotency_conflict`.
  - `GET /v2/agents/:idOrKey/workflows`: list workflows on the agent (`limit`, `status`).
  - `GET /v2/agents/:idOrKey/workflows/:workflowId`: read a workflow record.
  - `POST /v2/agents/:idOrKey/workflows/:workflowId/cancel`: stop a running or idle workflow (`status: "stopped"`).
  - `POST /v2/agents/:idOrKey/workflows/:workflowId/resume`: resume an idle workflow (optionally raising `budgetUsd`).
- **Budget pause & resume:** Spend is tracked against real child spend as it arrives (never reserved up front). On
  background workflows (`wait: false` or `pauseOnBudget: true`), reaching `budgetUsd` transitions the workflow to
  `status: "idle"` and emits `workflow_status_idle` instead of failing; raising the budget via `POST .../resume` (or
  updating the agent's spend limit) resumes it (`workflow_status_running`). Synchronous `wait: true` calls fail with
  `workflow_budget_exceeded` rather than blocking the HTTP connection. Clear runaway spend (`2× budgetUsd`) aborts
  in-flight children and stops immediately (not catchable by the script).
- **Events:** Workflows emit `workflow_created`, `workflow_status_running`, `workflow_status_idle`,
  `workflow_phase_started`, `workflow_phase_ended`, `workflow_child_started`, `workflow_child_ended`,
  `workflow_agent_started`, `workflow_agent_ended`, `workflow_error`, and `workflow_status_ended` on the agent's event
  stream. Step events (`workflow_child_*`, `workflow_agent_*`) include `model`.

### Limits

See [Limits](../reference/limits.md#workflows-and-fan-out-v2) for all workflow and fan-out bounds and their rationale.
Key defaults: 120 s script compute time per attempt (steps excluded), 6 h default wall time from `startedAt`
(configurable up to 24 h via `timeoutSeconds`), 5 automatic resumes (`workflow_resume_limit`), 512 KiB script UTF-8
maximum (`413 payload_too_large`), 32 MiB sandbox memory, 25 default / 100 max concurrent `wf.map` workers, 1,000 max
children per workflow invocation (kept inside Cloudflare's 10,000 paid subrequest limit), and 16 open workflows per
agent.

### Without waiting and durability across restarts

By default the call waits for the script, and the workflow continues in the agent even if the caller's HTTP connection
drops (read it later with `GET /v2/agents/:idOrKey/workflows/:workflowId`, or re-POST with the same `idempotencyKey`).
With `"wait": false` it answers `202` immediately with `status: "running"`, and the script goes on in the agent. Read
progress with `GET /v2/agents/:idOrKey/workflows/:workflowId` until `status` is `completed`, `stopped`, or `failed`. A
call with the `idempotencyKey` of a workflow still `running` or `idle` returns that workflow (`wait: false`) or awaits
it (`wait: true`) instead of starting a second one.

If the agent Durable Object restarts while a workflow runs (deploy, eviction, crash), the agent's durable recovery
alarm (every 30 seconds, aligned with active runs) wakes it and resumes the script automatically with no caller
action—whether or not an `idempotencyKey` was provided. Every finished step replays from `step_cache`, and execution
continues from the first unfinished step, with `resumeCount` incremented and `resumedAt` recorded.

Mid-flight step semantics on an agent restart:

| Step | Semantics on mid-flight restart | Behavior |
| --- | --- | --- |
| `wf.run` | **At-most-once (reattach)** | Uses a deterministic step `idempotencyKey` (`wfstep:<hash>`) and ephemeral worker key (`wfw_<hash>`); reattaches to the existing child run instead of creating a second worker or run. |
| `wf.agent` | **At-most-once (reattach)** | Uses a deterministic step `idempotencyKey`; reattaches to the existing run and waits for it to settle instead of starting a second run. |
| `wf.tool("spawn_agent")` / `wf.tool("send_message")` / `wf.tool("delegate")` | **At-most-once (reattach)** | Uses a deterministic workflow step `callId` and child run `idempotencyKey`; reattaches to the existing child agent and run instead of starting a second one. |
| `wf.tool("wait_agent")` | **Idempotent (reattach)** | Reattaches to the same child run. |
| `wf.bash` | **At-most-once by default; at-least-once with `{ retryOnResume: true }`** | Writes an in-flight marker in `step_cache` before running. If the agent dies mid-command, resuming fails with `error.code: "workflow_step_interrupted"` instead of blindly re-running a potentially non-idempotent shell command. Pass `{ retryOnResume: true }` when the command is safe to re-run. Finished `wf.bash` steps always replay from cache. |
| `wf.commit` | **Idempotent (at-least-once)** | Re-applies the checkpoint ref to the branch head. |
| `wf.sleep` | **Durable timer (`> 2 s`) / At-least-once (`<= 2 s`)** | In background workflows (`wait: false`), sleeps above `2,000 ms` (up to `30 d`) park as a durable `"timer"` wait and exclude parked time from `active_elapsed_ms` and script compute limits; sleeps `<= 2,000 ms` run inline. Finished sleeps replay from cache. |
| `wf.tool` (local mutating builtins: `write`, `edit`, `delete_file`, `repo_checkpoint`, `repo_restore`, `memory_write`, `memory_delete`) | **At-least-once (side effect outside SQLite)** | Completed calls replay from `step_cache`. Because the memory-store, workspace/camelFS, and repo mutations happen outside AgentDO SQLite, a crash after the side effect and before `step_cache` commits re-runs the call (`edit` may fail, `delete_file` may 404); local AgentDO `runtime_kv` bookkeeping (`memory_file_written`) commits atomically with `step_cache`. Pass `{ mutating: true }` to fail closed (`workflow_step_interrupted`) instead. |
| `wf.tool` (`async: true` webhook & `client` / WebSocket tools) | **At-most-once pre-POST / pre-dispatch reattach** | `202` async webhooks persist `webhook_callback` waits before issuing the HTTP POST so mid-POST restarts reattach without re-POSTing (expiry rejects with `tool_timeout`). `client: true` and WebSocket client tools park on `client_tool` waits without holding the VM (`client_tool_declined` on decline, `tool_timeout` on socket loss or expiry). |
| `wf.tool` (`mutating: true` / `mutatingTools` vs owner `idempotent`) | **At-most-once (fail-closed guard) / Owner-opt-in retry** | Custom tools with `mutating: true`, MCP tools listed in `mcpServers[].mutatingTools` (overriding untrusted MCP annotations), or calls passing `{ mutating: true }` write an inflight sentinel before execution and fail closed with `error.code: "workflow_step_interrupted"` (`outcomeKnown: false`) if restarted mid-call; in-process errors clear the sentinel cleanly. Script `{ mutating: false }` cannot override owner or MCP config, and script `{ mutating: true }` overrides owner `idempotent`. Evicted `slow_call` waits also fail closed on AgentDO cold start unless owner config marks the tool `idempotent: true` (`tools[]`) or lists it in `mcpServers[].idempotentTools` or `mcpServers[].readOnlyTools` (`readOnlyTools` is an alias of `idempotentTools`; untrusted MCP `ToolAnnotations` are ignored). |
| `wf.tool` (other unannotated tools) | **At-least-once (inline) / Fail-closed once `slow_call` parked** | Short calls (`<= 15 s`) stay inline and re-run if interrupted before returning; calls promoted past `15 s` into `slow_call` fail closed with `workflow_step_interrupted` on AgentDO eviction unless owner-marked `idempotent` (without script `{ mutating: true }`). Finished calls replay from `step_cache`; timeouts normalize to catchable, journaled `tool_timeout`. |
| `wf.step` / `wf.phase` / `wf.map` / `wf.parallel` | **Per-step / per-branch resume** | Finished inner steps and branches replay from cache; unfinished ones resume under their own semantics above. |

A record over 1,000,000 characters as JSON is stored without its `result`, `output`, and `logs`, as `failed` with
`error.code: "workflow_result_too_large"`; a waited call still returns them in its response.

### Durable and interactive waits (`ask_human`, approvals, signed MCP, client tools, timers, `202` webhooks)

Background workflows (`wait: false` on `POST /v2/agents/:idOrKey/workflows`, `POST /v2/workflows`, or `run_workflow`)
pause without billing active VM compute (`status: "parked"`) on both interactive and background Class A waits:
- **Interactive**: `wf.tool("ask_human", ...)`, tools requiring approval (`requiresApproval` or `approvalRequired`),
  signed-runtime MCP tools (`auth: { type: "runtime" }`) returning `input_required` or `elicitation/create`, and custom
  `client: true` tools (`workflow_waits` kind `"client_tool"`). Synchronous (`wait: true`) calls still fail with
  `409 tool_requires_input`.
- **Non-interactive background waits**: `wf.sleep(ms)` above `2,000 ms` (`"timer"`), `async: true` webhook calls that
  return `202 Accepted` (`"webhook_callback"`), and connected WebSocket client tools. These keep polling callers
  (`waitSeconds`, Hosted MCP `task_status`) waiting instead of emitting `task.input_required`, are omitted from
  `GET /inputs` and `list_inputs`, and reject manual `POST /inputs/:inputId` with `409 workflow_wait_not_interactive`.

- **Timeouts and budgets**: Parked wait time and budget-paused `idle` time are excluded from `timeoutSeconds` via
  `active_elapsed_ms`. Prior spend is preserved across parks without double-counting replayed steps from `step_cache`,
  and pausing `idle` on `pauseOnBudget` tears down the workflow VM until resumed.
- **Wait TTL**: Human, approval, `client: true` tool, and durable timer waits support up to `30 d` (`24 h` default for
  human, approval, and client waits); MCP Task waits are capped at `24 h`.
- **Return and error shapes**: `wf.tool("ask_human", ...)` always resolves with a structured object:
  `{ inputId, answered, answer?, approved?, declined?, expired?, message? }`. Tool approvals reject with `tool_denied`
  on decline; `client: true` tools reject with `client_tool_declined`; timed-out async webhooks and dropped WebSocket
  tools reject with `tool_timeout`; expired interactive waits reject with `input_expired`.
- **Answering and notifications**: All waits appear on `record.waiting[]`; interactive waits also appear on
  `workflowWaits[]` in `GET /v2/agents/:idOrKey/inputs` (excluding background-polling `mcp_task` waits until `status` is
  `input_required`) and Hosted MCP `list_inputs`. Respond to interactive waits via
  `POST /v2/agents/:idOrKey/inputs/:inputId` or Hosted MCP `answer_input` (`inputId` or `waitId`, plus `actor` when
  started with one). Webhooks configured with `notify.webhook` receive `task.input_required` once per interactive
  parked wait (and once per distinct `inputRequests` key on `mcp_task` waits), and resume checks re-validate caller
  scopes and runtime prelude compatibility (`workflow_runtime_incompatible`, `workflow_auth_revoked`).
- **Auto-park timers (`slow_call`), keep-alive, hard ceilings & child waits (`child_run`)**:
  - **Timer Class B (`slow_call` at 15 s)**: Slow-capable calls—non-Tasks MCP calls (`camelrun-mcp`), browser tools (`camelrun-browser`), sync custom URL/webhook tools, `web_fetch`, `web_search`, image rendering (`render_image` / `camelrun-images`), channel tools (`camelrun-channel`), `wf.commit`, and `wf.bash`—write and cancel a provisional `workflow_waits` row per call. Calls finishing under `WF_AUTO_PARK_THRESHOLD_MS` (`15,000 ms` default, clamped to `20,000 ms` max; `0`, `off`, `false`, or `disabled` disables `slow_call` promotion/parking; unrecognized values fail the workflow attempt) stay inline without parking the VM. Calls still running at `WF_AUTO_PARK_THRESHOLD_MS` promote via durable alarm (`WF_CALL_TIMER_JOB`) to a parked `slow_call` wait (up to `WF_MAX_HELD_CALLS_PER_AGENT = 8` concurrent held calls per agent), releasing the Codemode sandbox VM on `onIdle` while the AgentDO host keeps holding the in-flight socket.
  - **Keep-alive & `$0` hibernation**: `WORKFLOW_ACTIVE_JOB` stays armed while an agent holds active external calls (`heldCalls`) or waiting `slow_call` rows so the AgentDO is not treated as idle and lost mid-socket. Once only `child_run` or Class A waits remain, active alarms disarm so the DO hibernates at `$0`.
  - **Cold-start reconciliation (`workflow_step_interrupted`)**: On AgentDO cold start (or if a timer fires after `heldCalls` is gone), waiting `slow_call` rows reconcile immediately without waiting for `expires_at`. Unless owner config explicitly marks the tool safe (`tools[].idempotent`, `mcpServers[].idempotentTools`, or `mcpServers[].readOnlyTools`—MCP `ToolAnnotations` are untrusted and ignored) and the call was not marked `{ mutating: true }`, evicted `slow_call` rows fail closed with `error.code: "workflow_step_interrupted"` (`outcomeKnown: false`). Owner-marked idempotent steps fail only at retry limit or replay cleanly on resume.
  - **Hard per-call ceilings (`tool_timeout`)** follow the transport deadline plus 10 seconds. Browser calls and default MCP calls get 310 seconds. An MCP tool with a [longer call deadline](../reference/limits.md#tools) gets that deadline plus the same 10 seconds. Other ceilings include `70 s` for `wf.commit` / `web_search` / image rendering / channel vs `60 s`, `40 s` for `web_fetch` vs `30 s`, `20 s` for sync custom URL/webhook tools vs `10 s`, and `timeoutSeconds + 10 s` up to `1,180 s` for `wf.bash`. Transport and ceiling timeouts normalize into structured, catchable, and journaled `tool_timeout` errors with `{ error: "tool_timeout", code: "tool_timeout", tool, callId, stepKey, elapsedMs, retryable: true, outcomeKnown: false }`.
  - **Child waits (`child_run` at 120 s or tail drain)**: `wf.run`, `wf.agent`, `delegate`, and `wait_agent` never park at `15 s`. They park into durable `child_run` waits (`$0` parent hibernation) only past `WF_CHILD_PARK_THRESHOLD_MS` (`120,000 ms` default; `0`, `off`, `false`, or `disabled` disables all child parking including `wf.map` tail parks while durable `child_run` routing stays active; unrecognized values fail the workflow attempt) or once a `wf.map` / `wf.parallel` pool drains its pending launches (`tail park`, which shortens remaining child waits to `WF_AUTO_PARK_THRESHOLD_MS` = `15 s` after each child started—immediately only for children already older than `15 s`).

### MCP Tasks (`io.modelcontextprotocol/tasks`, spec 2026-07-28)

Background workflows (`wait: false`) automatically negotiate the MCP `io.modelcontextprotocol/tasks` extension
before sending `tools/call` whenever both the server (via `initialize` capabilities or `server/discover`) and tool
(`execution.taskSupport !== "forbidden"`) support it:

- **Pre-send negotiation (no mid-flight upgrade)**: Task capability is declared on the initial `tools/call` request
  only for parked-capable background workflows. Non-Tasks servers run normal synchronous `tools/call` without task
  metadata; tools with `execution.taskSupport: "required"` in non-parkable sync/foreground contexts fail immediately
  with `409 mcp_task_unsupported`.
- **$0 Durable polling & exactly-once create**: `step_cache` records an in-flight create marker before `tools/call`
  and persists the `workflow_waits` row as soon as `CreateTaskResult` arrives. If interrupted before a `taskId` is
  recorded, creation fails closed with `409 workflow_step_interrupted` unless the tool is listed in the server's
  `idempotentTools` or `readOnlyTools`. Parked tasks release active VM time (`status: "parked"`, `kind: "mcp_task"`).
  Scheduled Durable Object alarms batch up to 32 concurrent polled MCP tasks per agent (`6` in flight at once), sending
  `tasks/get` with `Mcp-Name: <taskId>`, `Mcp-Method: tasks/get`, freshly opened server headers, and proactive OAuth /
  WAG token refresh (`403 mcp_auth_expired` on terminal expiration).
- **Mid-task input requests (`task.input_required`)**: When a polled task enters `status: "input_required"` with
  `elicitation/create` (`form` or `url`) or `agent-runtime/approval` entries in `inputRequests`, the wait surfaces in
  `record.waiting[]`, `GET /v2/agents/:idOrKey/inputs` (`workflowWaits[]`), Hosted MCP `list_inputs`, and webhook
  `task.input_required`. Answering via `POST /v2/agents/:idOrKey/inputs/:waitId` or Hosted MCP `answer_input` submits
  `tasks/update` and resumes alarm polling (calling `answer_input` while `status: "working"` returns
  `409 task_running`). Unsupported `inputRequests` methods cancel the remote task and fail with
  `422 mcp_task_input_unsupported`.
- **Cancellation and structured errors**: Cancelling the workflow (`POST .../cancel` or Hosted MCP `task_cancel`) or
  expiring the wait TTL (capped at 24 h) sends cooperative `tasks/cancel`. Failures surface structured error codes on
  step rejection and workflow failure: `mcp_tool_error` (`isError: true`), `mcp_task_failed`, `mcp_task_cancelled`,
  `mcp_task_expired`, `mcp_task_poll_failed`, `mcp_task_protocol_error`, `mcp_task_result_too_large`,
  `mcp_auth_expired`, `mcp_task_unsupported`, `mcp_task_input_unsupported`, `mcp_task_limit_exceeded` (over 32
  concurrent polled tasks), and `workflow_step_interrupted`.

## From the agent: `run_workflow`, `get_workflow`, `stop_workflow`

With `builtins: ["workflows"]` the model gets three tools:

- `run_workflow`: `{ code, idempotencyKey?, wait?, name?, description?, phases?, budgetUsd?, timeoutSeconds?, maxChildren? }`.
  Pass `wait: false` to launch a background workflow and continue or finish the turn; when the workflow ends, camelRun
  automatically queues a follow-up turn on the agent with the workflow's outcome. The turn is written to the agent's
  outbox with the workflow's final status and delivered with retries, so a restart or a busy account delays it rather
  than losing it, and a redelivery never starts a second turn.
- `get_workflow`: `{ workflowId }` — inspect status, phases, cost, and result.
- `stop_workflow`: `{ workflowId }` — stop an in-flight or idle workflow.

To restrict which agents a workflow script may invoke via `wf.run`, configure `workflowRoster: { definitions, inline }`
on the parent agent (`PUT /v2/agents/:key`). Inside an active run, `wf.agent()` is refused (`409 workflow_reentrant_agent`);
use `wf.run` or `wf.map` to run other or ephemeral agents in parallel.
