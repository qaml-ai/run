# camelRun on Terminal-Bench (Harbor external agent)

Bench tooling only: nothing here is runtime code or served by production.

`camelrun_harbor` is a [Harbor](https://github.com/harbor-framework/harbor) external agent that runs a
Terminal-Bench task with **camelRun's own agent loop** (its system prompt, context management and model routing).
The model gets exactly **one tool, `shell`**, and the adapter runs each call in the task container with Harbor's
`environment.exec`. camelRun's builtins are off (`builtins: []`), so the model cannot use camelRun's sandbox
`bash` or files instead of the task container.

The adapter only translates: Harbor ↔ a camelRun run, the tool relay, and trace logging. It adds no prompt, no
planning, no retries and no tool tricks. Better tools (persistent shells, background processes, file view/edit,
grep, todo, compaction tuning) belong in camelRun core and reach the agent through its config.

## Setup

```sh
uv tool install harbor            # Harbor 0.28.0 was used; it ships httpx, websockets and pydantic
export CAMELRUN_API_KEY=cr_live_… # a camelRun tenant key; never pass it as a flag or write it to a file
```

Harbor imports the agent by module path, so put this directory on `PYTHONPATH`:

```sh
export PYTHONPATH=$PWD/examples/bench/terminal-bench
```

Terminal-Bench 4.1 tasks: `git clone --branch v4.1.0 https://github.com/harbor-framework/terminal-bench tb41`.

## Run one task

```sh
harbor run -p tb41/tasks/music-harmony -e docker -n 1 -y -o jobs \
  -a camelrun_harbor.agent:CamelRunAgent -m claude-haiku-5-5 \
  --ak shape=cma --ak spend_limit_usd=2
```

Several tasks: `-p tb41/tasks -i music-harmony -i session-window-debug`.

`scripts/run.sh <job> <shape> <model> <spend-usd> <transport> <task>...` wraps this (one trial at a time; `EFFORT`,
`TB_TASKS`, `JOBS_DIR`, `AGENT_TIMEOUT_MULTIPLIER` in the environment), and `scripts/tally.py [jobs-dir]` prints a
Markdown table of the trials (reward, wall time, turns, tool calls, tokens, cost) and the total cost.

### Reasoning effort

Harbor's `--effort <level>` is passed unchanged to the surface's own field: CMA `model: { id, effort }`, OpenAI
`reasoning.effort`, native `thinkingLevel`. Without it each surface keeps its default, which differ: the CMA facade
runs Claude models at Managed Agents' default effort (`thinkingLevel: medium` for Haiku 5.5), while the OpenAI
facade sets no `reasoning.effort`, so `gpt-6-luna`/`gpt-6.2-sol` run with no thinking level. In the smoke run that
made `gpt-6-luna` answer after a handful of calls with ~1,000 output tokens per task, so set `--effort` explicitly
when comparing models. `summary.json` records both the asked effort and the agent's resulting `thinkingLevel`.

## Shapes, models and transports

| `--ak shape=` | camelRun surface | creates | `-m` examples |
|---|---|---|---|
| `cma` | Claude Managed Agents facade, `/anthropic/v1` | environment + agent with one `custom` tool + session (`budget.max_list_cost`) | `claude-haiku-5-5`, `claude-sonnet-5-5` |
| `openai` | OpenAI Agents facade, `/openai/v1` | agent with one `function` tool + session (`environment: none`, `spend_control.limit`) | `gpt-6-luna`, `gpt-6.2-sol` |
| `native` (default) | camelRun v2, `/v2` | `PUT /v2/agents/:key` with `builtins: []`, `tools: [shell]` | any camelRun model id (`anthropic/claude-haiku-5-5`, `azure/gpt-6-luna`) |

The model id is passed through unchanged; each surface maps it as it does for any customer (the CMA facade sends
`claude-haiku-5-5` to `anthropic/claude-haiku-5-5` with the facade's default effort; the OpenAI facade sends
`gpt-6-luna` to `openai/gpt-6-luna`). Nothing falls back to another model or surface: an id a surface cannot run
fails the trial with camelRun's error.

`--ak transport=` picks how the `shell` call reaches the adapter:

- **`ws` (default, every shape).** The adapter connects to camelRun's local-tool WebSocket
  `GET /v2/agents/<camelRun agent key>/ws`, sends `register_tools: ["shell"]`, and answers each `tool_call` with a
  `tool_result` (`camelrun_harbor/ws_tools.py`, ~150 lines of Python on `websockets`; the TypeScript SDK has this
  client, the Python SDK does not). For the facades the key is the session's camelRun agent
  (`cma_<session id>`, returned as `camelrun_agent_key`; `oai_<session id>`). This works because the facades
  declare their tool `client: true`, and a WebSocket client that registered the tool takes precedence over the
  client-tool input (v2/docs/compat/anthropic-managed-agents.md, "The two engine features under it";
  `engine-extensions.ts` checks `hasWebSocketTool` before `spec.client`). The socket is registered before the turn
  starts, so no call can miss it (the OpenAI session is created without `input` for that reason).
- **`facade` (`cma`, `openai`).** The facade's own client-tool protocol, as a customer's SDK uses it: CMA follows
  `GET /v1/sessions/:id/events/stream` for `agent.custom_tool_use` and answers with `user.custom_tool_result`;
  OpenAI polls `GET /agents/sessions/:id` for `required_actions` and answers with
  `agent.session.input.tool_result`. Each call parks the run on an input (`input_required`, its concurrency slot
  released) and resumes it when the answer arrives.

Either way the model sees the same single `shell` tool with the same description and schema
(`camelrun_harbor/relay.py`), and the same relay runs the command. `ws` is the default because it is one transport
for all shapes (so shapes differ only in how the agent is configured), it has the least per-call latency, and it
does not park the run between calls. `facade` exists to exercise what a facade customer runs.

Every shape is watched the same way: `GET /v2/agents/<key>/runs/<runId>` until the run ends (status, usage, cost).

### Options (`--ak key=value`)

| option | default | |
|---|---|---|
| `shape` | `native` | `native`, `cma`, `openai` |
| `transport` | `ws` | `ws`, `facade` |
| `spend_limit_usd` | `2.0` | camelRun `spendLimitUsd` on the run (`budget` for CMA, `spend_control.limit` for OpenAI): the run stops when it is reached; the call in flight still bills |
| `keep_agents` | `false` | leave the camelRun agent/session after the trial (default: delete it, and archive the CMA agent and delete its environment) |
| `reasoning_effort` | unset | the same as Harbor's `--effort` (above) |
| `camelrun_base_url` | `https://run.camelai.com` | or `CAMELRUN_BASE_URL` |
| `poll_sec` | `2.0` | run status poll interval |
| `input_wait_limit_sec` | `120` | `ws` only: a run waiting this long on a client input nobody serves is interrupted (it means the socket was not registered when a call came) |

## The `shell` tool

`shell(command, timeout_sec?, cwd?)` runs `bash -c <command>` in the task container's main service through
`environment.exec` and returns `{ "content": [{ "type": "text", "text": "exit code: N\n<output>" }] }` (the
`content` shape works directly and from codemode; examples/coding-agent/README.md). `timeout_sec` defaults to 120
and is capped at 280 because camelRun parks a WebSocket tool call for at most 5 minutes. Output over 30,000
characters keeps the first 10,000 and the last 20,000. Each call is a fresh shell (no persistent cwd or env).

## Traces

Per trial, under Harbor's trial directory (`jobs/<job>/<trial>/agent/`):

- `camelrun/trace.jsonl`: one JSON object per line, in the order the adapter saw them, each with `ts` (epoch
  seconds) and `t_ms` (since the trial began): `trial_start`, `session_created`, `agent_config` (model,
  builtins, tools: the proof that only `shell` is exposed), `ws_*` socket status, `run_started`, `agent_event`
  (camelRun's live events: `run_started`, `tool_call_start`/`tool_call_end`, `run_completed`, … ; text deltas are
  left out), `tool_call` (name, args), `tool_result` (exit code, timed out, duration, output length, truncated
  flag, the first 4,000 characters of what the model got), `run_status` (each status change with usage),
  errors, then at the end one `model_turn` per assistant message (text, tool calls; from history),
  `cleanup` and `trial_end`. Credentials are redacted from every record.
- `camelrun/summary.json`: task, model, shape, transport, wall time, run status/error, model turns, tool calls,
  tool errors and timeouts, input/cached/cache-write/output tokens, `cost_usd`, camelRun agent key/id and run id,
  facade ids, what was deleted, adapter version and commit. `reward` is `null` there: Harbor's verifier runs
  after the agent; the reward is in the trial's `result.json`.
- `camelrun/history.json` (the run's messages) and `camelrun/events.json` (the run's stored events).
- `trajectory.json`: an ATIF trajectory built from the history (validated with Harbor's model before writing).
- Harbor's `AgentContext` gets `n_input_tokens` (camelRun's `inputTokens`, which include cache reads and writes),
  `n_cache_tokens` (cache reads), `n_output_tokens` and `cost_usd` (the run's billed `usage.costUsd`).

## Spend guard

`spend_limit_usd` bounds each trial's run on camelRun's side. For a smoke run keep the total in view by summing
`cost_usd` over the trials, e.g.:

```sh
jq -s 'map(.cost_usd // 0) | add' jobs/*/*/agent/camelrun/summary.json
```

## Tests

No paid calls; fakes for the WebSocket, the camelRun HTTP API and the task container. Run with Harbor's Python
(it has `httpx`, `websockets` and `harbor`; without `harbor`, the end-to-end agent test is skipped):

```sh
cd examples/bench/terminal-bench/tests
~/.local/share/uv/tools/harbor/bin/python -m unittest discover -s . -p 'test_*.py'
```

## Known limitations

- **Shell timeouts.** A command still running at `timeout_sec` is reported as timed out, but Harbor's docker
  `exec` only kills the client side; the process may keep running in the container. Long builds need the model
  to background them (`nohup … > log 2>&1 &`) and poll. A background process that keeps stdout open blocks the
  call until the timeout. A core shell tool with sessions and background jobs is the real fix.
- **280 s per call** (the WebSocket park limit). The `facade` transport has no such limit, but the cap is kept so
  the tool is the same everywhere.
- **No persistent shell state** between calls (fresh `bash -c` each time).
- **A dropped WebSocket fails the call in flight** (`Tool WebSocket closed …`); the client reconnects and
  registers again at once, and the model may retry.
- **Agent timeout.** Terminal-Bench 4.1 tasks allow 8 hours per agent. On a Harbor timeout the adapter
  interrupts the camelRun run and still writes the summary and cleans up.
- **Facade defaults apply** unless `--effort` is given (see Reasoning effort).
- **Text only.** The tool returns text; a model that wants to look at an image (a PDF page rendered to PNG) cannot.
