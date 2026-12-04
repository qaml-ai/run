import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { EgressHttpClient } from "../../worker/src/effect/egress.ts";
import { NotFoundError } from "../../worker/src/effect/errors.ts";
import { BodyTooLargeError, readBytesLimitedEffect } from "../../worker/src/compat/agentcore/body.ts";
import { awsErrorResponse, toAwsError } from "../../worker/src/compat/agentcore/errors.ts";
import { AgentServerClient } from "../../worker/src/compat/langgraph/remote.ts";
import { errorHttpResponse, errorResponse, openAIError } from "../../worker/src/compat/openai/errors.ts";
import { loadFile as loadFileEffect } from "../../worker/src/compat/openai/files.ts";
import { ItemBuilder } from "../../worker/src/compat/openai/mapping.ts";
import { sessionEventStream } from "../../worker/src/compat/openai/stream.ts";
import { getVault, type VaultScope } from "../../worker/src/compat/vaults.ts";

describe("Effect compatibility boundaries", () => {
  it.effect("renders domain failures in each SDK's error envelope", () => Effect.gen(function*() {
    const error = new NotFoundError({ code: "missing", message: "Resource missing" });
    const openai = HttpServerResponse.toWeb(errorHttpResponse(error));
    expect(openai.status).toBe(404);
    expect(yield* Effect.promise(() => openai.json())).toEqual({
      error: { message: "Resource missing", type: "not_found_error", code: "missing", param: null },
    });

    const aws = awsErrorResponse(toAwsError(error), "request-id");
    expect(aws.status).toBe(404);
    expect(aws.headers.get("x-amzn-errortype")).toBe("ResourceNotFoundException");
    expect(aws.headers.get("x-amzn-requestid")).toBe("request-id");
    expect(yield* Effect.promise(() => aws.json())).toEqual({
      __type: "ResourceNotFoundException", message: "Resource missing (camelRun missing)",
    });

    const nullCode = errorResponse(openAIError(400, "invalid_request_error", "Download refused"));
    expect(yield* Effect.promise(() => nullCode.json())).toEqual({
      error: { message: "Download refused", type: "invalid_request_error", code: null, param: null },
    });
  }));

  it.effect("expires an existing OpenAI file on the Effect clock boundary", () => Effect.gen(function*() {
    const doc = { file: { id: "file-example", expires_at: 10 }, mime_type: "image/png" };
    const tenant = {
      compatGet: async () => doc,
      compatPut: async () => ({ written: true }),
      compatDelete: async () => true,
    };

    yield* TestClock.setTime(9_999);
    expect(yield* loadFileEffect(tenant, "file-example")).toEqual(doc);
    yield* TestClock.adjust(1);
    expect(yield* Effect.flip(loadFileEffect(tenant, "file-example"))).toMatchObject({
      status: 404, code: "not_found", param: "id",
    });
  }));

  it.effect("preserves the Anthropic namespace and vendor error through the shared vault Promise API", () => Effect.gen(function*() {
    const missing = new Error("Vendor vault error");
    const seen: string[][] = [];
    const scope: VaultScope = {
      env: {} as VaultScope["env"],
      tenantId: "tenant-id",
      tenant: {
        compatGet: async (namespace: string, id: string) => { seen.push([namespace, id]); return null; },
      } as VaultScope["tenant"],
      prefix: "cma",
      errors: { invalid: () => missing, notFound: () => missing, conflict: () => missing, unavailable: () => missing },
    };
    const error = yield* Effect.flip(Effect.tryPromise({ try: () => getVault(scope, "vault-id"), catch: (err) => err }));
    expect(error).toBe(missing);
    expect(seen).toEqual([["cma.vault", "vault-id"]]);
  }));

  it.effect("closes the session event socket when the SSE consumer cancels", () => Effect.gen(function*() {
    let closed = false;
    const socket = Object.assign(new EventTarget(), {
      accept() {},
      close() { closed = true; },
    }) as unknown as WebSocket;
    const response = yield* Effect.promise(() => sessionEventStream({
      sessionId: "session-id",
      facadeAgentId: "agent-id",
      newBuilder: (turnOf) => new ItemBuilder(new Set(), new Set(), { turnOf }),
      connect: async () => socket,
      readState: async () => ({ runs: [], pending: [], activeRunId: null }),
      readHistory: async () => ({ messages: [] }),
      renderSession: () => ({ status: "idle" }),
      settle: async () => {},
    }, {
      signal: new AbortController().signal,
      prelude: async () => [{ type: "agent.session.created" }],
      endWhenIdle: false,
      maxMs: 10_000,
    }));
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    const reader = response.body!.getReader();
    const first = yield* Effect.promise(() => reader.read());
    expect(new TextDecoder().decode(first.value)).toContain("event: agent.session.created\n");
    yield* Effect.promise(() => reader.cancel());
    expect(closed).toBe(true);
  }));

  it.effect("cancels an AgentCore stream when its UTF-8 bytes exceed the limit", () => Effect.gen(function*() {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new TextEncoder().encode("é")),
      cancel: () => { cancelled = true; },
    });
    expect(yield* Effect.flip(readBytesLimitedEffect({ body, headers: new Headers() }, 3))).toBeInstanceOf(BodyTooLargeError);
    expect(cancelled).toBe(true);
  }));

  it.effect("refuses a LangGraph redirect without forwarding the key", () => Effect.gen(function*() {
    const calls: Request[] = [];
    const client = new AgentServerClient("https://langgraph.example.test/deployment", "synthetic-key", {}, 1);
    const fetchSource: typeof fetch = async (input, init) => {
      calls.push(new Request(input, init));
      return new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test/" } });
    };
    const error = yield* Effect.flip(client.requestEffect("GET", "/threads").pipe(
      Effect.provide(EgressHttpClient.testLayer(fetchSource)),
    ));
    expect(error).toMatchObject({ _tag: "ProviderError", code: "source_redirect_refused" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://langgraph.example.test/deployment/threads");
    expect(calls[0]!.redirect).toBe("manual");
    expect(calls[0]!.headers.get("x-api-key")).toBe("synthetic-key");
  }));

  it.effect("keeps a LangGraph response-body failure on the internal-error path", () => Effect.gen(function*() {
    const client = new AgentServerClient("https://langgraph.example.test", "synthetic-key", {}, 1);
    const fetchSource: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
      pull: (controller) => controller.error(new Error("Upstream stream closed")),
    }));
    const error = yield* Effect.flip(client.requestEffect("GET", "/threads").pipe(
      Effect.provide(EgressHttpClient.testLayer(fetchSource)),
    ));
    expect(error).toMatchObject({ _tag: "InternalDefectError", code: "internal_error" });
  }));
});
