# Parallel work and task control from a local agent (Hosted MCP)

A local coding agent (Claude Code, Codex, OpenCode) connected to camelRun's Hosted MCP (`https://run.camelai.com/mcp`)
can hand work to the cloud and keep going, or close the laptop:

- `delegate_task` hands one coding task on a GitHub repository to a cloud agent that either opens a pull request
  (`mode: "pr"`, default) or commits locally with push disabled (`mode: "patch"`, no token needed for public repos)
  ([coding-agent-github.md](coding-agent-github.md), "From a local coding agent").
- `fan_out` runs one prompt over a list of items with parallel cloud workers (a swarm, `POST /v2/swarms`).
- `run_workflow` runs a JS workflow (steps, loops, mixed workers); see [workflows.md](workflows.md#from-hosted-mcp-run_workflow).
- `task_status`, `task_result`, `task_item`, `task_cancel` and `cancel_all` follow and stop them by their
  `taskId`: `run:<agentKey>:<runId>`, `swarm:<id>` or `workflow:<agentKey>:<id>`.

## fan_out

```text
fan_out {
  prompt: "Profile {{item}}: pricing, positioning, three weaknesses",
  items: ["Acme", "Globex", "Initech"],
  outputSchema: { type: "object", properties: { name: {type: "string"}, pricing: {type: "string"} } },
  budgetUsd: 3
}
=> { taskId: "swarm:swm_…", status: "running", progress: { done: 0, total: 3, … }, concurrency: 10, budgetUsd: 3, cursor: 0 }
```

- Each item gets its own worker. Its prompt is the template with every `{{item}}` replaced by the item (a string as
  is, anything else as JSON); a template without `{{item}}` gets the item after a blank line. `inputs` is an alias for
  `items`.
- **At most 250 items per call.** Split a longer list over several calls (each is its own swarm and `taskId`), or use
  `POST /v2/swarms` with an API key (2,000).
- **Workers**: a `preset`, or `definition` (one of your definitions); `model` overrides the model, else the
  preset's or definition's, else the account default. The presets:
- **`camelrun/shell` (the default):** `bash` and `files` in the worker's own Linux sandbox, plus `web_search` and `web_fetch`. For items that run commands: tests on several runtimes, builds, installs, scripts, or repo tasks. When `repo` is omitted, the sandbox starts empty and its VM boots only on the first command (a worker that only searches the web boots no VM, creates no repository, and pays no VM time). When `repo` is provided (a `repo_*` ID, GitHub `owner/name`, or `{ id?, github?, ref?, credential? }`), each worker gets its own shallow fork mounted at `/workspace` as a plain tree (no `.git` directory and no GitHub credentials — workers cannot push to a remote), and any edits return as a branch, `diffStat`, and bounded diff. Use `camelrun repo push` from a terminal first to run `fan_out` against a local folder.
- **`camelrun/research`:** `web_search` and `web_fetch` only, no shell and no sandbox. The cheapest worker for web lookups.
- **`camelrun/plain`:** no tools, the model only (classification, extraction, rewriting).

  Repository swarms require the `repo:read` scope (`403` otherwise); private GitHub repositories use your account's stored credentials (`credential:read|write` or a team admin's OAuth grant) during a short-lived async import VM (`phase: "preparing"`, max 25,000 files / 1 GiB tree / 500 MiB per file / 300 s) before workers start. The `coder` preset remains refused in `fan_out` (use `delegate_task` for single-agent PR workflows).
- **Budget, always.** `budgetUsd` caps the whole swarm (default **$5**, at most $50 over MCP): new workers stop
  starting once it is spent, and running ones are stopped at twice it. `itemBudgetUsd` caps each worker.
- **Concurrency 10 by default** (at most 100). The REST default stays 25: an unattended local agent can fan out by
  accident, and a small default keeps that mistake small and leaves the account's busy-agent slots to its person.
