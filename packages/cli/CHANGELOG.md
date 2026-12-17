# Changelog

## 2.1.0 (unreleased)

- `camelrun v3` covers the hosted v3 MCP catalog. Each command has its own `--help`.
  Use `--all` for paged reads and `--stream` or `--follow` for live runs.
  Top-level commands keep using v2. Both accept `CAMELRUN_API_URL` or `CAMELRUN_URL`.

Hand work from a local coding agent (Claude Code, Codex, OpenCode) to camelRun.

- `camelrun install <claude|codex|opencode>` prints the documented command that connects the client to the hosted MCP
  server; `--run` runs it. Codex also gets `tool_timeout_sec = 120` in `config.toml` (its default is 60 s).
  `--with-api-key` uses `$CAMELRUN_API_KEY` instead of browser sign-in (for OpenCode, a config block with
  `"oauth": false`); the key is never printed.
- `camelrun github connect <owner/repo>` stores a GitHub token as the sealed credential `github-<owner>-<repo>`
  (`PUT /v2/credentials`, github.com and api.github.com only). The token is typed without echo, piped with
  `--token-stdin`, or read from `gh auth token` with `--from-gh` after you agree. It is never printed or saved locally.
- `camelrun task start|status|wait|logs [-f]|result|cancel` over the runs API. A task id is `run:<agent>:<runId>`, as
  Hosted MCP's `delegate_task` returns. `task start` sets a budget (`--budget`, default $1) and queues over the busy-agents
  limit; `task wait` waits in chunks of at most 45 s; `task logs -f` follows the events stream from a seq cursor.
  Dropped streams resume from the last seq without repeating events; `input_required` ends a wait (exit 2).
  Exit code 3: the task is still running.
- 402 and 429 errors say what to do (add credit, raise the monthly cap, wait for busy agents). `--budget`,
  `--spend-limit` and `--timeout` refuse `Infinity` and empty values.

- `camelrun stream` follows the run when the event stream closes before the run ends (with `@camelai/run` from this
  release), and exits 1 with "still running" if a run is ever reported active at the end, instead of 0 (#1449).

## 2.0.0

The CLI for the camelRun v2 API, built on `@camelai/run` 2.x.

- `login`, `logout`, `whoami`, `models`, `agents list|get|upsert|delete`, `run`, `stream`, `history`,
  `keys list|create|delete`.
- Keys are `cr_live_…` (v2). `CAMELRUN_API_KEY` and `CAMELRUN_URL` (or the saved login) as before.

Removed with the v1 API (retired 2026-11-21, answers `410`): `init`, `deploy`, `apply` and `agent.yaml` manifests,
`definitions`, `runs`, `inputs`, `answer`, `triggers`, `monitors`, `schedules`, `usage`, `run-log`, `--stateless`, and
`camelrun mcp` (connect MCP clients to the hosted server, `https://run.camelai.com/mcp`). 0.x stays installable as
`@camelai/camelrun@legacy-v1`, but it only talks to `/v1`.
