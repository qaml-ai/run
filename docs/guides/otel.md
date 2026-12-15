# Export agent traces to OpenTelemetry

Send camelRun agent runs to an OTLP/HTTP collector as JSON. Export is off until you configure a destination.
Use an account API key with `admin` scope. OAuth sessions and agent tokens cannot manage destinations.

## Connect a collector

Set `OTEL_ENDPOINT` to the public HTTPS collector URL. For a collector that needs a bearer token, keep
`OTEL_TOKEN` in the environment. With a TypeScript SDK client named `client`:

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

| REST | Hosted MCP | TypeScript SDK |
| --- | --- | --- |
| `GET /v2/otel` | `get_otel_export` | `client.otel.get()` |
| `PUT /v2/otel` | `set_otel_export` | `client.otel.set({ endpoint, headers })` |
| `POST /v2/otel/test` | `test_otel_export` | `client.otel.test()` |
| `DELETE /v2/otel` | `delete_otel_export` | `client.otel.delete()` |

The PUT body is `{ "endpoint": "https://collector.example.com/otlp", "headers": {} }`.
Omit the body for other methods. The console data API uses the same routes under `/console/v2/` with
session authentication and the console's usual CSRF checks. The MCP write and test tools require
`confirm: true`. See the [OpenAPI definitions](../reference/otel.openapi.yaml).

For one agent, append `?agentId=<id>` to any route, pass `agentId` to any MCP tool, or pass the ID
as the last SDK argument. Use the agent's ID here. An override replaces the entire account
destination. A read or test addresses exactly the selected scope. If an agent read shows
`configured: false`, its runs inherit the account destination. Deleting the override restores inheritance.
Deleting the account destination leaves explicit overrides in place.

## What the collector receives

A completed, failed or cancelled agent execution produces a trace. Batched followers share their leader's
execution. Configure export before starting the run so camelRun records individual call details.
The destination is selected when the terminal report arrives. A new destination excludes runs
that started before it was configured, including delayed reports.
The trace includes the account, agent and run IDs and the actor when supplied. Use an opaque actor ID
if your collector should not receive names. Prompts, answers, tool arguments, results, and raw error
messages are excluded.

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
