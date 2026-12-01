import assert from "node:assert/strict";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import test from "node:test";
import { ApiError, type Env } from "../worker/src/types.ts";

// Keep the real model loop and deterministic mock provider, replacing only
// the Durable Object transport so this test needs no Worker or network.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith("/tenant-do.ts") && context.parentURL?.includes("/worker/src/")) {
      return {
        url: `data:text/javascript,${encodeURIComponent(
          "export async function assertByokInfraFunds() {} export function getTenantStub(env) { return env.testTenant; } export function platformCreditReserve() { return null; }",
        )}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});
const { executeStatelessRun } = await import("../worker/src/stateless-run.ts");
hooks.deregister();

test("stateless usage counts model responses, including tool steps but not individual tools", async () => {
  for (const fixture of [
    { input: "hello", responses: 1, tools: 0 },
    { input: "[CALL:first] [CALL:second] hello", responses: 3, tools: 2 },
    { input: "[PARALLEL_CALL:first] [PARALLEL_CALL:second] hello", responses: 2, tools: 2 },
  ]) {
    const settlements: Array<Record<string, unknown>> = [];
    const admissions:string[]=[];
    const env = {
      testTenant: {
        async admitAbuseRun(id:string) { admissions.push(id); },
        async settleUsage(input: Record<string, unknown>) {
          settlements.push(input);
          return { settled: true };
        },
      },
    } as unknown as Env;
    const run = await executeStatelessRun(env, "fixture", {
      model: "mock/echo",
      input: fixture.input,
      tools: [{ name: "first" }, { name: "second" }],
    }, undefined, true);
    assert.equal(run.status, "completed");
    assert.deepEqual(admissions,[run.id],"the stateless run passes tenant admission exactly once");
    assert.equal(run.toolCalls.length, fixture.tools);
    assert.equal(settlements.length, 1, "one settlement for the whole run");
    assert.equal(settlements[0]!.responseCount, fixture.responses);
    assert.equal(settlements[0]!.refId, `srun:${run.id}`);
    assert.equal(settlements[0]!.inputTokens, run.usage.inputTokens);
    assert.equal(settlements[0]!.outputTokens, run.usage.outputTokens);
    assert.equal(settlements[0]!.costUsd, run.usage.costUsd);
  }
});

test("stateless run settles completed steps when a later step fails or output schema validation rejects", async (t) => {
  const settlements: Array<Record<string, unknown>> = [];
  const admissions:string[]=[];
  const env = {
    testTenant: {
      async admitAbuseRun(id:string) { admissions.push(id); },
      async settleUsage(input: Record<string, unknown>) {
        settlements.push(input);
        return { settled: true };
      },
    },
  } as unknown as Env;

  // 1. Invalid JSON for outputSchema throws 422, but step 1 was still billed once.
  await assert.rejects(
    () =>
      executeStatelessRun(env, "fixture", {
        model: "mock/echo",
        input: "[JSON:{not-valid-json}]",
        outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      }),
    (err: unknown) => err instanceof ApiError && err.status === 422 && err.code === "output_schema_invalid",
  );
  assert.equal(settlements.length, 1);
  assert.equal(admissions.length,1);
  assert.equal(settlements[0]!.responseCount, 1);
  assert.ok((settlements[0]!.inputTokens as number) > 0);

  // 2. Abort on step 2 (triggered during step 1's tool webhook) still settles step 1 and preserves abort error.
  const controller = new AbortController();
  const webhookServer = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/abort-after-ok") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      controller.abort(new Error("client disconnected"));
      return;
    }
    if (path === "/redirect") {
      res.writeHead(302, { location: "/secret-target" });
      res.end();
      return;
    }
    if (path === "/secret-target") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("SHOULD_NOT_FOLLOW_REDIRECT");
      return;
    }
    if (path === "/oversized") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(1024 * 1024 + 64));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => webhookServer.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    webhookServer.closeAllConnections();
    webhookServer.close();
  });
  const baseUrl = `http://127.0.0.1:${(webhookServer.address() as { port: number }).port}`;

  settlements.length = 0;
  await assert.rejects(
    () =>
      executeStatelessRun(
        env,
        "fixture",
        {
          model: "mock/echo",
          input: "[CALL:abort_tool] hello",
          tools: [{ name: "abort_tool", url: `${baseUrl}/abort-after-ok` }],
        },
        controller.signal,
      ),
  );
  assert.equal(settlements.length, 1, "completed step 1 must be settled despite abort before step 2");
  assert.equal(admissions.length,2);
  assert.equal(settlements[0]!.responseCount, 1);

  // 3. Tool webhooks refuse redirects and cap response body size without crashing the run.
  settlements.length = 0;
  const run = await executeStatelessRun(env, "fixture", {
    model: "mock/echo",
    input: "[PARALLEL_CALL:redir_tool] [PARALLEL_CALL:big_tool] hello",
    tools: [
      { name: "redir_tool", url: `${baseUrl}/redirect`, headers: { Authorization: "Bearer secret" } },
      { name: "big_tool", url: `${baseUrl}/oversized` },
    ],
  });
  assert.equal(run.status, "completed");
  assert.equal(admissions.length,3);
  assert.equal(admissions[2],run.id);
  assert.deepEqual(
    run.toolCalls.map((c) => ({ name: c.name, ok: c.ok })),
    [
      { name: "redir_tool", ok: false },
      { name: "big_tool", ok: false },
    ],
  );
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]!.responseCount, 2);
});

test("stateless run settles step-1 cost when a real HTTP provider fails on step 2", async (t) => {
  const frame = (event: Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  let llmCalls = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/tool/echo") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (pathname === "/openai/v1/responses") {
      llmCalls++;
      if (llmCalls === 1) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const argsJson = JSON.stringify({ x: 1 });
        res.end(
          frame({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "echo", arguments: "" } }) +
          frame({ type: "response.function_call_arguments.delta", output_index: 0, delta: argsJson }) +
          frame({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "echo", arguments: argsJson } }) +
          frame({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [], usage: { input_tokens: 1_000, output_tokens: 100, total_tokens: 1_100 } } }),
        );
        return;
      }
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "synthetic step-2 provider outage" } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const settlements: Array<Record<string, unknown>> = [];
  const admissions:string[]=[];
  const testTenant = {
    async admitAbuseRun(id:string) { admissions.push(id); },
    async getProfile() {
      return { id: "t_stateless", balanceUsd: 5 };
    },
    async getProviderSecret() {
      return null;
    },
    async getProviderSecretForScope() {
      return null;
    },
    async settleUsage(input: Record<string, unknown>) {
      settlements.push(input);
      return { settled: true };
    },
  };
  const env = {
    AZURE_OPENAI_LUNA_ENDPOINT: origin,
    AZURE_OPENAI_LUNA_API_KEY: "platform-luna-key",
    TENANT_DO: { idFromName: (id: string) => id, get: () => testTenant },
    testTenant,
  } as unknown as Env;

  await assert.rejects(() =>
    executeStatelessRun(env, "t_stateless", {
      model: "azure/gpt-6-luna",
      input: "call echo then fail",
      tools: [{ name: "echo", url: `${origin}/tool/echo` }],
    }),
  );
  assert.equal(llmCalls, 2);
  assert.equal(admissions.length,1);
  assert.equal(settlements.length, 1, "step 1 usage must be settled after step 2 provider error");
  assert.equal(settlements[0]!.responseCount, 1);
  assert.equal(settlements[0]!.inputTokens, 1_000);
  assert.equal(settlements[0]!.outputTokens, 100);
  assert.ok((settlements[0]!.costUsd as number) > 0);
});
