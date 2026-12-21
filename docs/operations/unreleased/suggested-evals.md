### Suggested evals from recent runs

Open an agent’s session in **Sessions** and select its **Evals** tab (for a definition, use
`/v2/evals/suggestions` below) to find failures to prevent
and successful answers to preserve. Drafts flag goals the agent hit or missed.
Review the source runs, edit the prompt and graders, and
dismiss or append each case to a versioned eval set. The same actions are available through
`/v2/evals/suggestions` and the hosted MCP tool `eval_suggestions`. Scanning makes no model calls.
Drafts show the replay source and graders. Accept in one click or send just the revision to
append to the source agent’s default set. Edit the turn or graders first if needed.
Drafts prefer deterministic `tool_call` checks. LLM judges now see a bounded log of replayed
calls and their recorded results. When you run a set, cases with a source
replay that turn with recorded tool results. Each variant grades its own continuation. Unmatched
calls count as diverged and missing sources give a case error. Review results in Sets and runs,
through the eval API or with `eval_run_get`. Starting a set with recordings now requires tenant
agent read, run and admin scopes. See `v2/docs/EVALS.md`.
