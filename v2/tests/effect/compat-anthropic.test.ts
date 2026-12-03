import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { vi } from "vitest";
import { createAnthropicCompatHandler } from "../../worker/src/compat/anthropic/routes.ts";
import { sessionEventFrame, sessionEventStream } from "../../worker/src/compat/anthropic/stream.ts";
import { mintTenantApiKey } from "../../worker/src/crypto.ts";
import worker from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error {} }));

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;
const internal = () => { throw new Error("Unexpected internal request"); };
const direct = { upsertKeyedAgent: () => { throw new Error("Unexpected agent upsert"); } };
const handle = createAnthropicCompatHandler(internal, direct);

function request(path: string, init?: RequestInit): Request {
  return new Request(`https://example.test${path}`, init);
}

async function expectError(response: Response, status: number, type: string, message: string) {
  const id = response.headers.get("request-id");
  expect(response.status).toBe(status);
  expect(id).toMatch(/^req_cr_[a-f0-9]{24}$/);
  expect(await response.json()).toEqual({ type: "error", error: { type, message }, request_id: id });
}

describe("Anthropic compatibility handler", () => {
  it.effect("routes mounted and relative requests with Anthropic error envelopes", () => Effect.promise(async () => {
    const env = {} as Env;
    for (const path of ["/anthropic/v1/agents", "/v1/agents"]) {
      await expectError(await handle(request(path), env, ctx), 401, "authentication_error",
        "Send a camelRun API key as x-api-key or Authorization: Bearer");
    }
    await expectError(await handle(request("/anthropic/v1/absent?limit=1"), env, ctx), 404, "not_found_error",
      "Route not found: GET /anthropic/v1/absent");
    await expectError(await handle(request("/anthropic/v1/sessions//events"), env, ctx), 404, "not_found_error",
      "Route not found: GET /anthropic/v1/sessions//events");
    const head = await handle(request("/anthropic/v1/agents", { method: "HEAD" }), env, ctx);
    expect(head.status).toBe(401);
    expect(head.headers.get("request-id")).toMatch(/^req_cr_[a-f0-9]{24}$/);
    expect(head.body).toBeNull();
  }));

  it.effect("delegates through the Anthropic mount in the Worker", () => Effect.promise(async () => {
    await expectError(await worker.fetch(request("/anthropic/v1/skills"), {} as Env, ctx),
      401, "authentication_error", "Send a camelRun API key as x-api-key or Authorization: Bearer");
    await expectError(await worker.fetch(request("/anthropic/v1/sessions//events"), {} as Env, ctx),
      404, "not_found_error", "Route not found: GET /anthropic/v1/sessions//events");
  }));

  it.effect("applies the memory beta guard before credentials on nested routes", () => Effect.promise(async () => {
    const headers = { "anthropic-beta": "agent-memory-2026-07-22, managed-agents-2026-04-01" };
    await expectError(await handle(request("/anthropic/v1/memory_stores/memstore_test/memories", { headers }), {} as Env, ctx),
      400, "invalid_request_error",
      "Send agent-memory-2026-07-22 or managed-agents-2026-04-01 in anthropic-beta on memory store requests, not both");
  }));

  it.effect("sends the connected and deleted SSE frames in order and closes the socket", () => Effect.promise(async () => {
    const tenantId = "tnt_compatsse";
    const key = await mintTenantApiKey(tenantId);
    const sessionId = "sesn_effect_test";
    const doc = {
      session: { id: sessionId, agent: { model: { id: "mock/echo" }, tools: [], mcp_servers: [] } },
      camelKey: `cma_${sessionId}`,
      camelAgentId: "agt_compatsse",
      logged: [],
    };
    const tenant = {
      compatAuthorize: vi.fn(async () => ({
        auth: { kind: "tenant", tenantId, keyId: key.id, scopes: ["agent:read"] }, docs: [doc],
      })),
      compatGet: async () => null,
    };
    const socket = { addEventListener() {}, accept: vi.fn(), close: vi.fn() };
    const agent = {
      fetch: async () => ({ status: 101, webSocket: socket }),
      getRunState: async () => ({ runs: [], activeRunId: null }),
      getRunsWithPendingInputs: async () => [],
      getHistory: async () => ({ messages: [] }),
    };
    const env = {
      TENANT_DO: { idFromName: (name: string) => name, get: () => tenant },
      AGENT_DO: { idFromName: (name: string) => name, get: () => agent },
    } as unknown as Env;
    const res = await handle(request(`/anthropic/v1/sessions/${sessionId}/events/stream`, {
      headers: { "x-api-key": key.token },
    }), env, ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("request-id")).toMatch(/^req_cr_[a-f0-9]{24}$/);
    const frames = (await res.text()).split("\n\n");
    expect(frames[0]).toBe(": connected");
    expect(frames).toHaveLength(3);
    const [event, data] = frames[1]!.split("\n");
    expect(event).toBe("event: session.deleted");
    expect(data).toMatch(/^data: /);
    expect(JSON.parse(data!.slice("data: ".length))).toEqual({
      id: `sevt_d_${sessionId}`, processed_at: expect.any(String), type: "session.deleted",
    });
    expect(frames[2]).toBe("");
    expect(tenant.compatAuthorize).toHaveBeenCalledWith({
      tokenHash: key.keyHash, scope: "agent:read", docs: [{ namespace: "cma.session", id: sessionId }],
    });
    expect(socket.accept).toHaveBeenCalledOnce();
    expect(socket.close).toHaveBeenCalledWith(1000, "stream closed");
  }));

  it.effect("passes cancellation from the Effect response to the event producer", () => Effect.promise(async () => {
    const cancel = vi.fn();
    const frame = sessionEventFrame("event_delta", { text: "a\nb" });
    const source = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(frame)); },
      cancel,
    });
    const res = HttpServerResponse.toWeb(HttpServerResponse.stream(sessionEventStream(source)));
    const reader = res.body!.getReader();
    try {
      const { value } = await reader.read();
      expect(new TextDecoder().decode(value)).toBe('event: event_delta\ndata: {"text":"a\\nb"}\n\n');
    } finally {
      await reader.cancel();
    }
    expect(cancel).toHaveBeenCalledOnce();
  }));
});
