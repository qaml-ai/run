---
name: create-first-agent
description: Create a durable camelRun v2 agent from a plain-language description, send its first message, and show the reply. Use when someone wants to build, set up, or try an agent on camelRun.
---

1. Call `whoami({})` to verify the connected account and see its model and balance. If authentication is required, ask the person to connect camelRun. Use `get_billing({})` only when the connection uses an API key with billing access. OAuth connections can use `whoami` and the [console](https://run.camelai.com/console) for account information.
2. If the job is unclear, ask what the agent should do. Choose a short key, such as `news-digest`, and a few sentences of `instructions` that describe the job, tone, and limits. Use `list_agents({ prefix: key })` and check for an exact match, following `cursor` if needed. Reuse an existing key when the person wants to update that agent and choose a fresh key when they want a new one. Keys can be up to 80 characters.
3. Call `upsert_agent({ key, instructions })` to use the account default for a new agent. To choose a different `model`, use `list_models({ available: true })` for model IDs. Add the `builtins` the job needs, such as `web_search` for searching, `web_fetch` for fetching pages, or `human` for asking the person a question or requesting approval.
4. Call `send_message({ agent: key, message })` with a prompt that shows the agent doing its job. The tool waits for the turn by default. Pass `wait: false` when you want to follow it asynchronously.
   - `queued` or `running`: use `get_run({ agent: key, runId })` with the returned `runId`. You can also pass `wait: true` to wait for the run to settle.
   - `input_required`: show the returned `inputs` to the person. After they respond, call `answer_input({ agent: key, inputId, answer })` for a question, or `answer_input({ agent: key, inputId, approved })` for an approval. Use the input's `id` as `inputId`.
   - `completed`: show the agent's returned `text` as written. For a failed or cancelled run, show the available status and error.
5. Tell the person the agent's key and where to find it in the [console](https://run.camelai.com/console). `send_message` with that key continues its conversation. Use `configure_agent({ agent: key, instructions })` to change its instructions while keeping history.

For a quick first run on a new default agent, use `create_default_agent({ key })` if available. It only creates the agent. If the person asks to run it, send the prompt separately with `run_agent({ agent: key, message })`. This does not set persistent custom instructions; use the signed-in console or the configurable path above when those are needed. If the tool is unavailable, use the console rather than claiming an agent was created.

For a new text template, call `create_definition({ slug, instructions })` if available. Do not overwrite a template to resolve a name conflict; choose another slug. If the tool is unavailable, provide the instructions and guide the person to save them in the signed-in console rather than claiming they were saved. Use `read_docs({ topic: "agents" })` for details.

For Telegram, offer the definition slug and the returned Channels console link. Have the person enter a fresh BotFather token there, select the saved definition, choose **Only me**, and open the pairing link in Telegram. Never ask for or pass a bot token or pairing link in chat. Do not say the bot is working until a real Telegram reply is confirmed.

When the person asks for a schedule, use `add_schedule({ agent: key, prompt, cron, timeZone })` for a five-field cron expression, or pass `intervalSeconds` or `runAt` instead of `cron`. Cron defaults to UTC. Use `read_docs({ topic: "schedules" })` for details.

Use `read_docs({ topic: "mcp" })` for the tool reference, or call `read_docs({})` for the topic index. Keep credentials out of chat and tool arguments. Act only in the connected account and confirm destructive changes with the person.
