# Multi-agent: sub-agents

With `builtins: ["delegate"]` an agent can hand work to child agents. A child is an ordinary keyed agent of the same
account, made (or found) by the parent, with its own history and runs. The protocol is in the
[v2 API reference](../../v2/docs/API_V2.md) (delegation parks).

## The tools

| Tool | What it does |
| --- | --- |
| `delegate` | Starts a child run and waits for it; returns `{ id, childAgentId, childKey, runId, status, branch, repoId?, text, output, filesChanged }`. |
| `spawn_agent` | Starts a child run and returns its handle `{ id, childAgentId, childKey, runId, status, branch, repoId? }` at once. |
| `wait_agent` | `{ childId, runId? }`: waits for a child's run (its latest one by default). |
| `send_message` | `{ childId, prompt, whileRunning?: "queue" \| "steer", wait? }`: another prompt to a child, or a steer of its current run. |

`delegate` and `spawn_agent` take `{ prompt, definition?, key?, model?, instructions?, branch?, forkRepo? }`. `wait_agent` and
`send_message` accept only children this agent made.

`delegate` and `wait_agent` do not hold the parent's Durable Object while they wait: the call parks and the child
signals the parent when its run settles or needs input. `delegate` gives up after 6 hours (and aborts the child);
`wait_agent` after 30 seconds. Aborting the parent's run aborts a child it is waiting on. Both `delegate` and
`wait_agent` also work from workflow scripts (`wf.tool("delegate", ...)` and `wf.tool("wait_agent", ...)`).

## Who the child is

- **Key**: `key` if given, else `<parent key>__sub_<random>`. A key that belongs to an agent this parent did not make is
  refused.
- **Configuration**: from `definition` when given, else the parent's: model, instructions, key scope, language,
  skills, compaction, `browser` and `search`. Its builtins are the definition's or the parent's, without `delegate`, so
  a child does not delegate further. Custom `tools` and `mcpServers` come only from the definition.
- **Policies**: the parent's `network` and read-only `workspace` policies are inherited (else the definition's).
- **Workspace**: when the parent has a repository, each child gets its own lightweight branch
  (`refs/heads/sub/<childKey>`) on the parent's repository/lineage starting at the parent's current branch head, so
  parallel children running `bash` or file tools each hold their own ref lease and never collide on `409 ref_leased`.
  The child's commits stay on its branch and do not modify the parent's branch. The parent (or caller) reads a child's
  files from the same repository using the returned `branch`:
  - Inside the parent agent: `read({ path, at: child.branch })`, `list_files({ at: child.branch })`,
    `grep_files({ pattern, at: child.branch })`, or `repo_diff({ from: parentBranch, to: child.branch })`.
  - Over the API: `GET /v2/repos/:repoId/files?at=<child.branch>&path=...` (or `/ls`, `/read-all`, `/diff`).
  Pass `branch: "shared"` to explicitly opt out and share the parent's branch (subject to single-holder ref leases),
  pass a name under `refs/heads/sub/` (e.g. `branch: "worker-1"` or `"refs/heads/sub/worker-1"`; refs outside
  `refs/heads/sub/` are rejected so children cannot attach to another agent's branch), or pass `forkRepo: true` to
  fork the parent's repository into an entirely separate repo. When the parent has a read-only `workspace` policy,
  default delegation reuses the parent's branch without creating new refs. Native `/v2` agents default to
  `delegate.defaultBranch: "new"`; Claude Managed Agents and OpenAI Agents facade sessions default to
  `delegate.defaultBranch: "shared"` so child writes land on the session branch for output/artifact publishing. When
  the parent has no repository yet, pure-LLM children create no repo and bash children lazily provision their own
  independent repos.
- **Budget**: the child's spend limit is the smaller of its configured `spendLimitUsd` and what is left of the parent
  run's limit. What the child spends counts toward the parent run's spend limit.

## Parallel children and `delegate.maxParallel`

Call `delegate` in parallel (via `wf.parallel` + `wf.tool("delegate", ...)`, `codemode` `Promise.all`, or parallel tool
calls), or call `spawn_agent` once per child followed by `wait_agent` on each. Each child is its own agent on its own
branch, so they run at the same time without `ref_leased` conflicts.

Concurrent in-flight `delegate` calls per parent agent default to **16** (`delegate: { maxParallel: 16 }`, configurable
from **1 to 100** on the agent or its definition). Excess `delegate` calls wait in FIFO order until a running child
settles. A `wait_agent` that gives up after its 30 seconds fails with `Timed out waiting for child agent`; the child
keeps running, and the model can wait again.

## Forking an agent

`POST /v2/agents/:idOrKey/fork` (`{ key?, atSeq?, atCommit?, forkRepo?, instructions? }`) copies an agent and its
history (up to `atSeq`) into a new agent, with a fork of its repository unless `forkRepo: false`. It is a new agent,
not a child.

## Workflows

For a fixed sequence of runs and commands with cached, replayable steps, see [workflows](workflows.md).
