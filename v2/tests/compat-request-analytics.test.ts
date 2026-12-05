import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";

/**
 * Every request to a vendor facade (`/anthropic`, `/openai/v1`) writes one `compat_request` Analytics Engine point:
 * vendor, route template (never the raw path), method, status, error code or not-supported reason, tenant and latency,
 * never a body. A Managed Agents import dry run writes what it found not ready (`compat_import_gap`).
 */

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class RpcTarget {}
          export const env = {};
        `)}`,
        shortCircuit: true,
      };
    }
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

const { createAnthropicCompatApp } = await import("../worker/src/compat/anthropic/routes.ts");
const { createOpenAICompatApp } = await import("../worker/src/compat/openai/routes.ts");
const { importGaps } = await import("../worker/src/compat/anthropic/import-report.ts");
const {
  compatReason, compatRequestPoint, compatRouteTemplate, normalizeCompatPath, noteCompatError, noteCompatTenant,
} = await import("../worker/src/compat/request-analytics.ts");

type Point = { indexes: string[]; blobs: string[]; doubles: number[] };

function harness() {
  const points: Point[] = [];
  const pending: Promise<unknown>[] = [];
  const env = { ANALYTICS: { writeDataPoint: (p: Point) => points.push(p) } };
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {}, props: {} };
  return { points, pending, env, ctx };
}

const noInternal = async () => new Response("unexpected internal call", { status: 500 });

const RAW_ID = "agent_01HqZ9xYTsecret42";

describe("compat_request points", () => {
  it("records an unmatched Anthropic route by its normalized path, never the raw id", async () => {
    const h = harness();
    const app = createAnthropicCompatApp(noInternal, {} as never);
    const res = await app.fetch(new Request(`https://x/v1/widgets/${RAW_ID}/frobnicate?secret=1`, { method: "POST", body: "{\"prompt\":\"private\"}" }), h.env as never, h.ctx as never);
    assert.equal(res.status, 404);
    assert.equal(h.points.length, 1);
    const [p] = h.points;
    assert.equal(p.blobs[0], "compat_request");
    assert.equal(p.indexes[0], "");
    assert.equal(p.blobs[2], "anthropic");
    assert.equal(p.blobs[3], "POST");
    assert.equal(p.blobs[4], "404");
    assert.equal(p.blobs[5], "unmatched:/v1/widgets/:id/frobnicate");
    assert.equal(p.blobs[6], "route_not_found");
    assert.equal(p.doubles[11], 404);
    assert.ok(p.doubles[0] >= 0);
    const all = JSON.stringify(p);
    assert.ok(!all.includes(RAW_ID) && !all.includes("secret") && !all.includes("private"), all);
  });

  it("records a not-supported Anthropic route with its template and reason", async () => {
    const h = harness();
    const app = createAnthropicCompatApp(noInternal, {} as never);
    const res = await app.fetch(new Request(`https://x/v1/environments/env_01ABCdefGHIjk/work/poll`, { method: "GET" }), h.env as never, h.ctx as never);
    assert.equal(res.status, 400);
    const [p] = h.points;
    assert.equal(p.blobs[5], "/v1/environments/:id/work/*");
    assert.equal(p.blobs[6], "not_supported");
    assert.equal(p.blobs[7], "self-hosted environment work queues");
  });

  it("names the tenant of a 404 only after verifying its key in waitUntil (an unverifiable key names none)", async () => {
    const h = harness();
    const app = createAnthropicCompatApp(noInternal, {} as never);
    const res = await app.fetch(new Request("https://x/v1/nope", { headers: { "x-api-key": "cr_live_not-a-real-key" } }), h.env as never, h.ctx as never);
    assert.equal(res.status, 404);
    assert.equal(h.points.length, 0, "written after the key check, not before");
    assert.equal(h.pending.length, 1);
    await Promise.all(h.pending);
    assert.equal(h.points.length, 1);
    assert.equal(h.points[0].indexes[0], "");
    assert.equal(h.points[0].blobs[1], "");
    assert.ok(!JSON.stringify(h.points[0]).includes("cr_live_"));
  });

  it("records an Anthropic route without a key as its template and error type", async () => {
    const h = harness();
    const app = createAnthropicCompatApp(noInternal, {} as never);
    const res = await app.fetch(new Request(`https://x/v1/agents/${RAW_ID}`), h.env as never, h.ctx as never);
    assert.equal(res.status, 401);
    const [p] = h.points;
    assert.equal(p.blobs[5], "/v1/agents/:id");
    assert.equal(p.blobs[6], "authentication_error");
    assert.ok(!JSON.stringify(p).includes(RAW_ID));
  });

  it("records OpenAI facade requests with the vendor, template and error code", async () => {
    const h = harness();
    const app = createOpenAICompatApp(noInternal, {} as never);
    const res = await app.fetch(new Request(`https://x/agents/sessions/${RAW_ID}`, { method: "DELETE" }), h.env as never, h.ctx as never);
    assert.equal(res.status, 401);
    const [p] = h.points;
    assert.equal(p.blobs[0], "compat_request");
    assert.equal(p.blobs[2], "openai");
    assert.equal(p.blobs[3], "DELETE");
    assert.equal(p.blobs[4], "401");
    assert.equal(p.blobs[6], "invalid_api_key");
    assert.equal(p.blobs[5], "/agents/sessions/:id");
    assert.ok(!JSON.stringify(p).includes(RAW_ID));
  });

  it("writes nothing and never fails the request without an Analytics Engine binding", async () => {
    const app = createAnthropicCompatApp(noInternal, {} as never);
    const res = await app.fetch(new Request("https://x/v1/nope"), {} as never, { waitUntil() {}, passThroughOnException() {}, props: {} } as never);
    assert.equal(res.status, 404);
  });
});

