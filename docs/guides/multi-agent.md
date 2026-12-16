# Multi-agent: sub-agents

With `builtins: ["delegate"]` an agent can hand work to child agents. A child is an ordinary keyed agent of the same
account, made (or found) by the parent, with its own history and runs. The protocol is in the
[v2 API reference](../../v2/docs/API_V2.md) (delegation parks).

## The tools

| Tool | What it does |
| --- | --- |
| `delegate` | Starts a child run and waits for it; returns `{ id, childAgentId, childKey, runId, status, branch, repoId?, text, output, filesChanged, collected? }`. |
| `spawn_agent` | Starts a child run and returns its handle `{ id, childAgentId, childKey, runId, status, branch, repoId?, branchNote? }` at once. |
| `wait_agent` | `{ childId, runId?, collect?, collectTo? }`: waits for a child's run (its latest one by default). |
| `send_message` | `{ childId, prompt, whileRunning?: "queue" \| "steer", wait? }`: another prompt to a child, or a steer of its current run. |

`delegate` accepts `{ prompt, definition?, key?, model?, thinkingLevel?, sandbox?, instructions?, branch?, forkRepo?, collect?, collectTo? }`,
and `spawn_agent` takes `{ prompt, definition?, key?, model?, thinkingLevel?, sandbox?, instructions?, branch?, forkRepo? }`. `wait_agent` and
`send_message` accept only children this agent made.

`delegate` and `wait_agent` do not hold the parent's Durable Object while they wait: the call parks and the child
signals the parent when its run settles or needs input. Cancelling `delegate` or reaching its 6-hour deadline
aborts the child. A `wait_agent` timeout leaves the child running or queued. Both tools also work from workflow
scripts (`wf.tool("delegate", ...)` and `wf.tool("wait_agent", ...)`).

When you abort an agent or cancel a parent run, camelRun cancels the unfinished child runs each cancelled
run started with `spawn_agent`, `delegate` or a `send_message` follow-up. This also stops a running child's
workspace commands. It applies while the parent waits directly, waits inside codemode or does other work.
Waiting on a child or steering an existing run does not transfer ownership. Children started by other runs
continue, and settled children keep their results.

### Wait before using a child's work

After `spawn_agent`, keep working in parallel. Before reading or merging the child's changes, call
`wait_agent({ childId: child.id, runId: child.runId })`. After 30 seconds a pending wait returns
`{ status, timedOut: true, childId, runId, branch, elapsedMs }`. Keep working or repeat the same wait,
including any collection options. In codemode, parse the result with `JSON.parse(await tools.wait_agent(...))`.

Check for `status: "completed"` before integrating. A completed wait returns the run record and, for a
repository, `branch`, `repoId` and `headCommit`. On a separate branch in the same repo, follow `branchNote`.
Re-read with `read({ path, at: result.headCommit })` or use `collect`. Waiting does not refresh earlier copies.
The commit is the head when the wait finishes. Wait before starting another run on that branch.

Early branch reads are previews. A live workspace can show uncommitted edits mid-command, even if its
reported head stays the same. The parent gets a warning with that head when it reads a running child's
branch with `read`, `list_files` or `grep_files`. The warning stays separate from the file contents.

## Who the child is

- **Key**: `key` if given, else `<parent key>__sub_<random>`. A key that belongs to an agent this parent did not make is
  refused.
- **Configuration**: from `definition` when given, else the parent's: model, instructions, key scope, language,
  skills, compaction, `browser` and `search`. Its builtins are the definition's or the parent's, without `delegate`, so
  a child does not delegate further. Custom `tools` and `mcpServers` come only from the definition.
- A call can override `model`, `thinkingLevel` and individual `sandbox` fields. The call takes precedence over
  the child definition, then the parent. For example, `tools.spawn_agent({ key: "upper", prompt: "Inspect upper",
  thinkingLevel: "high", sandbox: { instanceType: "standard-3" } })` keeps the parent's packages and model.
  A supplied `packages` replaces the whole package map. A new Dockerfile replaces the previous build recipe.
  Children inherit `prewarm: "never"` and otherwise default to `"auto"`, which skips speculative child boots.
  Set `prewarm: "always"` on the child definition or call to opt in.
  Use `sandbox: null` for the bare image and default VM settings. A `delegateRoster` disallows these call overrides.
