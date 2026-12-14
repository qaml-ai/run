# Decisions

> **Retired v1 API.** This page documents the v1 API (`/v1`) and v1 SDKs, retired on 2026-11-21; production answers `410 V1_OPERATION_RETIRED`. For v2 see the [quickstart](../quickstart.md), [concepts](../concepts.md) and the [v2 API reference](../../v2/docs/API_V2.md).

## In v2 (`POST /v2/decisions`)

In agent codemode and workflows, call `await camelrun.decide({ input: "refund", choices: ["billing", "support"] })`.
Read `choice`, `confidence`, `scores`, `model`, `host` and `costUsd` from the result. Workflows also accept `wf.decide`.
Scripts inherit the host key scope and can select the Clef and Jev models below. Decision spend counts toward the
run or workflow budget. Hosted MCP exposes `utilities_run` with `action: "classify_decision"` and the same input fields.
Call `read_docs({ topic: "decisions" })` for a short reference.

Codemode exposes `camelrun.decide` and `camelrun.extract` by default. An agent or definition with a
`builtinTools` allowlist gets only the helpers it lists. For example, `{"builtins":["codemode"],"builtinTools":["camelrun.extract"]}`
keeps extraction and hides decisions, including `wf.decide`. Include any other built-in tools you need in the same list.
Use `[]` to exclude both helpers and all other tools governed by the list, or `null` to clear it. Runs inherit this setting.

- **Default.** Omit `model` for `cloudflare/clef-2` on Workers AI. It uses platform funds even if you have an
  OpenRouter key. With only starter credit and no key scope, omitting `model` uses the starter model.
- **Jev.** To use your OpenRouter key, specify `openrouter/typesafe/jev-1.14` or `openrouter/typesafe/jev-1.13`.
  The short ids `typesafe/jev-1.14` and `typesafe/jev-1.13` also work. A missing key gives `missing_provider_key`.
  Calls are billed at the cost OpenRouter reports. If the response omits the cost, camelRun uses the input token
  rate for that version. See the pricing links below. The structured shape (`state`, `questions`, `items`) and the `input` +
  `choices` shape both work; a `score` answer from Jev has `score` and `confidence` but no `probabilities`. Calls
  take about 200 to 400 ms.
