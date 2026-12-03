### OpenAI Agents facade: environment files API

`POST` and `GET /openai/v1/agents/environments/{environment_id}/files` (`client.beta.agents.environments.files`
`create`, `list` and the SDK's `upload` helper) work instead of a 400. Create writes one inline (up to 5 MiB) or
Files API (`file_id`) file into the live workspace of the session whose environment it names, replacing a file at that
path, and answers `201` with OpenAI's `EnvironmentFile`; the session's running sandbox, if any, gets it at once. List is
OpenAI's token page of the workspace's files, ordered by path components, with `path`, `order`, `limit` and `page`.
`GET /agents/environments/{id}` also takes a session's own environment id.

A stored environment's id works while exactly one session uses it; before that, or once several do, it is a 400
`unsupported_parameter` (camelRun does not prewarm one sandbox per stored environment). Sessions record their
environment id in a new `oai.env_session` facade document; for a session created before this release, the first
request scans up to 2,000 sessions once. Worker-only change: no Durable Object code changes, so deferred DO updates do
not matter. Coverage: `v2/docs/compat/openai-agents.md` (Environment files after creation).
