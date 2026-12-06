### OpenAI Agents: stored environment files (`POST/GET /agents/environments/:id/files`)

Files can now be uploaded to and listed on a stored OpenAI environment (`POST /openai/v1/agents/environments/:id/files`
and `GET /openai/v1/agents/environments/:id/files`) before any session uses it. Uploaded files are committed to a
per-environment camelFS repository (without prewarming a sandbox) and copied into the workspace of every session created
with `environment_id` before its first turn. Single-session live workspace reads/writes and multi-session `400`
rejection are unchanged.
