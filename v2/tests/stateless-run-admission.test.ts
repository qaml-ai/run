import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_KEY = "fixture-stateless-admission-admin";
const PLATFORM_MODEL = "azure/gpt-6.2-sol";
// A catalogued id: a model the catalog does not know needs a declared context window (model_context_unknown).
const BYOK_MODEL = "anthropic/claude-sonnet-5-5";

function azureSse(text: string, mode?: "length" | "no-deltas"): string {
  const frame = (event: Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  return (
    frame({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } }) +
    (mode === "no-deltas" ? "" : frame({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text })) +
    frame({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text }] } }) +
    frame({
      type: mode === "length" ? "response.incomplete" : "response.completed",
      response: {
        id: "resp_1", output: [], usage: { input_tokens: 1_000, output_tokens: 100, total_tokens: 1_100 },
        ...mode === "length" ? { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } : { status: "completed" },
      },
    })
  );
}

function azureToolCallSse(callId: string, name: string, args: Record<string, unknown>): string {
  const frame = (event: Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  const argsJson = JSON.stringify(args);
  return (
    frame({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: callId, name, arguments: "" } }) +
    frame({ type: "response.function_call_arguments.delta", output_index: 0, delta: argsJson }) +
    frame({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: callId, name, arguments: argsJson } }) +
    frame({ type: "response.completed", response: { id: "resp_tool_1", status: "completed", output: [], usage: { input_tokens: 1_000, output_tokens: 100, total_tokens: 1_100 } } })
  );
}

function anthropicSse(text: string): string {
  const frame = (event: Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  return (
    frame({ type: "message_start", message: { id: "msg_a", type: "message", role: "assistant", content: [], model: "claude-sonnet-4", stop_reason: null, usage: { input_tokens: 2_000, output_tokens: 0 } } }) +
    frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
    frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }) +
    frame({ type: "content_block_stop", index: 0 }) +
    frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 200 } }) +
    frame({ type: "message_stop" })
  );
}

