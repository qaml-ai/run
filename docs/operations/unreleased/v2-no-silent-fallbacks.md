### No silent fallbacks: a request for X gets X or a specific error

A request that names a model, provider, voice, price or tool is now served as named, or fails with an error that says
why. Before, several paths quietly used something else. What changes for callers:

- **Models.** A bare id with no provider is `400 model_provider_required` (it used to become `openai/<id>`).
  `meta/muse-ember` is the `meta` provider's model, no longer an alias. A model the catalog does not know needs a
  declared `contextWindow` and `maxTokens` (`models` on `PUT /v2/providers/:provider`), else `400
  model_context_unknown`; there is no 128,000-token default. An unknown price is `400 model_price_unknown`: no
  $0.50/$2 default, and no price borrowed from another provider's model of the same name. `azure/gpt-6-luna` without
  its own deployment is `model_key_missing` (it no longer ran on Sol's endpoint).
- **Reasoning.** An explicit `thinkingLevel: "off"` that the provider refuses fails the run with `reasoning_required`;
  only a level that was never set is retried at `low`.
- **Router models** (`openrouter/openrouter/auto` and other 0 or variable prices): a response without a reported cost
  is settled later from OpenRouter's generation record. If that cannot be read, the model answers `503
  model_cost_unresolved` for the account until it is settled. See [OpenRouter pricing](https://openrouter.ai/models).
- **Managed Agents facade.** A `claude-…` model with no Anthropic key (yours or the platform's) is `400
  anthropic_key_required`; name `openrouter/anthropic/…` to use OpenRouter. On the platform's key the exact id, dated
  or not, must be priced (`model_price_unknown`). A failed key lookup is `503 provider_key_lookup_failed`.
  `active_seconds` is `null` for sessions with runs that have no recorded agent time, and a failed model request's
  `span.model_request_end` omits `model_usage` instead of reporting zeros.
- **Decisions.** The default model is `cloudflare/clef-2`. A question a chat model leaves without usable probabilities is
  `502 decision_answer_missing` (in a batch, that item's `error.code`), never a default or uniform answer.
- **Images, speech, transcription.** No OpenAI key is `503 missing_provider_key` (no placeholder PNG, silent WAV or
  made-up transcript). The image model is the one named (`gpt-image-1` is no longer rewritten to
  `gpt-image-2.5-flare`); on the platform's key an unpriced image model is `400 image_model_unsupported`, and an image
  whose response reports no token usage is `502 image_cost_unreported`. Images are billed per token from the reported
  usage (no flat $0.04). Speech and transcription models without a platform price are `400 model_price_unknown`;
  transcription is billed per minute of the reported duration (`502 transcription_duration_unknown` without it), with
  no minimum charge.
- **Voice.** An OpenAI realtime voice the model does not have is `400 realtime_voice` (no nearest-voice swap). An
  ElevenLabs LLM without its own configured rate is `400 realtime_unpriced`. A call is billed at the rate it started
  under. Azure realtime runs only on `AZURE_OPENAI_REALTIME_*`, never on the Luna chat endpoint.
- **Tools.** An MCP server that cannot be reached is never silent: one marked `deferred: false` fails the run at its
  start with `502 mcp_server_unavailable`, naming it; a deferred one (the default) adds a `run_warning` event
  (`code: "mcp_server_unavailable"`, `servers`) and the run goes on without its tools. `builtins: ["codemode"]` on a runtime without the sandbox binding is
  `400 builtin_unavailable` at upsert. An image left out of a model request still shows the model why, and the run
  gets a `run_warning` event (`code: "image_omitted"`).
- **Importers.** AgentCore: a resource whose model is not in `modelMap` fails (`agentcore_model_unmapped`) unless
  `defaultModel` is passed; one with no system prompt fails (`agentcore_instructions_missing`) unless
  `placeholderInstructions: true`. LangGraph: an assistant naming no model is skipped (`langgraph_model_missing`) unless
  `defaultModel` is passed.
- **Operations.** On a deployed runtime `mock/*` models run only for operator-made accounts (created by an operator
  through the admin API, such as the production smoke probe); any other account gets `400 mock_model_disabled`. The
  check is per account, not a runtime switch; tests set `ALLOW_MOCK_MODELS=1`. `MEDIA_OPENAI_BASE_URL`, `VOICE_OPENAI_BASE_URL` and `VOICE_ELEVENLABS_BASE_URL` are honoured
  only off production and only for a loopback URL. A deployed runtime without `MEDIA_BUCKET` answers `503
  binding_missing` where media is stored. An answered web search that cannot be billed is logged
  (`web_search_unbilled`).

See `docs/guides/models-and-keys.md` ("In v2").
