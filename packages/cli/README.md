# @camelai/camelrun

Manage agents and sessions on [camelRun](https://run.camelai.com) from a terminal, a script or
CI.

```sh
npm install -g @camelai/camelrun        # or: npx @camelai/camelrun <command>
camelrun login                           # an API key (cr_live_…) from https://run.camelai.com/console/api-keys
camelrun agents upsert support --instructions "Answer support questions briefly." --builtins web_search
camelrun run support "Which tickets look urgent?"
camelrun stream support "Summarize them"   # the reply as it is written
camelrun history support --limit 20
camelrun models
camelrun keys create --name ci
```

The default model is `azure/gpt-6-luna` (`agents upsert` without `--model` uses the account default, `azure/gpt-6-luna` unless overridden). New accounts include **$1 in free starter credit** covering only `azure/gpt-6-luna` on platform keys; other models need added balance or BYOK.

`agents upsert --config agent.json` takes the whole `PUT /v2/agents/:key` body (see the
[API](https://github.com/qaml-ai/run/blob/main/v2/docs/API_V2.md)); flags override its fields.

Output is JSON when stdout is not a terminal (or with `--json`; `stream --json` prints one event per line, then
`{"type":"run","run":…}`). Exit code 2 means the run waits on a person; 3 means a task is still running.

## Sandbox size

Use `--sandbox` on `agents upsert`, v3 agent creation, update and replacement, and v3 `sessions create` or `sessions config`.
Choose `standard-1` through `standard-4`, `null` for the deployment default (hosted `standard-2`), or a custom size.

```sh
camelrun agents upsert builder --sandbox '{"instanceType":"standard-4"}'
camelrun v3 sessions create --key compile --sandbox '{"instanceType":{"vcpu":8,"memoryMib":24576,"diskMb":40000}}'
camelrun v3 sessions config compile --sandbox null   # clear the environment and restore the default size
```

Custom sizes require 0.0625–8 vCPU, 256–24576 MiB memory and 2000–40000 MB disk.
Memory and disk take whole numbers. Larger sizes cost more per second of command execution.
The sandbox is replaced as a whole, so include any other sandbox settings you want to keep.

## OpenTelemetry

Use an admin API key to send traces to a public HTTPS collector. The endpoint
is visible on reads. Supply credentials in a JSON object of HTTP headers via
standard input to keep them out of command history and process arguments.

```sh
camelrun otel set --endpoint "$OTEL_ENDPOINT" --headers-stdin < headers.json
camelrun otel test --json
camelrun otel get
camelrun otel get --agent "$AGENT_ID"
camelrun otel delete --agent "$AGENT_ID" --yes
```

Each command accepts `--agent <id>` to address an override. Omit it to manage
the account default. `set` replaces the whole destination and clears previous
headers when `--headers-stdin` is omitted. The terminal shows header names and
`--json` masks values. A failed test send exits 1. Deleting an override restores
inheritance. Deleting the account default leaves explicit overrides in place.

Pass `--traceparent "$TRACEPARENT"` to `run`, `stream`, `task start` or
`agents upsert --prompt` to continue a W3C version 00 trace. In v3 use the same
flag on `sessions create --prompt`, `sessions message` or `sessions run` (including `--stream`).
On `v3 sessions answer`, the flag applies when a background tool result starts a
new run. Resuming a waiting run preserves its existing trace.
The runtime ignores malformed parents. It persists trace and root span IDs with
the run and exports the session ID as `gen_ai.conversation.id`. See the
[OpenTelemetry guide](https://github.com/qaml-ai/run/blob/main/docs/guides/otel.md).

## Opt in to v3

Build from source for v3. Until 2.1.0 is published,
`npm install @camelai/camelrun` installs the v2-only release (2.0.1).

Put `v3` first. Each [hosted v3 MCP tool](https://github.com/qaml-ai/run/blob/main/docs/v3/cli-parity.md)
has a command. An agent holds defaults. A session has its own files, history and
runs. Existing v2 agent keys and `agt_` IDs work as session identifiers.

```sh
camelrun v3 --help
camelrun v3 sessions --help
camelrun v3 sessions run --help

camelrun v3 models list --include unavailable --all
camelrun v3 models get azure/gpt-6-luna
camelrun v3 agents create --slug help --instructions "Be brief"
camelrun v3 sessions create --agent help --key ticket-41
camelrun v3 sessions message ticket-41 "Hello" --wait
camelrun v3 sessions run ticket-41 "Check the changes" --stream
camelrun v3 sessions history ticket-41 --before latest --limit 10
camelrun v3 sessions events ticket-41 --after latest --follow
camelrun v3 runs get "$RUN_ID" --follow
camelrun v3 runs calls "$RUN_ID" --all --json
```

Omit `--agent` to create an Untitled agent along with the session.
Use `--idempotency-key` when retrying session creation, messages or runs.
For session creation it's an HTTP header. For messages and runs it goes in the body.
A prompt can also be supplied with `--prompt`. Use `--no-wait` to submit and return.

```sh
camelrun v3 sessions list --agent help --state waiting --all
camelrun v3 sessions inputs ticket-41
camelrun v3 sessions answer ticket-41 "$INPUT_ID" --answer "Use the main branch"
camelrun v3 people list --seen first --since 2026-12-01 --limit 20
camelrun v3 goals list --enabled
camelrun v3 events list --person-id "$PERSON_ID" --all --json
camelrun v3 admission-events summary --group-by day --days 7
camelrun v3 slots history --bucket-ms 3600000 --group-by agent
camelrun v3 slots history --agent help --since 2026-12-17T00:00:00Z --until 2026-12-17T23:59:59.999Z --json
camelrun v3 issues list --state open
camelrun v3 analytics sql 'SELECT session_id, run_id FROM runs LIMIT 10'
camelrun v3 webhooks create --webhook-url https://example.org/hook --events run.completed --yes
```

**Inputs.** Use kebab-case flags for [REST fields](https://github.com/qaml-ai/run/blob/main/docs/v3/README.md)
such as `--person-id` for `personId`. Boolean flags set true and `--no-` sets false.
Use commas for string lists such as `--skills`, and JSON for structured values
such as `--tools`, `--files`, `--sandbox` and `--credentials` (stored references).
Use `--data '{"key":"draft"}'` or `--config file.json` for a complete request body.
Flags override its fields. Repeat `--query name=value` for additional query parameters.
Use `--yes` for deletes and when setting `--webhook-url` or `--events`.
Webhook changes supplied only through `--data` or `--config` bypass this
confirmation. The CLI omits session tokens and generated webhook signing secrets.

**AWS roles.** Configure a role without supplying AWS keys. Use the returned
`awsOidc` fields for the IAM trust policy, then attach the credential to the
agent for new sessions. The `--credentials` list replaces existing references.

```sh
camelrun v3 credentials put monitor --aws-role-arn arn:aws:iam::123456789012:role/Monitor \
  --env-name AWS_ACCESS_KEY_ID --allowed-hosts cloudtrail.us-east-1.amazonaws.com --yes
camelrun v3 credentials get monitor --json
camelrun v3 agents update monitor-agent --credentials '["monitor"]'
```

**Handoffs.** On agent create, update or replace and on session creation,
`--handoff-tools transfer_to_support,escalate` tags existing tools.
Use `--handoff-tools '[]'` to clear the list. Filter `runs list` or `runs summary`
with `--handed-off` or `--no-handed-off`. Omit the filter for both. A successful
handoff includes a receipt with the tool, call ID and time. Session status
reflects the latest indexed run.

**Usage.** `camelrun v3 usage get --by session` shows each session's cost, response
count, input and output tokens, VM and active time in milliseconds, and model
breakdown. Use `--session <key>` for daily usage from one session.

**Slot history.** `camelrun v3 slots history` shows the team total by default.
Use `--group-by agent` for one series per agent. Filtering with `--agent` implies
`--group-by agent`. The terminal table shows busy sessions, queued runs by cause
and the shared limit when running plus queued peaked in each bucket. It also
shows milliseconds at the limit. Use `--json` or pipe the output for the full
response. To page through agents, pass `nextCursor` to `--cursor` with the same
filters and fixed `--since` and `--until` timestamps.

**Pages.** Reads show `scope`, `coverage` and `nextCursor`. Where supported, use
`--limit` for page size and `--cursor` to resume with the same filters. For
backward history, pass the cursor to `--before`. Use `--all` to follow every
continuation, even across empty pages. With `--json` this prints an array of
page objects so each page keeps its metadata. A truncated report can have
no continuation. Check `coverage` before treating a result as complete.

**Live output.** V3 polls event pages. `sessions events -f` follows the session
until interrupted. Add `--run-id` to stop when that run settles. `--stream` on
a new run and `--follow` on run detail show the reply as it arrives. With
`--json` or in a pipe, each line is one event. Run streams append a final
`{"type":"run","run":…}` record after draining the remaining events. A followed
run that needs input exits 2 and shows pending input IDs and prompts in human
mode. Failure or cancellation exits 1. One-shot commands exit 0 on HTTP success.
Check `status` for the run outcome. Request and usage errors exit 1.

**Authentication.** Both versions use `--api-key` and `--url` first, then
`CAMELRUN_API_KEY` (or `CAMELAI_API_KEY`) and `CAMELRUN_API_URL` (or `CAMELRUN_URL`),
then `camelrun login` credentials. Set the URL to the API origin, without `/v3`.
The default is `https://run.camelai.com`. The login file is `$CAMELRUN_CONFIG`
or `camelrun/credentials.json` under `$XDG_CONFIG_HOME` or `~/.config`.

## Hand work from a coding agent to the cloud

Connect Claude Code, Codex or OpenCode to the hosted MCP server, `https://run.camelai.com/mcp`. `install` prints the
documented command for the client; `--run` runs it.

```sh
npx @camelai/camelrun install claude      # claude mcp add --transport http --scope user camelrun https://run.camelai.com/mcp
npx @camelai/camelrun install codex       # codex mcp add camelrun --url …, plus tool_timeout_sec = 120 in ~/.codex/config.toml
npx @camelai/camelrun install opencode    # opencode mcp add camelrun --global --url …
npx @camelai/camelrun install codex --run # run it (Codex: also writes the config.toml block)
```

Then sign in from the client: `/mcp` in Claude Code, `codex mcp login camelrun`, `opencode mcp auth camelrun`.
`--with-api-key` uses `$CAMELRUN_API_KEY` instead (a `--header` for Claude Code, `bearer_token_env_var` for Codex,
`{env:CAMELRUN_API_KEY}` with `"oauth": false` in `opencode.jsonc`, which `opencode mcp add` cannot set, so for
OpenCode it is a block to paste); the key's value is never printed. Codex's default tool timeout is 60 s,
so its block sets `tool_timeout_sec = 120`; camelRun's waits stop at 45 s and say "still running".

Use the scoped name, `npx @camelai/camelrun`: the unscoped `camelrun` package on npm is not ours.

### Let cloud agents push to a repository

```sh
camelrun github connect acme/app          # paste a fine-grained PAT (Contents + Pull requests, read and write); not echoed
gh auth token | camelrun github connect acme/app --token-stdin
camelrun github connect acme/app --from-gh   # reads `gh auth token` after you agree (--yes in a script)
```

The token is stored once as the sealed credential `github-acme-app` (`PUT /v2/credentials/github-acme-app`, used only on
requests to github.com and api.github.com). It never enters a sandbox, is never printed, and is never saved on this
machine. A local coding agent then names the repository, not the token. Run it again to rotate the token. Storing a
credential needs a team admin's API key (`credential:write`).

### Tasks

A task id is `run:<agent>:<runId>`, the form Hosted MCP's `delegate_task` returns, so a task started from a coding
agent can be followed here.

```sh
camelrun task start fix-bot "Fix issue #42, open a PR" --budget 1   # prints run:fix-bot:run_…
camelrun task status run:fix-bot:run_…
camelrun task wait   run:fix-bot:run_… [--timeout 600]   # 45 s chunks; exit 3 if still running at the timeout
camelrun task logs -f run:fix-bot:run_…                  # the events stream, resumed from the last seq
camelrun task result run:fix-bot:run_…                   # reply and structured output (exit 3 while running)
camelrun task cancel run:fix-bot:run_…
```

`task start` sets the run's spend limit (`--budget`, default $1) and queues the run when the account is at its
busy-agents limit. `wait` and `logs -f` reconnect after a dropped stream from the last event they showed (nothing
twice), and stop on `input_required` with exit 2. A 402 or 429 says what to do (credit, monthly cap, busy agents).
Not here yet: `task start --repo` (one coder agent per repository, as `delegate_task` does),
`swarm:` task ids, and `task pull` for diffs.

> 2.x defaults to v2 and supports v3. 0.x (`@camelai/camelrun@legacy-v1`) was the v1 CLI; the v1 API was retired on 2026-11-21.
