### Run status replies are bounded (filesChanged, Hosted MCP get_run / task_status)

- `filesChanged` on every REST read of a run (`GET /v2/agents/:idOrKey/runs/:runId`, the run list, cancel, answer,
  start and an agent's `lastRun`) and in Hosted MCP run replies lists at most 50 paths and leaves out package-manager
  and tool caches (`node_modules`, `.git`, `.cache`, `.npm`, the pnpm store, `__pycache__`, `.venv`, ...). New fields:
  `filesChangedCount` (every changed path), `filesChangedHidden` (paths left out as caches) and
  `filesChangedTruncated`. The field is still an array of strings; the stored run keeps every path.
- Hosted MCP run replies (`get_run`, `task_status`, `send_message`, `start_agent`, `answer_input`) are at most 40 KB of
  JSON, with `taskId`, `status`, `cursor`, `usage` and the counts first. A larger reply shortens its largest variable field
  (reply text, structured output, tool calls, file list, pending inputs; events last) until it fits, and says what
  was kept and where to read the rest in `truncated`.
- Why: in our Hosted MCP dogfood trial, a worker that ran `pnpm install` made `task_status` answer 100 KB (Claude
  Code) and 381 KB (Gemini); clients cut the reply before the cursor at its end and could not keep polling.
