---
title: Native /v2/swarms batch API, swarm leader builtin tools, and SDK support
---

- Added durable batch fan-out endpoints under `/v2/swarms` (`POST /v2/swarms`, `GET /v2/swarms`, `GET /v2/swarms/:swarmId`,
  `GET /v2/swarms/:swarmId/items/:index`, `POST /v2/swarms/:swarmId/cancel`, `DELETE /v2/swarms/:swarmId`) built on the
  same core fan-out runner as `wf.run`/`wf.map`, supporting up to 2,000 items (chunked 250 items per `AlarmJobs` wave;
  `wait: true` capped at 250 items), concurrency `1-100` (default `25`), upfront validation and funding guards, sealed
  and redacted tool/MCP headers, paginated item inspection, real-spend total and per-item budgets, cancellation, 30-day
  retention cleanup, idempotency keys, and busy-agent concurrency backoff.
- Added `builtins: ["swarm"]` leader tools (`map_agents`, `run_agents`, `get_swarm_result`), callable directly or from
  `codemode` (`swarm.*`), with progressive compaction keeping tool responses under 24,000 characters while full per-item
  results remain durable and readable by index.
- Added TypeScript (`v2/sdk`) and Python (`v2/sdk-python`) SDK methods for `client.swarms.*` (including `delete`) and
  full agent workflow lifecycle helpers (`run_workflow` options, `list_workflows`, `cancel_workflow`, `resume_workflow`,
  `workflowScript`, `workflowMapScript`, `workflow_map_script`) and unit tests.
- Updated `docs/guides/multi-agent.md` (including thin adapter mappings for CMA and OpenAI Agents), `v2/docs/API_V2.md`,
  and `docs/reference/limits.md`.
