# Export agent traces to OpenTelemetry

Send camelRun agent runs to an OTLP/HTTP collector as JSON. Export is off until you configure a destination.
Use an account API key with `admin` scope. OAuth sessions and agent tokens cannot manage destinations.

## Connect a collector

Set `OTEL_ENDPOINT` to the public HTTPS collector URL. For a collector that needs a bearer token, keep
`OTEL_TOKEN` in the environment. Pipe a JSON object of header names and values to the CLI so the
values stay out of process arguments and shell history.

```sh
jq -n '{Authorization: ("Bearer " + env.OTEL_TOKEN)}' |
  camelrun otel set --endpoint "$OTEL_ENDPOINT" --headers-stdin
camelrun otel test --json
camelrun otel get
```

The CLI displays header names in the terminal and masks values in JSON. A failed test send exits 1.
With a TypeScript SDK client named `client`, use the same endpoint and token.

```ts
await client.otel.set({
  endpoint: process.env.OTEL_ENDPOINT!,
  headers: { Authorization: `Bearer ${process.env.OTEL_TOKEN}` },
});
const result = await client.otel.test();
console.log(result.test, result.status);
```

A test sends one `camelrun.test` span immediately. Look for `test.ok` in the response and service
`camelrun` in the collector. On failure, check `test.error`. Test sends are single attempts.

camelRun appends `/v1/traces` to the URL path unless it already ends that way. Redirects are disabled.
Use headers for authentication. The endpoint is visible on reads. Header values are encrypted at rest
and appear as `***` on every read and write response. Omit `headers` if none are needed.
A PUT replaces **all** headers, so supply the actual values again. Sending the mask back is rejected.
Use unique header names ignoring case. camelRun sets the JSON content type and controls HTTP framing.

## Manage destinations

| REST | CLI | Hosted MCP | TypeScript SDK |
| --- | --- | --- | --- |
| `GET /v2/otel` | `camelrun otel get` | `get_otel_export` | `client.otel.get()` |
| `PUT /v2/otel` | `camelrun otel set --endpoint "$OTEL_ENDPOINT" --headers-stdin` | `set_otel_export` | `client.otel.set({ endpoint, headers })` |
| `POST /v2/otel/test` | `camelrun otel test` | `test_otel_export` | `client.otel.test()` |
| `DELETE /v2/otel` | `camelrun otel delete --yes` | `delete_otel_export` | `client.otel.delete()` |

Python uses the same methods with `client.otel.set(endpoint, headers=headers)` for writes.
Setting a destination enables export. Omit `--headers-stdin` to clear all previous headers.
Delete the destination to stop exporting to it.

The PUT body is `{ "endpoint": "https://collector.example.com/otlp", "headers": {} }`.
Omit the body for other methods. The console data API uses the same routes under `/console/v2/` with
session authentication and the console's usual CSRF checks. The MCP write and test tools require
`confirm: true`. See the [OpenAPI definitions](../reference/otel.openapi.yaml).

For one agent, append `?agentId=<id>` to any route, add `--agent <id>` in the CLI, pass `agentId`
to any MCP tool, or use the last TypeScript argument or Python `agent_id` keyword. Use the v2 agent
ID (the v3 session ID). An override replaces the entire account
destination. A read or test addresses exactly the selected scope. If an agent read shows
`configured: false`, its runs inherit the account destination. Deleting the override restores inheritance.
Deleting the account destination leaves explicit overrides in place.

## Continue a caller's trace

Send the W3C `traceparent` header on the request that starts the run. For example, pass the
current span's context to a streaming CLI run.

```sh
TRACEPARENT=00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
camelrun stream "$AGENT_ID" "Check this order" --traceparent "$TRACEPARENT"
```

Use version `00` and lowercase hexadecimal. The trace ID is 32 digits, the caller's span ID is
16 digits and the flags are two digits. Both IDs must be nonzero. A missing, malformed or
unsupported header starts a new trace and the run proceeds. Export still follows your destination
settings, regardless of the sampled flag.