describe("compat_request fields", () => {
  it("keeps the tenant and the not-supported reason a facade noted", () => {
    const request = new Request("https://x/agents");
    noteCompatTenant(request, "t_abc");
    noteCompatError(request, null, "review 'auto_review'");
    const p = compatRequestPoint({
      vendor: "openai", request, method: "post", routePath: "/agents/sessions", path: "/agents/sessions",
      status: 400, durationMs: 12, fallbackErrorCode: () => "invalid_request_error",
    }, "t_abc");
    assert.equal(p.tenantId, "t_abc");
    assert.equal(p.runId, "POST");
    assert.equal(p.errorCode, "not_supported");
    assert.equal(p.errorSummary, "review 'auto_review'");
    const ok = compatRequestPoint({
      vendor: "openai", request: new Request("https://x/agents"), method: "GET", routePath: "/agents", path: "/agents",
      status: 200, durationMs: 3, fallbackErrorCode: () => "x",
    }, "");
    assert.equal(ok.errorCode, "");
    assert.equal(ok.status, "200");
  });

  it("strips ids, numbers and quoted values from reasons, keeping quoted words", () => {
    assert.equal(compatReason("multiagent[3]: agent 'agent_01HqZ9xYT' has custom tools"), "multiagent[N]: agent '*' has custom tools");
    assert.equal(compatReason("'document' content blocks in user.message"), "'document' content blocks in user.message");
    assert.equal(compatReason("rubric file 'file_011CZabc' is not UTF-8 text"), "rubric file '*' is not UTF-N text");
    assert.equal(compatReason("`files` alongside `environment_id`"), "`files` alongside `environment_id`");
    assert.equal(compatReason("ref sesn_011CZabcdefg in text"), "ref :id in text");
  });

  it("normalizes unmatched paths and keeps matched templates", () => {
    assert.equal(normalizeCompatPath("/v1/sessions/sesn_011CZ/threads/x9"), "/v1/sessions/:id/threads/:id");
    assert.equal(normalizeCompatPath("/a/b/c/d/e/f/g/h/i/j"), "/a/b/c/d/e/f/g/h/…");
    assert.equal(compatRouteTemplate("*", "/v1/Foo"), "unmatched:/v1/:id");
    assert.equal(compatRouteTemplate("/v1/agents/:id", "/v1/agents/agent_1"), "/v1/agents/:id");
  });
});

describe("compat_import_gap", () => {
  it("counts a dry run's not-ready items by kind, without ids or reasons", () => {
    const gaps = importGaps({
      items: [
        { kind: "file", id: "file_1", status: "needs_action", reason: "secret path" },
        { kind: "file", id: "/workspace/a", status: "needs_action", reason: "x" },
        { kind: "agent", id: "agent_1", status: "imported", reason: "" },
        { kind: "vault", id: "vlt_1", status: "needs_action", reason: "write-only" },
      ],
      models: [{ anthropic_model: "claude-ghost-1", camelrun_model: null, status: "needs_action", reason: "", used_by: ["agent_1@1"] }],
      tools: [
        { subject: "agent_1@1", kind: "skill", status: "dropped", detail: "prebuilt" },
        { subject: "agent_1@1", kind: "toolset", status: "honoured", detail: "" },
      ],
    });
    assert.deepEqual(gaps, [
      { kind: "item:file", status: "needs_action", count: 2 },
      { kind: "item:vault", status: "needs_action", count: 1 },
      { kind: "model:claude-ghost-1", status: "needs_action", count: 1 },
      { kind: "tool:skill", status: "dropped", count: 1 },
    ]);
  });
});
