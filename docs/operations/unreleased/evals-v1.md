### Evals and offline A/B tests of agent configs

Store versioned eval sets and run the same cases against up to five agent configs through `/v2/evals`. Each
prompt trial uses an ephemeral agent. Grade answers with text, JSON, schema, sandbox command or LLM checks. Each run
requires a budget for agents and judges, and returns per-variant pass rates, scores, cost, tokens and latency.
Compare variants in one run or compare two runs on the same set version.

See `v2/docs/EVALS.md` for the API and `examples/evals/` for a runnable two-model example.
