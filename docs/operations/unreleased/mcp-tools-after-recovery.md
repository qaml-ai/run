### MCP tools return after a run recovers from an interruption

If an agent isolate reset while a remote MCP tool was running, that call failed with
`was interrupted and may have partially run`, and every later call on the same connection
failed as missing (`is not available`, or `tools.<name> does not exist` in codemode) until
the next run. Recovery now rediscovers those tools before Pi resumes, retries a failed
list a few times, and if the servers stay unreachable the recovery open fails instead of
continuing with an empty tool set.
