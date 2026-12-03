import { describe, expect, it } from "@effect/vitest";
import { Config, ConfigProvider, Context, Deferred, Effect, Fiber, Layer, Logger, Redacted, Schema, Stream } from "effect";
import { HttpClientRequest } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { TestClock, TestConsole } from "effect/testing";
import { RuntimeConfig, WorkerEnv, workerConfigProvider } from "../../worker/src/effect/config.ts";
import { DoSqlite, SqlStorageError } from "../../worker/src/effect/do-sqlite.ts";
import { EgressHttpClient } from "../../worker/src/effect/egress.ts";
import {
  fromApiError, NotFoundError, PayloadTooLargeError, ProviderError, toApiError, UpstreamTimeoutError,
} from "../../worker/src/effect/errors.ts";
import {
  ApiErrorEnvelope, HealthApi, HealthHandlers, makeWorkerApiHandler,
} from "../../worker/src/effect/http-api.ts";
import {
  AgentId, ChannelId, DefinitionId, KeyId, ModelId, RepoId, RunId, SessionId, SkillId, TenantId, WebhookId,
} from "../../worker/src/effect/ids.ts";
import { ApiError, type Env } from "../../worker/src/types.ts";

const env = {
  DEFAULT_MODEL: "test/model",
  CAMELFS_BACKEND: "cloudflare",
  PUBLIC_HOSTNAMES: " RUN.EXAMPLE , agents.example ",
  DURABLE_TASK_ENGINE: "durable_object",
  ADMIN_SECRET: "synthetic-admin-secret",
} as Env;

