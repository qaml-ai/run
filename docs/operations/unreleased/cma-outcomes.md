### Outcomes: rubric grading for runs and Claude Managed Agents `user.define_outcome`

- **Native.** `POST /v2/agents/:idOrKey/runs` takes `outcome: { id, description, rubric, maxIterations? }`. Each final
  answer is graded against the rubric by a separate request to the agent's own model. On `needs_revision` the
  feedback goes back to the model in the same run, up to `maxIterations` (default 3, at most 20). The run record
  carries `outcome.evaluations`, and each evaluation emits an `outcome_evaluation` event. Grader requests are billed to
  the run. A grader that gives no verdict fails the run with `outcome_grader_failed`.
- **Claude Managed Agents.** `user.define_outcome` is supported, with a text or file rubric and `max_iterations`. It
  was a `400` before. The session gets `span.outcome_evaluation_start` and `span.outcome_evaluation_end` events
  (`satisfied`, `needs_revision`, `max_iterations_reached`, `failed`, `interrupted`) and its `outcome_evaluations`.
  The importer turns a source session's `user.define_outcome` into a user message; the report lists
  `outcome_evaluations` under `not_moved`.
- Details: `v2/docs/compat/anthropic-managed-agents.md` (Outcomes) and `v2/docs/API_V2.md` (runs).
