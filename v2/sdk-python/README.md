# camelai-run

The Python SDK for the [camelRun](https://run.camelai.com) API defaults to v2 with durable keyed agents, runs,
streamed events, conversation history, decisions and signed webhooks.

```sh
pip install camelai-run
```

Python 3.10 or newer. The only dependency is [httpx](https://www.python-httpx.org/).

> **Upgrading from 0.x?** `camelai-run` 0.x (last release 0.18.1) was the client for camelRun's
> v1 API, which has been retired; 0.x only works against the retired `/v1` endpoints. 2.0 is a new
> client that defaults to `/v2`, with a different API. Pin `camelai-run<1` only if you still run
> against a v1 deployment.

## Opt in to v3

Build from source for v3. Until 2.1.0 is published,
`pip install camelai-run` installs the v2-only release (2.0.0).

Import from `camelai_run.v3` to use reusable agents and durable sessions. Both
clients read `CAMELRUN_API_KEY`. The default `camelai_run` imports still use v2.

```python
from camelai_run.v3 import CamelRun

with CamelRun() as client:
    agent = client.create_agent(slug="help", instructions="Be concise.")
    session = client.create_session(agent=agent["id"], key="ticket-41")
    run = client.send_message(session["id"], "How do sessions work?", wait=True)
    calls = client.list_session_calls(session["id"], run["id"])
    events = client.list_events(session["id"], run_id=run["id"])
    history = client.get_history(session["id"])
    slots = client.get_slot_history(agent=agent["id"], bucket_ms=3_600_000)
```

Use an `agent_` ID or slug for an agent and an `agt_` ID or key for a session.
Omit `agent` to create a new Untitled agent inline. Reuse the same key or
`idempotency_key` to retry session creation. Keep any returned `sessionToken` private.

```python
from camelai_run.v3 import AsyncCamelRun

async def ask(prompt: str):
    async with AsyncCamelRun() as client:
        session = await client.create_session(instructions="Answer briefly.")
        return await client.start_run(session["id"], prompt, wait=True)
```

Methods match the [v3 operation names](https://github.com/qaml-ai/run/blob/main/docs/v3/README.md#all-operations).
Pass path arguments in order and query or JSON fields as keyword arguments.
The client converts top-level snake_case to camelCase and returns the JSON object unchanged.
For `list_sessions(state="waiting")`, follow `nextCursor` with `cursor=` even on an empty page.
Session states are `active`, `waiting`, `queued`, `idle` and `deleting`.
A missing agent or session raises `CamelRunError` with code `agent_not_found` or `session_not_found`.

## Quickstart

```python
from camelai_run import CamelRun

client = CamelRun()  # reads CAMELRUN_API_KEY; or CamelRun(api_key="cr_live_...")

# Create or update a keyed agent. Keyword arguments are converted to the API's camelCase
# (spend_limit_usd -> spendLimitUsd); a dict in the API's own shape works too.
agent = client.agents.upsert(
    "support",
    model="azure/gpt-6-luna",
    instructions="Be concise.",
    builtins=["web_fetch"],
    spend_limit_usd=5,
)

# Run and wait for the result.
run = agent.run("What is camelRun?")
print(run["status"], run["text"], run["usage"]["costUsd"])

# Stream a run's events as they happen.
stream = agent.stream("Write a haiku about durable agents.")
for event in stream:
    # Replace a UI preview with stream.text on each text_delta or text_reset.
    if event["type"] == "tool_call_start":
        print("Using a tool…")
print(stream.result["text"])  # the settled RunRecord

# Default model is `azure/gpt-6-luna` (unless overridden). New accounts get $1 in free starter
# credit covering only `azure/gpt-6-luna` on platform keys; other models need added balance or BYOK.

# Read the conversation back.
for message in agent.history(limit=20):
    print(message["seq"], message["role"], message["content"])
```

`run()` raises `CamelRunError` when the run fails (`err.run` holds the record); pass
`throw_on_error=False` to get the record back instead. A run that pauses for a human comes back
with `status == "input_required"`:

```python
run = agent.run("Delete the staging database")
if run["status"] == "input_required":
    pending = run["inputs"][0]
    agent.answer_input(pending["id"], approved=False, message="Not without a ticket.")
```

Other run options: `wait=False` (return at once; or use `submit()`), `idempotency_key`,
`while_running="queue" | "steer"`, `output_schema` with `output_schema_retries`, `max_steps`,
`spend_limit_usd` and `actor`.

### Sandbox size

Pass a `sandbox` dictionary to `client.agents.upsert`, or to v3 agent writes, `create_session` or `update_session_config`.
Use camelCase inside the dictionary. The value of `instanceType` can be `"standard-1"` through `"standard-4"`,
`None` for the deployment default (hosted `"standard-2"`), or a custom size.

```python
from camelai_run import CamelRun, SandboxConfig

sandbox: SandboxConfig = {"instanceType": {"vcpu": 8, "memoryMib": 24576, "diskMb": 40000}}
with CamelRun() as client:
    client.agents.upsert("builder", sandbox=sandbox)
```

Custom sizes require 0.0625–8 vCPU, 256–24576 MiB memory and 2000–40000 MB disk.
Memory and disk take whole numbers. Larger sizes cost more per second of command execution.
The sandbox is replaced as a whole, so include any other sandbox settings you want to keep.
On a v2 upsert or v3 `update_session_config`, pass `sandbox=None` to clear the environment and restore the default size.
Omit `sandbox` to leave the saved settings alone.

### Async

```python
import asyncio
from camelai_run import AsyncCamelRun

async def main() -> None:
    async with AsyncCamelRun() as client:
        agent = await client.agents.upsert("support", model="azure/gpt-6-luna")
        stream = agent.stream("Hello")
        async for event in stream:
            if event["type"] == "tool_call_start":
                print("Using a tool…")
        print(stream.text)

asyncio.run(main())
```

## OpenTelemetry

Use `client.otel.set(endpoint, headers=headers)` with an admin key to configure OTLP export.
Omitting `headers` clears any previous headers. Use `client.otel.get()` to read status, `client.otel.test()`
to send a sample trace and `client.otel.delete()` to remove the destination. Each method accepts
`agent_id=agent.id` for an override. Responses mask all header values.

To continue a W3C trace, pass the version 00 header value from your tracer, for example
`agent.run("Check this order", traceparent=traceparent)`. Both sync and async clients support
the keyword on `run`, `submit`, `stream` and `agents.upsert` with an initial prompt. The v3 client accepts
it on `create_session`, `send_message` and `start_run`.
Both versions also accept `traceparent` on `answer_input` when a background tool result starts
a new run. A paused run keeps its original trace when resumed.

The exported `invoke_agent` span is a child of the supplied parent. An invalid or missing header
starts a fresh trace. The run keeps its trace and root span IDs across restarts. Each exported run
span carries the agent or session ID in `gen_ai.conversation.id`.

## Stateless runs and decisions

The default is `cloudflare/clef-2`. Alternatives include `cloudflare/clef`, `cloudflare/clef-omni`,
`cloudflare/clef-flash`, `cloudflare/typesafe/jev-1.14.0`, `openrouter/typesafe/jev-1.14` and `openrouter/typesafe/jev-1.13`.
Pass `model="openrouter/typesafe/jev-1.14"` for Jev. Inside agent codemode or workflow JavaScript use
`await camelrun.decide({ input: "refund", choices: ["billing", "support"] })`.

Codemode exposes `camelrun.decide` and `camelrun.extract` by default. An agent or definition with a
`builtinTools` allowlist gets only the helpers it lists. For example, `{"builtins":["codemode"],"builtinTools":["camelrun.extract"]}`
keeps extraction and hides decisions, including `wf.decide`. Include any other built-in tools you need in the same list.
Use `[]` to exclude both helpers and all other tools governed by the list, or `null` to clear it. Runs inherit this setting.
The Python SDK also accepts the keyword `builtin_tools`.

```python
run = client.runs.create("Summarize: ...", output_schema={"type": "object", "properties": {"summary": {"type": "string"}}})
print(run["output"])

decision = client.decisions.decide(
    "I was charged twice this month",
    choices=["billing", "technical", "spam"],
)
print(decision["choice"], decision["confidence"])
```

## Webhooks

Register an endpoint, then verify each delivery with the endpoint's secret. Pass the raw request
body, exactly as received, and the `X-CamelRun-Signature` header:

```python
from camelai_run import verify_webhook, WebhookVerificationError

endpoint = client.webhooks.create("https://example.com/camelrun", events=["run_completed", "run_failed"])
secret = endpoint["secret"]

# In your web handler (Flask shown):
@app.post("/camelrun")
def camelrun_webhook():
    try:
        event = verify_webhook(request.get_data(), request.headers.get("X-CamelRun-Signature"), secret)
    except WebhookVerificationError:
        return "", 400
    if event["type"] == "run_completed":
        print(event["data"])
    return "", 204
```

The signature is `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`. Deliveries older (or
newer) than `tolerance_seconds` (default 300) are rejected. `client.webhooks.verify(...)` is the
same function.

## Reference

| | |
|---|---|
| `client.me()` | tenant, balance, tier |
| `client.models.list(provider=None, include_unavailable=False)` | `GET /v2/models` |
| `client.tokens.create(name=None, scopes=None)` / `.list()` / `.delete(id)` | API keys |
| `client.agents.upsert(key, config=None, create_only=False, **options)` / `.get(id_or_key)` / `.list()` / `.delete(id_or_key)` | keyed agents; `create_only=True` fails with `412 agent_exists` if the key is taken |
| `agent.run(prompt, ...)` / `.submit(prompt, ...)` / `.stream(prompt, ...)` / `.get_run(run_id)` | runs |
| `agent.events(after=0, run_id=None)` / `.events_page(...)` | stored events (JSON) |
| `agent.history(after=None, before=None, limit=None)` / `.history_page(...)` | conversation messages |
| `agent.abort(keep_queued=None)` / `.answer_input(input_id, approved=None, answer=None, message=None)` | control |
| `agent.fork(key=None, at_seq=None)` / `.delete()` | lifecycle |
| `client.runs.create(input, model=None, instructions=None, output_schema=None, tools=None)` | `POST /v2/runs` |
| `client.decisions.decide(input, choices, instructions=None, model=None)` | `POST /v2/decisions` |
| `client.webhooks.create(url, events=None, secret=None)` / `.list()` / `.update(id, url=None, events=None, enabled=None)` / `.delete(id)` / `.test(id)` / `.verify(...)` | webhooks; `enabled=False` pauses one, `test` sends one signed `webhook.test` event |

Results are plain dicts typed with `TypedDict`s (`RunRecord`, `AgentSummary`, `AgentEvent`,
`HistoryMessage`, `DecisionResult`, `WebhookEvent`, `Model`, ...) using the API's camelCase keys.
API errors raise `CamelRunError` with `.code`, `.status` and `.message` from the API's
`{"error": {"code", "message"}}` body.

The client uses `https://run.camelai.com` unless you pass `base_url`, and a 600 second read
timeout by default because `run(wait=True)` holds the request open until the run settles. Pass
`timeout=` or your own `http_client=httpx.Client(...)` to change that.

See the [v2 API reference](https://github.com/qaml-ai/run/blob/main/v2/docs/API_V2.md) for every
field.

## License

MIT
