### Foreground `codemode` parks at $0 on parked nested calls

- Foreground `codemode` scripts no longer keep their QuickJS sandbox or Durable Object awake while waiting on parked
  nested calls (approvals, signed-MCP elicitation, `client: true` tools, WebSocket tools, async `202` webhooks, and
  `delegate` / `wait_agent`). Once all outstanding calls in a script are parked, the outer `codemode` tool tears down
  the sandbox and parks on the nested tasks (`policy: "any"`), then replays deterministically from pi-durable's journal
  when an answer arrives (`v2/worker/src/pi/codemode-extension.ts`).
- Replaced the dead 15-minute `DEFAULT_CODEMODE_TIMEOUT_MS` option with a live 15-minute `maxActiveMs` active-execution
  budget (excluding parked waits), stripped `// @options timeout_ms` into active-time accounting so parked waits cannot
  expire by wall clock, added a 5-second fallback barrier re-check timer logging `codemode_barrier_check_failed`, added
  `codemode_resume_incompatible` logging on version/fingerprint drift, and extended nested attachment retention in
  `sqlAttachmentStore` from 24 hours to 30 days (`v2/worker/src/pi/codemode-attachments.ts`).
- When a multi-input `Promise.all` run wakes on one input and re-parks with another `inputs` row still pending,
  `pauseTrackerForPendingInputIfParked` (`v2/worker/src/pi/engine-run-tracker.ts`) transitions the run back to
  `input_required` and releases the re-acquired concurrency slot.
- `ask_human` inside foreground `codemode` stays gated by `MODEL_ONLY_PARKING_TOOL_NAMES` in
  `v2/worker/src/pi/workflow-guards.ts` pending client/compat verification for nested `<codemodeCallId>/c<id>`
  `tool_call_id`s.
- Config changes: none.
