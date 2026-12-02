### Every compaction request is billed, stopped at the spend limit, and a failed summary says so

Fixes for compaction (#1440):

- A compaction of a long history makes several model requests (a prefix attempt, then bounded chunks and their
  retries). Each now settles under its own id (`compaction:<agent>:<task>`, then `:1`, `:2`, ...). Before, a
  stand-alone compaction billed and counted only its first paid request; the others were dropped as duplicates. The
  same holds for costs OpenRouter reports later.
- During a run, compaction checks the run's spend limit before every summary request after its first, retries
  included, and stops there. The request in flight when the limit is reached still finishes and is billed.
- One assistant message whose tool calls together are larger than a summary chunk is cut to the chunk, so a chunk the
  provider refuses as too large is retried smaller. When the bounded summary fails (an output limit, a refusal), the
  compaction is declined: camelRun no longer hands the whole oversized history to pi's one-request summarizer.
- A failed summary is an error. `POST /v2/agents/:idOrKey/compact` answers `502 compaction_failed` instead of `200`
  with an empty summary. Idle compaction keeps the sequence unhandled and retries it with the maintenance backoff
  (60 s, then longer; skipped after 5 failures), instead of marking it handled.

A compaction with several paid requests writes one more settlement row per extra request. Others write nothing more.
