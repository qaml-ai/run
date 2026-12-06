### OpenAI Agents: history stores and session listings (`/agents/history_stores`)

Added the OpenAI Agents History Stores API (`POST/GET /openai/v1/agents/history_stores`,
`GET/POST/DELETE /openai/v1/agents/history_stores/:id`, and `GET /openai/v1/agents/history_stores/:id/sessions`),
backed by TenantDO documents (`oai.history_store` and `oai.history_store_session`). Sessions configured with a
`{ type: "history", store_id }` tool are validated against the tenant's history stores and indexed for
`/agents/history_stores/:id/sessions` token-paged listing.
