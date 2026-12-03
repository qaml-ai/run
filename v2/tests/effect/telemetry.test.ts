import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { TestConsole } from "effect/testing";
import { vi } from "vitest";
import { makeTelemetryLayer, TelemetryLayer, withTelemetry } from "../../worker/src/effect/telemetry.ts";
import type { Env } from "../../worker/src/types.ts";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));

it.effect("preserves Effect span attributes and correlates the JSON log with the active span", () =>
  Effect.gen(function* () {
    const span = yield* Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan("agent.id", "agent-example");
      yield* Effect.logInfo("Run started\nDispatching agent").pipe(Effect.annotateLogs("runId", "run-example"));
      return yield* Effect.currentSpan;
    }).pipe(Effect.withSpan("run.start", { attributes: { "http.request.method": "POST" } }));
    yield* Effect.logInfo("Dispatch finished");

    expect(span.attributes.get("agent.id")).toBe("agent-example");
    expect(span.attributes.get("http.request.method")).toBe("POST");
    expect(span.status._tag).toBe("Ended");

    const lines = yield* TestConsole.infoLines;
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual(expect.any(String));
    expect(lines[0]).not.toContain("\n");
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      level: "INFO",
      message: "Run started\nDispatching agent",
      timestamp: expect.any(String),
      annotations: { runId: "run-example" },
      trace_id: span.traceId,
      span_id: span.spanId,
    });
    const untraced = JSON.parse(lines[1] as string);
    expect(untraced.message).toBe("Dispatch finished");
    expect(untraced).not.toHaveProperty("trace_id");
    expect(untraced).not.toHaveProperty("span_id");
  }).pipe(Effect.provide(TelemetryLayer)));

it.effect("redacts structured and inline credentials from arguments and annotations", () =>
  Effect.gen(function* () {
    const fixture = {
      protected: "fixture-redacted-value",
      authorization: "fixture-authorization-value",
      admin: "fixture-admin-key-value",
      token: "fixture-token-value",
      bearer: "fixture-bearer-value",
      username: "fixture-url-user",
      password: "fixture-url-password",
      query: "fixture-query-token-value",
      relative: "fixture-webhook-path-value",
      digest: "fixture-digest-response-value",
    };
    yield* Effect.logInfo(`Forwarding Bearer ${fixture.bearer}`, {
      items: [Redacted.make(fixture.protected)],
      url: `https://${fixture.username}:${fixture.password}@example.test/run`,
      failure: new Error(`Authorization: Digest username=client, response="${fixture.digest}"`),
    }).pipe(Effect.annotateLogs({
      headers: { Authorization: fixture.authorization, "X-Admin-Key": fixture.admin },
      request: { token: fixture.token, url: `https://example.test/run?access_token=${fixture.query}` },
      webhookUrl: `/hook/${fixture.relative}`,
      operation: "run.start",
    }));

    const lines = yield* TestConsole.infoLines;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual(expect.any(String));
    for (const secret of Object.values(fixture)) {
      expect(lines[0]).not.toContain(secret);
    }
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      message: [expect.stringContaining("[redacted]"), { items: ["[redacted]"] }],
      annotations: {
        headers: { Authorization: "[redacted]", "X-Admin-Key": "[redacted]" },
        request: { token: "[redacted]" },
        webhookUrl: "[redacted]",
        operation: "run.start",
      },
    });
  }).pipe(Effect.provide(TelemetryLayer)));

it.effect("keeps the native tracer and does not fetch when telemetry has no exporter", () =>
  Effect.gen(function* () {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    try {
      const tracer = yield* Effect.tracer;
      const adminSecret = "fixture-worker-secret-value";
      const program = Effect.gen(function* () {
        yield* Effect.logInfo("Local telemetry");
        return yield* Effect.tracer;
      }).pipe(Effect.withSpan("default.telemetry"));

      expect(yield* withTelemetry({ ADMIN_SECRET: adminSecret } as Env, Effect.gen(function* () {
        yield* Effect.logInfo(adminSecret);
        return yield* program;
      }))).toBe(tracer);
      expect(makeTelemetryLayer()).toBe(TelemetryLayer);
      expect(yield* program.pipe(Effect.provide(makeTelemetryLayer()))).toBe(tracer);
      expect(fetch).not.toHaveBeenCalled();
      const lines = yield* TestConsole.infoLines;
      expect(JSON.parse(lines[0] as string).message).toBe("[redacted]");
    } finally {
      fetch.mockRestore();
    }
  }));

it.effect("exports a child span with its propagated trace and keeps collector credentials out of telemetry", () =>
  Effect.gen(function* () {
    const url = "https://collector.example.test/v1/traces";
    const collectorKey = "fixture-collector-key-value";
    const adminKey = "fixture-span-admin-key-value";
    const parent = {
      traceId: "aabbccddeeff00112233445566778899",
      spanId: "aabbccddeeff0011",
      traceFlags: 1,
    };
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    try {
      const layer = makeTelemetryLayer({ otlp: { url, headers: { "X-Collector-Key": Redacted.make(collectorKey) } } });
      const program = Effect.gen(function* () {
        yield* Effect.annotateCurrentSpan({ "run.id": "run-example", "X-Admin-Key": adminKey });
        yield* Effect.logInfo("Exporting run", collectorKey);
        return yield* Effect.currentSpan;
      }).pipe(Effect.withSpan("run.export", { attributes: { diagnostic: collectorKey } }));
      const span = yield* withTelemetry({} as Env, program, { layer, parent });

      expect(fetch).toHaveBeenCalledTimes(1);
      const [input, init] = fetch.mock.calls[0]!;
      const request = new Request(input, init);
      expect(request.url).toBe(url);
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("error");
      expect(request.headers.get("content-type")).toBe("application/json");
      expect(request.headers.get("X-Collector-Key")).toBe(collectorKey);
      const body = yield* Effect.promise(() => request.text());
      expect(body).not.toContain(collectorKey);
      expect(body).not.toContain(adminKey);
      expect(JSON.parse(body).resourceSpans[0].scopeSpans[0].spans).toMatchObject([{
        name: "run.export",
        traceId: parent.traceId,
        parentSpanId: parent.spanId,
        spanId: span.spanId,
        attributes: expect.arrayContaining([
          { key: "run.id", value: { stringValue: "run-example" } },
          { key: "X-Admin-Key", value: { stringValue: "[redacted]" } },
          { key: "diagnostic", value: { stringValue: "[redacted]" } },
        ]),
      }]);

      const lines = yield* TestConsole.infoLines;
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain(collectorKey);
      expect(JSON.parse(lines[0] as string)).toMatchObject({
        message: ["Exporting run", "[redacted]"],
        trace_id: parent.traceId,
        span_id: span.spanId,
      });
    } finally {
      fetch.mockRestore();
    }
  }));
