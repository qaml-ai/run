### CLI 2.1: install, github connect and tasks for local coding agents

`@camelai/camelrun` 2.1.0 (not yet published) adds three commands for handing work from Claude Code, Codex or OpenCode
to camelRun. `camelrun install <claude|codex|opencode>` prints, or with `--run` runs, the documented command that
connects the client to the hosted MCP server. For Codex it also sets `tool_timeout_sec = 120`. `camelrun github connect
<owner/repo>` stores a GitHub token as the sealed credential `github-<owner>-<repo>`. The token is typed without echo,
or read from `gh auth token` only with consent, and it is never printed. `camelrun task
start|status|wait|logs -f|result|cancel` follows `run:<agent>:<runId>` task ids over the runs and events API, waiting
in chunks of at most 45 s.