- **Hosts.** The model id names where it runs, each at its own price, and nothing moves it elsewhere:

  | Model | Host | Pricing |
  | --- | --- | --- |
  | `openrouter/typesafe/jev-1.14` | OpenRouter's System One API, your OpenRouter key else the platform's | [OpenRouter pricing](https://openrouter.ai/typesafe/jev-1.14) |
  | `openrouter/typesafe/jev-1.13` | OpenRouter's System One API, your OpenRouter key else the platform's | [OpenRouter pricing](https://openrouter.ai/typesafe/jev-1.13) |
  | `cloudflare/typesafe/jev-1.14.0` | Cloudflare Workers AI (zero data retention), the platform's binding | $0.042 |
  | `cloudflare/clef`, `cloudflare/clef-omni`, `cloudflare/clef-flash` | Cloudflare Workers AI | $0.24, $0.15, $0.038 |
  | `cloudflare/clef-2` (default) | Cloudflare Workers AI | $0.24 |

  Clef 2 has a 65,536-token context. Workers AI accepts up to 32 images, including PDF pages rendered as images.
  `/v2/decisions` sends text or JSON state only.

  Workers AI prices are per million input tokens. Output is free. Workers AI reports no cost, so camelRun bills
  input tokens at the list price. The pinned Jev id must be answered by
  that version (`502 decision_model_mismatch` otherwise); a deployment without the Workers AI binding answers `503
  decision_model_unavailable`.
- **Fallback, only when asked.** `fallbackModels` (or `fallback_models`): up to 3 model ids to try in order when the
  model fails on its host (`model_error`, `decision_model_unavailable`, `decision_model_mismatch`,
  `missing_provider_key`, `model_cost_unresolved`). Without it nothing falls back. Every answer says `model`, `host`
  and `costUsd`, and `fallbackFrom` (each failed model with its error code) when a fallback answered.
- **Other models** (`openai/*`, `azure/*`, `openrouter/*`...) answer through a structured-output chat call: their
  probabilities are what the model writes, not calibrated logits.
- **Errors.** A provider failure is a `502 model_error` with the provider's message (scrubbed, at most 500 characters)
  and `providerError` when known (see [Models and keys](models-and-keys.md#in-v2-v2)). A model with no price is
  refused on platform credits with `400 model_price_unknown`. Invalid JSON from a chat model is
  `502 decision_failed`, and a question it left without a usable answer (no probability, no scores) is
  `502 decision_answer_missing` (in a batch, that item's `error.code`); its tokens are still billed. No answer is
  ever filled in with a default or uniform probabilities.
- **Cost.** Three questions about a short message use about 450 tokens. On Workers AI, that costs about $0.00011
  on Clef 2 or $0.00002 on Jev. The same decision costs about $0.0003 on `openai/gpt-4.1-mini` ($0.40/$1.60 per million tokens, plus its prompt and JSON output).

## Extract values in v2 agent codemode

Use Clef or Jev to choose a label or score. To read typed values from a source, use Clairic inside an agent's codemode script.

```js
const result = await camelrun.extract({
  state: "Invoice INV-2291, total $80.00",
  fields: { invoice: { type: "text" }, total: { type: "number", unit: "USD", decimals: 2 } },
});
return result.answers.invoice.value;
```

Pass `images` (PNG, JPEG, WebP) or `documents` (PDF) as arrays of base64 data URLs or `{content_type, base64}` objects.
With media, `state` is optional. The combined limit is 32 images and PDF pages, 4 MiB per file and 16 MiB per request.
Both models have a 65,536-token context. See [Clairic](https://developers.cloudflare.com/workers-ai/models/clairic/)
for field specs, `reference_date` and `options`. Check `truncated` for incomplete answers.

`cloudflare/clairic` (default) costs $0.24 per million input tokens and
[`cloudflare/clairic-flash`](https://developers.cloudflare.com/workers-ai/models/clairic-flash/) costs $0.10.
Both use platform credits. Output is free. Optional `maxUsd` checks an estimate before the call. Actual `costUsd`
uses `usage.input_tokens`, which already includes all passes.

## v1 (retired)

`POST /v1/decisions` answers typed questions about a state (a message, a record, a document) with a decision model:
yes/no, one of a set of options, or a level on a scale, each with calibrated probabilities instead of text. It is
fast (a few hundred milliseconds), so it suits moderation, routing, triage, and classifying or scoring a dataset.
Every agent has the `decide` tool by default (from
`codemode`, `tools.decide`); see [In an agent](#in-an-agent) for who doesn't and how to opt out.

Decisions run on TypeSafe's Jev (`typesafe/jev-1.14`), through OpenRouter's decisions API.
See [OpenRouter pricing](https://openrouter.ai/typesafe/jev-1.14). Decisions use the OpenRouter key a
model call of yours would use: a [key scope](models-and-keys.md#key-scopes)'s, your own
(`PUT /v1/providers/openrouter/key`), else the platform's, which a prepaid account pays for at what OpenRouter charges.

## Asking about one state

```bash
curl -X POST "$RUNTIME/v1/decisions" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{
  "state": "hey can someone help me reset my password? i keep getting locked out",
  "questions": {
    "is_support": { "type": "noul", "instructions": "The message asks for account or technical help." },
    "topic": { "type": "choice", "instructions": "Main topic of the message.",
               "criteria": { "billing": "payments, invoices", "account": "login, password, access", "bug": "something broken", "other": "" } },
    "toxicity": { "type": "score", "instructions": "How abusive the message is.",
                  "criteria": ["not at all", "mildly rude", "insulting", "hateful or threatening"] }
  }
}'
```

```json
{
  "model": "typesafe/jev-1.14-20261014",
  "answers": {
    "is_support": { "type": "noul", "noul": 0.99 },
    "topic": { "type": "choice", "choice": "account", "confidence": 1, "probabilities": { "billing": 0, "account": 1, "bug": 0, "other": 0 } },
    "toxicity": { "type": "score", "score": 0, "confidence": 1, "probabilities": [1, 0, 0, 0] }
  },
  "usage": { "inputTokens": 444, "outputTokens": 77 }, "costUsd": 0.000018648, "ms": 310
}
```

| Question | Fields | Answer |
| --- | --- | --- |
| `noul` | `instructions`: a yes/no question or statement; `criteria?`: `{true?, false?}`, what counts as yes and as no (a side left out: yes is the statement itself, no is anything else) | `noul`: the probability it is true |
| `choice` | `instructions`: what to decide; `criteria`: `{option: description}`, 2 to 255 (an empty description judges the option by its name) | `choice`, the likeliest option; `confidence`; `probabilities` by option |
| `score` | `instructions`: what to rate; `criteria`: 2 to 10 levels, lowest first | `score`, the expected level from 0 (may be fractional); `confidence`; `probabilities` by level |

Ask every question about a state in one request: they are answered together, for about the price of one. Question
ids are yours (letters, digits, `_` and `-`), at most 32 a state.

Probabilities are calibrated, so act on them with thresholds (block at 0.95, flag at 0.8) rather than on the top
answer alone. Tune thresholds on your own data, for the model you pinned: another model's probabilities differ.

| Field | |
| --- | --- |
| `state` | text, or JSON (an object or array): at most 64,000 characters |
| `questions` | the questions, by id |
| `items` | a batch instead: 1 to 100 `{state, questions}` (below) |
| `model` | `typesafe/jev-1.14` (default) or `typesafe/jev-1.13`: a pinned version, so answers do not shift under your thresholds |
| `maxUsd` | refuse (402) before anything is sent if the estimate is more |
| `keyScope` | a key scope whose OpenRouter key goes first (not its `baseUrl`: decisions always go to OpenRouter) |
| `dataCollection` | `"deny"`: only hosts that do not keep the state (sent on as OpenRouter's `provider.data_collection`; TypeSafe, Jev's only host, serves it). An agent's `decide` calls carry its own `dataCollection` |
| `subject`, `context`, `actor`, `bucket` | who it is for, who asked, and the end user's credit bucket, as for an agent's runs |

## Batches

`items` asks about up to 100 states in one request, each with its own questions. They are answered in parallel, one
provider call per state (within your account's [decision concurrency](#throughput); the rest wait), and the answer lists
each item's `answers`, or its `error`, in order: one item failing does not fail the others, and is not billed.

```json
{ "items": [ { "state": "first message", "questions": { "spam": { "type": "noul", "instructions": "This is spam." } } },
             { "state": "second message", "questions": { "spam": { "type": "noul", "instructions": "This is spam." } } } ] }
```

```json
{ "model": "typesafe/jev-1.14-20261014", "results": [ { "answers": { "spam": { "type": "noul", "noul": 0.02 } }, "usage": { "inputTokens": 120, "outputTokens": 12 }, "costUsd": 0.000005 },
                                                     { "error": { "status": 400, "code": "DECISION_REFUSED", "message": "…" } } ],
  "usage": { "inputTokens": 120, "outputTokens": 12 }, "costUsd": 0.000005, "ms": 290 }
```

A call the provider fails for now (rate limited, overloaded, or no answer within 10 seconds) is retried up to 3 times
with backoff, honouring its Retry-After; a request answers within 60 seconds. A request's body is at most 2 MB.
Nothing is cached: send each distinct state once. Neither states nor answers are logged or kept.

### Throughput

Each state is one provider call, and an account makes at most its **decision concurrency** of them at once on a
runtime node: 16 by default, more on higher [usage tiers](../reference/limits.md#usage-tiers) (32 on Tier 1, 48 on
Tier 2, 64 from Tier 3), or what the operator set for the account. A node makes at most 64 at once for everyone
(`AGENT_DECISION_NODE_CONCURRENCY`), and an account's concurrency is never more than that. A batch takes one slot per
item, so it does not raise the ceiling. At Jev's typical 300 ms a call, 16 at once is about 50 decisions a second per
node, and 48 about 160.

Calls past it wait their turn. An account's waiting calls and the characters its requests hold are bounded on each
node: 1,000 waiting and 8 million characters at the default concurrency, scaled up with a higher one (3,000 and 24
million at 48), the characters at most the node's 32 million. Past them a request is refused with 429 `RATE_LIMITED`
before its body is read. `GET /v1/limits` has the account's `decisionConcurrency`, and where it comes from.

The operator sees a `decision_wait` metric line (tenant, how many calls of the request waited past 250 ms, the
longest wait, the queue's depth) and a `decision_load` gauge (calls in flight and waiting, per account), so an
account nearing its ceiling shows before it gets 429s. Operators set an account's concurrency with
`decisionConcurrency` (its tenants-file entry, or `PUT /v1/tenants/{id}/limits`; null returns to the tier's).

The provider answers one state a call, with all of its questions answered in parallel: asking several questions about a
state in one call is the way to get more from a call. Neither OpenRouter's decisions API nor TypeSafe's own takes
several states in one call.

## In an agent

Every agent has the `decide` tool, with no builtin to list: it asks directly (`{state, questions}` or `{items}`, as
above), and from `codemode` as `tools.decide`. The exceptions:

- An agent with no `codemode` (`codeMode: false`) and no tools of its own, and a run with no tools at all, have none
  unless they ask for it (`decide: true`).
- `decide: false` on an agent (`POST /v1/agents`, `PATCH /v1/agents/{id}/configuration`; `null` goes back to the
  default), a run, or a definition (for its agents) opts out.
- It is not offered where it could only fail: on an account with no OpenRouter key decisions can use (your own, a key
  scope's, or the platform's). An agent whose `dataCollection` is `deny` has it, and its calls carry that policy.

The tool adds about 300 tokens to each request's tool list (cached with the rest of the prompt). Listing `decide` in
`builtins` is accepted and changes nothing.

```js

```js
const questions = { spam: { type: "noul", instructions: "This message is spam." } };
let spam = 0;
for (let start = 0; start < rows.length; start += 100) {
  const { results } = await tools.decide({ items: rows.slice(start, start + 100).map(row => ({ state: row.text, questions })) });
  for (const result of results) if (!result.error && result.answers.spam.noul > 0.9) spam++;
}
```

One `tools.decide` call takes up to 100 states; a script may have several in flight (`Promise.all` over a few chunks),
within codemode's limits (256 tool calls and 60 seconds by default per execution, 128 KiB of arguments a call). For more
than one execution holds, loop executions over files in the workspace. What the calls cost counts against the agent's
and the run's spend limits (the run's `usage.decisionCostUsd`), and the run's budget is checked against each call's
estimate before it is sent.

## Filtering what starts an agent

A channel's [`filter`](channels.md#filtering-messages) asks one of these questions about each incoming message, and
only the ones that pass start a turn.

## Errors

| Status | Code | |
| --- | --- | --- |
| 400 | | a malformed request, said before anything is sent |
| 400 | `DECISION_REFUSED` | the provider refused the request (its reason, without your state) |
| 400 | `DECISIONS_UNAVAILABLE` | no OpenRouter key for this account |
| 400 | `DECISIONS_DATA_POLICY` | `dataCollection: "deny"` (the request's, or the agent's), and no host serves the model without collecting data |
| 402 | `SPEND_LIMIT` | the estimate is more than `maxUsd` or the run's budget |
| 413 | `DECISION_TOO_LARGE` | a state over 64,000 characters, or a state and its questions over 96,000 |
| 429 | `RATE_LIMITED` | too many decisions waiting for the account on a node |
| 502 | `DECISION_FAILED`, `DECISIONS_UNAVAILABLE` | the provider failed after retries, or its decisions API (in alpha) is unavailable |

## Cost

`costUsd` is what OpenRouter charged. On your own OpenRouter key that is all, and the runtime charges nothing. On the
platform's key a prepaid account (and an end user's credit) pays it times the OpenRouter credit multiplier, as for
model calls on that key (see [Pricing](../pricing.md)). A provider answer that reports neither a cost nor tokens is
billed at the request's estimate. Each question adds about 100 prompt tokens, so three questions about a short
message come to about 450 tokens. See [OpenRouter pricing](https://openrouter.ai/typesafe/jev-1.14) for the default model.
Usage shows decisions as their own kind (`decision`, `responses` counting the questions answered), and each
request is a `usage.recorded` event with `decisions`.
