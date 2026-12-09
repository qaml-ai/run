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
| `wf.bash(command, { timeoutSeconds?, cwd? })` | A command in the agent's workspace (needs the `bash` builtin); returns `{ exitCode, stdout, stderr, commit? }`. Default timeout 60 seconds, at most 1,170, as for the `bash` tool. |
| `wf.commit(message)` | Points a checkpoint ref named from the message (`refs/checkpoints/record-workflow-output`) at the branch head; returns `{ ref, commit, tree }`. |
| `wf.tool(name, args)` | One of the agent's enabled tools, called directly. Delegation tools (`delegate`, `spawn_agent`, `wait_agent`, `send_message`) wait for the child result and cache it for replay like other steps. A tool that needs human input, approval, or client execution is refused (`409 tool_requires_input`). |
| `wf.sleep(ms)` | Waits `ms` milliseconds, at most 10,000 per call; returns `{ sleptMs }`, the time it waited, plus `requestedMs` when `ms` was over the maximum. A replay returns the cached result without waiting. |
| `wf.step(name, fn)` | Caches what `fn(wf)` returns under `name`; steps inside it are scoped to it. |
| `wf.parallel(tasks)` | Runs the tasks together: a function `(index, wf) => ...`, a prompt string, or `{ prompt, ...options }` for `wf.agent`. |

A step's cache key is its position in the script (per scope) and its arguments. Change the script and rerun with a
new `idempotencyKey`, or the replay finds different steps where the cached ones were. Without `idempotencyKey` each
call gets a fresh scope and nothing is replayed.

## Results

The response is `200` when the script completed and `422` when it failed:

```json
{ "workflowId": "wf_...", "scope": "wf:nightly-2026-12-02", "status": "completed", "result": {}, "output": {},
  "logs": [], "stepsExecuted": 4, "cachedSteps": 0, "error": null }
```

A failure has `error: { code: "workflow_failed", message }`. Every response also carries `startedAt` and `endedAt`
(epoch milliseconds).

### Limits

The script itself gets 120 seconds: the time it spends computing, in `wf.sleep` and waiting outside its steps. Time
inside `wf.bash`, `wf.agent`, `wf.tool` and `wf.commit` does not count, since each step has its own limit (a
`wf.bash` call up to 1,170 seconds). A whole workflow, steps included, ends after 6 hours. The script has 32 MiB of
memory. Until 2026-12-08 the 120 seconds counted the steps too, so a `wf.bash` call longer than that failed with
"Execution timed out after 120000 ms" whatever its `timeoutSeconds`.

### Without waiting

By default the call waits for the script. With `"wait": false` it answers `202` at once with the workflow's record,
`status: "running"`, and the script goes on in the agent. Read it with
`GET /v2/agents/:idOrKey/workflows/:workflowId` until `status` is `completed` or `failed`. A `wait: false` call
with the `idempotencyKey` of a workflow still running returns that workflow instead of starting a second one. If the
agent restarts while the script runs (a deploy, for example), the record turns `failed` with
`error.code: "workflow_interrupted"`; run it again with the same `idempotencyKey` and the finished steps replay
from the cache. A record over 1,000,000 characters as JSON is stored without its `result`, `output` and `logs`, as
`failed` with `error.code: "workflow_result_too_large"`; a waited call still returns them in its response.

With the SDK: `await agent.runWorkflow(code, { idempotencyKey, wait: false })`, then
`await agent.getWorkflow(workflowId)`. `GET` works for waited workflows too; `404 workflow_not_found` for an unknown
id.

## From the agent: `run_workflow`

With `builtins: ["workflows"]` the model has `run_workflow` (`{ code, idempotencyKey? }`), which runs a script the
same way and returns its result. Inside a run, `wf.agent` would wait on the run that is calling it, so it is refused
(`409 workflow_reentrant_agent`); use `delegate` for sub-agents there (see [multi-agent](multi-agent.md)).
