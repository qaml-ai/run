# Console client

| Product | v2 | Example |
| --- | --- | --- |
| Agent | definition | `agent.slug`, `session.agent` |
| Session | durable agent | `session.id`, `session.key`, `run.sessionId` |
| Run | run | `session.lastRun`, `run.id` |
| Step | model or tool call | `step.id`, `step.runId` |
| Person | end user | `person.id`, `run.personId` |

Pages import functions and hooks from the domain modules and product types from `types.ts`.
The modules use the `ConsoleApi` contract in `adapter.ts`. Only `api.ts` and each adapter's own
test import the versioned modules. In each adapter, `paths.ts` owns URLs, `wire.ts` describes
HTTP shapes and `adapter.ts` translates queries, results and scopes.

For a new read, declare its product fields and add a method to `ConsoleApi`. Check the Worker handler,
implement it in each adapter and test it in that adapter's test (`client-v3-adapter.test.ts`, and
`client-v2-adapter.test.ts` while `v2/` exists). Export the read and its `useRead` hook from the domain
module. Test hook behavior in `console/test/client.test.ts`. Keep endpoint names, generated SQL and
response fixtures inside the adapter. `v2/` stays until the v3 switch is verified in production.

## v3

`version.ts` holds `USE_V3`, and `api.ts` and `index-source.ts` select from it. Set it to `false` to fall back to v2. The same switch chooses
the shared session index source and the SQL column names used by existing analytics queries.
The v3 adapter sends `schemaVersion: "v3"` on every SQL request.

The shell, session hooks and prefix search share `lib/agent-index.ts`. Its default source uses
v2. When v3 is selected, `index-source.ts` picks the source in `v3/session-index.ts`. It cannot wait for `api.ts`: the shell starts reading before any page loads the client. Both the head and
walked pages request `/v3/sessions?limit=200&order=recent`. The source translates rows and counts
for legacy subscribers and keeps `state` and `handedOff` for the session hooks. A deleting session
has no product state. `useSessions()` shares polling and page walks. `useSessions(query)` reads one page.

Use epoch milliseconds with an exclusive end. The adapter adjusts inclusive endpoints. People
default to last seen. Pass a page's `nextCursor` as `cursor`. `getRun` accepts a run ID alone in v3.
Daily series (`groupBy: "day"`) come from one SQL query that counts runs ending in each local day.
They are never checked against the index's start-time totals, and truncation comes from the SQL
coverage alone. `listModels` walks the compact pages of `/v3/models`. Settings and pickers use `modelCatalog` for the full rows. A result marked `indexedOnly` has no transcript or step detail.

`getSessionHistory`, `listSessionRuns`, `listPendingInputs`, `listSessionEvents` and
`listSessionSchedules` read from `/v3/sessions/{id}`. History pages go back with `nextBefore`.
Run events page forward with `nextAfter`.

Four operations still use `/v2/agents/{id}` in `v3/v2-writes.ts`. The console proxy blocks the
v3 POSTs for `answerInput`, `cancelRun` and `sendMessage`. An answer keeps the paused person's
`actor`. `followSession` reads the latest cursor and opens the event stream on v2 because v3
serves JSON pages only.

The Issues page reads groups, detail and runs through v3 SQL. The `admission:queued` group and
its runs filter use queued admission events. Issue IDs and state come from `listIssues`, and
`getIssue` also returns history. Adding state to SQL groups would require another request.
`setIssueState` PATCHes `/v3/issues/{id}`, which the console proxy allows for same-origin requests. v2 has no issue state.

For `groupBy: "day"`, one SQL query counts runs by their end time or admissions by event time,
using local midnights clipped to the requested window. The runs table has only the terminal
timestamp. Index totals and percentiles use start time. Even a zero index total still triggers
the SQL read. Only SQL truncation flags and the requested group limit cut the series. A 503 or
a window or filter that SQL cannot represent leaves the groups empty and marks
`coverage.unavailableTables`.

## Adding a read

Declare its product fields and add a method to `ConsoleApi`. Check the Worker handler, implement
the adapter and test both directions in `console/test/client-v3-adapter.test.ts`. Export the read
and its hook from the domain module. Test hook behavior in `console/test/client.test.ts`.
