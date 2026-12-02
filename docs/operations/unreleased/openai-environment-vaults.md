### OpenAI Agents API: vaults on stored environments

`POST /openai/v1/agents/environments` takes `vault_ids` (up to 10, OpenAI's limit) instead of answering 400. Every
session created with that `environment_id` uses the environment's vaults, then its own `vault_ids`; the session's
`vault_ids` lists both, and a session update replaces only its own. An unknown vault, or another tenant's, is a 404
and nothing is created; a vault deleted since the environment was created makes new sessions from it a 404 naming
`environment.environment_id`. Coverage: `v2/docs/compat/openai-agents.md` ("Vaults").