describe("Effect foundation", () => {
  it.effect("round-trips branded IDs and rejects non-strings", () =>
    Effect.gen(function* () {
      for (const id of [
        TenantId, AgentId, RunId, RepoId, ChannelId, ModelId, DefinitionId, SkillId, KeyId, WebhookId, SessionId,
      ]) {
        const decoded = yield* Schema.decodeUnknownEffect(id)("example");
        expect(Schema.encodeUnknownSync(id)(decoded)).toBe("example");
        expect(yield* Effect.flip(Schema.decodeUnknownEffect(id)(42))).toBeInstanceOf(Schema.SchemaError);
      }
    }));

  it.effect("catches tagged errors and round-trips ApiError details", () =>
    Effect.gen(function* () {
      const legacy = new ApiError(502, "model_error", "Provider failed", {
        providerError: "invalid_response",
        unavailableReason: "provider_unavailable",
        replacement: "test/replacement",
      });
      const error = fromApiError(legacy);
      expect(yield* Effect.fail(error).pipe(
        Effect.catchTag("ProviderError", (caught) => Effect.succeed(caught)),
      )).toBeInstanceOf(ProviderError);
      expect(toApiError(error)).toMatchObject({
        status: 502,
        code: "model_error",
        message: "Provider failed",
        providerError: "invalid_response",
        unavailableReason: "provider_unavailable",
        replacement: "test/replacement",
      });
      expect(toApiError(fromApiError(new ApiError(410, "retired", "Route retired"))))
        .toMatchObject({ status: 410, code: "retired", message: "Route retired" });
    }));

  it.effect("loads Worker config and redacts the admin secret in logs", () =>
    Effect.gen(function* () {
      const config = yield* RuntimeConfig;
      expect(config.defaultModel).toBe("test/model");
      expect(config.isProduction).toBe(true);
      expect(config.publicHostnames).toEqual(["run.example", "agents.example"]);
      expect(config.durableTaskEngine).toBe("durable_object");
      const secret = config.adminSecret;
      if (!secret) throw new Error("Expected admin secret");
      expect(Redacted.value(secret)).toBe(env.ADMIN_SECRET);
      yield* Effect.logInfo(secret);
      const log = (yield* TestConsole.logLines).join("\n");
      expect(log).toContain("<redacted>");
      expect(log).not.toContain(env.ADMIN_SECRET);
    }).pipe(
      Effect.provide(RuntimeConfig.layer.pipe(Layer.provide(ConfigProvider.layer(workerConfigProvider(env))))),
      Effect.provide(Logger.layer([Logger.consoleJson])),
    ));

  it.effect("commits synchronous transactions, rolls back errors, and decodes rows", () =>
    Effect.gen(function* () {
      const db = yield* DoSqlite;
      yield* db.exec("CREATE TABLE items (value TEXT NOT NULL)");
      yield* db.transactionSync((sql) => {
        sql.exec("INSERT INTO items VALUES (?)", "7");
      });
      const failure = yield* db.transactionSync((sql) => {
        sql.exec("INSERT INTO items VALUES (?)", "9");
        throw new Error("rollback");
      }).pipe(Effect.flip);
      expect(failure).toBeInstanceOf(SqlStorageError);
      const rows = yield* db.queryDecoded(Schema.Struct({ value: Schema.NumberFromString }), "SELECT value FROM items");
      expect(rows).toEqual([{ value: 7 }]);
    }).pipe(Effect.provide(DoSqlite.memoryTestLayer)));

  it.effect("cancels the body on attempt and total deadlines", () =>
    Effect.gen(function* () {
      for (const times of [
        { attemptTimeoutMs: 50, totalTimeoutMs: 500 },
        { attemptTimeoutMs: 500, totalTimeoutMs: 50 },
      ]) {
        const reading = yield* Deferred.make<void>();
        const canceled = yield* Deferred.make<void>();
        const body = new ReadableStream<Uint8Array>({
          pull: () => { Effect.runSync(Deferred.succeed(reading, undefined)); },
          cancel: () => { Effect.runSync(Deferred.succeed(canceled, undefined)); },
        }, { highWaterMark: 0 });
        const pending = yield* EgressHttpClient.use((client) =>
          client.fetchWithPolicy(HttpClientRequest.get("https://example.test"), { ...times, maxResponseBytes: 10 }),
        ).pipe(
          Effect.provide(EgressHttpClient.testLayer(async () => new Response(body))),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(reading);
        yield* TestClock.adjust(50);
        expect(yield* Fiber.join(pending).pipe(Effect.flip)).toBeInstanceOf(UpstreamTimeoutError);
        yield* Deferred.await(canceled);
      }
    }));

  it.effect("cancels a streaming body that exceeds the byte limit", () => {
    const canceled = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(6)),
      cancel: () => canceled.resolve(),
    });
    return Effect.gen(function* () {
      const client = yield* EgressHttpClient;
      const error = yield* client.fetchWithPolicy(HttpClientRequest.get("https://example.test"), {
        attemptTimeoutMs: 500,
        totalTimeoutMs: 1000,
        maxResponseBytes: 10,
      }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(PayloadTooLargeError);
      yield* Effect.promise(() => canceled.promise);
    }).pipe(Effect.provide(EgressHttpClient.testLayer(async () => new Response(body))));
  });

  it.each(["/v2/health", "/healthz"])("serves %s through the Worker bridge", async (path) => {
    const handle = makeWorkerApiHandler(HealthApi, HealthHandlers);
    const response = await handle(new Request(`https://example.test${path}`), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, service: "camelrun-worker-v2" });
  });

  it("serializes typed errors, schema failures, and payload limits as CamelRun envelopes", async () => {
    const api = HttpApi.make("foundation-test").add(
      HttpApiGroup.make("test").add(
        HttpApiEndpoint.post("lookup", "/lookup", {
          payload: Schema.Struct({ id: AgentId }),
          error: NotFoundError,
        }),
        HttpApiEndpoint.post("upload", "/upload", { payload: HttpApiSchema.StreamUint8Array({ maxBytes: 4 }) }),
      ),
    ).middleware(ApiErrorEnvelope);
    const handlers = HttpApiBuilder.group(api, "test", (group) =>
      group
        .handle("lookup", ({ payload }) =>
          Effect.fail(new NotFoundError({ code: "not_found", message: `Missing ${payload.id}` })))
        .handle("upload", ({ payload }) => Stream.runDrain(payload)));
    const handle = makeWorkerApiHandler(api, handlers);
    const lookup = (id: string | number) => handle(new Request("https://example.test/lookup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id }),
    }), env);

    const missing = await lookup("agent-1");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { code: "not_found", message: "Missing agent-1" } });

    const invalid = await lookup(42);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: { code: "invalid_request", message: "Invalid request" } });

    for (const [length, message] of [
      [undefined, "Payload exceeds maxBytes of 4 bytes"],
      ["5", "Request too large"],
    ] as const) {
      const headers = new Headers({ "content-type": "application/octet-stream" });
      if (length) headers.set("content-length", length);
      const oversized = await handle(new Request("https://example.test/upload", {
        method: "POST", headers, body: "12345",
      }), env);
      expect(oversized.status).toBe(413);
      expect(await oversized.json()).toEqual({ error: { code: "payload_too_large", message } });
    }
  });

  it("scopes bindings and config to each request and interrupts an aborted handler", async () => {
    class Label extends Context.Service<Label, string>()("foundation/Label") {}
    const started = Promise.withResolvers<void>();
    let interrupted = false;
    const api = HttpApi.make("requests").add(HttpApiGroup.make("test").add(
      HttpApiEndpoint.get("model", "/model", { success: Schema.String }),
    ));
    const handlers = HttpApiBuilder.group(api, "test", (group) =>
      group.handle("model", ({ request }) => Effect.gen(function* () {
        const bindings = yield* WorkerEnv;
        const model = yield* Config.String("DEFAULT_MODEL");
        const label = yield* Label;
        if (request.headers["x-pause"] === "1") {
          yield* Effect.sync(started.resolve);
          yield* Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { interrupted = true; })));
        }
        return `${label}:${bindings.DEFAULT_MODEL}:${model}`;
      }).pipe(Effect.orDie)));
    const handle = makeWorkerApiHandler(api, handlers, Layer.succeed(Label, "static"));
    const url = "https://example.test/model";
    const controller = new AbortController();
    const pending = handle(new Request(url, { headers: { "x-pause": "1" }, signal: controller.signal }), env);
    await started.promise;
    const fresh = await handle(new Request(url), { ...env, DEFAULT_MODEL: "second/model" });
    controller.abort();
    expect((await pending).status).toBe(499);
    expect(interrupted).toBe(true);
    expect(await fresh.json()).toBe("static:second/model:second/model");
  });
});
