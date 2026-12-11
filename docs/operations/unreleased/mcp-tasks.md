### MCP Tasks (`2026-07-28`) support for background workflows

Background workflows (`wait: false`) now support long-running MCP tool calls using the
`io.modelcontextprotocol/tasks` extension (spec `2026-07-28`):

- Pre-send capability negotiation (`v2/worker/src/lib/codemode-park-policy.ts`, `v2/worker/src/lib/mcp-tasks.ts`,
  `v2/worker/src/mcp.ts`, `v2/worker/src/pi/extensions.ts`): decides before sending `tools/call` whether to declare
  task support (never upgrades mid-flight). Non-Tasks servers fall back to standard `tools/call`; tools marked
  `execution.taskSupport: "required"` outside parkable background workflows fail with `409 mcp_task_unsupported`.
- Durable `$0` polling & exactly-once create (`v2/worker/src/agent/workflow-mcp-tasks.ts`,
  `v2/worker/src/agent/workflow-waits.ts`, `v2/worker/src/agent/workflows.ts`,
  `v2/worker/src/agent/maintenance.ts`, `v2/worker/src/pi/engine-steps.ts`): writes a pre-send
  `mcp_task_create` marker (`409 workflow_step_interrupted` unless in `idempotentTools` or `readOnlyTools`),
  persists the `workflow_waits` row immediately on `CreateTaskResult`, parks the workflow at `$0`, and schedules
  batched `tasks/get` alarms (`Mcp-Name`, `Mcp-Method`, fresh sealed headers, proactive OAuth/WAG refresh, `32`
  concurrent polled tasks cap per agent, `24 h` max TTL, `5 min` error backoff cap, `1 MB` result size cap).
- Input requests, cancellation, and Hosted MCP parity (`v2/worker/src/index.ts`, `v2/worker/src/hosted-mcp.ts`):
  surfaces `task.input_required` (`elicitation/create` and `agent-runtime/approval`) on webhooks, `GET /inputs`, and
  Hosted MCP `list_inputs` / `answer_input` (`tasks/update`), exposes `idempotentTools` and `readOnlyTools` on
  `mcpServers`, sends `tasks/cancel` on workflow cancellation (`POST .../cancel` or `task_cancel`) and TTL expiry, and
  deduplicated MCP HTTP/auth/output extraction in `v2/worker/src/mcp.ts`, `v2/worker/src/pi/extensions.ts`, and
  `v2/worker/src/pi/engine-steps.ts`.

Config changes: None.
