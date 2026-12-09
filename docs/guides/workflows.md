# Workflows

A workflow is a JavaScript script that runs an agent's steps in order or in parallel, with every finished step
cached, so running the same script again under the same `idempotencyKey` replays the finished steps from the cache
instead of running them again. It runs in the codemode sandbox Worker, so the deployment needs the `CODEMODE_SANDBOX`
binding.

```sh
curl -X POST "$CAMELRUN_URL/v2/agents/coordinator/workflows" \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" \
  -d '{ "idempotencyKey": "nightly-2026-12-02", "code": "const [a, b] = await wf.parallel([() => wf.agent(\"Analyze frontend\"), () => wf.agent(\"Analyze backend\")]); const sh = await wf.bash(\"echo ok > wf.txt && cat wf.txt\"); const c = await wf.commit(\"record workflow output\"); return { a: a.text, b: b.text, out: sh.stdout.trim(), commit: c.commit };" }'
```

With the SDK: `await agent.runWorkflow(code, { idempotencyKey })`.

## The script

The body of `code` is an async function with `wf` in scope; what it returns is the result.

| Call | What it does |
| --- | --- |
| `wf.agent(prompt, { outputSchema? })` | A run of this same agent with that prompt; returns `{ id, status, text, output }`. Runs of one agent queue, so parallel `wf.agent` calls run one after another. |
| `wf.bash(command, { timeoutSeconds?, cwd?, retryOnResume? })` | A command in the agent's workspace (needs the `bash` builtin); returns `{ exitCode, stdout, stderr, commit? }`. Default timeout 60 seconds, at most 1,170, as for the `bash` tool. Set `retryOnResume: true` only when the command is idempotent and safe to re-run if the agent restarts mid-command. |
| `wf.commit(message)` | Points a checkpoint ref named from the message (`refs/checkpoints/record-workflow-output`) at the branch head; returns `{ ref, commit, tree }`. |
| `wf.tool(name, args)` | One of the agent's enabled tools, called directly. Delegation tools (`delegate`, `spawn_agent`, `wait_agent`, `send_message`) wait for the child result and cache it for replay like other steps. A tool that needs human input, approval, or client execution is refused (`409 tool_requires_input`). |
| `wf.sleep(ms)` | Waits `ms` milliseconds, at most 10,000 per call; returns `{ sleptMs }`, the time it waited, plus `requestedMs` when `ms` was over the maximum. A replay returns the cached result without waiting. |
| `wf.step(name, fn)` | Caches what `fn(wf)` returns under `name`; steps inside it are scoped to it. |
| `wf.parallel(tasks)` | Runs the tasks together: a function `(index, wf) => ...`, a prompt string, or `{ prompt, ...options }` for `wf.agent`. |

A step's cache key is its position in the script (per scope) and its arguments. Change the script and rerun with a
new `idempotencyKey`, or the replay finds different steps where the cached ones were. Without `idempotencyKey` each
call gets its own durable scope (`wf:<workflowId>`): separate calls do not replay each other, while an automatic
resume of that call after an agent restart replays its finished steps from that scope.

## Results

The response is `200` when the script completed and `422` when it failed:

```json
{ "workflowId": "wf_...", "scope": "wf:nightly-2026-12-02", "status": "completed", "result": {}, "output": {},
  "logs": [], "stepsExecuted": 4, "cachedSteps": 0, "error": null,
  "startedAt": 1764700000000, "endedAt": 1764700005000, "resumeCount": 0, "resumedAt": null }
```

A failure has `error: { code, message }`: `"workflow_failed"` for script or step errors (and the 6-hour limit),
`"workflow_step_interrupted"` when a `wf.bash` step without `retryOnResume: true` was mid-flight during a restart,
`"workflow_resume_limit"` when the workflow exhausted its 5 automatic resumes, or `"workflow_interrupted"` for
legacy rows recorded without a stored script. Every response carries `startedAt`, `endedAt`, `resumeCount` (number
of automatic resumes after restarts) and `resumedAt` (epoch milliseconds of the last resume, or `null`).

### Limits

