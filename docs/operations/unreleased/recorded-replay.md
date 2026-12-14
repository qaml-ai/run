Replay a recorded run from a decision point with different instructions, tools, skills or a different model.
Select **Replay from a turn** in the console, use hosted MCP `replay_run`, or post to
`/v2/agents/:idOrKey/runs/:runId/replay`. Compare the original reply and tool calls with each trial in the eval
results. New model calls are billed. Trials reuse recorded tool and web results and stop at an unmatched call.
See `v2/docs/EVALS.md` for the request format and limits.
