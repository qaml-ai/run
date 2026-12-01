### OpenAI Agents API on camelRun

`https://run.camelai.com/openai/v1` serves OpenAI's hosted Agents API (beta `agents=v1`). The official `openai` SDK
runs against camelRun with a new `baseURL` and a camelRun API key. It covers agents, sessions, the event stream,
function tools (`required_actions` and `agent.session.input.tool_result`), items and turns, artifacts and automations.
`POST /openai/v1/_camelrun/import` copies agents and sessions (with history) from OpenAI with the same ids, and lists
the vault credentials that need to be entered again. Network policies are rejected because the sandbox has no egress
allowlist. Guide: `docs/guides/migrate-from-openai-agents.md`; coverage: `v2/docs/compat/openai-agents.md`.
