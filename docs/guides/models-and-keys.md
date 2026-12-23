# Models and keys

> **Retired v1 API.** This page documents the v1 API (`/v1`) and v1 SDKs, retired on 2026-11-21; production answers `410 V1_OPERATION_RETIRED`. For v2 see the [quickstart](../quickstart.md), [concepts](../concepts.md) and the [v2 API reference](../../v2/docs/API_V2.md).

## In v2 (`/v2`)

These facts hold for v2; the rest of this page is v1's.

**Browser Use.** Store a Browser Use Cloud key with `PUT /v2/providers/browser-use` and `{ "apiKey": "…" }`.
Use `/v2/key-scopes/:scope/providers/browser-use` for a scoped agent. See [Browser sessions](browser.md#browser-use-cloud).

**Reasoning.** A reasoning model whose agent, definition or call sets no `thinkingLevel` runs at `low`, never off:
pi-ai sends an unset level as reasoning off (`reasoning: {effort: "none"}`, or thinking disabled), and about a third
of OpenRouter's reasoning models (Gemini 4 Carbon behind `camelrun/strong`, Claude Sonnet 5.5 and Opus 5.5, Fable 5,
gpt-oss-120b, Gemini 3.5 and 3.8 Flash, Grok 4.5) and OpenAI's `chat-latest` refuse that with a 400 "Reasoning
is mandatory". This holds on OpenRouter, OpenAI, ChatGPT sign-in (`openai-codex`), Azure and Gemini, for agent runs,
the Managed Agents and OpenAI facades, `/v2/runs` and `/v2/decisions`; on Anthropic, Amazon Bedrock and custom
providers an unset level keeps the provider's own default, as before. An OpenRouter routing variant (`:nitro`,
`:floor`, `:online`, `:exacto`) is its base model: the same price, window and reasoning. An
explicit `"thinkingLevel": "off"` is sent as asked; if the provider refuses it, the run fails with
`reasoning_required`, never raised to another level. Only a request whose level was never set (a model the catalog does
not mark as reasoning) is retried once, on the same model at `low` and before any output, counted in the run's
`usage.reasoningRetries`; the refused request carries no tokens, so the call is billed once.

**Which models you can use.** `GET /v2/models` lists the models you can use now: your keys, your key scope's, or the
platform's. `?include=unavailable` (or `?available=false`) adds the rest, each with `available: false` and an
`unavailableReason`:

| `unavailableReason` | |
| --- | --- |
| `no_tenant_key` | the platform has no key for the provider; add your own |
| `platform_key_missing` | the platform would serve it, but this runtime has no key for the provider |
| `scope_excludes_platform` | you asked for a key scope, and a scope never falls back to the platform's keys |
| `unpriced` | only the platform's key could serve it, and it has no price to bill (Gemma on Gemini) |
| `not_offered_by_provider` | OpenRouter's live model list omits the id, or the provider refuses it on the platform's key |
| `batch_only` | an OpenRouter `:batch` variant, which chat completions cannot use |
| `retired` | a historical catalog entry retained for billing |
| `model_retired` | the provider retired this id. See `replacement` and `retiredOn` on the full row |
| `context_unknown` | your own model alias with no declared context window (`models` on its provider record) |

**DeepSeek V4.1-Flash-1214.** Use `camelrun/deepseek-flash` or `openrouter/deepseek/deepseek-v4.1-flash-1214`.
Both take text and images with a 1,048,576-token context and up to 393,216 output tokens. Reasoning is optional.
OpenRouter defaults to high. camelRun requests low unless you set a level. The direct
`deepseek/deepseek-flash` still uses your DeepSeek key.