- **Policies**: the parent's `network` and read-only `workspace` policies are inherited (else the definition's).
- **Workspace**: when the parent has a repository, each child gets its own lightweight branch
  (`refs/heads/sub/<childKey>`) on the parent's repository/lineage starting at the parent's current branch head, so
  parallel children running `bash` or file tools each hold their own ref lease and never collide on `409 ref_leased`.
  The child's commits stay on its branch and do not modify the parent's branch. After completion the parent
  can also inspect the current branch in the same repository.
  - Inside the parent agent: `read({ path, at: child.branch })`, `list_files({ at: child.branch })`,
    `grep_files({ pattern, at: child.branch })`, or `repo_diff({ from: parentBranch, to: child.branch })`.
  - Over the API: `GET /v2/repos/:repoId/files?at=<child.branch>&path=...` (or `/ls`, `/read-all`, `/diff`).
  Pass `branch: "none"` to skip inheritance, `branch: "shared"` to share the parent's branch (subject to single-holder ref leases),
  pass a name under `refs/heads/sub/` (e.g. `branch: "worker-1"` or `"refs/heads/sub/worker-1"`; refs outside
  `refs/heads/sub/` are rejected so children cannot attach to another agent's branch), or pass `forkRepo: true` to
  fork the parent's repository into an entirely separate repo. When the parent has a read-only `workspace` policy,
  default delegation reuses the parent's branch without creating new refs. Native `/v2` agents default to
  `delegate.defaultBranch: "new"`; Claude Managed Agents and OpenAI Agents facade sessions default to
  `delegate.defaultBranch: "shared"` so child writes land on the session branch for output/artifact publishing. When
  the parent has no repository yet, pure-LLM children create no repo and bash children lazily provision their own
  independent repos.
  If another agent is using the workspace VM on a shared branch, `bash` and file writes can return
  `409 ref_leased`. Retry shortly or use a separate branch or workspace.
- **Budget**: the child's spend limit is the smaller of its configured `spendLimitUsd` and what is left of the parent
  run's limit. What the child spends counts toward the parent run's spend limit.

### Find child runs and their cost

Read `GET /v2/agents/:parent/runs/:runId?include=children` or call Hosted MCP
`get_run({ agent: "tour", runId, include: "children" })`. Each entry in `children` identifies a run by
`agentId`, `agentKey` and `runId`, even if you chose a key like `kitchen`. Check `status` again if a child is still running.
A follow-up `send_message` that starts another run belongs to the turn that sent it. Waiting adds no cost to the list.

`treeCostUsd` sums the parent's own cost and each child's `costUsd` once. Each run's
`usage.costUsd` stays separate. Never add the tree total to those charges. If a child has been deleted,
its cost and the tree total are `null`. Older handles retain only their last recorded result.

### Bring files back to the parent

Pass `collect: ["reports/**/*.csv"]` to `delegate` or `wait_agent`. After success, camelRun copies matches by
blob hash within the same repository lineage and returns the parent paths in `collected`. The default path is
`collected/<child>/<path>`. Set `collectTo` to replace the prefix. Existing destinations fail with
`collect_path_conflict`. Forks and `branch: "none"` cannot collect. For asynchronous work, pass both options to
`wait_agent` because `spawn_agent` accepts neither. Omit unused options. A blank model keeps the inherited model.
An empty `collect` list leaves collection off even with `collectTo: "."`. An explicit `forkRepo: true` still forks.

## Parallel children and `delegate.maxParallel`

Call `delegate` in parallel (via `wf.parallel` + `wf.tool("delegate", ...)`, `codemode` `Promise.all`, or parallel tool
calls), or call `spawn_agent` once per child followed by `wait_agent` on each. Each child is its own agent on its own
branch, so they run at the same time without `ref_leased` conflicts.

Concurrent in-flight `delegate` calls per parent agent default to **16** (`delegate: { maxParallel: 16 }`, configurable
from **1 to 100** on the agent or its definition). Excess `delegate` calls wait in FIFO order until a running child
settles.

Parents and children started by `delegate`, `spawn_agent` or `send_message` also share the account's admission
queue (`admission: "queue"` by default). At the busy-agent or runs-per-minute limit, runs wait FIFO for a slot or
a rate token. The queue holds 2,000 runs for up to 1 hour. Callers that set `admission: "reject"` on an agent run
get an immediate `429 concurrency_limit_exceeded` or `429 rate_limited`.

## Forking an agent

`POST /v2/agents/:idOrKey/fork` (`{ key?, atSeq?, atCommit?, forkRepo?, instructions? }`) copies an agent and its
history (up to `atSeq`) into a new agent, with a fork of its repository unless `forkRepo: false`. It is a new agent,
not a child.

## Swarms: batch API and `builtins: ["swarm"]` leader tools

For large fan-outs without writing a workflow script, use the native `/v2/swarms` batch API or equip a leader agent
with `builtins: ["swarm"]`. Both sit directly on the same core fan-out engine (`executeSwarmChild`) as `wf.run`/`wf.map`
(per-child branches, minimal default `builtins: []` for ephemeral workers, durable `admission: "queue"` queueing, real-spend
budget accounting, and durable SQLite/Alarm orchestration).

### Batch API (`/v2/swarms`)

```sh
curl -X POST "$CAMELRUN_URL/v2/swarms" \
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" \
  -d '{
    "target": { "definition": "classifier" },
    "items": ["Ticket 1", "Ticket 2", "Ticket 3"],
    "concurrency": 25,
    "spendLimitUsd": 2.00,
    "idempotencyKey": "tickets-2026-12-09",
    "wait": false
  }'
```

- `POST /v2/swarms` accepts `target` (existing agent key/id, `{ definition }`, or inline `{ config }`), `items`
  (or `inputs`: strings or `{ prompt?, input?, target?, metadata?, outputSchema?, spendLimitUsd?, timeoutSeconds?, branch?, collect?, collectTo?, fork?, keepAgent? }`),
  `concurrency` (`1–100`, default `25`), `spendLimitUsd` (total swarm cap), `itemSpendLimitUsd`, `idempotencyKey`, and `wait` (`true` or `false`).
- `GET /v2/swarms/:swarmId?limit=100&cursor=...&status=...` returns live `progress` counts (`total`, `pending`, `running`,
  `completed`, `failed`, `cancelled`, `skipped`), cumulative `costUsd` and `usage`, and paginated per-item results.
- `GET /v2/swarms/:swarmId/items/:index` reads one item's full text, structured output, branch, files changed, and usage.
- `GET /v2/swarms` lists recent swarms for the tenant; `POST /v2/swarms/:swarmId/cancel` cancels an in-flight swarm.
- SDKs: `client.swarms.create/get/getItem/list/cancel/wait` in `@camelai/run` (TS) and `camelai-run` (Python).

### Leader tools (`builtins: ["swarm"]`)

Agents with `builtins: ["swarm"]` get three tools (directly callable by the model and from `codemode` under `swarm.*`):

| Tool | What it does |
| --- | --- |
| `map_agents` | `{ target, items, concurrency?, outputSchema?, spendLimitUsd?, itemSpendLimitUsd?, branch?, collect?, collectTo?, fork?, keepAgents? }`: fans out over up to 250 items with bounded concurrency and returns a compact summary (`<= 24,000` chars) plus `swarmId`. |
| `run_agents` | `{ tasks: [{ target, prompt \| input, ... }], concurrency?, spendLimitUsd?, branch?, collect?, collectTo?, fork? }`: runs heterogeneous tasks across specialist definitions or agents in parallel. |
| `get_swarm_result` | `{ swarmId, index?, cursor?, limit?, status? }`: reads full item outputs on demand without bloating the leader's context window. |

New `map_agents` and `run_agents` workers inherit the leader's repo on `refs/heads/sub/<slug>` from its committed
head by default. Set `branch: "none"` to opt out or `"shared"` / `"inherit"` to share the branch. Both tools
accept `collect` and `collectTo` as defaults or per item/task. Check `results[i].collected` for host paths
copied before cleanup, or read the full item with `get_swarm_result` if the compact response omitted it.

## Thin adapters: Claude Managed Agents and OpenAI Agents

Both compatibility facades map onto camelRun's native core primitives rather than duplicating orchestration engines:

| Compatibility concept | Native camelRun v2 primitive |
| --- | --- |
| CMA `multiagent.subagents` + `session.thread_*` | `builtins: ["delegate"]` + `delegateRoster` + `children` table (`sthr_*`) |
| CMA `multiagent.workflows` + `workflow_run.*` | `builtins: ["workflows"]` + `workflowRoster` + `wf.run`/`wf.map`/`wf.phase` (`wrun_*`, `wrph_*`) |
| OpenAI Agents handoffs / agents-as-tools | `delegate` / `spawn_agent` (single handoff or tool call) or `map_agents` / `run_agents` (parallel fan-out) |

## Workflows

For programmable multi-phase fan-out with cached, replayable steps (`wf.run`, `wf.map`, `wf.phase`), see [workflows](workflows.md).
