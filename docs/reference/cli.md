# camelRun CLI and MCP server

For the current CLI, see the [package guide](../../packages/cli/README.md)
and the [v3 MCP tool and command table](../v3/cli-parity.md).
Use [`camelrun otel get|set|test|delete`](../../packages/cli/README.md#opentelemetry)
to manage trace export and `--traceparent` to continue a W3C trace when starting a run.

> **Retired v1 API.** This page documents the v1 API (`/v1`) and v1 SDKs, retired on 2026-11-21; production answers `410 V1_OPERATION_RETIRED`. For v2 see the [quickstart](../quickstart.md), [concepts](../concepts.md) and the [v2 API reference](../../v2/docs/API_V2.md).
>
> **v2 CLI:** `@camelai/camelrun` 2.x ([packages/cli](../../packages/cli/README.md)): `agents`, `run`, `stream`, `history`, `keys`, `models`. The commands below are the 0.x v1 CLI; `camelrun mcp` is replaced by the hosted server at `https://run.camelai.com/mcp`.

`camelrun` deploys and manages agents from a terminal, a script or CI. Coding
agents (Claude Code, Cursor, Codex…) get the same operations over MCP, so they can
write an agent's manifest, deploy it, talk to the agent and read what it did:
from the hosted MCP server at `https://run.camelai.com/mcp`, with nothing to
install ([below](#hosted-mcp-server)), or from `camelrun mcp` on your machine,
which can also deploy the manifests in your repository.

```sh
npm install -g @camelai/camelrun   # Node 22+; or npx @camelai/camelrun <command>
camelrun login                     # paste an API key from the console's API keys page
```

`login` checks the key and saves it to `~/.config/camelrun/credentials.json`
(mode 600). `CAMELAI_API_KEY` and `CAMELAI_BASE_URL` (for a self-hosted runtime, as
the SDKs read it; `CAMELAI_URL` works too), or
`--api-key` and `--url`, take precedence over it.

## Deploy from a manifest

An agent's configuration lives in your repository as `agent.yaml`, and `camelrun
deploy` makes it so in the runtime. `camelrun init [key]` writes one to start from.

```yaml
key: support                     # the same key is the same definition
name: Support
model: anthropic/claude-sonnet-5-5
systemPromptFile: prompts/support.md
builtins: [web_search, ask_user]
mcpServers:
  - name: app
    url: https://app.example.com/mcp
    auth: { type: bearer, token: "${APP_MCP_TOKEN}" }
openApi:
  - name: billing
    specFile: openapi.yaml
    auth: { type: runtime }
agents:                          # keyed agents made from it on deploy
  - key: support-main
  - key: support-eu
    systemPromptAppend: Answer customers in the EU region.
```

- Every field but `key`, `agents`, `systemPromptFile` and an OpenAPI source's
  `specFile` is sent as the [definition](../guides/definitions.md) (`name`,
  `model`, `systemPrompt`, `thinkingLevel`, `fileTools`, `builtins`, `webSearch`,
  `mcpServers`, `openApi`, `limits`, `mounts`, `delegate`, `applyOnUpdate`), and the runtime
  validates it. `delegate` ([Multi-agent](../guides/multi-agent.md)) adds its
  builtin.
  `name` defaults to the key.
- `${NAME}` and `${NAME:-default}` in the manifest's strings read the
  environment, so credentials stay out of the file; an unset one is an error.
  `$${NAME}` is a literal `${NAME}`. Files named by `systemPromptFile` and
  `specFile` are read as they are, relative to the manifest.
- Each entry of `agents` is a keyed agent made from the definition, with the
  fields of `POST /v1/agents` (`name`, `subject`, `context`, `model`,
  `thinkingLevel`, `systemPromptAppend`, `ttlSeconds`, `mounts`…). An agent that
  exists is brought to them between its turns, keeping its history; who it acts
  for (`subject`, `context`) and its mounts are fixed when it is made, and
  changing them fails that agent (delete it to start over).
- A file can hold several manifests as YAML documents separated by `---`.

```sh
camelrun deploy                  # ./agent.yaml (or agent.yml, agent.json)
camelrun deploy agents/*.yaml    # several files
camelrun deploy --dry-run        # what would change, credentials hidden
camelrun deploy --apply          # also move live agents to the new revision
```

Deploying upserts each definition by its key: it is created the first time, gets
a new revision when the manifest changed it, and is `unchanged` otherwise, so
deploy on every push. Agents keep the revision they were made with until you
deploy with `--apply`, which reconfigures each live agent between its turns and
keeps its history.

## Commands

An agent is named by its key or its id (`client_…`), a definition by its key or
its id (`def_…`).

| Command | |
| --- | --- |
| `whoami` | the account the key belongs to, and its default model |
| `models [--available]` | the model catalog, or the models your account can use |
| `init [key] [--model m]` | write `agent.yaml` |
| `deploy [file…] [--apply] [--dry-run]` | deploy manifests |
| `agents list` / `agents get <agent>` | agents; one agent's configuration and tool sources |
| `agents create <key> [--definition d] [--model m] [--prompt text]` | an agent outside a manifest |
| `agents configure <agent> [--model m] [--prompt text] [--prompt-append text] [--thinking level]` | change one agent between its runs |
| `agents fork <agent> [--key k] [--name n] [--at message]` | a new agent with its configuration, history and files ([Forking](../concepts.md#forking)); `--at` ends the history at a message index or a request id |
| `agents reset-context <agent> [--summary text] [--keep n]` | replace its model context with its system message, a summary and its last n messages (0 to 20), without loading the old one: for an agent whose runs fail with `context_too_large` ([Long conversations](../concepts.md#long-conversations)). History and files stay |
| `agents delete <agent> --yes` | stop an agent and purge its history and files |
| `run <agent> <message…>` | send a message and print the reply |
| `runs get <agent> <requestId> [--wait s]` | a run's result |
| `run --stateless <message…> [--definition d] [--model m] [--prompt text] [--thinking level] [--request-id key]` | a [stateless run](../guides/stateless-runs.md): the answer, with nothing carried over and no agent kept |
| `runs get <runId> [--wait s]` | a stateless run's result |
| `history <agent> [--limit n]` | its latest messages, tool calls included |
| `abort <agent>` | stop it: its running turn, and the runs queued behind it |
| `inputs [agent]` / `answer <agent> <inputId> <value>` | questions and approvals waiting on someone, and answering them |
| `schedules list\|add\|delete <agent>` | wake-ups: `add --text t --in 3600 [--every 86400]` |
| `definitions list\|get\|agents\|delete` | definitions, and the revision each agent has |

`run` waits for the run to end; `--wait 30` waits at most 30 seconds and
`--no-wait` not at all, printing the request id to follow with `runs get`.
`--from user-1` says who is sending, `--steer` gives the message to a run that
is going. An agent whose tools are attached by an application that is not
connected refuses the run (`APPLICATION_NOT_CONNECTED`) unless you pass
`--allow-disconnected`. `--end-user collaborator` charges that existing end user
instead of the agent subject. It requires a tenant API key and cannot accompany
`--steer`.

`answer` takes `true` or `false` for an approval, the chosen label or your own
words for a question (`{"<question>": "<answer>"}` for several), the fields as
JSON for a form, and `decline`.

### Output and exit codes

Output is text on a terminal and JSON otherwise (or with `--json`), so scripts
and agents get JSON without asking. Errors go to stderr, as `{"error", "status",
"code"}` in JSON mode.

| Exit | |
| --- | --- |
| 0 | done |
| 1 | an error, a failed run, or an agent in a deploy that failed |
| 2 | the run waits on a person: its `inputs` say what to `answer` |

## MCP tools

Both MCP servers have tools for everything above: `deploy`, `list_agents`,
`get_agent`, `create_agent`, `configure_agent`, `fork_agent`, `delete_agent`, `run_agent`,
`get_run`, `agent_history`, `abort_agent`, `list_inputs`, `answer_input`, the
schedule and definition tools, `list_models`, `whoami`, and `read_docs`, which
reads these docs.

`run_agent` and `get_run` wait at most `wait` seconds (default 50, so a call
stays inside clients' tool timeouts); a run still going comes back as `running`
with its `requestId`. A run that asks a person something comes back as
`input_required`: the coding agent should ask you and answer with what you
decided.

Every tool has a title and states MCP's `readOnlyHint`, `destructiveHint` and
`openWorldHint`. The tools that overwrite, delete, stop or irreversibly answer
something (`deploy`, `configure_agent`, `create_agent`, the deletes,
`abort_agent`, `answer_input`) are marked destructive, so clients that ask
before such calls ask you first. `create_agent` is because, for a key that
already has an agent, it brings that agent to the configuration given (keeping
its history). `fork_agent` only adds an agent, so it is not. `run_agent`, `answer_input` and `add_schedule` are open-world:
the runs they start can search and fetch the web and call the agent's tool
servers. A result longer than 100,000 characters is cut, saying so.

## Hosted MCP server

`https://run.camelai.com/mcp` serves the tools over Streamable HTTP. Add it
by URL and sign in when your client asks: the runtime's sign-in page (GitHub,
or an API token) asks you to allow the client, which then acts for your
account until you revoke it.

Claude Code:

```sh
claude mcp add --scope user --transport http camelrun https://run.camelai.com/mcp
# then /mcp in Claude Code to sign in; or skip signing in with a key from your environment:
claude mcp add --scope project --transport http camelrun https://run.camelai.com/mcp \
  --header 'Authorization: Bearer ${CAMELAI_API_KEY}'
```

The single quotes keep `${CAMELAI_API_KEY}` as written: `--scope project` saves
it in the project's `.mcp.json`, and Claude Code reads the variable from its
environment each time it starts. The file is safe to commit; a key is not (see
[Keys stay out of MCP configs](#keys-stay-out-of-mcp-configs)).

Claude (claude.ai and the desktop app): Settings, Connectors, Add custom
connector, with the URL above. Cursor and other clients configured with JSON:

```json
{ "mcpServers": { "camelrun": { "url": "https://run.camelai.com/mcp" } } }
```

How it differs from `camelrun mcp`:

- `deploy` takes the manifest's YAML (`manifest`), not a file. The hosted
  server reads no files and no environment variables of its own, so
  `systemPromptFile`, `specFile` and `${NAME}` are refused: write the values in,
  or deploy from your machine with `camelrun deploy`.
- It keeps no session: every request stands alone, on any node.

Signing in is OAuth 2.1, as MCP's authorization spec describes: a `401` from
`/mcp` names `/.well-known/oauth-protected-resource/mcp`, which names the
runtime as the authorization server (`/.well-known/oauth-authorization-server`);
clients register themselves (`/oauth/register`) and use the authorization code
flow with PKCE. Access tokens last an hour and work with your tenant's agents at
`/mcp` and the REST API: agents, their runs, inputs, schedules and mounts,
definitions, and reads of models, providers, usage and the balance. They get no
credential that would outlive the grant and send nothing elsewhere: an agent's
token (creating or forking an agent over OAuth answers without one), API tokens,
browser tokens, signed links, webhooks, the usage webhook, the trace export,
channels, provider keys and endpoints, volumes and the account export are all
`403` to them; use an API token or the console for those. Refresh tokens last 30
days and rotate on each use. A refresh token presented again within 10 seconds of its
rotation (a retry, or refreshes racing) gets the same new tokens; later, it revokes its grant.
The console's API keys page lists connected apps under **Connected apps**,
where you revoke them (or `GET /v1/oauth/grants`, `DELETE
/v1/oauth/grants/{id}`). Any API token also works, as `Authorization: Bearer`.
Revoking an API token or a grant answers with `left`: the webhooks and trace
export it last pointed somewhere (`setBy` on each names who did), which keep
sending until you change or delete them; the console lists them when you
revoke. Grants made before they were limited may have set some.

Each registration makes a client of its own, even for the same name and
redirect URIs, so a confidential client's secret is known only to whoever
registered it. The consent page shows where it sends the authorization (a web
app's scheme and host, or a native app's whole redirect URI) and marks the
name the application gave itself as unverified: judge it by that destination.

Each agent is also an MCP server of its own, with one tool that messages it:
see [Agents as MCP servers](../guides/mcp-server.md).

## In the browser: WebMCP

The console also offers the tools to the agent built into your browser, through
[WebMCP](https://webmachinelearning.github.io/webmcp/): while you are signed in
to the console, a browser with WebMCP (Chrome with the WebMCP testing flag
turned on, for now) lists them, and they act as you, through the console's own
session. They are the hosted server's tools: `deploy` takes the manifest's YAML.
Every tool that changes something is marked consequential, so the browser can
ask you before it runs one. Signing out removes them.

## Local MCP server

`camelrun mcp` serves the tools over stdio, with the CLI's credentials (read on
each call). Its `deploy` also takes `file`, a path to a manifest (default
`./agent.yaml`), and reads the files and environment variables it names.

Claude Code:

```sh
claude mcp add camelrun -- npx -y @camelai/camelrun mcp
```

It uses `CAMELAI_API_KEY` from the environment Claude Code starts it in, or
else your `camelrun login`. To name the key in the project's `.mcp.json`, as
a variable rather than its value:

```json
{
  "mcpServers": {
    "camelrun": { "command": "npx", "args": ["-y", "@camelai/camelrun", "mcp"], "env": { "CAMELAI_API_KEY": "${CAMELAI_API_KEY}" } }
  }
}
```

Cursor (`.cursor/mcp.json`) reads the environment as `${env:NAME}`:

```json
{
  "mcpServers": {
    "camelrun": { "command": "npx", "args": ["-y", "@camelai/camelrun", "mcp"], "env": { "CAMELAI_API_KEY": "${env:CAMELAI_API_KEY}" } }
  }
}
```

Codex (`~/.codex/config.toml`) passes the variables `env_vars` names through:

```toml
[mcp_servers.camelrun]
command = "npx"
args = ["-y", "@camelai/camelrun", "mcp"]
env_vars = ["CAMELAI_API_KEY"]
```

### Keys stay out of MCP configs

MCP configs such as `.mcp.json` and `.cursor/mcp.json` are often committed.
Never write a key's value into one: name the variable, as above, and keep the
key in your shell's environment or an ignored file such as `.env.local`. A key
or a connected app can create and delete every agent in the account. Give a
coding agent a key of its own, or connect it with OAuth, so you can revoke it
alone.

See [incoming webhook triggers](../guides/triggers.md) for the trigger management API and commands.
See [monitors](../guides/monitors.md) for checks that wake an agent only when something happens, and their API and commands.
## Scheduled runs

`camelrun schedules add <agent> --text 'Report' --cron '0 9 * * 1-5'
--time-zone America/Chicago --session-mode fresh --spend-limit 1` creates a
weekday schedule. Omit `--session-mode` to continue the same agent. Existing
`--in`, `--at` and `--every` timing flags still work.

`camelrun schedules run <agent> <scheduleId>` runs it immediately without moving
the next occurrence. See [Schedules](../guides/schedules.md) for retention and
run history.

## Provision several resources

Use `POST /v1/apply` or `runtime.apply(manifest)` to create keyed volumes, definitions, and agents together. `camelrun apply file.json --dry-run` validates without saving. References are objects such as `{"$ref":"volumes.project"}`. Existing agents must be unchanged; reconfigure them through the existing configuration API. See [Provision an application](apply.md) for the transaction boundary.
