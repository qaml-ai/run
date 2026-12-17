# @camelai/camelrun

The camelRun CLI for the v2 API: manage agents on [camelRun](https://run.camelai.com) from a terminal, a script or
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

## Opt in to v3

Put `v3` first, before any options. Use the same login, URL and environment variables.
An agent holds defaults. A session has its own history, files and runs. Existing v2
agent keys and `agt_` IDs work as session identifiers.

```sh
camelrun v3 agents create --data '{"slug":"help","instructions":"Be brief."}'
camelrun v3 sessions create --data '{"agent":"help","key":"ticket-41"}'
camelrun v3 sessions message ticket-41 --data '{"prompt":"Hello","wait":true}'
camelrun v3 sessions history ticket-41 --query limit=10
camelrun v3 sessions events ticket-41 --query after=0
camelrun v3 sessions list --query agent=help --query status=waiting
camelrun v3 runs calls "$RUN_ID"
camelrun v3 --help
```

Omit `agent` to create a new Untitled agent inline, for example
`camelrun v3 sessions create --data '{"key":"draft","instructions":"Check spelling."}'`.
Use `--idempotency-key` to retry session creation or a session message or run.
Use `--config file.json` instead of `--data` for a JSON file. Repeat `--query name=value`
for filters and cursors. Deletes require `--yes`.

Each command makes one [v3 REST](https://github.com/qaml-ai/run/blob/main/docs/v3/README.md)
request and prints JSON, omitting the top-level `sessionToken`. Exit 0 means the
request succeeded. Check the run's `status` for its outcome. A request error exits 1.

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

> 2.x is for the v2 API. 0.x (`@camelai/camelrun@legacy-v1`) was the v1 CLI; the v1 API was retired on 2026-11-21.
