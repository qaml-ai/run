# Pricing and credit

> **Retired v1 API.** This page documents the v1 API (`/v1`) and v1 SDKs, retired on 2026-11-21; production answers `410 V1_OPERATION_RETIRED`. For v2 see the [quickstart](quickstart.md), [concepts](concepts.md) and the [v2 API reference](../v2/docs/API_V2.md).

camelRun is prepaid: you buy credit, and usage draws it down. There is no
subscription and no per-seat or per-agent fee. `GET /v1/billing` (the console's
**Billing** page) shows your balance, this month's spending by kind, and the
rates below as your account is charged them.

| What | Price |
| --- | --- |
| Model calls on the platform's keys | First-party providers bill at the model catalog's price (`GET /v2/models`, `cost` per million tokens). OpenRouter models (`openrouter/*`) are billed **at cost via OpenRouter** with no markup (`usage.cost` reported by OpenRouter, or its generation record when omitted, see [openrouter.ai/models](https://openrouter.ai/models)) |
| Model calls on your own key (or a key scope's) | Nothing from camelRun: the provider bills you. Such a run still pays for the infrastructure it uses (agent time and VM compute), so it needs credit or infra credit to start: with a balance and infra credit of $0 it is refused with `insufficient_credits` |
| Agent time | $0.05 per hour (about $0.0000139 per second) that a run spends in the `running` state, metered continuously to the millisecond, on your own key too. Not billed: time a run is queued, waits for human input (`input_required`), or is parked on a signal (a `delegate` or `wait_agent` call waiting for a child agent, a tool result over a WebSocket, an async webhook tool callback), because a parked run holds no compute; the meter stops when a tool parks and restarts when it wakes. Output-grader retries are extra model calls and bill as normal. An idle agent costs nothing. Itemized as `agentMs` in run usage and usage reports |
| VM time (`bash` in the agent's sandbox) | Cloudflare's own cost for the sandbox's size, with no margin, per second of command time, metered to the millisecond: `standard-2` (the default: 1 vCPU, 6 GiB, 12 GB) $0.00003584 ($0.129 an hour), `standard-1` (the cheaper option: 1/2 vCPU, 4 GiB, 8 GB) $0.00002056, `standard-3` (2 vCPU, 8 GiB, 16 GB) $0.00006112, `standard-4` (4 vCPU, 12 GiB, 20 GB) $0.0001114 (`sandbox.instanceType` picks one). That is vCPU × $0.000020 + GiB of memory × $0.0000025 + GB of disk × $0.00000007 a second, Cloudflare Containers' published rates (2026-11-13), with CPU at the size's full vCPU: Cloudflare bills CPU only while in use, so this is at most what the second cost camelRun. Booting and idle time are not billed. On your own key too. Itemized as `vmMs`, `vmUsd` and `vmMsByInstanceType` in run usage |
| Storage | $0.10 per GB-month of what your agents and volumes keep (history, files, snapshots), charged daily |
| `web_search` | Per search, by the provider that answered: Cloudflare Web Search with Ceramic (the default) $0.00025, Cloudflare with Exa $0.007, Cloudflare with Linkup $0.005 (on camelRun's account, for every agent, key-scoped ones too); the direct APIs Exa $0.007, Brave $0.005, Parallel $0.001. Nothing on your own Exa, Brave or Parallel key |
| Browser tools (`browser_*`, Cloudflare Browser Run) | Chromium $0.12 per browser-hour (about $0.0000333 per second), metered to the millisecond with no minimum; Kitesurf, the default engine, $0 while it is in beta (its price will follow Cloudflare's); your own CDP browser $0 (you pay its vendor). A one-shot call is billed on the browser time Cloudflare reports for it (`X-Browser-Ms-Used`; a call with no reported time is not billed). An interactive session (`browser_open`): **an open browser is billed until it closes; it closes after 5 idle minutes (configurable up to 20) or 4 hours.** Chromium on the start and end Browser Run records, Kitesurf only while connected; at the price when it opened. An account holds at most 20 open Chromium sessions across its agents. Billed from the first millisecond: Cloudflare's 10 free browser-hours a month are camelRun's, not passed on. Itemized as `browserCalls`, `browserMs` and `browserUsd` in run usage |
| BYOK web search, fetch, extraction and screenshots | $0 from camelRun. Context.dev and Firecrawl bill your account directly. Provider credits are reported when available. |
| Direct `web_fetch` and `web_satellite` | Free. No provider key required. |
| [Transcription](guides/voice.md) on the platform's OpenAI key | $0.0045 per minute of audio (`gpt-transcribe`), billed per second |
| [Voice calls](guides/voice-calls.md#cost) on the platform's key | The realtime model's tokens at its list price (about $0.02 to $0.05 a conversational minute); what people say transcribed at the transcription price |
| [Speech](guides/voice.md#speech-on-its-own) (`POST /v1/speech`) on the platform's OpenAI key | $0.015 per minute of speech made (`gpt-4o-mini-tts`), billed per second |
| [Speech through other providers](guides/voice.md#speech-on-its-own), on the platform's key for each | Their list prices, per 1,000 characters spoken: ElevenLabs Flash/Turbo v2.5 $0.05, Cartesia `sonic-3` $0.05, Deepgram `aura-2` $0.03 |
| [Images](guides/images.md) on the platform's OpenAI key | Per token as OpenAI bills `gpt-image-2.5-flare`: $5 per million text tokens in, $8 per million image tokens in, $30 per million image tokens out. A 1024x1024 image is $0.0059 at `low`, $0.0132 at `medium`, $0.0527 at `high`. Billed from the tokens OpenAI reports, never estimated; other image models only on your own key |

## Credit

- **Starting credit: $5**, once. GitHub accounts older than 30 days get it at
  sign-up. When offered, everyone else can unlock starting credit by verifying a
  card on the **Billing** page; the card is not charged.
- **Buying credit:** $5 to $1,000 at a time, with a 5.5% fee on the purchase.
  Auto top-up can buy more when your balance runs low.
- **Before your first purchase:** at most $1 of model tokens and agent time an
  hour, and 1 GB stored. After it, 100 GB stored, and the
  [usage tiers](reference/limits.md#usage-tiers) raise how many agents may be
  busy at once as your purchases add up.
- At zero balance, new runs and file writes get 402 `INSUFFICIENT_CREDIT`. A model
  call holds its estimate of your credit before it is made: one that credit does not
  cover is not made, and ends the turn with `stopped: "spend_limit"` and
  `limit: "credit"`. A last call starts if it is within $0.25 of what is left, and a
  reply stops where the credit does, so you can spend all of it. Nothing is deleted: add
  credit and send the next message.

## Spending less

- Use your own provider keys (`PUT /v1/providers/:provider/key`): model calls
  then cost you only what the provider charges, and camelRun charges agent time
  and storage. See [Models and keys](guides/models-and-keys.md).
- Bound an agent or a run with a [spend limit](guides/models-and-keys.md#spend-limits),
  and see where credit goes with `GET /v1/usage` or the `usage.recorded`
  [webhook](guides/webhooks.md).

A self-hosted runtime charges nothing unless its operator sets up billing; see
[Self-hosting](operations/self-host.md).
