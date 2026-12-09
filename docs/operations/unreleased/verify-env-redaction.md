### Security: redact `verify.env` values on API reads

- Every API response carrying a run record, agent state, or definition now masks `verify.env` values as `"***"` while
  preserving each key name (`v2/worker/src/lib/redact.ts`, `v2/worker/src/agent/runs.ts`, `v2/worker/src/index.ts`).
  The stored spec keeps the real values so the verify step still receives them when it runs.
- Round-trip writes (`PUT /v2/agents/:key`, `PUT /v2/definitions/:slug`, and `POST /v2/agents/:idOrKey/runs` when
  `command` and `cwd` match the agent default) preserve saved `verify.env` values when `"***"` is sent back, and
  reject unmatched `"***"` values with `400 redacted_value_unmatched` without writing or starting a run.
