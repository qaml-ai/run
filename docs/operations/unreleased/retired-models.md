### Models their provider retired are refused with `model_retired`, never replaced

Anthropic retired Claude Haiku 3.5 on 2026-02-19, yet `anthropic/claude-3-5-haiku-latest` was still listed as
available, and on 2026-12-01 a request on it reached Anthropic and failed with a 404. The catalog now marks provider
retirements: `GET /v2/models?include=unavailable` lists such a model with `available: false`,
`unavailableReason: "model_retired"`, `replacement` and `retiredOn`, and keeps its price, so recorded usage and
receipts are unchanged.

Anything new that names a retired model is refused with `400 model_retired` and a message naming the replacement
(for example "Claude Haiku 3.5 (`anthropic/claude-3-5-haiku-latest`) was retired by Anthropic; use
`anthropic/claude-haiku-5-5`"): agent create and update, `PATCH /v2/agents/:id/model`, `POST /v2/runs`, decisions
(their `fallbackModels` too), `PATCH /v2/settings`, definitions, the Claude Managed Agents and OpenAI Agents facades,
and imports (a v1 migration leaves such an agent waiting for a model). An agent saved before the retirement fails its
next run with error `model_retired`. No request is sent to a retired model, and no other model is used in its place.

Marked retired, per Anthropic's model deprecations page: Claude Haiku 3.5 (use `anthropic/claude-haiku-5-5`), Claude
Sonnet 4 (`claude-sonnet-4-0`, retired 2026-06-15) and Claude Sonnet 4.5 (`claude-sonnet-4-5`, retired 2026-11-30),
both to `anthropic/claude-sonnet-5-5`, with their dated ids. Bedrock and OpenRouter ids are not affected.
