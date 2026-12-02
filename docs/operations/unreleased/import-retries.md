### Import retries keep workspace edits and finish source appends

Rerunning `POST /v2/import/langgraph` no longer writes to threads it has already imported (#1448). Each thread's
import is recorded per step; a finished thread is reported `already_imported` without being read from the source again
or written to, so files edited in its workspace after the import keep their contents and the repo head stays where it
was. An interrupted thread resumes with only the steps it had not done. Agents imported before this change that have a
repo and messages count as finished.

`POST /v2/agents/:idOrKey/import-history` resolves `appendFromAgentId` before it writes anything: an unknown source
is a `404` with the destination unchanged, so a retry with the right source imports both histories. The source append
is tracked on its own, so a retry finishes an interrupted one and never appends a source twice. The response gains
`sourceAppend` (`appended`, `already_appended`, `skipped_existing_history` or `null`). A second import while one is
running on the same agent is `409 agent_busy`.

While the release rolls out, an agent object that has not updated yet answers without `sourceAppend`.
