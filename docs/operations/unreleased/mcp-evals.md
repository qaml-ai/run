### Evals on Hosted MCP (`eval_set_*`, `eval_run_*`, `eval_compare`)

Tenant Hosted MCP (`/mcp` and `/v2/mcp`) now exposes seven thin-adapter tools over the `/v2/evals` core:

- `eval_set_upsert` (`PUT /v2/evals/sets/:slug`, `agent:run`), preserving code-grader `env` `"***"` redaction and
  secret restoration.
- `eval_set_get` (`GET /v2/evals/sets/:slug` or `GET /v2/evals/sets`, `agent:read`), reading a versioned set or listing
  all sets when `slug` is omitted.
- `eval_run_start` (`POST /v2/evals/runs`, `agent:run`, plus `agent:admin` when copying an `agent` variant).
- `eval_run_get` (`GET /v2/evals/runs/:id`, `agent:read`), supporting `results: false` for polling and cursor-paged
  trial results.
- `eval_runs_list` (`GET /v2/evals/runs`, `agent:read`), filtering by `evalSet` with cursor pagination.
- `eval_run_cancel` (`POST /v2/evals/runs/:id/cancel`, `agent:run`).
- `eval_compare` (`POST /v2/evals/compare`, `agent:read`), comparing variants across two runs on the same set version.

All replies are bounded to 40 KB of pretty-printed JSON with identifiers, cursors, `summary`, and `comparison` ordered
before paged items, and excerpts/explanations/errors clipped. See `v2/docs/EVALS.md` and `docs/guides/mcp-server.md`.