The script itself gets 120 seconds per attempt: the time it spends computing, in `wf.sleep` and waiting outside its
steps. Time inside `wf.bash`, `wf.agent`, `wf.tool` and `wf.commit` does not count, since each step has its own limit
(a `wf.bash` call up to 1,170 seconds). A whole workflow, steps and resumes included, ends after 6 hours from its
original `startedAt`. A workflow resumes automatically at most 5 times after agent restarts before failing with
`workflow_resume_limit`. The script body (`code`) is at most 512 KiB UTF-8 (`413 payload_too_large`), and the script
has 32 MiB of memory. Until 2026-12-08 the 120 seconds counted the steps too, so a `wf.bash` call longer than that
failed with "Execution timed out after 120000 ms" whatever its `timeoutSeconds`.

### Without waiting and durability across restarts

By default the call waits for the script, and the workflow continues in the agent even if the caller's HTTP connection
drops (read it later with `GET /v2/agents/:idOrKey/workflows/:workflowId`, or re-POST with the same `idempotencyKey`).
With `"wait": false` it answers `202` at once with the workflow's record, `status: "running"`, and the script goes on
in the agent. Read it with `GET /v2/agents/:idOrKey/workflows/:workflowId` until `status` is `completed` or `failed`.
A call with the `idempotencyKey` of a workflow still running returns that workflow (`wait: false`) or waits for it
(`wait: true`) instead of starting a second one.

If the agent Durable Object restarts while a workflow runs (deploy, eviction, crash), the agent's durable recovery
alarm (every 30 seconds, aligned with active runs) wakes it and resumes the script automatically with no caller
action—whether or not an `idempotencyKey` was provided. Every finished step replays from `step_cache`, and execution
continues from the first unfinished step, with `resumeCount` incremented and `resumedAt` recorded.

Mid-flight step semantics on an agent restart:

| Step | Semantics on mid-flight restart | Behavior |
| --- | --- | --- |
| `wf.agent` | **At-most-once (reattach)** | Uses a deterministic step `idempotencyKey`; reattaches to the existing run and waits for it to settle instead of starting a second run. |
| `wf.tool("spawn_agent")` / `wf.tool("send_message")` / `wf.tool("delegate")` | **At-most-once (reattach)** | Uses a deterministic workflow step `callId` and child run `idempotencyKey`; reattaches to the existing child agent and run instead of starting a second one. |
| `wf.tool("wait_agent")` | **Idempotent (reattach)** | Reattaches to the same child run. |
| `wf.bash` | **At-most-once by default; at-least-once with `{ retryOnResume: true }`** | Writes an in-flight marker in `step_cache` before running. If the agent dies mid-command, resuming fails with `error.code: "workflow_step_interrupted"` instead of blindly re-running a potentially non-idempotent shell command. Pass `{ retryOnResume: true }` when the command is safe to re-run. Finished `wf.bash` steps always replay from cache. |
| `wf.commit` | **Idempotent (at-least-once)** | Re-applies the checkpoint ref to the branch head. |
| `wf.sleep` | **At-least-once** | Re-runs the wait if interrupted mid-sleep; finished sleeps replay without waiting. |
| `wf.tool` (other tools) | **At-least-once** | Re-runs if interrupted before returning; finished calls replay from cache. |
| `wf.step` / `wf.parallel` | **Per-step / per-branch resume** | Finished inner steps and branches replay from cache; unfinished ones resume under their own semantics above. |

A record over 1,000,000 characters as JSON is stored without its `result`, `output` and `logs`, as
`failed` with `error.code: "workflow_result_too_large"`; a waited call still returns them in its response.

With the SDK: `await agent.runWorkflow(code, { idempotencyKey, wait: false })`, then
`await agent.getWorkflow(workflowId)`. `GET` works for waited workflows too; `404 workflow_not_found` for an unknown
id.

## From the agent: `run_workflow`

With `builtins: ["workflows"]` the model has `run_workflow` (`{ code, idempotencyKey? }`), which runs a script the
same way and returns its result. Inside a run, `wf.agent` would wait on the run that is calling it, so it is refused
(`409 workflow_reentrant_agent`); use `delegate` for sub-agents there (see [multi-agent](multi-agent.md)).