[OpenRouter pricing](https://openrouter.ai/deepseek/deepseek-v4.1-flash-1214) can vary by time of day.
Platform credits pay the amount OpenRouter reports. The console, `GET /v2/models` and `list_models` show
**At cost via OpenRouter** and list the short name alongside the full id in `aliases`.

`q` (text the id or an alias must contain, e.g. `?q=luna`) and `reasoning=true|false` narrow the list, as `provider` does. The same
model can be listed under several providers (`azure/gpt-6-luna`, `openai/gpt-6-luna`, `openrouter/openai/gpt-6-luna`):
each is its own route and price, so nothing is merged. `?limit=` (1–100) and `?cursor=` return a page `{ defaultModel,
total, nextCursor?, models }`; `detail=false` gives compact entries, paged or not; Hosted MCP `list_models` always pages (30
compact models by default). Without them the reply is the whole array, as before.

**Retired models.** The API, hosted MCP `list_models`, CLI and console show available models by default.
To check a retired id, use `GET /v2/models?include=unavailable`, `list_models({available: false, detail: true})`,
`camelrun models --all`, `camelrun v3 models list --include unavailable --all` or **All** on the console's
Models page. The catalog entry keeps the price for past usage.

Naming a retired provider model explicitly in a new request returns `400 model_retired` with a `replacement`.
This includes new defaults, agents, definitions, runs and decision fallbacks. An existing agent or account default
saved before retirement uses its replacement at run time. The replacement has its own price and needs a usable
key in the same scope. Check the provider prefix when choosing a model. Azure, Bedrock and OpenRouter have
their own availability schedules.

These examples cover recent retirements on the [Anthropic](https://platform.claude.com/docs/en/about-claude/model-deprecations),
[OpenAI](https://developers.openai.com/api/docs/deprecations) and [Gemini](https://ai.google.dev/gemini-api/docs/deprecations) APIs.

| Model | Ids | Retired | Use |
| --- | --- | --- | --- |
| Claude Haiku 3.5 | `anthropic/claude-3-5-haiku-latest`, `anthropic/claude-3-5-haiku-20241022` | 2026-02-19 | `anthropic/claude-haiku-5-5` |
| Claude Sonnet 4 | `anthropic/claude-sonnet-4-0`, `anthropic/claude-sonnet-4-20250514` | 2026-06-15 | `anthropic/claude-sonnet-5-5` |
| Claude Sonnet 4.5 | `anthropic/claude-sonnet-4-5`, `anthropic/claude-sonnet-4-5-20250929` | 2026-11-30 | `anthropic/claude-sonnet-5-5` |
| Gemini 2.5 Flash | `gemini/gemini-2.5-flash` | 2026-12-01 | `gemini/gemini-3.5-flash-lite` |
| GPT-5 and o3 | `openai/gpt-5`, `openai/gpt-5-pro`, `openai/o3`, `openai/o3-pro` | 2026-12-11 | `openai/gpt-6.2-sol` |
| GPT-5 mini | `openai/gpt-5-mini` | 2026-12-11 | `openai/gpt-6.1-terra` |
| GPT-5 nano | `openai/gpt-5-nano` | 2026-12-11 | `openai/gpt-6-luna` |
| Gemini 4 Argon | `gemini/gemini-4-argon` | 2026-12-15 | `gemini/gemini-4-carbon` |

**January 2027.** Move OpenAI GPT-4o, GPT-4o mini, GPT-4.1 and GPT-4.1 mini to `openai/gpt-6-luna`
before January 14. Move Anthropic Claude Opus 4.5 to `anthropic/claude-opus-5-5` before January 22.

**Price 0 or variable.** OpenRouter's routers (`openrouter/openrouter/auto`, `auto-beta`, `typesafe/jev-router`,
`openrouter/openrouter/free`) list a variable price (-1) or 0. On platform credits they are billed what OpenRouter
reports charging for the call. See [OpenRouter pricing](https://openrouter.ai/models).
A response without a reported cost is looked up afterwards in OpenRouter's
generation record (`GET /api/v1/generation`, retried while it lags) and settled then; if it still cannot be read
after a few minutes, the call is recorded as owed, alerted, and the model answers `503 model_cost_unresolved` for your
account until the cost is settled. Only an `openrouter/...:free` id that OpenRouter prices at 0 is free. A model with
no price at all is refused on platform credits with `400 model_price_unknown`: prices are looked up by exact
`provider/model-id` only (plus `google/` for `gemini/`), never from another provider's model of the same name or a
default rate.

**No guesses about a model.** A bare id with no provider (`my-model`) is `400 model_provider_required` (an exact
OpenAI catalog id such as `gpt-6.3-astra`, and `claude-`, `gemini-`, `gemma-` and `grok-` ids still name their provider).
Only `camelrun/*` and `muse-ember` are aliases; `meta/muse-ember` is the `meta` provider's model. A model the catalog
does not know runs only with what you declare for it on your provider record (`PUT /v2/providers/:provider` with
`models: {"<id>": {"contextWindow": 131072, "maxTokens": 8192, "input": ["text"], "reasoning": false}}`); without
it a run fails with `400 model_context_unknown`, and `GET /v2/models` lists such an alias with
`unavailableReason: "context_unknown"`. A declared id that ends in a known Anthropic catalog id after a `.` or `/`
(Bedrock GovCloud's `us-gov.anthropic.claude-opus-5-5`) is called as that catalog model's thinking settings say: with
no thinking level it sends no `thinking` field (Claude Opus 5.5, Sonnet 5.5 and Fable 5.1 refuse
`thinking: {type: "disabled"}`), and it takes the model's `reasoning` and image `input` when you leave them out. On
Bedrock the catalog entry is Bedrock's own (`anthropic.claude-opus-5-5`), so a GovCloud id runs as the commercial one
does. What you declare wins, and it is never priced from the catalog. `azure/gpt-6-luna` needs its own Azure deployment: without it,
`model_key_missing` (it is not served from Sol's). `mock/*` models are test models: on a deployed runtime only operator-made accounts may run them; others get
`mock_model_disabled`.

**Errors.** A failed model call reports code `model_error` with the provider's own message (secret-shaped values
removed, at most 500 characters) and, when it is recognisable, `providerError`: `rate_limited`, `context_length`,
`content_filter`, `model_not_found`, `reasoning_required` or `auth`. It is the same in `run_failed`, the run's
`error`, the Managed Agents `session.error`, the OpenAI facade's turn `error` (`rate_limited` as
`rate_limit_exceeded`, `context_length` as `context_length_exceeded`), and the 502 body of `/v2/runs` and
`/v2/decisions` (which said `provider_error` before).

**The default model.** An account can choose its default model (console: [Models](https://run.camelai.com/console/models); API:
`PATCH /v2/settings` with `{ "defaultModel": "<id>" }`, `null` to clear). Without one, the default model is `azure/gpt-6-luna` on run.camelai.com (the platform's `DEFAULT_MODEL`; on deployments with another `DEFAULT_MODEL`, starter-credit-only accounts still default to `azure/gpt-6-luna`).

- An agent made without a model stores `camelrun/default` and follows the default: it runs on the account default,
  and on the platform default while there is none, so a change of either reaches it at its next run. A run under way
  or paused for input keeps its model.
- An agent made with a model, or from a definition that names one, keeps that model. So does every agent made before
  the account default existed: each stored the default of its day. To have one follow the default, set its model to
  `camelrun/default` (`PATCH /v2/agents/:id/model`, or **Use account default** under **Model** in the
  **Settings** tab of the agent's session in **Sessions**; **Models** switches every session with a
  model of its own to the account default at once).
- `POST /v2/runs` and `POST /v2/runs/text` without a `model` use the account default. `/v2/decisions` defaults to [Clef 2](decisions.md#in-v2-post-v2decisions).
- An agent with a model key set calls providers with that set's keys only, so the default it follows needs a key in
  the set for its provider.
- A retired default uses its replacement as described above. If the required key is missing, Models says why
  the default is unavailable and runs fail until you add a key or choose another model.

## Your own keys and credit

A run on your own provider key (BYOK) costs nothing in model tokens from camelRun, but it still uses
camelRun's infrastructure: agent time ($0.05 per running hour) and VM compute. That is paid from infra credit
first, then from starter credit, then from your balance. Starter credit pays for this on every provider (your own
OpenRouter, Anthropic, OpenAI, Gemini, Bedrock and so on), so a new account can try any model on its own key without
adding credit. A BYOK run needs a balance, infra credit or starter credit above $0 to start; with none, it is refused
with `insufficient_credits`.

On the platform's keys, the $1 starter credit covers only `azure/gpt-6-luna`. Other models there, including `:free` models on the platform's OpenRouter, need added balance or BYOK; the refusal says so and points to BYOK.
See [pricing](../pricing.md).

## Choosing a model

Agents name a model as `provider/model-id` from the catalog: `GET /v1/models`
(`?available=true` for the ones your account can use now), or the console's
**Models** page. For example `anthropic/claude-sonnet-5-5`,
`openai/gpt-5.2`, `openrouter/anthropic/claude-sonnet-5`. Change an agent's model
between runs with `upsert` (a changed `model`) or `agent.configure({ model })`;
its history carries over. `?available=true` answers `[]` when your account has
no key any model can use (a self-hosted runtime before its first key, say); that
response's `X-Camelrun-Hint` header says how to set one.

Particle-1 is listed as `openrouter/particle-ai/particle-1`. Particle AI is its only
provider, so when Particle AI is down, there is no other host for OpenRouter to route to.

GPT-6.1 Terra is listed as `openai/gpt-6.1-terra`,
`openrouter/openai/gpt-6.1-terra` and `azure/gpt-6.1-terra`, with GPT-6.1 Sol's
context window on each. Azure requires an operator-configured deployment.

Each model in the list says whether it streams tool-call arguments as it writes
them (`toolCallStreaming`). With `true`,
`toolcall_delta` events arrive while the model writes a call's arguments, so a
page that renders what a tool writes (a section, a card, a form) can show it as it
is written. With `false`, the arguments arrived in one piece when the call was
complete, at least sometimes, so you cannot count on streaming: Gemini, most GLM
4.x and Mercury 2 through OpenRouter do this, for example, and some models do it
only on some of the hosts a gateway routes them to. `"unknown"` means the model
has not been measured (or its probe failed), not that it streams. The values come
from probing each model through the runtime several times
(`scripts/probe-tool-streaming.ts`); a latency-first app that renders tool output
should pick a model that says `true`.

Any model OpenRouter serves can be named as `openrouter/<its id>`, including one
released today and not in `GET /v2/models` (OpenRouter models show as **At cost via
OpenRouter**, [OpenRouter pricing](https://openrouter.ai/models)).
On platform credits every `openrouter/*` call bills what OpenRouter reports (`usage.cost`,
or `/api/v1/generation` if omitted). A missing charge is settled separately when the
generation record arrives. Spend limits count a provisional token estimate while a
generation is pending. The confirmed cost replaces the estimate as soon as it is available.
With no known price at all (not listed, no reported cost, or unreachable before caching) a
platform-credit run fails with `400 model_price_unknown`. BYOK runs need no price.
If OpenRouter has no such model, or lists no tool support for it, making the agent fails
with a 400 that says so. If OpenRouter cannot be reached and no copy of its list was ever cached, the run fails with
`model_context_unknown`: no context window or reply limit is guessed.
Such a model that takes reasoning always gets at least `low`: the lookup cannot say whether
it can turn reasoning off, and a third of OpenRouter's models refuse that.

A model on a server of your own that speaks OpenAI's or Anthropic's API (vLLM,
Ollama, a gateway, a hosted API the catalog lacks) is named the same way once
you add its server as a provider, your account's or a key scope's: see
[Custom models](custom-models.md).

An agent that names no model (and whose definition names none) gets the
runtime's default: `openrouter/meta/muse-ember` on run.camelai.com and the Cloudflare
pilot. A runtime with no model environment settings uses the [virtual model](#virtual-models)
`camelrun/default`. Your own keys come first, the agent's key scope's too: with no OpenRouter key of your own, the
first of DeepSeek V4.1 Flash on the platform's Azure
(`azure/deepseek-v4.1-flash`), Anthropic (`anthropic/claude-sonnet-5-5`), OpenRouter
(`openrouter/anthropic/claude-sonnet-5.5`) and Bedrock
(`amazon-bedrock/global.anthropic.claude-sonnet-5-5`) you hold a key for, so an
account with only an Anthropic key runs Claude Sonnet 5.5 on it. An account with
none of its own uses the platform's keys, in the same order. `GET /v1/me` says
which (`defaultModel`; `runtime.me()` in the SDKs).

The default is chosen when the agent is made and stays its model: an upsert or an
applied definition that names no model leaves it, and a later change of the default
moves nobody. These alternatives choose by who holds a key, not by who is up.

### Virtual models

`camelrun/default` is a virtual model: a name that stays on the agent, with a list of
real models behind it that we can change without touching agents. Today they are
`openrouter/meta/muse-ember`, then `openrouter/deepseek/deepseek-v4.1-flash-1017`.
`GET /v1/models` lists it with `routes`, and you can name it like any model.

Two more name a class of work rather than one model, so what is behind them can move to a
better or cheaper model without touching agents:

- `camelrun/fast`, for bulk work (port a file, apply listed findings, extract, summarize):
  `openrouter/meta/muse-ember`.
- `camelrun/strong`, for judgment (review, plan, decide, final answers):
  `openrouter/google/gemini-4-carbon` on OpenRouter's flex
  [service tier](https://openrouter.ai/docs/guides/features/service-tiers) (slower, lower cost tier; billed
  **at cost via OpenRouter** — see [OpenRouter pricing](https://openrouter.ai/models)).
  When flex has no capacity, a request waits for it, asking again with backoff for up to 30
  seconds, then is made on the default tier; the rest of that turn stays there. `GET /v1/models`
  lists each route's tier as `serviceTiers`.

A response is charged at the tier that served it, which `usage.recorded` says as `serviceTier`.

Each new message starts on the first. A request it cannot take now (a 429, a 5xx, no
provider, a timeout, a stream that goes quiet) before any output moves to the next, at
once, and the rest of that turn stays there. A request a model would refuse anywhere (a
bad request, a context too large, a key or credit problem) does not move. History
carries over, without the earlier model's reasoning; your reasoning settings go along.

The run's `servedModel`, `/v1/usage` and `usage.recorded` name the real model that
answered, at its price, and a call holds end-user credit at that model's price. An agent
that names a real model keeps it, with no such failover.

A model call uses, in order: the key of the agent's [key scope](#key-scopes) for
the model's provider, else your account's own key for the provider
(`PUT /v1/providers/:provider/key`, or the console), else the platform's key,
charged to your credit. An account that signed up before billing never uses the
platform's. A provider with your own key never uses the platform's. An agent on
a provider none of these has a key for is still made, and its runs fail with
`model_key_missing`, naming the key to set. In v2, add a Context.dev or Firecrawl API key under **Models → Add provider key**,
or select **Connect with Context.dev** to authorize access on your Context.dev credits.
These credentials enable web search, page reads, JSON extraction and screenshots. On existing agents too,
Context.dev and Firecrawl take priority over the deployment search default. An explicit agent `search.provider`
still wins. Use **Models → Web tools** to change the order or disable web tools for the account.
See [Web providers](tools.md#web-providers) for key scopes, agent overrides and fallback billing.

`PUT /v1/providers/:provider/key` checks the key with the provider before it
stores it, and refuses one the provider rejects. `{"apiKey": "…", "verify": false}`
stores it unchecked (a placeholder, a key for a provider the runtime cannot
reach yet). A run on a key the provider refuses fails with `model_key_invalid`.

A self-hosted runtime's operator can also give an account keys: see
[Billing](../operations/billing.md).

### Amazon Bedrock

Bedrock takes a [Bedrock API key](https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys.html),
sent as a bearer token, and the AWS region to call. It is the only credential
the runtime takes for Bedrock: no AWS access keys, no SigV4 signing, and never
AWS credentials the runtime's own host has.

- For the whole account: `PUT /v1/providers/amazon-bedrock/key` with
  `{"apiKey": "…", "region": "us-west-2"}`, or the console's **Models** page (choose **Add provider key**). The
  region is required. The key is not checked when saved (Bedrock has no free
  call for it): the first model call is.
- For one key scope: `PUT /v1/key-scopes/:scope/providers/amazon-bedrock` with
  `{"apiKey": "…", "region": "us-west-2"}`, or a regional `baseUrl`
  (`https://bedrock-runtime.<region>.amazonaws.com`) the region is read from
  (see [Key scopes](#key-scopes)).

Name Bedrock's Claude models by an inference profile:
`amazon-bedrock/global.anthropic.claude-sonnet-5-5` (routed anywhere, the
catalog's price), or a geography's, such as `us.` or `eu.` (kept in that
geography, a tenth dearer). Bedrock refuses a Claude model's base id
(`anthropic.claude-sonnet-5-5`) on demand, so `GET /v1/models` lists the
profiles only, and an agent that names a base id is called through its global
profile. An inference profile's geography must include the key's region.

### Azure OpenAI

The catalog's `azure/<model>` entries (`azure/gpt-6-sol`, `azure/gpt-6-luna`,
`azure/gpt-6.1-sol`, `azure/gpt-6.1-terra`, …) are OpenAI's models on the platform's own Azure OpenAI
resource. They are the platform's only: an account cannot set an Azure key
(`GET /v1/providers` says `apiKey: false`), and an account on the platform's keys
can use those the operator has deployed, which `GET /v1/models?available=true`
lists. Each costs what the same model does on OpenAI (`cost` in `GET /v1/models`,
long-context rates included), charged to your credit like any platform key.
They take the same thinking levels, tools and structured output as OpenAI's
Responses API. Naming one the operator has not deployed fails clearly: `PATCH
/v1/agents/:id/configuration` refuses it, and a run on it fails with
`model_key_missing`, before any call to Azure. Azure's own content filter may
refuse a prompt OpenAI would answer; the run then fails with Azure's words
(`model_error`, `providerError: "content_filter"`). It is never sent to another model or provider.

### Output length and temperature

Two settings shape each model response. `maxOutputTokens` is the most the model
writes in one response. It must be at most the model's own maximum (`maxTokens`
in `GET /v1/models`), which is also the default. A response that reaches it ends
with `stopReason: "length"`. On a Claude model with a thinking budget (models
before adaptive thinking, such as Claude Sonnet 4.5), the budget comes on top.
Elsewhere, reasoning counts toward it.

`temperature` (0 to 2) sets how varied the model's sampling is: lower is more
deterministic. The default is the provider's. Not every model takes one, and a
temperature a model would refuse would fail every run, so the runtime refuses it
with a 400 where you set it:

- Claude Opus 4.7 and later, Sonnet 5.5 and Fable 5.1 take none, wherever they are
  served (Anthropic, Bedrock, OpenRouter).
- A model that always reasons takes none: OpenAI's o-series and GPT-5, Claude Fable 5.
- A reasoning model takes none while it reasons: its `thinkingLevel` must be `off`.
  Give `"thinkingLevel": "off"` with the temperature, or `"temperature": null` with
  a new thinking level.

Set them when you make an agent, for a [stateless run](stateless-runs.md), or for
every agent of a [definition](definitions.md). Change them with
`PATCH /v1/agents/:id/configuration`; `null` removes either. The same check runs
there, against the model and thinking level the agent will have. `GET /v1/agents/:id`
shows both (`null` when unset).

```json
{"model": "anthropic/claude-sonnet-5", "maxOutputTokens": 2000, "temperature": 0.2}
```

Compaction summaries keep the runtime's own settings. If a later change makes a
temperature inapplicable (a definition applied with a new model or thinking level),
the agent's calls leave it out rather than fail.

### Language

`language` is an agent's primary language, as a BCP 47 tag: `"en"`, `"es"`,
`"es-ES"`, `"pt-BR"`, `"zh-Hant"` (at most 35 characters). The runtime stores it
in canonical case (`pt-br` becomes `pt-BR`) and refuses a tag that is not well
formed or names no language (`400`). With one set, the system prompt gets one
line after the application's instructions and the environment summary, for
example:

```text
Language: reply in Spanish (español) by default. If the person clearly writes in another language, reply in that language instead.
```

The language is named in English and in itself. The line is the same text on
every turn, so it does not break the prompt cache; changing the language changes
the prompt once. Without a language there is no line, and the model follows the
conversation as before.

Set it when you make an agent, for a [stateless run](stateless-runs.md), or for
every agent of a [definition](definitions.md) (an agent's own wins). Change it
with `PATCH /v1/agents/:id/configuration`; `null` removes it. `GET /v1/agents/:id`
shows it (`null` when unset). An upsert (`POST /v1/agents` with an
`Idempotency-Key`) that leaves `language` out keeps the agent's; `null` removes it.

```json
{"systemPrompt": "You help people build Discord bots.", "language": "es-ES"}
```

Compaction summaries are unchanged: they keep the summarizer's fixed format and
headings, and are read by the model, not shown to people. The language line
stays in the system prompt, which compaction does not summarize, so replies after
a compaction keep the agent's language.

### Prompt caching

The runtime marks the system prompt and tools (and the latest message) as a
cached prefix on Anthropic's API and on Bedrock's Claude models; OpenAI, DeepSeek and
others cache on their own (Azure OpenAI too, keyed by the agent; OpenRouter's calls
carry the agent's session, so they stay on a host that holds its cache). The prefix is the same bytes from run to run (no
dates or ids in it; files and the sender of a message go in the messages), so
from an agent's second run on, `usage.cacheRead` counts what came from the cache.
A provider caches only a prefix past its minimum: on Anthropic 1,024 tokens for
Sonnet 5 and Opus 4.8, 2,048 for Opus 4.7, 4,096 for Haiku 4.5 and Opus 4.6.
An agent's runtime prompt and tools come to about 2,000 tokens, so on Haiku 4.5
a short-instruction agent caches nothing (`cacheRead: 0`) until its prefix
passes 4,096 tokens; on Sonnet 5 its second run reads about 2,400 tokens from
the cache. An agent that needs no tools can drop most of that prefix instead
(`codeMode: false`; see [Tools](tools.md#tools-from-code-codemode)).

## Key scopes

An application that serves many customers can give each its own provider
credentials, so its agents call providers directly with that customer's keys: a
**key scope** per customer (e.g. `org_abc123`), holding one entry per provider.

```http
PUT /v1/key-scopes/org_abc123/providers/openrouter
{"apiKey": "sk-or-…", "baseUrl": "https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/openrouter",
 "headers": {"cf-aig-authorization": "Bearer <gateway token>"}}
```

In Python, `await agents.runtime.set_scope_key("org_abc123", "openrouter", api_key=…, base_url=…, headers=…)`;
`key_scope(scope)`, `delete_scope_key(scope, provider)` and `delete_key_scope(scope)` read and remove them.

- An entry is `{apiKey?, baseUrl?, headers?, region?}`. `headers` are sent with
  every call, sealed like the key. The provider is any model provider of
  `GET /v1/providers` that takes a key, or `amazon-bedrock`.
- `baseUrl` (HTTPS, on a public address: it is checked when saved, and each call
  goes through the same [outbound guard](tools.md#outbound-calls) as MCP servers
  and `web_fetch`; Google's and Mistral's clients can't be kept to it, so their
  entries take no `baseUrl`) replaces the provider's API
  root in each request's URL, as an AI gateway's provider path stands for it
  (Cloudflare AI Gateway's `…/openrouter`, `…/anthropic`, `…/openai`):

  | provider | root `baseUrl` replaces | requests |
  |---|---|---|
  | `openrouter` | `https://openrouter.ai/api/v1` | `POST <baseUrl>/responses`; Anthropic models (its Messages API) `POST <baseUrl>/messages?beta=true` |
  | `anthropic` | `https://api.anthropic.com` | `POST <baseUrl>/v1/messages?beta=true` |
  | `openai` | `https://api.openai.com/v1` | `POST <baseUrl>/responses` (or `/chat/completions`, per the catalog's API for the model) |
  | `amazon-bedrock` | `https://bedrock-runtime.<region>.amazonaws.com` | `POST <baseUrl>/model/<URL-encoded id>/converse-stream` |
  | others | the model's base URL in `GET /v1/models` | as the provider's API appends |

- `apiKey` may be left out for `openrouter`, `anthropic` or `openai` behind a
  `baseUrl`: a gateway that holds the provider's key itself (authenticated by,
  say, `cf-aig-authorization` in `headers`). Its calls send no `Authorization` or
  `x-api-key` header, only the entry's `headers`.
- For `amazon-bedrock` the key is a Bedrock API key, sent as a bearer token (no
  SigV4), and the entry needs its region: `region`, or a regional `baseUrl`
  `https://bedrock-runtime.<region>.amazonaws.com`, which it is read from. Model
  ids are the catalog's inference profiles
  (`amazon-bedrock/us.anthropic.claude-sonnet-5`); see [Amazon Bedrock](#amazon-bedrock).
- `GET /v1/key-scopes/:scope` lists the providers set, with each key's last four
  characters, `baseUrl`, `region` and the extra headers' names, never a secret.
  `DELETE /v1/key-scopes/:scope/providers/:provider` removes an entry, and
  `DELETE /v1/key-scopes/:scope` the whole scope. Scope ids are 1–100 letters,
  digits, `_`, `.` and `-`. Keys and headers are stored sealed, bound to your account, the scope and the provider.
- An agent gets `keyScope` at creation (`POST /v1/agents`,
  the SDKs' `createAgent`), or through `PATCH /v1/agents/:id/configuration`
  (`null` clears it; the agent's own token cannot change it). Applying a
  definition keeps it. Models are named as usual, e.g.
  `openrouter/anthropic/claude-sonnet-5` (a routing variant like `:nitro` too),
  `anthropic/claude-opus-5` or `amazon-bedrock/us.anthropic.claude-sonnet-5`.
  OpenRouter's models are called through its Responses API (stateless, reasoning
  carried back as it came), whatever key they use, except Anthropic's, which keep
  its Messages API for prompt caching: the same rule as on a tenant's endpoint.
  Some models are served only by the OpenRouter hosts the platform lists for them
  (`provider.only`; DeepSeek V4.1 Flash: Fireworks, Together, Parasail,
  CoreWeave and Nebius), and OpenRouter balances load among those. Any other
  model, DeepSeek V4.1 Flash 1017 included, is OpenRouter's to route; DeepSeek V4.1 Flash 1017 is never served by
  InferenceNet, Wafer, Relace or CoreWeave (`provider.ignore`), which dropped tool-call arguments or failed mid-response. An agent, definition or run with `dataCollection: "deny"`
  also asks OpenRouter for hosts that do not collect its data
  (`provider.data_collection: "deny"`): OpenRouter skips the providers whose data
  policy says they may train on it (for DeepSeek V4.1 Flash 1017, DeepSeek's own
  endpoint). It applies to the agent's turns and compaction summaries; nothing is
  sent by default, and only the tenant can change it (`PATCH .../configuration`,
  null removes it). DeepSeek's models keep its Chat Completions API (not
  on a tenant's endpoint), where every earlier turn's reasoning goes back as
  `reasoning_content`, which DeepSeek's own API requires while it reasons.
- Each model call, compaction summaries included, takes the key of the agent's
  scope for the model's provider, else the tenant's own key, else the
  platform's (see above). It is read at the call, so a changed key applies
  to every agent of the scope from its next call, within five seconds. An agent may be
  created on a provider only its scope has a key for.
- Scope keys are the tenant's own: no platform token charge, like a tenant's key
  (agent time is charged as usual), and their calls are counted in `/v1/usage`
  under the model as usual.
- A scope's (else the tenant's, else the platform's) `openai` key also transcribes
  its agents' audio, and `POST /v1/transcriptions` with that `keyScope` (see
  [Voice and audio](voice.md)), and makes images for `POST /v1/images` with that
  `keyScope` (see [Images](images.md)).

## Model headers

`modelHeaders: {name: value}` at creation or through `PATCH
/v1/agents/:id/configuration` are non-secret headers sent on each of the agent's
model calls, compaction included, e.g. `{"cf-aig-metadata": "{\"org\": …, \"thread\": …}"}`
to label a shared gateway's logs per conversation. A PATCH replaces them whole;
`null` or `{}` removes them. They come after a key scope entry's `headers` (and
win on a clash). At most 20 and 8 KB; `authorization`, `x-api-key`,
`x-goog-api-key`, `cf-aig-authorization`, `chatgpt-account-id`,
`x-agent-runtime-identity`, `x-amz-*` and transport headers (`host`,
`content-length`, `content-type`, `transfer-encoding`, `connection`) are refused
with 400. Only the tenant sets them; `GET /v1/agents/:id` shows them.

## Spend limits

`spendLimit: {"usd": n}` at creation or through `PATCH /v1/agents/:id/configuration`
is the most the agent may spend on model calls from then on: their cost as the
[webhooks](webhooks.md) (`usage.recorded`) reports it (the provider's own when it reports
one, else the catalog price), turns and compaction summaries, whoever's key they
ran on. Setting a value starts counting from zero; `null` removes it. A PATCH applies it at once, ahead of runs already queued. `GET /v1/agents/:id`
shows `spendLimit: {usd, spent}`. An agent at or over its limit gets 402 for new
`prompt` and `continue` runs, and a running turn ends after the response that
crossed it (its tool calls run and are recorded), with `stopped: "spend_limit"`:
the SDKs' `run()` returns `status: "paused"` and `stoppedReason: "budget_reached"`
without throwing. The legacy code `spend_limit` remains. The result's `limit` says which
limit it was: `"run"` (the run's own budget, below), `"agent"` (the agent's),
`"tenant"` (your account's monthly cap) or `"credit"` (your prepaid credit ran out).
Only you can set it, not the agent's own token. Raise the limit if needed, then
call `agent.client.continue()` to resume from the same history as a new turn.

A run can have a budget of its own: `spendLimit: {"usd": n}` on
`POST /v1/agents/:id/prompt` (the SDKs' `run`, `stream` and `prompt` take
`spendLimit`, `spend_limit=` in Python). The run ends the same way once it has
spent that, before its next model request; the agent's own limit is unchanged,
and still counts the run. To give each prompt what is left of a budget you keep,
send it with the prompt instead of reconfiguring the agent.

## Run limits

A run also stops at **1,000 model responses** (compaction summaries count) or
**2 hours** from when it began, whichever comes first, so a model that never stops
calling tools ends on its own. Like a spend limit, the turn ends after the response
that reached the limit (its tool calls run and are recorded), before the next model
request, with `stopped: "turn_limit"` and `code: "turn_limit"`; the reason is in
`error`, e.g. `This run stopped at its limit of 1000 model responses. Send another
message to continue`. The history stays valid: the next message picks up from there.
The SDKs' `run()` fails with code `turn_limit`.

Lower them for an agent with `runLimits: {"maxResponses": n, "maxSeconds": n}` (the
SDKs' `runLimits`, `run_limits=` in Python) when you make it, or with
`PATCH /v1/agents/:id/configuration` (`null` removes them), or for every agent of a
[definition](definitions.md) with its `runLimits`. An agent's own stay when its
definition is applied. One run can lower them further: `runLimits: {"maxResponses": n,
"maxSeconds": n}` on `POST /v1/agents/:id/prompt` (the SDKs' `run`, `stream`, `prompt`
and `send` take `runLimits`, `run_limits=` in Python) applies to that run alone, and
only where it is lower than the agent's. Values above the runtime's maximums count as the maximums,
which its operator sets (see [Configuration](../operations/configuration.md),
`AGENT_MAX_RUN_RESPONSES`). Only you can set them, not the agent's own token. They are counted on the node running the
turn: a turn resumed on another node after its node was lost counts again from there.

### Context size

A long history is compacted (its older part summarized) before a request would not fit the model's context window.
On a model with a large window that is late: every request reads the whole context, so a long-lived agent pays for
its history on each step long before it nears a million tokens. `runLimits.contextTokens` (at least 20,000) keeps
each of the agent's requests within that many tokens instead: compaction starts in the background somewhat below
it, and the summary, the recent messages and the system prompt carry on from there. Set it like the other run
limits, on the agent or its definition; a single run cannot set it. For a chat agent whose turns mostly need what
happened recently, 100,000 is a reasonable start.


## Idle compaction

On the Node backend, eligible conversations compact asynchronously while idle, before the provider cache is expected to expire or the host unloads. Existing agents use the default as soon as their next eligible model response leaves a reusable prompt. The summary uses the same model and prompt prefix. Its model usage is billed as compaction.

Set `idleCompaction: false` when creating or upserting an agent, or in `PATCH /v1/agents/{id}/configuration`, to opt out. Set `true` to enable it again. Omitting the field on an upsert keeps the agent's current setting. The TypeScript SDK uses `idleCompaction`, and the Python SDK uses `idle_compaction`.

A new prompt cancels background compaction so the next turn can begin. A response qualifies after it reports at least 64,000 cached input or cache-write tokens. Cache availability depends on the provider.
