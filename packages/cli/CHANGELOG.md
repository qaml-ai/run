# Changelog

## Unreleased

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
