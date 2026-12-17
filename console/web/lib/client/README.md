# Console client

| Product | v2 | Example |
| --- | --- | --- |
| Agent | definition | `agent.slug`, `session.agent` |
| Session | durable agent | `session.id`, `session.key`, `run.sessionId` |
| Run | run | `session.lastRun`, `run.id` |
| Step | model or tool call | `step.id`, `step.runId` |
| Person | end user | `person.id`, `run.personId` |

Pages import functions and hooks from the domain modules and product types from `types.ts`.
The modules use the `ConsoleApi` contract in `adapter.ts` through the single `api.ts` switch.
Only `api.ts` imports from `v2/`. Inside that folder, `paths.ts` owns URLs, `wire.ts` describes the
HTTP shapes and `adapter.ts` translates queries, results, scopes and the shell's shared session index.
Keep endpoint names, generated SQL and response fixtures inside the adapter.

For a new read, declare its product fields and add a method to `ConsoleApi`. Check the Worker handler,
implement the method in the adapter and test both directions in `v2/adapter.test.ts`. Export the read
and its `useRead` hook from the domain module. Test hook behavior in `console/test/client.test.ts`.

Use epoch milliseconds with an exclusive end. The adapter adjusts inclusive endpoints. People default
to last seen. Pass a page's `nextCursor` as `cursor`. With no query, `useSessions()` shares the shell's
polling and page walks. `useSessions(query)` reads one page. `useLimits()` combines account occupancy
with the billing tier, request rate and nullable concurrency limit.

When v3 is available, implement `ConsoleApi` in `v3/` and change the import and binding in `api.ts`
to select it. The domains and pages stay the same. Only show `Session.state`, `Session.handedOff`
and `Run.handedOff` when present. v2 leaves all three absent.
