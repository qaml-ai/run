### Workflows honour `wait: false`

`POST /v2/agents/:idOrKey/workflows` accepted `wait` and ignored it: every call held the connection until the script
ended. Now `"wait": false` answers `202` at once with the workflow's record (`status: "running"`), and the new
`GET /v2/agents/:idOrKey/workflows/:workflowId` reads it until it is `completed` or `failed`. A `wait: false` call
with the `idempotencyKey` of a workflow still running returns that workflow. A workflow cut off by an agent restart
reads `failed` with `workflow_interrupted`; rerun it with the same key to replay its finished steps. The default
(`wait: true`) is unchanged, and its responses gain `startedAt` and `endedAt`.

SDK: `agent.getWorkflow(workflowId)`, and `WorkflowRunResult` now types `workflowId`, `scope`, `status`, `logs`,
`stepsExecuted`, `cachedSteps`, `error`, `startedAt` and `endedAt`.

See `docs/guides/workflows.md` and `v2/docs/API_V2.md`.
