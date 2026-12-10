### Hosted MCP waits are capped at 45 s and resume from an event cursor

- `send_message`, `start_agent`, `answer_input` and `get_run` take `waitSeconds` (0 to 45). `wait: true` (the default
  for `send_message`, `start_agent` and `answer_input`) now waits at most 45 s; before, it waited until the run settled, so a long turn
  outlived clients with a fixed tool timeout (Codex's default is 60 s). A run still going at the deadline answers as a
  normal result: `status: "running"`, `taskId`, `cursor`, `nextPollSeconds` and a `hint` to keep polling. Callers
  that passed `wait: true` keep working; they get the running result instead of a timeout.
- `get_run` takes `cursor` (the agent's event `seq`). With it, the result has `newEvents` since the cursor (type, seq,
  tool name or a short text; reply text streamed in between is one `text` item with its tail), at most 50 events or
  20 KB of UTF-8, `moreEvents` when more remain, and the next `cursor`. Every result now carries `taskId` and `cursor`.
- New `task_status({ taskId, waitSeconds?, cursor? })`: the same poll by task handle `run:<agentKey>:<runId>`
  (default wait 20 s). A malformed `taskId` is `400 invalid_task_id`; `swarm:<id>` handles are reserved for swarm
  tasks and answer `400 unsupported_task` for now.
- Progress notifications (`_meta.progressToken`) keep their 20 s heartbeat while a call waits. The per-agent MCP
  `message` tool is unchanged.
