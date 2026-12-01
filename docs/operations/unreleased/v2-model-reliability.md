### Reasoning models run at low by default; failed model calls say why; GET /v2/models lists what you can use

- A reasoning model with no `thinkingLevel` now runs at `low` instead of reasoning off, which about a third of
  OpenRouter's reasoning models (Gemini 4 Carbon behind `camelrun/strong`, Claude Sonnet 5.5, o3, ...) refused with a
  400 "Reasoning is mandatory". An explicit `off` the provider refuses is retried once at `low` on the same model,
  billed once and counted in `usage.reasoningRetries`.
- A failed model call reports code `model_error` with the provider's message (scrubbed, at most 500 characters) and a
  `providerError` subtype (`rate_limited`, `context_length`, `content_filter`, `model_not_found`,
  `reasoning_required`, `auth`), in agent runs, both facades, `/v2/runs` and `/v2/decisions` (which said
  `provider_error` before).
- `GET /v2/models` lists usable models only; `?include=unavailable` adds the rest with an `unavailableReason`.
  `:batch` variants, OpenRouter ids OpenRouter no longer lists, and retired OpenAI ids are no longer offered.
- OpenRouter routers with a 0 or variable price are billed OpenRouter's reported cost, never $0.
- `camelrun/default` is the runtime's `DEFAULT_MODEL`; `POST /v2/runs/text` without a model uses it too.
- `/v2/decisions` runs on TypeSafe Jev 1.14 (`typesafe/jev-1.14`) when no model is named, every time, whatever keys
  are configured (no OpenRouter key: `missing_provider_key`); `typesafe/jev-1.13` and any other model can be named.
  A question the model leaves without a usable answer fails with `decision_answer_missing` instead of a made-up or
  uniform probability.

See `docs/guides/models-and-keys.md` and `docs/guides/decisions.md` ("In v2").
- Decisions can name their host: `cloudflare/typesafe/jev-1.14.0` and `cloudflare/clef`, `clef-omni`, `clef-flash` run
  on Workers AI at their own prices. `fallbackModels` is an opt-in list of models to try when a host fails; every
  answer reports `model`, `host` and `costUsd`, and `fallbackFrom` when a fallback ran. OpenRouter chat requests keep
  OpenRouter's default host routing for the same model (`:nitro` and other variants rely on it); decision calls send no
  provider routing, so OpenRouter host fallback is not used for them.
