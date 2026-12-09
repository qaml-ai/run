---
title: Native workflow fan-out engine and Claude Managed Agents dynamic workflows
---

- Added parallel multi-agent fan-out directly in camelRun v2 workflows (`wf.run`, `wf.map`, `wf.phase`, and bounded
  `wf.parallel`), backed by deterministic step idempotency keys, per-child branch isolation by default (`refs/heads/sub/*`
  via `lib/child-branch.ts`), minimal default worker configuration (`builtins: []`, no inherited parent builtins or
  instructions), automatic 1x child retry on failure, busy-agent concurrency backoff, and automatic ephemeral worker and
  forked-repo cleanup.
- Added workflow metadata (`name`, `description`, `phases`), lifecycle events (`workflow_created`, `workflow_status_running`,
  `workflow_status_idle`, `workflow_phase_started`, `workflow_phase_ended`, `workflow_child_started`, `workflow_child_ended`,
  `workflow_error`, `workflow_status_ended`), budget pause/resume (`status: "idle"`), background `run_workflow` (`wait: false`)
  with automatic completion wake turns, `get_workflow` / `stop_workflow` builtin tools, `workflowRoster` allow-listing, and
  HTTP endpoints `GET /v2/agents/:idOrKey/workflows`, `POST /v2/agents/:idOrKey/workflows/:workflowId/cancel`, and
  `POST /v2/agents/:idOrKey/workflows/:workflowId/resume`.
- Enabled Claude Managed Agents dynamic workflows (`multiagent.workflows` on `multiagent_20261001`) as a thin adapter over
  the native workflow engine, emitting `workflow_run.*` events, attaching `workflow_run_id` (`wrun_*`) to workflow child
  threads, resuming idle runs on session budget increase, and stopping open runs on session archive.
- Updated `conformance/gaps.json` and `docs/compatibility.md`: `multiagent.workflows` now passes in
  `beta.agents.create#create-required-and-optional-params`, leaving `execution_identity: { type: "aws_role" }` as the
  only remaining unsupported field in that conformance case.
- Updated docs in `docs/guides/workflows.md`, `v2/docs/API_V2.md`, `docs/reference/limits.md`, and
  `v2/docs/compat/anthropic-managed-agents.md`.