- Prompts: at most 200,000 characters per item once rendered, 4 million in all (checked before any is built).
- A definition that attaches credentials runs as workers only for an API key with `credential:read` or
  `credential:write` (`403` for a connected app (OAuth), a team member's key or a narrower scoped key), since its
  workers wield those credentials with your prompts.
- `requestId` makes the call idempotent: the same `requestId` returns the same swarm (`retried: true`), even after the
  swarm has spent the account's credit.
- `wait: true` or `waitSeconds` (at most 45) waits for the swarm before returning; it keeps running either way.
- Results are kept 30 days.

## Collect files on a shared repository

For `fan_out`, use a definition with a shared `repoId` and a key with `repo:read` and `repo:write`.
Workers default to `branch: "new"` on separate `refs/heads/sub/<slug>` branches. You can name a ref under
`refs/heads/sub/` or use `"inherit"` / `"shared"` to share the source branch. `branch: "none"` skips
inheritance and conflicts with an explicit repository.

Pass `collect: ["reports/*.csv"]` to copy matching files by blob hash to the repository's default branch.
The destination is `collected/<child>/<path>` unless `collectTo` replaces the prefix. Existing files are
never overwritten. Both `task_result` and `task_item` report destination paths in each item's `collected` list.
Collection requires one lineage. Top-level `repo` forks per worker and rejects nonempty `collect` with
`collect_cross_lineage_unsupported`.

## Following a task

`task_status { taskId, cursor?, waitSeconds? }` long-polls up to `waitSeconds` (default 20, at most 45 s) and never
fails because a task is still running: it answers `status: "running"` with `nextPollSeconds` and a hint.

For a swarm it returns `state` (`running`, `done`, `failed`, `cancelled`), `progress { done, total, completed,
failed, cancelled, skipped, running, pending, costUsd }` (`done` counts every settled item) and, given a `cursor`,
`newItems`: the items settled since that cursor, in the order they settled (`index`, `status`, a 200-character
`summary`, `costUsd`, `error`), at most 50 per poll (`moreItems: true` when more wait; the call then returns at once
instead of waiting). Pass the returned `cursor` back: each item comes exactly once. `fan_out` starts the cursor at 0. For a run it returns the run's status, reply,
`newEvents` and event cursor, as before.

When a swarm is done:

- `task_result { taskId, cursor?, limit?, status? }`: a page of the table (`index`, `status`, a 400-character
  `summary`, `costUsd`, plus `repoId`, `branch`, and `diffStat` when changed), `limit` 50 by default (at most 200),
  `nextCursor` (an item index) while more remain. For a run handle it returns the run's result.
- `task_item { taskId, index, includeDiff?, diffMaxBytes? }`: one item, bounded to 40 KB of JSON (`taskId`, `index`, and
  `status` first; `text`, structured `output`, bounded `filesChanged` + counts, `repoId`, `branch`, `forkCommit`,
  `headCommit`, `diffStat`, `skipped`, optional unified `diff` defaulting to on up to 16 KB, max 32 KB when the caller
  holds `repo:read`, `usage`, `costUsd`, `error`, and worker ids). Shortened fields are named in `truncated` (the REST
  endpoint `GET /v2/swarms/:id/items/:index` returns `text` and `output` whole, with `includeDiff` defaulting to false;
  `filesChanged` is bounded to 50 non-cache paths there too, and `camelrun repo diff / apply / pull <itemRepoId> --from <forkCommit>`
  handles larger diffs or local application).

## Stopping work

- `task_cancel { taskId }`: a swarm stops launching workers and its running workers are aborted (finished items stay);
  a run is aborted, or dropped if queued. A task that already finished is reported (`cancelled: false`), not an error.
- `cancel_all { confirm: true }` (REST: `POST /v2/cancel-all`): cancels every running swarm, stops every open (running
  or budget-paused) workflow on any agent (`workflowsCancelled`), and aborts every running or queued run **on the account** (not only tasks started from this client). Runs paused for input, schedules and voice
  calls are left alone. Without `confirm: true` nothing is stopped. `more: true` means call again with the returned
  `cursor`.

Both only ever touch the calling account: another account's `taskId` is `swarm_not_found` or `agent_not_found`.

## Completion notifications

`notify: { webhook: "https://…" }` on `delegate_task` or `fan_out` (REST: on `POST /v2/agents/:key/runs` and
`POST /v2/swarms`) POSTs one signed event to that URL when the task settles: `task.completed`, `task.failed` or
`task.cancelled`, and for a run `task.input_required` each time it waits for an answer. `data.taskId` is the handle;
`data` carries the status and a short result (`text` cut to 2,000 characters for a run, its `output` up to 8,000 JSON
characters, and for `task.input_required` the `inputId`, `kind` and `prompt` to answer with `answer_input`; progress
and cost for a swarm). The full result stays on the task.

Deliveries use the account webhooks' envelope and headers and are signed with the account's **task notification
secret**. A person reads it with the account's key or an admin's (not a team member's or an OAuth session); it never
passes through MCP, because it would land in the model's transcript:

```sh
curl -s https://run.camelai.com/v2/webhooks/notify-secret -H "Authorization: Bearer $CAMELRUN_API_KEY"
# rotate: POST /v2/webhooks/notify-secret/rotate
```

A receiver checks `X-CamelRun-Signature: t=<unix>,v1=<hex>` as for account webhooks:
`v1 == HMAC-SHA256(secret, "<t>.<raw body>")`, and drops a stale `t`. The envelope `id` is stable per task and type,
so count each `id` once.

Every swarm also raises `swarm.completed`, `swarm.failed` or `swarm.cancelled` on the account's webhooks
(`POST /v2/webhooks`), with or without `notify`.

## Errors

At the account's runs-per-minute or busy-agent limit, swarm workers queue automatically in FIFO order.
Keep polling the task. A full account queue returns `429 admission_queue_full`. Run requests that explicitly
set `"admission": "reject"` can also return `429` immediately. Avoid retry loops.

For `402 insufficient_credits` or `402 monthly_cap_exceeded`, ask the account owner to add credit or raise the cap.

## Not yet

- A per-key monthly spending cap for the key a local agent uses (today the account's monthly cap applies; see
  `docs/operations/unreleased/mcp-fan-out.md`).
- Slack and email notifications.
