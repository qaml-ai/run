### OpenAI automations: one session per occurrence, never a missed run, and existing-session fires keep to the spend limit

- A `new_session` occurrence whose session was created but whose answer was lost no longer creates a second session on
  retry. An `Idempotency-Key` on `POST /openai/v1/agents/sessions` now names the session, so a retried create returns
  the session the first attempt made.
- A fire whose start was not acknowledged keeps its occurrence time when retried, so it never starts a second run, and
  a one-time automation still becomes `completed`.
- Invocations are stored as documents of their own. A one-time automation with a large target (for example 170 KiB of
  input) no longer stays `active` without running. If an invocation cannot be recorded, it is listed as `failed` with
  `invocation_record_failed`.
- `existing_session` automations fire through the same per-occurrence task. Each occurrence reads the session's spend
  limit when it runs: a session at its limit is refused (`session_budget_exceeded`), and an admitted turn gets the rest
  of the limit. Their scheduled occurrences are now listed as invocations, and a one-time one becomes `completed`.
  Automations of this kind created earlier move onto the new path on their own.
