### Foreground `codemode` parks at $0 on parked nested calls

- Foreground `codemode` scripts no longer keep their QuickJS sandbox or Durable Object awake while waiting on parked
  nested calls (approvals, signed-MCP elicitation, `client: true` tools, WebSocket tools, async `202` webhooks,
  `delegate` / `wait_agent`, and `ask_human`). Once all outstanding calls in a script are parked, the outer `codemode`
  tool tears down the sandbox and parks on the nested tasks (`policy: "any"`), then replays deterministically from
  pi-durable's journal when an answer arrives (`v2/worker/src/pi/codemode-extension.ts`).
- Removed the dead 15-minute `DEFAULT_CODEMODE_TIMEOUT_MS` option so parked foreground scripts can wait past 15 minutes
  without discarding answers, added an optional active-time budget (`maxActiveMs`), and extended nested attachment
  retention in `sqlAttachmentStore` from 24 hours to 14 days (`v2/worker/src/pi/codemode-attachments.ts`).
- Pending `inputs` rows now shield parked `running` runs (such as multi-input `Promise.all` re-parks) from the
  `run_stalled` watchdog (`v2/worker/src/agent/runs.ts`).
- `ask_human` inside foreground `codemode` stays gated by `MODEL_ONLY_PARKING_TOOL_NAMES` in
  `v2/worker/src/pi/workflow-guards.ts` pending client/compat UI verification for nested `<codemodeCallId>/c<id>`
  `tool_call_id`s.
- Config changes: none.
