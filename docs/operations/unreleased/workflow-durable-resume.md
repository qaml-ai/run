### Durable workflow resume after agent restarts

Background and waited workflows (`POST /v2/agents/:idOrKey/workflows`) now resume automatically after an agent
Durable Object restarts (deploy, eviction, or crash) instead of settling `failed` with `workflow_interrupted`.

- **Automatic recovery**: the agent persists the workflow script on `workflow_runs`, pre-arms a 30-second
  `AlarmJobs` interval job (`camelrun:workflow_active`, aligned with `pi:active`) before starting, and resumes any
  interrupted `running` workflow automatically on alarm wake or read—with or without an `idempotencyKey` (workflows
  without one replay from their durable internal scope `wf:<workflowId>`).
- **Mid-flight step semantics**:
  - `wf.agent` and child-agent steps (`wf.tool("spawn_agent")`, `wf.tool("send_message")`, `wf.tool("delegate")`)
    use deterministic step idempotency keys so a resumed workflow reattaches to the existing run instead of starting
    a duplicate.
  - `wf.bash` records an in-flight marker in `step_cache` and is at-most-once by default: if the agent dies
    mid-command, resuming fails cleanly with `workflow_step_interrupted` rather than re-running a non-idempotent
    shell command. Pass `{ retryOnResume: true }` when the command is idempotent and safe to re-run.
- **Bounded retries, script cap, and total wall clock**: automatic resumes are capped at 5 per workflow
  (`workflow_resume_limit`), `code` is capped at 512 KiB UTF-8 (`413 payload_too_large`) to stay well under the
  2 MB DO SQLite row limit, and the 6-hour total wall limit continues to be measured from the original `startedAt`.
- **Disconnected `wait: true` calls**: waited workflow executions are registered with `ctx.waitUntil` and pre-arm
  the recovery alarm, so a dropped client HTTP connection does not cancel the workflow and `GET` returns its result.
- **Record fields**: `WorkflowRecord` (and SDK `WorkflowRunResult`) now includes `resumeCount` and `resumedAt`.

#### Config changes

- None. `workflow_runs` gains guarded nullable/default columns (`code`, `resume_count`, `resumed_at`); rows recorded
  before this release without `code` keep the `workflow_interrupted` fallback.

See `docs/guides/workflows.md`, `v2/docs/API_V2.md`, and `docs/reference/limits.md`.
