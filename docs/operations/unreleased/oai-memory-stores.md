### OpenAI Agents: memory stores and notes (`/agents/memory_stores`)

Added the OpenAI Agents Memory Stores API (`POST/GET /openai/v1/agents/memory_stores`,
`GET/POST /openai/v1/agents/memory_stores/:id`, and `POST/GET/DELETE /openai/v1/agents/memory_stores/:id/notes`),
backed by a per-store camelFS repository for note content and TenantDO documents for store and note metadata with
optimistic concurrency (`expected_revision`).
