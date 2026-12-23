# LangGraph / Deep Agents

camelRun does not serve the LangGraph Agent Server API: a Deep Agent is customer code (`create_deep_agent` with
Python tools and middleware), and camelRun runs its own loop from a definition. What camelRun offers is a one-way
importer and a [migration guide](../../../docs/guides/migrate-from-langgraph-deep-agents.md).

## `POST /v2/import/langgraph`

Tenant API key only (`cr_live_...`; agent and OAuth tokens get `403`). Body (at most 64 KiB):

```json
{
  "url": "https://my-deployment.us.langgraph.app",
  "apiKey": "lsv2_...",
  "dryRun": false,
  "threads": { "limit": 25, "offset": 0 },
  "include": { "assistants": true, "threads": true, "store": true, "crons": true },
  "modelMap": { "anthropic:claude-sonnet-4-5": "anthropic/claude-sonnet-5-5" },
  "defaultModel": "azure/gpt-6-luna",
  "builtins": ["bash"],
  "prefix": "lg-"
}
```

Source reads: `POST /assistants/search`, `GET /assistants/:id/schemas` (one per graph), `POST /threads/search`,
`GET /threads/:id/state`, `POST /threads/:id/history` (`limit: 1`), `POST /store/namespaces`,
`POST /store/items/search`, `POST /runs/crons/search`.

Writes, all through the public `/v2` routes with the caller's key: `PUT /v2/definitions/<prefix><assistant_id>` (and
`--<subagent>`), `POST /v2/repos` + `PUT /v2/agents/<prefix><thread_id>` + `POST /v2/repos/:id/write` +
`POST /v2/agents/:key/import-history` per thread, a `langgraph-store` repo, `POST /v2/agents/:key/schedules`.

Reruns: each thread has a ledger entry (TenantDO compat namespace `lg.thread_imports`, keyed by agent key) recording
the repo, the agent upsert, the file writes (and the commit after them) and the history import. A thread whose entry is
complete is reported `already_imported` without source reads or writes, so later workspace edits and the repo head are
kept; an incomplete one resumes at its first step not done. An agent imported before the ledger existed (it has a repo
and messages) counts as complete. An entry whose agent was deleted is dropped and the thread imported again.

Response `200`: `{ dryRun, source: { origin, requests }, imported: { definitions, agents, store, schedules },
notImported: [{ kind, id, reason }], actionRequired: [{ kind, id, reason }], next: { threads: { offset } } | null,
notes }`.

Errors: `400 invalid_request`, `400 invalid_source_url` (not https, credentials, query, private, loopback,
link-local, metadata or internal host), `400 source_unauthorized` (the source refused the key), `413
request_too_large`, `429 import_budget_exhausted` (600 source requests per call), `502 source_redirect_refused`,
`502 source_error` / `source_unreachable` / `source_response_too_large` (8 MiB per response).

Key hygiene: the key is held for the request, sent only as `x-api-key`, scrubbed from error text and from the report,
and never written. Code: `v2/worker/src/compat/langgraph/` (`import.ts`, `remote.ts`, `translate.ts`); test:
`v2/tests/langgraph-import.test.ts`.

| Deep Agents data | Imported as | Not imported |
| --- | --- | --- |
| Assistant `context` / `config.configurable` | Definition: model, `system_prompt`, `mcp_servers` (https), skills, memory note, subagents, `interrupt_on` as `approvalRequired` | Graph code, middleware, custom tools, stdio MCP servers; `edit`/`respond` decisions, `write_todos` and subagent approvals (reported) |
| `values.messages` | History (human, ai with `tool_calls`, tool) | System messages, non-text blocks, orphan tool results; an open call gets an error result |
| `values.files` | Repo files; skill folders also in `.agents/skills/` (plain files: repo-local skills are not loaded, upload them with `PUT /v2/skills/:slug`) | Unsafe paths, over 4 MiB per file or 16 MiB / 1,000 files per thread |
| `values.todos` | `TODOS.md` | |
| Other state keys | | Reported per graph and thread |
| Store | `langgraph-store` repo, one JSON file per namespace | Vector index, TTLs; over 5,000 items or 16 MiB |
| Crons | Schedules (cron, time zone, enabled) | `end_time`; crons of threads not imported |
