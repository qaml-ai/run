# Multi-agent: sub-agents

With `builtins: ["delegate"]` an agent can hand work to child agents. A child is an ordinary keyed agent of the same
account, made (or found) by the parent, with its own history and runs. The protocol is in the
[v2 API reference](../../v2/docs/API_V2.md) (delegation parks).

## The tools

| Tool | What it does |
| --- | --- |
| `delegate` | Starts a child run and waits for it; returns `{ id, childAgentId, childKey, runId, status, text, output, filesChanged }`. |
| `spawn_agent` | Starts a child run and returns its handle `{ id, childAgentId, childKey, runId, status }` at once. |
| `wait_agent` | `{ childId, runId? }`: waits for a child's run (its latest one by default). |
| `send_message` | `{ childId, prompt, whileRunning?: "queue" \| "steer", wait? }`: another prompt to a child, or a steer of its current run. |

`delegate` and `spawn_agent` take `{ prompt, definition?, key?, model?, instructions?, forkRepo? }`. `wait_agent` and
`send_message` accept only children this agent made.

`delegate` and `wait_agent` do not hold the parent's Durable Object while they wait: the call parks and the child
signals the parent when its run settles or needs input. `delegate` gives up after 6 hours (and aborts the child);
`wait_agent` after 30 seconds. Aborting the parent's run aborts a child it is waiting on.

## Who the child is

- **Key**: `key` if given, else `<parent key>__sub_<random>`. A key that belongs to an agent this parent did not make is
  refused.
- **Configuration**: from `definition` when given, else the parent's: model, instructions, key scope, language,
  skills, compaction, `browser` and `search`. Its builtins are the definition's or the parent's, without `delegate`, so
  a child does not delegate further. Custom `tools` and `mcpServers` come only from the definition.
- **Policies**: the parent's `network` and read-only `workspace` policies are inherited (else the definition's).
- **Workspace**: the child works on the parent's repository and branch. With `forkRepo: true` it gets a fork of the
  parent's repository instead, so its changes stay out of the parent's branch.
- **Budget**: the child's spend limit is the smaller of its configured `spendLimitUsd` and what is left of the parent
  run's limit. What the child spends counts toward the parent run's spend limit.

## Parallel children

Call `spawn_agent` once per child, then `wait_agent` on each. Each child is its own agent, so they run at the same
time. A `wait_agent` that gives up after its 30 seconds fails with `Timed out waiting for child agent`; the child keeps
running, and the model can wait again.

## Forking an agent

`POST /v2/agents/:idOrKey/fork` (`{ key?, atSeq?, atCommit?, forkRepo?, instructions? }`) copies an agent and its
history (up to `atSeq`) into a new agent, with a fork of its repository unless `forkRepo: false`. It is a new agent,
not a child.

## Workflows

For a fixed sequence of runs and commands with cached, replayable steps, see [workflows](workflows.md).
