### OpenAI Agents facade: environment templates

`/openai/v1/agents/environments/templates` (`client.beta.agents.environments.templates`: create, retrieve, update,
list, delete) works instead of a 400, with OpenAI's `EnvironmentTemplate` objects. A template keeps `name`,
`network`, `packages`, `files` (inline and `file_id`), `env` and `setup_commands`; reads never show env values,
setup commands or inline file contents. `environment_template_id` on a session's inline environment, on
`POST /agents/environments` and in an automation's `new_session` target starts from the template: each field the
request gives replaces the template's, a broader `network` is a 400, and the template's files are written into the
session's workspace. Skills, plugins, capability directories and the desktop stay 400s. Inline file contents are at
most 256 KiB per template (the template is one TenantDO document); larger files go in by `file_id`.

Templates are facade documents (`oai.environment_template`) through TenantDO's existing `compat_docs` methods: no
Durable Object code changes, so deferred DO updates do not matter. Coverage: `v2/docs/compat/openai-agents.md`
(Environment templates).
