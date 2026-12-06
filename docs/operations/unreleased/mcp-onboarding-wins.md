### A clearer first step on Hosted MCP

- New `start_agent({ key, message })` tool: creates the agent (or reuses the one with that key) on the account default
  model and sends its first message, in one call, returning the agent and its run (the reply when it settles).
- The Hosted MCP server's instructions now open with the first-time path: `start_agent`, or `upsert_agent` then
  `send_message`.
- `whoami` returns `agentCount`, and a `next_step` while the account has no agents.
- `upsert_agent`, `configure_agent`, `upsert_definition`, `upsert_skill` and `write_file` are no longer annotated
  `destructiveHint: true`: they create or update and keep history (agent history, commits), so clients such as ChatGPT
  no longer ask for a destructive-action confirmation on a first agent. Deletes, `abort_agent` and `answer_input`
  stay destructive.
- `get_billing` is not listed for OAuth sessions any more. OAuth consent covers managing agents and MCP tools, not
  billing, so it could only answer 403; `whoami` still shows the balance and starter credit. API keys with
  `billing:read` keep it.

### Facade session creates refuse unfunded models up front

On the Claude Managed Agents and OpenAI Agents facades, creating a session on a model the account cannot pay for (no
balance, not the starter credit's model, no provider key of its own for it) is now refused at session create with the
run's own `402 insufficient_credits`, before the session or its agent exists. It used to be created and fail on the
first message. A model on the account's own provider key (BYOK) is admitted as its run would be: with cash, infra
credit or starter credit for agent time and VM. An OpenAI Agents session create
whose first turn cannot start no longer leaves its camelRun agent behind.

OpenAI Agents `POST /agents/sessions` still requires `environment` (`400` when it is missing): the OpenAI SDK's own
generated test sends `{ environment: { type: "none" } }` as the only required parameter.

### Ops funding status counts the starter credit

The ops account report's `funding` has `starterCreditUsd`, `starterCreditModel` and `funding`, a plain summary of
what pays for work ("starter credit $1.00 (default model azure/gpt-6-luna only); balance $0.00"). A self-serve
account with no cash but starter credit left is `ok`, not warned as refused. The console's ops account dialog shows
it as "Funds".
