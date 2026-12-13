---
name: camelrun-workflows
description: Run long or multi-step work in camelRun's cloud from a local coding agent over Hosted MCP (run_workflow, delegate_task, fan_out), validate it, get notified when it ends, and poll it. Use when work outlives this session, needs parallel workers, or loops until tests pass.
---

# camelRun workflows from Hosted MCP

**Pick the tool.** `delegate_task`: one coding task on a repository (branch and pull request, coding core). `fan_out`: one
prompt over a list of items (swarm batch engine). `run_workflow`: anything with steps, loops, fix-until-green or mixed
workers (JS workflow runner). All three return a `taskId` for `task_status`, `task_result`, and `task_cancel`;
`run_workflow` is the general way to run work asynchronously.

1. **Validate first**: `run_workflow({ code, budgetUsd, validateOnly: true, model? })` compiles and preflights the
   script (syntax, methods, literal `model` ids reported in `plan.models`, definitions, and host) and spends nothing. Fix
   each error by its `fixHint`.
2. **Start it**: `run_workflow({ code, budgetUsd, model?, description?, timeoutSeconds?, maxChildren?, notify: { webhook }, idempotencyKey })`.
   It returns at once with `taskId` (`workflow:<agentKey>:<id>`) and `cursor`, and keeps running after you disconnect.
3. **Get the outcome**: the webhook receives one signed `task.completed`, `task.failed`, `task.cancelled` (and
   `task.idle` at the budget). Or poll `task_status({ taskId, cursor, waitSeconds: 45 })` with each returned `cursor`
   until the status is `completed`, `failed`, `stopped` or `idle` (paused at its budget: cancel it, or a person raises
   the budget). Then `task_result({ taskId })` (results break down spend by model in `perModel`). `task_cancel({ taskId })`
   stops one; `cancel_all({ confirm: true })` stops every running swarm, open workflow and run on the account.

**`code`** is the body of an async function with `camelrun` (permanent alias `wf`) in scope; return the result.

- `camelrun.run(target, prompt, opts?)`: a worker. `target` is an agent key, `{ definition, model? }` or `{ config: { model, instructions } }` (`opts.model` also works on ephemeral/definition workers; overriding an existing agent's model is rejected).
- `camelrun.map(items, (item, i, itemWf) => ..., { concurrency })`: in parallel. **After an `await` inside it, use `itemWf`**.
- `camelrun.parallel([...])`, `camelrun.phase(name, fn)`, `camelrun.step(name, fn)`, `camelrun.sleep(ms)` (at most 10 s per call).
- Without repo, camelrun.agent has no tools (no web or shell), even with a model override. For lookups use camelrun.run({ config: { builtins: ["web_fetch", "web_search"] } }, prompt).
- `camelrun.agent(prompt, { model? })` asks the host agent (or an ephemeral worker when `model` overrides the host default); `camelrun.bash(cmd)` and `camelrun.commit(msg)` need `repo: "owner/name"`.
- `await camelrun.decide({ input: "refund", choices: ["billing", "support"] })` returns `choice`, `confidence` and `scores`.
  The default is `cloudflare/clef-2`. Alternatives include `cloudflare/clef`, `cloudflare/clef-omni`,
  `cloudflare/clef-flash`, `cloudflare/typesafe/jev-1.14.0`, `openrouter/typesafe/jev-1.14` and `openrouter/typesafe/jev-1.13`.
- Replays are deterministic (`Date.now()`, `new Date()`, and `Math.random()` use the workflow's virtual clock and seed; `Date.now()` only advances when a step settles, so use `camelrun.sleep()` instead of polling it); changed code needs a new `idempotencyKey`.

**Budgets.** `budgetUsd` is required over MCP and at most $50. It counts each `camelrun.run`, `camelrun.decide` and `camelrun.agent`
step (rolled up in `perModel`); the workflow pauses at it (`idle`) and stops at 2x.

**Never paste tokens** into `code`, prompts or tool arguments. `repo` uses a GitHub token that a person stored as a
credential (`PUT /v2/credentials/github-<owner>-<repo>`).

Reference: [guides/workflows.md](../../guides/workflows.md).
