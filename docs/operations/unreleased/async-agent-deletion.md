### API change: agent deletion is asynchronous (202 and a status URL)

`DELETE /v2/agents/:idOrKey` now answers `202` with `{ object: "agent_deletion", status: "deleting", deletionId,
statusUrl, ... }` instead of `200 { deleted: true }`. The agent is marked deleting at once (new runs, inputs, upserts,
forks and schedules are refused with `409 agent_deleting`) and a Cloudflare Workflow, `delete-agent-<agentId>`,
finishes the deletion step by step with retries: browser sessions closed, every owed usage charge delivered (retried
until it is; previously the request failed with `503 settlement_pending` and asked to retry), each VM stopped with its
final checkpoint (errors reported instead of ignored), storage wiped, and the agent removed from the list.
`GET /v2/agents/:idOrKey/deletion` reports it, by agent id also after the agent is gone. A repeated `DELETE` joins the
running deletion. See `v2/docs/API_V2.md`.

- Clients that read `deleted: true` must read `status` (`deleting`, `deleted`, `failed`) instead. `@camelai/run`'s
  `agents.delete(idOrKey, { wait: true })` and the Python SDK's `agents.delete(id_or_key, wait=True)` wait for
  `deleted`; `agents.deletion(id)` reads the status. The CLI's `agents delete` says it is deleting.
- The hosted MCP (`/v2/mcp`) `delete_agent` tool returns the same deletion object.
- The compatibility APIs keep their vendors' shapes. Claude Managed Agents `DELETE /v1/sessions/:id` and OpenAI
  Agents `DELETE /agents/sessions/:id` are synchronous in those APIs: they wait up to 5 seconds for the deletion, and
  answer as before (`session_deleted`, `agent.session.deleted`) once the session is gone (it is at once, and its
  agent refuses new runs); a deletion that failed is a `503`, never reported as deleted.
- `503 agent_update_pending` while an agent's Durable Object still runs the previous release, and
  `503 workflows_not_configured` on a deployment without Workflows (plain workerd self-host).
- New Worker binding `AGENT_DELETION_WORKFLOW` (class `AgentDeletionWorkflow`), in every config. `/v2/health/deep`
  reports each durable task's engine under `durableTasks`.