* In v2, send the header on `POST /v2/agents/{idOrKey}/runs`, `PUT /v2/agents/{key}` with a prompt or
  `POST /v2/coding-tasks`.
  It also works for HTTP, Slack and Telegram webhooks, ElevenLabs `ask_agent` callbacks,
  Claude Managed Agents and OpenAI Agents.
* In v3, use `POST /v3/sessions/{session}/messages`, `POST /v3/sessions/{session}/runs` or
  `POST /v3/sessions` with a prompt. Stateless runs have no session trace.
* In TypeScript, call `agent.run(prompt, { traceparent })` or `agent.stream(prompt, { traceparent })`.
  In Python, use `agent.run(prompt, traceparent=traceparent)` or `agent.stream(prompt, traceparent=traceparent)`.
* In hosted MCP, pass `traceparent` to `start_agent`, `run_agent`, `send_message`, `delegate_task` or the per-agent
  `message` tool. In v3, use `create_session` with a prompt, `send_message` or `start_run`.
  An explicit tool argument takes precedence over the transport header.

An input answer that resumes a paused run keeps its saved IDs. When a background tool result starts
a new run, the input request can supply its parent. Use the same header on the v2 or v3 inputs route,
`--traceparent` on `camelrun v3 sessions answer` or `traceparent` on the `answer_input` MCP tool.

The run stores the trace ID, a fresh `invoke_agent` span ID and the caller's span ID when present.
These IDs survive tool waits, restarts and delivery retries. Earlier runs without
stored IDs keep their original deterministic IDs. With the example above, every span has trace ID
`4bf92f3577b34da6a3ce929d0e0e4736`. The `invoke_agent` span's parent is `00f067aa0ba902b7`.
All `chat` and `execute_tool` spans are direct children of `invoke_agent`.

## What the collector receives

A completed, failed or cancelled agent execution produces a trace. Batched followers share their leader's
execution. Configure export before starting the run so camelRun records individual call details.
The destination is selected when the terminal report arrives. A new destination excludes runs
that started before it was configured, including delayed reports.
The trace includes the account, agent and run IDs and the actor when supplied. Use an opaque actor ID
if your collector should not receive names. Prompts, answers, tool arguments, results, and raw error
messages are excluded.
Every run span carries the v2 agent ID (v3 session ID) in `gen_ai.conversation.id`.

* `invoke_agent` carries `camelrun.run.status`, recorded run cost, and retry counts and limit reason when available.
* Each `chat` child carries the provider, request and response models, input and output tokens, cache reads,
  reasoning tokens when recorded, and the model call's recorded cost.
* Each `execute_tool` child identifies the tool and call ID. Failures have span status `ERROR` and `error.type`.

Timestamps are nanosecond strings. Subtract the start from the end for duration.
The `camelrun.cost.usd` on the root comes from the run's `usage.costUsd`. It can include charges
besides model calls. Adding root and child costs together double-counts model usage.

## Delivery status

Runs finish independently of collector delivery. A durable queue holds up to 1,024 traces per account
across all destinations. If full, it drops new traces. A collector request times out after five seconds.
Transient failures retry up to eight attempts in total, with delays starting at one second and doubling.
Repeated deliveries use the same trace and span IDs. Permanent HTTP failures and partial rejections
end delivery. Replacing or deleting a destination cancels its queued work. Deleting an agent also cancels pending exports for that agent.
Requests already sent can still arrive.

Each response includes `status` for that destination. `pending` includes deliveries in flight.
`failed` counts failed attempts including tests. `dropped` counts abandoned traces, including queued
traces cancelled by replacement. `lastError` keeps the most recent sanitized failure after recovery.
`lastSuccessAt` is the most recent success in Unix milliseconds. Both are null before the first such event
and reset on replacement. Deleting a destination clears its counters.