test("POST /v2/runs is admitted like an agent run: balance gate, BYOK key with $0 platform charge, busy slot", { timeout: 120_000 }, async (t) => {
  let azureCalls = 0;
  let anthropicCalls = 0;
  let holdNextAnthropicMs = 0;
  let azureFailOnSecondStep = false;
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/tool/ping") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ pong: true }));
      return;
    }
    if (path === "/openai/v1/responses") {
      azureCalls++;
      if (azureFailOnSecondStep) {
        if (bodyText.includes("function_call_output")) {
          azureFailOnSecondStep = false;
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "synthetic step-2 provider outage" } }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(azureToolCallSse("call_ping_1", "ping", { n: 1 }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (bodyText.includes("length-only")) {
        res.end(azureSse(" ", "length"));
      } else if (bodyText.includes("no-deltas")) {
        res.end(azureSse("terminal text", "no-deltas"));
      } else {
        res.end(azureSse("platform answer"));
      }
      return;
    }
    if (path.endsWith("/v1/messages")) {
      anthropicCalls++;
      const hold = holdNextAnthropicMs;
      holdNextAnthropicMs = 0;
      if (hold > 0) await new Promise((resolve) => setTimeout(resolve, hold));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(anthropicSse("byok answer"));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-stateless-admission-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "stateless-admission-test",
    main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: ADMIN_KEY,
      VAULT_SECRET: "fixture-stateless-admission-vault-32!",
      DEFAULT_MODEL: PLATFORM_MODEL,
      AZURE_OPENAI_SOL_ENDPOINT: upstreamUrl,
      AZURE_OPENAI_SOL_API_KEY: "platform-azure-key",
      ANTHROPIC_API_KEY: "platform-anthropic-key",
    },
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const origin = "https://stateless-admission.test";
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;

  const owner = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: ADMIN_KEY, name: "stateless-owner", initialCreditsUsd: 0 });
  const camel = new CamelRun({ baseUrl: origin, fetch: fetcher, apiKey: owner.apiKey });
  t.after(() => camel.close());
  const api = (path: string, init: { method?: string; body?: unknown } = {}) =>
    worker.fetch(`${origin}${path}`, {
      method: init.method ?? "GET",
      headers: { Authorization: `Bearer ${owner.apiKey}`, ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
  const run = (body: Record<string, unknown>) => api("/v2/runs", { method: "POST", body });
  const busy = async () => ((await (await api("/v2/me")).json()) as { busyAgents: { active: number } }).busyAgents.active;

  await t.test("a $0 tenant is refused before any platform model call", async () => {
    const res = await run({ input: "hello" });
    assert.equal(res.status, 402, await res.clone().text());
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "insufficient_credits");
    assert.equal(azureCalls, 0, "the platform key was never used");
    assert.equal((await camel.billing.get()).balanceUsd, 0);
    assert.equal(await busy(), 0, "the slot was released");
  });

  await t.test("a BYOK tenant runs on its own key and the platform charge is $0", async () => {
    const providerRes = await api("/v2/providers/anthropic", { method: "PUT", body: { apiKey: "sk-ant-user-byok", baseUrl: upstreamUrl } });
    assert.equal(providerRes.status, 200, await providerRes.clone().text());
    // BYOK still pays agent time and VM on platform infrastructure: no balance and no infra credit is refused.
    const refused = await run({ model: BYOK_MODEL, input: "hello" });
    assert.equal(refused.status, 402, await refused.clone().text());
    assert.equal(((await refused.json()) as { error: { code: string } }).error.code, "insufficient_credits");
    assert.equal(anthropicCalls, 0, "the user's key was never called");
    const grant = await worker.fetch(`${origin}/v2/admin/ops/account/credits`, {
      method: "POST",
      headers: { "X-Admin-Key": ADMIN_KEY, "X-Ops-Viewer": "ops@test", "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId: owner.tenantId, amountUsd: 1, creditType: "infra", refId: "grant:stateless-byok", note: "test" }),
    });
    assert.equal(grant.status, 200, await grant.clone().text());
    const res = await run({ model: BYOK_MODEL, input: "hello" });
    assert.equal(res.status, 200, await res.clone().text());
    const out = (await res.json()) as { status: string; text: string; usage: { costUsd: number; byok?: boolean } };
    assert.equal(out.status, "completed");
    assert.equal(out.text, "byok answer");
    assert.equal(out.usage.byok, true);
    assert.ok(out.usage.costUsd > 0, "the catalog cost is still reported to the caller");
    assert.equal(anthropicCalls, 1);
    assert.equal(azureCalls, 0);
    const billing = await camel.billing.get();
    assert.equal(billing.balanceUsd, 0, "a BYOK stateless run is not debited and never goes negative");
    const row = billing.usage.find((u) => u.model === BYOK_MODEL);
    assert.ok(row, "the BYOK run is still metered");
    assert.equal(row.costUsd, 0, "metered at $0 platform cost");
    assert.equal(await busy(), 0);
  });

  await t.test("a funded tenant runs a platform model and is charged exactly the usage", async () => {
    await camel.billing.addCredits({ adminKey: ADMIN_KEY, amountUsd: 1, refId: "topup:stateless" });
    const res = await run({ input: "hello" });
    assert.equal(res.status, 200, await res.clone().text());
    const out = (await res.json()) as { status: string; usage: { costUsd: number; byok?: boolean } };
    assert.equal(out.status, "completed");
    assert.equal(out.usage.byok, undefined);
    assert.ok(out.usage.costUsd > 0);
    assert.equal(azureCalls, 1);
    assert.equal(Number((1 - (await camel.billing.get()).balanceUsd).toFixed(8)), out.usage.costUsd);
  });

  await t.test("a blank length stop fails and is metered, and a terminal item alone still answers", async () => {
    const before = await camel.billing.get();
    const res = await run({ input: "length-only" });
    assert.equal(res.status, 502);
    assert.match(await res.text(), /output token limit/);
    assert.ok((await camel.billing.get()).balanceUsd < before.balanceUsd);
    const answer = await run({ input: "no-deltas" });
    assert.equal(((await answer.json()) as { text: string }).text, "terminal text");
  });

  await t.test("the run holds a busy slot for its duration", async () => {
    holdNextAnthropicMs = 1_500;
    const pending = run({ model: BYOK_MODEL, input: "slow" });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(await busy(), 1, "one slot held while the model call is in flight");
    const res = await pending;
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await busy(), 0, "released when the run returns");
  });

  await t.test("a provider failure on step 2 still settles step 1's completed usage", async () => {
    const before = await camel.billing.get();
    azureFailOnSecondStep = true;
    const res = await run({
      input: "call ping then fail on step 2",
      tools: [{ name: "ping", description: "Ping", url: `${upstreamUrl}/tool/ping` }],
    });
    assert.ok(res.status >= 500, `expected provider error status >= 500, got ${res.status}`);
    const after = await camel.billing.get();
    assert.ok(after.balanceUsd < before.balanceUsd, "step 1 usage must be debited despite step 2 failure");
    assert.equal(await busy(), 0, "busy slot is still released");
  });
});
