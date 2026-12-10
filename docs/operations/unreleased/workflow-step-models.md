# Workflow `camelrun.*` script namespace, per-step models, validate, and MCP call timeout

- Added `camelrun.*` as the preferred workflow script global in `v2/worker/src/workflows.ts` with `wf.*` preserved as a permanent alias (`camelrun === wf`). Both namespaces produce identical `step_cache` keys, so workflows replay identically across `camelrun.*` and `wf.*`.
- Updated `POST /v2/workflows/validate` (`v2/worker/src/lib/workflow-validate.ts`) so `compileWorkflowCode` brings both `wf` and `camelrun` into scope and lint/plan passes recognize `camelrun.*` alongside `wf.*` (unknown methods, literal/dynamic model checks, determinism hints, and `wfRunCallSites`).
- Added per-step model support for workflow scripts:
  - `camelrun.agent(prompt, { model })` / `wf.agent(prompt, { model })` runs on the host agent when omitted or matching the host model, or on a short-lived ephemeral worker copying the host config with that model when overriding (refused with `workflow_target_forbidden` when `workflowRoster` is set).
  - `POST /v2/workflows/validate` statically scans literal `model` ids in `camelrun.run`/`wf.run`, `camelrun.agent`/`wf.agent`, `{ config: { model } }`, `{ definition, model }`, and the request's `model`, checking each against `GET /v2/models` (including the `claude-*` availability rule). Unknown/unavailable models report `unknown_model` with nearest valid ids in `fixHint`; non-literal expressions emit a `dynamic_model` warning.
  - At runtime, unknown, unavailable, or retired models fail before spending with `unknown_model`, `model_unavailable`, or `model_retired`.
  - Step cache keys include `model` for both `run` and `agent` steps, workflow records expose `perModel` (`{ [model]: { steps, costUsd } }`) under the shared `budgetUsd`, and `workflow_child_started`, `workflow_child_ended`, `workflow_agent_started`, and `workflow_agent_ended` events carry `model`.
- Passed `requestTimeoutMs: EGRESS_DEADLINES.mcpCallMs` (`300_000` ms) to `@earendil-works/pi-mcp`'s `McpClient` for `tools/call` in `v2/worker/src/pi/extensions.ts` so slow MCP tool calls are not cut off by `pi-mcp`'s 30 s default.
- Config changes: none
- Docs: `docs/guides/workflows.md`
