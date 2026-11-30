# Multi-agent: sub-agents

> **Retired v1 API.** This page documents the v1 API (`/v1`) and v1 SDKs, retired on 2026-11-21; production answers `410 V1_OPERATION_RETIRED`. For v2 see the [quickstart](../quickstart.md), [concepts](../concepts.md) and the [v2 API reference](../../v2/docs/API_V2.md).

The `delegate` built-in lets an agent hand a task to a **sub-agent** and get its
answer back as the call's result, while it keeps the conversation. This is the
OpenAI Agents SDK's `agent.as_tool()` and LangGraph's supervisor. The runtime
runs it, and it is durable: a sub-agent is an agent of its own, and a parent
whose node is lost while it waits collects the sub-agent's answer on another
node.

The `agents` built-in starts sub-agents in the **background** instead: the
model goes on at once, and each one's answer arrives as a message of its own
when it ends. See [Background sub-agents](#background-sub-agents).

For a plan with many sub-agents, a code mode script coordinates delegate calls.
See [Workflows in code](#workflows-in-code).

camelRun has no handoffs: an agent cannot pass its conversation to another
agent. See [Coming from the OpenAI Agents SDK](#coming-from-the-openai-agents-sdk).

## Sub-agents: `delegate`

Give an agent the `delegate` builtin and say whom it may delegate to: its
`agents`, by definition key or id. The SDKs add the builtin when you pass the
settings.

```ts
await agents.runtime.upsertDefinition("researcher", {
  name: "Researcher", description: "Finds sources and summarizes them",
  systemPrompt: "You research a question and answer with sources.", builtins: ["web_search", "web_fetch"],
});

const lead = await agents.upsert("research-lead", {
  instructions: "You plan research and write the report. Delegate each question to the researcher.",
  delegate: { agents: ["researcher"] },
});
const run = await lead.run("Compare the three largest EV makers' 2025 margins.");
```

```python
await agents.runtime.upsert_definition("researcher", name="Researcher", description="Finds sources and summarizes them",
    systemPrompt="You research a question and answer with sources.", builtins=["web_search", "web_fetch"])

lead = await agents.upsert("research-lead",
    instructions="You plan research and write the report. Delegate each question to the researcher.",
    delegate={"agents": ["researcher"]})
run = await lead.run("Compare the three largest EV makers' 2025 margins.")
```

A definition takes the same settings, for every agent made from it:

```json
{ "name": "Research lead", "systemPrompt": "…", "builtins": ["delegate"], "delegate": { "agents": ["researcher", "writer"] } }
```

The model gets a `delegate` tool that lists the agents with what each is for
(the definition's `description`, unless the entry gives its own):

| Argument | |
| --- | --- |
| `agent` | Which agent, by its name in the list |
| `instructions` | Instead of `agent`, with `instructions: true` in the settings: who a sub-agent the model designs itself is and how it works, on its own model. It gets them with its task, as its first message |
| `task` | What to do. The sub-agent sees only this, not the conversation |
| `output` | A JSON Schema for an object: the answer comes back in that shape (see [Structured output](structured-output.md)) |
| `computer` | `"share"` (default with a parent computer): the parent's machine; `"none"` (default without one): no computer; `"fresh"`: a new computer with the parent's connection settings; `"fork"`: a copy of the parent's computer disk, one snapshot for all the children of the response (see [Forking a computer](computers.md#forking-a-computer)) |

The call's result is `{ agentId, requestId, status, text, output?, error? }`.
`status` is `completed`, `input_required` (the sub-agent waits on a person) or
`failed`. The model sees a failed or waiting sub-agent as a failed call, with
the reason.

### Who the sub-agent is

An entry in `agents` is one of these:

| Entry | The sub-agent |
| --- | --- |
| `"researcher"` or `{ definition: "researcher", name?, description? }` | A new agent made from the definition, for each call |
| `{ agent: "billing-specialist", name?, description? }` | Your existing agent with that key. It keeps its own history across calls. Runs queue, one at a time, like any of its runs |
| `instructions: true` (a setting, not an entry) | A new agent on the parent's model, with the parent's `web_search` and `web_fetch` if it has them. Its system prompt is the runtime's: the model's instructions come first in its first message (`Your role:`, then `Your task:`), with its parent's authority, so the parent's later messages can amend them. A system prompt would outrank them: models held to it and ignored the parent's corrections. It shares the parent's files: the parent's mounts as they are, at the same paths, so a path the parent names works for it as is (a definition's sub-agent has the definition's mounts) |

A sub-agent the runtime makes is a real agent:

- It is **linked to its parent**: `parentAgentId` and `parentRunId` in
  `GET /v1/agents/{id}` and the agent list, and in the metadata of its run.
- It **acts for whom the parent acts** (`subject`, `context`) and uses the
  parent's key scope. Its tasks and notifications bill the sending run's
  payer and bucket, even when that run sets `endUser`; tool identity stays the owner's. Its tool servers'
  [identity tokens](tools.md) also name its parent and its chain's first agent
  (`par` and `root`; `identity.parentAgentId` and `rootAgentId` in the SDKs).
- It is **reached only through its parent**. A prompt to it
  (`POST /v1/agents/{child}/prompt`, a steer, a channel's or an MCP client's
  message, a `continue`, a code run) or a schedule on it (`POST
  /v1/agents/{child}/schedules`) is refused with 409 `SUBAGENT_VIA_PARENT`:
  `<id> is a sub-agent: message its parent, which reaches it with
  send_message`. Its definition's `schedule` builtin is left out of its tools
  (`schedule`, `list_schedules`, `cancel_schedule`). Its parent's
  `send_message`, `wait_agent` and `interrupt_agent` reach it as before. You
  can still answer its questions and approvals (`POST
  /v1/agents/{child}/inputs/{inputId}`), read its history, events and requests,
  abort it and delete it. A named agent a parent delegates to (`{ agent: "…" }`)
  is not one the runtime made, and stays yours to prompt.
- An inline child **shares the parent's volume mounts**, including its mounted
  workspace, at the same paths. A child made from a definition uses that
  definition's mounts. Mount a shared [volume](files.md#volumes) in both
  definitions to exchange files.
- It **lives a day**, as a scratch agent does. Read its history in the meantime
  with its id, from `run.toolCalls`:

```ts
const call = run.toolCalls.find(call => call.tool === "delegate");
const child = await agents.get(call.agentId!);
console.log(await child.history());
```

### Parallel sub-agents

The model may call `delegate` several times in one response. The calls run at
once, up to `maxParallel` (default 4) per run; the rest wait their turn. This is
map-reduce: one call per item, and the model combines the answers.

```ts
delegate: { agents: ["researcher"], maxParallel: 8 }
```

### Workflows in code

A workflow is an ordinary code mode script. Enable the `delegate` builtin and
its targets as above. The model can fan out tasks with `Promise.all`, or use
loops to pass one child's answer to the next:

```js
const tasks = ["Compare battery life", "Compare repairability", "Compare prices"];
const output = {
  type: "object",
  properties: { summary: { type: "string" } },
  required: ["summary"],
  additionalProperties: false,
};
const answers = await Promise.all(tasks.map(task => tools.delegate({
  agent: "researcher", task, output,
})));
return answers.map((answer, index) => ({ task: tasks[index], ...answer.output }));
```

`output` gives each child a schema for its structured answer. The script's
return value is what the model reads. Scripts survive a node restart: Pi
replays the script and finished delegate calls are not made again. Await every
delegate call; unfinished children are stopped when their script ends.

A script makes at most 256 tool calls, delegate calls included. At most 32 are
out at once: a `Promise.all` over more starts the rest as earlier ones answer.
Waiting on delegate is not on the script's clock (its wall time counts only its
own work and other tools' calls), and a waiting script holds none of its
account's code slots, so its children can run code. `delegate`'s
`maxParallel` still bounds how many children run at once.

### Computers

A sub-agent shares its parent's computer by default (`computer: "share"`). It uses
exactly the same connection, provider, session and filesystem, concurrently with
the parent. Grandchildren share the same machine. Only the parent can start,
stop or replace it; a child's `computer_start` or `computer_stop` is refused.
Give each child its own directory or git worktree. Never switch branches in a
checkout another agent is using. If the parent's machine stops, the child must
finish and report back; only the parent can restart it.
A child's first use starts the parent's machine if it has never been started, and
resumes it after idle suspension. An explicit stop, deletion or expired lease
refuses the child's call; the child should finish and report back.
Children's computer activity counts toward the parent's idle policy. The machine
is billed to its owner as before; sharing creates no new machine or charge.

Without a parent computer, the default is `"none"`. A parent has a computer when a
connection is attached to it or, on Workers, when its definition declares
`computer` (`"computer": {}` for the default one) or it was given one as a
sub-agent; a deployment that offers computers does not give every agent one. A child made from a definition
that declares its own computer keeps it. Existing named agents and tool spawn
directive targets keep their own computers. Use `"none"` explicitly to opt out,
`"fresh"` for a new machine, or `"fork"` for a separate copy of the parent's disk.

If the parent has a [computer connection](computers.md), a child made with
`computer: "fresh"` gets a separate connection with the same provider, credentials, managed
setting, lease and daily limits. This covers inline and definition children,
`delegate` and `spawn_agent`. Existing named agents and
agents targeted by tool spawn directives keep their own connections.

The child calls `computer_start` to start its own session. With `"fresh"`, no machine or session
is shared, and grandchildren share the child's new machine by default. Set `subagents: false` when attaching
the parent's computer to opt out. Each connection is billed independently under
the usual rules, using the child's account and the current run's payer and bucket.

Deleting or expiring the child stops its session and detaches its connection.
When a `delegate` child finishes its task, its machine stops and releases its
slot; the agent and its connection remain available for a later task. Background
`spawn_agent` children keep their machines until stopped, expired or deleted, so
you can message a finished worker again.
Delete a child you no longer need, or have it call `computer_stop` after saving
its results. Deleting the parent also deletes the children the runtime made.

For separate computers, the parent cannot mount a child's computer. Children exchange files through
shared volumes: copy results from `/computer` to a volume both agents mount.
Parent mounts of child computers are a possible follow-up.

Each root agent tree may run **4 machines concurrently** by default. Set
`computerLimit` on its definition or agent (an integer from 1 to 64) to override
the tenant default. Operators set the tenant default with `computerLimit` in the
tenants file, or `PUT /v1/tenants/{id}/limits` for a self-serve tenant. Descendants
use the root's cap. Shared children use no additional slot. Forks and fresh
computers count only while running; stopped or saved machines do not count.
At the cap, a new start is refused: use `computer: "share"` or wait for a child
to finish and release its machine. The cap never stops a running machine.

### Limits

Sub-agents are agents, so everything that bounds agents bounds them, and the
parent's limits cover them:

| Limit | |
| --- | --- |
| Depth | A sub-agent's sub-agents count. Delegation stops at `maxDepth` (default 2: a parent, its children and theirs; at most 5). Past it, the call fails and the model does the work itself. Only the runtime places a run in a chain, and a prompt of yours that sends the `delegation*` metadata keys starts a chain of its own. On Node the runtime signs its child runs' `delegation*` metadata (`delegationSignature`). On Workers the place goes with the run through the runtime's own binding and is stored with it; the `delegation*` keys in its metadata are a copy for readers, never trusted. A sub-agent's turn that a notification or message started is where the sub-agent was made: its depth, limit and chain's first agent hold there too |
| Fan-out | `maxParallel` calls in flight per run (default 4, at most 64) |
| Busy agents | A running sub-agent takes one of your account's busy slots. At the limit, the call fails with `BUSY_AGENT_LIMIT` |
| Spend | Your account's spend limits apply to sub-agents too. A parent's own spend limits (the agent's, and the run's `spendLimit`) bound its sub-agents: each gets what the parent has left as its run's spend limit (shared evenly among sub-agents running at once), and what it spent counts against the parent's. `run.usage.subagentCostUsd` says how much that was |
| Run rate and run limits | A sub-agent's run counts against your account's run rate. Its definition's `runLimits` apply to it |

Parallel sub-agents split what the parent has left: each holds its share until
it ends, and a later call gets an even share of what no running sub-agent
holds. So together they stay within the parent's limit, but for the one
response each may finish past its own.

An agent cannot delegate to an agent already working on its chain (it would
wait on itself), and an agent's own key cannot change any of these settings.
The model calls `delegate` directly, never from `codemode`.

### Cancelling

Aborting the parent's run (`agent.abort()`, `POST /v1/agents/{id}/abort`)
aborts the sub-agents it is waiting on (and cancels the parent's queued runs), and answers once they have ended (at
most 10 seconds): what they spent by then counts in the aborted run's `usage.subagentCostUsd` and against the parent's
spend limit. So does deleting the parent, which deletes the sub-agents the runtime made for it too. A named agent is
aborted only while it runs the parent's task, never another.

### When a node is lost

A sub-agent is keyed by the parent's tool call, and its run by the call too. If
the parent's node is lost while it waits, the parent's run resumes on another
node and makes the call again. That call finds the same sub-agent and run, and
waits for its answer; the task never runs twice. The sub-agent, if its own node
was lost, resumes like any agent. Each sub-agent has a row in `agent_children`, written before its prompt is sent, so
an abort or delete of the parent reaches it from any node, even before the parent's run resumes. Should the parent's
run end without its answer, the sub-agent is aborted, and what it spent is still charged to the parent's spend limit.

### Watching sub-agents

A sub-agent's progress can appear on its parent's event stream. Ask for it:
`subagents: true` in the SDKs, or `?subagents=1` on the events URL. Without it
you get none of these events.

| Event | |
| --- | --- |
| `subagent_start` | `{ toolCallId, agentId, requestId, name, depth }`: the call started its sub-agent |
| `subagent_event` | deprecated (Node only, for older SDKs): one of the sub-agent's events, relayed. Read the sub-agent's own stream by its `agentId` instead; the SDKs' `subagents: true` does |
| `subagent_end` | `{ toolCallId, agentId, requestId, status, error? }` |
| `subagent_progress` | `{ toolCallId, agentId, name, text }`: the sub-agent's latest [progress report](#progress) |

A delegate sub-agent's progress report is also its call's progress, as a tool
server's is: a `tool_execution_update` of the `delegate` call, with `details:
{ type: "progress", tool: "delegate", message }`, which every watcher gets and
`<AgentChat>` shows under the call. The model waiting on the call sees none of
it: its answer is the call's result.

```ts
const lead = await agents.upsert("research-lead", { delegate: { agents: ["researcher"] }, subagents: true });
for await (const part of lead.stream("…")) {
  if (part.type === "subagent_start") console.log(`→ ${part.name} (${part.agentId})`);
  if (part.type === "subagent_end") console.log(`← ${part.agentId}: ${part.status}`);
}
```

In a browser, the watcher (`@camelai/run/watch`, with `subagents: true`) folds
them into `state.subagents`, by delegate call, and a chat made with
`watch: { subagents: true }` shows each sub-agent as a collapsible transcript
under its call in `<AgentChat>` (`part.subagent` for a tool renderer of your own).
A browser token that lists its `events` needs these types listed too.

A sub-agent's events are relayed while it runs on the same node as its parent,
which it does unless a node was lost; its own stream and history always have
everything.

## Background sub-agents

The `agents` builtin gives the model five tools, with the same `delegate`
settings (whom it may start, `maxDepth`, `maxParallel`). The builtin needs them,
as `delegate` does; an agent may have both builtins.

```ts
const lead = await agents.upsert("research-lead", {
  instructions: "Start a researcher for each question, and write the report as their answers come in.",
  builtins: ["agents"], delegate: { agents: ["researcher"], maxParallel: 8 },
});
```

| Tool | |
| --- | --- |
| `spawn_agent({ agent \| instructions, task, output?, name? })` | Starts a sub-agent, as `delegate` would, and returns `{ agentId, name }` at once. `name` is the model's handle for it, unique among its running sub-agents (default: the agent's name and a number, `researcher-1`) |
| `wait_agent({ agents?, timeoutMs?, untilProgress? })` | Waits until one of the given sub-agents (names or ids; default: any running one) ends, one of them sends a message, with `untilProgress: true` one of them [reports progress](#progress), or `timeoutMs` passes (default 5 minutes, at most 10). Returns each one's `status`, with the answer (`text`, `output?`, `error?`) of those that ended and the `progress` of those running; `messaged` names who sent a message, which the model reads next |
| `list_agents()` | The agent's sub-agents: `{ agentId, name, status, startedAt, endedAt?, progress?, progressAt? }`, `status` being `running`, `completed`, `failed`, `aborted` or `input_required`, and `progress` a running one's latest [report](#progress) |
| `send_message({ to, text })` | Messages one of its sub-agents (name or id) or, from a sub-agent, its parent (`"parent"`). See [Messages](#messages) |
| `interrupt_agent({ agent })` | Aborts one of its running sub-agents; its notification follows with status `aborted` |

The sub-agent is the same as a delegated one: the same targets, chain and
depth limit, identity and key scope, and it lives a day. Its run's spend limit
is a share of what its parent agent may still spend (its `spendLimit`): what no
running sub-agent holds, split evenly among the slots `maxParallel` leaves, so
sub-agents started together share it rather than each getting all of it. A stateless run
(`POST /v1/runs`) cannot start one: nothing would hear it end.

### Notifications

When a sub-agent's run ends (completed, failed, aborted, or waiting on a
person), the runtime sends its parent a prompt with request id
`child_<the child's request id>`. It queues behind the parent's running turn,
or starts a turn if the parent is idle. Its message is a user message with a
source of its own, in history, events and exports:

```json
{ "role": "user", "content": [{ "type": "text", "text": "Found 3 sources: …" }],
  "source": { "kind": "agent", "agentId": "client_…", "name": "researcher-1" }, "requestId": "child_spawn_…",
  "metadata": { "agentId": "client_…", "name": "researcher-1", "status": "completed", "output": { … }, "usage": { … },
    "durationMs": 83400, "toolCalls": 7 } }
```

`durationMs` runs from the call that started the sub-agent to its ending.
`toolCalls` counts its run's tool calls; its result lists the first 100.

The model reads it in a block only the runtime writes, never as the person,
with what the run took: its time, model responses, tool calls, tokens (input,
output and cache) and cost, its own sub-agents' included:

```text
<agent_notification name="researcher-1" status="completed" took="1m23s" model_calls="5" tool_calls="7" tokens="41k" cost_usd="0.031">
Found 3 sources: …
</agent_notification>
```

The sub-agent's text cannot close the block or open another: such tags in it
(and in any user message or tool result) are neutralized, as sender blocks are.
UIs should render a message with `source` as a notification, not as the user.

A sub-agent whose ending a `wait_agent` call answered adds no notification:
one already on its way ends without its message (`result.skipped`).

Endings that wait together ride in one turn. When a notification lands, every
other sub-agent that has ended but whose ending has not reached the parent yet
comes with it, as a block of its own after the first, in the same message:

```text
<agent_notification name="mul" status="completed" took="21s" …>
PR 1
</agent_notification>
<agent_notification name="cap" status="completed" took="20s" …>
PR 2
</agent_notification>
```

That message's `metadata.batch` lists the endings it carried, each with its
notice's metadata, its `text`, its `costUsd` (charged to that turn) and its
`requestId`. Each carried ending's own request then lands nothing of its own:
it ends with `result.skipped`. Every ending reaches the parent exactly once, as
a notification or in one's batch, and a parent lost as it lands one lands the
same batch on its next owner. A person's message, and an agent's message, are
never carried: each keeps a turn of its own.

A parent waiting on a person (an approval, `ask_user`) gets its notifications
once they answer: a new message would supersede what it asked.

A sub-agent that waits on a person notifies with status `input_required`, and
`metadata.inputs` lists what it asked. Answer its inputs as any agent's
(`POST /v1/agents/{child}/inputs/{id}`, or a browser token with the `children`
scope reads them); it resumes, and its next ending notifies again.

### Hearing endings mid-turn

By default (`delegate.notify: "turn"`), an ending that reaches a parent whose
turn is running waits for that turn to end, then starts one of its own. With
`delegate.notify: "asap"`, it joins the running turn at its next step, after
the tool results the turn is waiting for, as a child's message to its parent
does. The model reads the same `<agent_notification>` block (with any endings
it carries), mid-turn, and can act on it without ending the turn. Its request
ends with `result.steeredInto` naming the turn. An ending that arrives as the
turn ends runs as a turn of its own, as with "turn".

```json
{ "builtins": ["agents"], "delegate": { "agents": [{ "name": "worker", "definition": "worker" }], "notify": "asap" } }
```

A `wait_agent` in flight still takes an ending into its own result. While a
wait runs, endings are left for it, as with "turn". Each ending still reaches
the parent exactly once. `spawn_agent`'s description tells the model when its
answers arrive.

### Progress

A sub-agent the runtime made (a `spawn_agent` or `delegate` child) has
`report_progress({ text })`: a line or two on how its task is going. A report
is status, not a message. The parent is never interrupted for it, and it never
starts a turn or counts against the wake cap:

- **Latest wins.** Each running sub-agent has one current report; a new one
  replaces it. It is at most 500 characters, and a turn reports at most 100
  times.
- **It rides on the parent's next tool result.** When the parent's model gets
  the result of any tool it called, the runtime adds the reports it has not
  seen yet, latest only:

  ```text
  <agent_updates>
  Progress your running sub-agents reported (latest each; no answer needed):
  - researcher-1 (12s ago): Read 3 of 5 sources; now comparing margins
  </agent_updates>
  ```

  Only the runtime writes this block: the tags are neutralized in a report's
  text and anywhere else. In history it is a part of that tool result of its
  own, `{ type: "text", text: "<agent_updates>…", agentUpdates: true }`, so a
  UI can show it apart from the tool's output. A parent that moves to another
  node may be shown a report once more.
- **`list_agents` and `wait_agent` show it** as `progress` and `progressAt` of
  each running sub-agent; what they showed is not repeated with the next
  result.
- **A waiting parent can watch it.** `wait_agent` does not end for a report,
  unless the model asks: with `untilProgress: true`, a report it has not seen
  ends the wait too, with `updated: ["researcher-1"]` and each one's latest
  `progress`. It answers no sooner than 15 seconds into the wait
  (`AGENT_PROGRESS_WAIT_MS`), so a sub-agent reporting each step costs its
  parent one model call per 15 seconds at most, with its latest report. The
  model reads how the work goes, and corrects a sub-agent that went off track
  with `send_message`, which reaches it while it works.
- **An ending supersedes it.** Once a sub-agent's run ends, its reports are
  shown no more: its notification (or `wait_agent`) carries its answer.
- **Watchers see it at once**, as `subagent_progress` (see [Events](#events)),
  while the parent runs on the sub-agent's node.

Use `send_message` to `"parent"` instead for something the parent must act on:
that interrupts it (see [Messages](#messages)).

### Messages

`send_message` goes between an agent and its own sub-agents and parent, no one
else:

- **Parent to sub-agent:** the text joins the sub-agent's running turn, or
  starts a turn that keeps its history. A sub-agent that had finished works
  again, and its answer comes back as a new notification. The sub-agent reads
  `<agent_message name="parent">…</agent_message>`.
- **Sub-agent to parent:** `to: "parent"`, which the runtime resolves through
  the run's signed chain, without the sub-agent's turn ending. A parent that is
  running takes it into that turn at its next step, after the tool calls it
  is making, as a person's `whileRunning: "steer"` prompt is taken. It starts
  no turn, and its request ends `steeredInto` that turn. A `wait_agent` in
  progress returns at once, with `messaged: ["researcher-1"]`, so the model
  reads the message next. An idle parent gets it as a turn of its own, as a
  notification. Either way the model reads `<agent_message
  name="researcher-1">…`, with `source` and `metadata.kind: "message"`, and the
  parent's stream has `subagent_message` (`{ agentId, name, text }`). The call
  answers `into: "its running turn"` or `"a new turn of its own"`. A sub-agent
  the runtime made has `send_message` even without the builtin.

A turn sends at most 20 messages, and the turns messages start count against
the wake cap below, so two agents messaging each other stop.

### Stopping sub-agents

- `interrupt_agent`, or `POST /v1/agents/{child}/abort` for one sub-agent: its
  turn is aborted, and its parent's notification says `aborted`.
- Aborting the parent (`agent.abort()`, `POST /v1/agents/{id}/abort`) aborts its
  running sub-agents too. `{ "children": "keep" }` (`abort({ children: "keep" })`)
  leaves them running.
- An abort never drops a notification: one waiting for its turn, or about to
  start it, lands in history without a turn (its run ends `aborted`).
- Deleting the parent aborts its running sub-agents and deletes the ones the
  runtime made. Named agents it started (`{ agent: "…" }` targets) stay.

### Exactly once

Each sub-agent has a row in `agent_children`, written before its prompt is sent
and keyed by the `spawn_agent` call, so a turn resumed on another node finds
the same sub-agent and never starts a second. Its ending is delivered by the node
that ran it, as the run ends, and otherwise by a sweep on any node (every
`AGENT_CHILD_SWEEP_MS`, default 15 s). Every delivery sends the same request,
which the parent takes once, so a node lost on the way (the sub-agent's, the
parent's, or both) delays the notification by a sweep and never repeats it.

On Workers the parent keeps a `children` table in its own storage, and the sub-agent's ending is durable on the
sub-agent's side: the run's outcome and its ending are written together to the sub-agent's outbox, and the
sub-agent's alarm delivers the ending to its parent, with jittered backoff (1 s doubling to 5 minutes), until the
parent takes it (once: it checks its row). A parent that is evicted or hibernating hears it when the delivery wakes it; nothing on its side polls its
sub-agents. Progress reports travel the same way.

### Cost and loop guards

- What the sub-agent spent is charged to the parent's spend limit when its
  notification lands (or its `wait_agent` answers it), and shows in that run's
  `usage.subagentCostUsd`.
- Spend limits apply to the turns notifications start. A parent at its limit
  gets the notification in history, without a turn: the run ends with
  `stopped: "spend_limit"`.
- Notifications and messages may start at most `AGENT_WAKES_PER_HOUR` turns
  (default 100) per chain of agents (counted by its first agent) and clock hour,
  so agents that keep starting each other stop. Past it, a notification or
  message lands in history without a turn, and its run ends with
  `stopped: "agent_loop_limit"`, naming the limit. Send the agent a message to
  go on. A refusal is recorded before the message lands, so a node lost then
  never lets the turn run on another.
- At most `maxParallel` sub-agents run at once per parent; past it,
  `spawn_agent` fails and the model waits for one.

### Events

With `?subagents=1` (`subagents: true` in the SDKs), the parent's stream has
`subagent_start` (with `background: true`) when a sub-agent starts,
its own events on its own stream (by its `agentId`), and
`subagent_end` (with `background: true`, `name` and `status`) when its
notification lands or a `wait_agent` answers it, `subagent_message` when it
messages its parent, and `subagent_progress` (with `background: true`) when it
reports progress. Its own stream and history always have everything.

A browser token minted with the `children` scope (with the others it needs:
`{ "scopes": ["events", "history", "children"] }`) reads the agent's sub-agents
too, by their ids, as it reads the agent: a chat can reload a sub-agent's
transcript with its parent's token.

### Listing an agent's children

`GET /v1/agents/{id}/children` (`agent.children()` in the SDKs) lists the
sub-agents the agent's `delegate` and `spawn_agent` calls started, and those
its tools' spawn directives started. The newest come first, at most 200. Each
one is shown as its latest run says (a message or a resume starts it again):

```json
{ "children": [
  { "agentId": "client_…", "name": "readme-badge", "background": true, "status": "completed",
    "requestId": "spawn_…", "toolCallId": "call_…", "attempt": 1, "startedAt": 1762400000000, "endedAt": 1762400064000,
    "delivered": true },
  { "agentId": "client_…", "name": "bump-sdk", "background": true, "status": "running",
    "requestId": "spawn_…", "toolCallId": "call_…", "attempt": 1, "startedAt": 1762400100000,
    "progress": "tests pass; pushing", "progressAt": 1762400160000 }
] }
```

| Field | |
| --- | --- |
| `background` | `true` for a `spawn_agent` child, whose answer is a notification. `false` for a `delegate` child, whose answer is the call's result |
| `status` | `running`, `completed`, `failed`, `aborted` or `input_required`, as `list_agents` says |
| `requestId` | its latest run, on the child: `GET /v1/agents/{agentId}/requests/{requestId}`, or its events with `?request=` |
| `toolCallId` | the parent's call that started that run (`spawn_agent`, `delegate` or `send_message`) |
| `attempt` | which attempt of that call the run is: `1`, unless the call was made again on purpose (a rerun, or an abort then a re-issue), which makes a new child rather than returning the one that ended |
| `delivered` | for a child that ended or waits on a person: whether its answer has reached the parent yet. That is, its notification landed, or a `wait_agent` or the `delegate` call took it. `false` means a notification is still on its way, and it will start or join a turn of the parent's |
| `progress`, `progressAt` | a running child's latest [progress report](#progress) |
| `error` | why a background child's run failed or was aborted |

Use it to tell when the whole tree has settled, without reading history: the
agent's `GET …/state` has nothing running or queued, and every child has ended
with `delivered: true`. Ask the children's own `children` for grandchildren.

The agent's own token reads it at `/clients/{id}/children`. A browser token
needs the `children` scope.

### Workers your tools prepare

A tool can start a sub-agent for the model, so the model never names an agent:
your tool does the authorization and setup with your API key, and answers with
a spawn directive. Use it for workers per customer object (a bot, a repo, a
ticket) that keep their history across tasks.

```ts
import { serveTools, spawnAgent } from "@camelai/run/server";
import { tool, schema } from "@camelai/run";

export default { fetch: serveTools({
  work_on_bot: tool({
    description: "Hand a task to the bot's worker", input: schema.Object({ bot: schema.String(), task: schema.String() }),
    execute: async ({ bot, task }, { identity }) => {
      await assertOwnsBot(identity!.rootAgentId ?? identity!.agent, bot);
      const worker = await agents.upsert(`bot-worker-${bot}`, { instructions: "You maintain one bot." });
      return spawnAgent({ agent: worker.id, task, name: `bot-${bot}` });
    },
  }),
}, { runtime: "https://run.camelai.com", tenant: "acme" }) };
```

```python
from camelai_run import spawn_agent, tool

@tool
async def work_on_bot(bot: str, task: str) -> dict:
    """Hand a task to the bot's worker"""
    worker = await agents.upsert(f"bot-worker-{bot}", instructions="You maintain one bot.")
    return spawn_agent(worker.id, task, name=f"bot-{bot}")
```

The directive is `_meta["camelrun/spawn"]: { agent, task, name?, output? }` on
the tool's result, if you answer MCP yourself. The runtime takes it only from a
tool server with auth `"runtime"` (a definition's or the agent's own), and checks
that the agent is your tenant's, is not already in the calling agent's chain,
and that the depth and `maxParallel` limits allow it (the calling agent's
`delegate` settings, or the defaults). An agent that starts sub-agents only
through your tools can set those limits alone, `delegate: { maxParallel, maxDepth }`
without the `delegate` or `agents` builtin, which gives the model no tool of
its own to start them. The model's call then answers
`{ agentId, name }`, and the worker's answer arrives as a notification. The
calling agent needs no `agents` builtin for this.

A worker is an agent of its own, so its runs go one at a time: a task given to
a worker that is busy queues behind its current run (the call answers
`queued: true`), and each task notifies when it ends. Deleting the parent leaves
such workers alone; aborting it aborts the worker only while it runs the
parent's task.

### In the SDKs and UIs

- `agentNotice(message)` (Python `agent_notice`) tells a history message the
  runtime wrote apart: `{ kind: "notification" | "message", agentId, name, status?, error?, output?, usage?, inputs? }`
  (a notification's structured `output`, its `usage`, and the `inputs` it waits on), or undefined for anyone else's.
- `stream()` parts and watcher events include `subagent_message` and
  `subagent_progress`; the watcher's `SubagentView.progress` is a delegate
  sub-agent's latest report. `abort({ children: "keep" })` keeps background
  sub-agents running.
- A tool result's `<agent_updates>` part is not the tool's output: the
  `tool_result` stream part's `output` and the chat's `ToolPart.result` (`text`,
  `content`, `data`) leave it out, and `ToolPart.result.agentUpdates` has it.
- `<AgentChat>` shows notifications and agent messages as collapsible notices
  (`AgentNotice`), never as the user's bubbles; the chat model's
  `UserChatMessage.agent` says which (`labels.agentNotification` and
  `labels.agentMessage` name them).
- Tool servers read `identity.parentAgentId` and `identity.rootAgentId` in a
  sub-agent's calls.

## Coming from the OpenAI Agents SDK

| OpenAI Agents SDK | camelRun |
| --- | --- |
| `agent.as_tool(tool_name, tool_description)` | `delegate: { agents: [{ name, definition, description }] }` |
| Agents as tools in parallel (`asyncio.gather` in a tool) | Several `delegate` calls in one response run at once (`maxParallel`) |
| `handoffs=[…]`, `handoff()` | Not supported: there are no handoffs. Delegate to the specialist instead: the conversation stays with the first agent, which relays the answer. Or route in your code, running the agent the message is for (see [Migrating](migrating.md#handoffs-and-multi-agent)) |
| `max_turns` | The run's `runLimits`, and `delegate.maxDepth` for chains of agents |

## Coming from LangGraph

| LangGraph | camelRun |
| --- | --- |
| Supervisor (`create_supervisor`, or a supervisor node routing to workers) | A lead agent with `delegate: { agents: [...] }`: the model routes, workers answer as tool results |
| Subgraphs (a compiled graph as a node) | A definition per subgraph, delegated to. Its history is its own agent's |
| `Send` (map-reduce over items) | Parallel `delegate` calls, one per item |
| Swarm (`create_swarm`), `Command(goto=…)` | Not supported: there are no handoffs. Use a supervisor (`delegate`) instead |
| Shared state between nodes | The task text, and a shared [volume](files.md#volumes) |
| `recursion_limit` | `delegate.maxDepth` and the run's `runLimits` |
| Checkpointed subgraph state | Each sub-agent's own history, read by its id (`run.toolCalls[i].agentId`) |

A definition target can pin a revision: `{ name: "reviewer", definition: "review", revision: 3 }`. New children use that saved revision even after the definition changes. Revisions available before this feature start with the revision current at migration; older revisions cannot be recovered. Deleting the definition deletes its revisions. Rotating or removing a credential purges its sealed value from old revisions; a pin does not preserve retired credentials.

On Workers, a child's ending and progress reports are delivered to the parent by the child's own outbox and alarm (see Exactly once); the parent neither polls its children nor relays their events, and a waiting parent holds no stream or timer per child. The concurrency ceiling is 64 on both backends; configured capacity and spend limits still apply.
