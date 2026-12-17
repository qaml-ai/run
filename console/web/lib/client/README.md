# Console client

| In pages | On the wire |
| --- | --- |
| Agent, identified by slug | definition |
| Session, identified by id or key | durable agent |
| Run | run |
| Step | call |
| Person | end user |

Import functions and hooks from their area and types from `types.ts`. Only `paths.ts` spells API paths.
`wire.ts` is private. Keep the mapping in the area module, including query parameters and group names.

For a new read, check the Worker handler, add the path and wire shapes, then map the result in an async
function taking the query and an optional AbortSignal. Wrap it with `useRead` and test both directions
in `console/test/client.test.ts`. For a page after the first, pass its predecessor's `nextCursor` as `cursor`.

Pass explicit epoch milliseconds for timed reads. The end is exclusive. Use `inclusive` for SQLite endpoints
that include the last millisecond. People default to last seen. SQL takes its bounds in the statement.
The issues list filters by session. Response scopes use the same names and exclusive ends as the queries.
`useLimits()` combines occupancy from the account with the billing tier, request rate and nullable concurrency limit.
