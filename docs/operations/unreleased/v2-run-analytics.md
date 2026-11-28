### Run analytics on Cloudflare

The production v2 Worker binds the `camelrun_runs_prod` Analytics Engine dataset. It records completed, failed and cancelled runs, model stream errors, image quarantines and newly created agents. Each datapoint includes the tenant, agent, run, model, definition, billing mode, duration, token usage, cost and activity counts. Error summaries redact credentials and email addresses.

Terminal events are emitted after the run state changes, once per executed run. Batched follower records are excluded. Analytics failures do not affect runs, and local development needs no analytics binding. The fixed column schema is documented in `v2/worker/src/analytics.ts`.
