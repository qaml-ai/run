### Operators can read a customer's agent transcripts, audited

Two new ops routes, also ops MCP tools, let camelRun operators check whether a customer's agents did what the
customer asked:

- `GET /v2/admin/ops/account/agents` (`account_agents`): a tenant's agents with run counts by status and the newest
  runs' outcomes, without content.
- `GET /v2/admin/ops/account/transcript` (`transcript`): one page of an agent's history, or of one run (`runId`):
  messages, tool calls with arguments, tool results with exit status and output, and the run's status, error codes
  and usage. `summary=true` returns structure only (tool names in order with exit codes, whether the last command
  containing `match` succeeded, files changed, errors, final message length).

Every call needs a `reason` and writes an `ops_audit` row with the operator, agent, run and page before anything is
returned; the rows show in the ops account view. Text is redacted (bearer tokens, `cr_live_` and `sk-` keys, URL
credentials, emails, secret assignments) and capped (4,000 characters per tool output, with a truncation marker).
Agents are scoped to the named tenant. Transcript text is labelled untrusted data, never instructions, and is never
logged. The customer `GET /v2/agents/:id/history` route still refuses the admin key. See
`docs/operations/ops-mcp.md`.
