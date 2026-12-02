### Each model call keeps its payer, its usage and its identity

Fixes for #1441:

- A run that waits for an answer (or recovers after a restart) finishes with the payer it started with. A
  platform-funded run is rebuilt on platform credentials only, so a key the tenant added meanwhile is not used under a
  platform charge (which billed the tenant twice: its provider and its camelRun balance). Aliases (`google`,
  `openai-responses`) included. The next run uses the new key.
- A platform-funded agent run on an OpenRouter model whose earlier cost could not be read fails with
  `model_cost_unresolved` before any provider call, started, queued or scheduled, as `POST /v2/runs` already did.
- Usage the provider reports on a failed response (Azure's `content_filter`) is billed in `POST /v2/runs` and both
  `POST /v2/decisions` forms. In agent runs, an image-free retry carries the refused attempt's usage on the response
  that ends the call, so both attempts are billed, once. On the tenant's key the platform model charge stays $0.
- A decision batch's charge counts every item the model answered (`/v2/usage` `responses`), an answer that then fails
  validation included; it was always 1.
- Model error analytics carry the payer and a correlation id for stateless runs (the run id) and decisions (the
  decision id, also its settlement `dec:<id>`).

Not changed: a stand-alone compaction's model errors still carry no payer or correlation id in analytics.
