// Real platform billing, Pi, SQLite DOs and camelfsd. Only the provider and external webhook are fixtures.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { CamelRun } from "../sdk/src/index.ts";
import type { AgentConfig, RunRecord } from "../sdk/src/types.ts";
import { calculateAgentTimeCostUsd } from "../worker/src/pi/models.ts";
import { teardownAll } from "./helpers/local-camelfs.ts";
import { createMcpClient } from "./helpers/mcp-client.ts";
import { bundleWorkers, freePort, loadDirModules } from "./helpers/miniflare-bundle.ts";
import { waitForWorkerHealth } from "./helpers/test-worker.ts";

const CAMELFSD_BIN = fileURLToPath(new URL("../camelfsd/bin/camelfsd", import.meta.url));
const MODEL = "azure/gpt-6.2-sol";
const ROUTER = "openrouter/deepseek/deepseek-v4.1-flash";
const ADMIN = "run-caps-test-admin";
const TOKEN = "run-caps-test-camelfsd";
const CAP = 0.0001;
const output = "A short sentence. ".repeat(100);
type Turn = { data: string; tool?: string; hold?: boolean; trickle?: boolean; tokens?: number };
const answer = { data: "done" };
const partial = { data: output, hold: true };
const idle = { data: "first chunk", hold: true };
const trickle = { ...idle, trickle: true };
function write(path: string, content = "ok", reversed = false): Turn {
  return { tool: "write", data: JSON.stringify(reversed ? { content, path } : { path, content }) };
}

// Each test programs the next turns in order. Extra requests get a normal final answer so a retry fails
// the count assertion promptly. A held response never sends usage or a terminal event.
let turns: Turn[] = [];
const capturedRequests: string[] = [];
function script(...plan: Turn[]) {
  upstream = upstreamState();
  turns = plan;
  capturedRequests.length = 0;
}
function upstreamState() {
  return { clientAborted: false, chars: 0, chunks: 0, elapsed: 0 };
}
let upstream = upstreamState();
function stream(res: ServerResponse, turn: Turn, index: number) {
  const state = upstream = upstreamState();
  const start = Date.now();
  const { tool, data, tokens = 40 } = turn;
  const item = tool
    ? { type: "function_call", id: "fc_" + index, call_id: "call_" + index, name: tool, arguments: "" }
    : { type: "message", id: "msg_" + index, role: "assistant", status: "in_progress", content: [] };
  res.writeHead(200, { "content-type": "text/event-stream" });
  function event(type: string, body: object) {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, output_index: 0, ...body })}\n\n`);
  }
  function delta(value: string) {
    state.chars += value.length;
    state.chunks++;
    event(tool ? "response.function_call_arguments.delta" : "response.output_text.delta", { content_index: 0, delta: value });
  }
  event("response.output_item.added", { item });
  for (let i = 0; i < data.length; i += 512) delta(data.slice(i, i + 512));
  if (turn.hold) {
    const ticker = turn.trickle ? setInterval(() => delta("."), 250) : undefined;
    const fallback = setTimeout(() => res.end("data: [DONE]\n\n"), 15_000);
    res.once("close", () => {
      clearInterval(ticker);
      clearTimeout(fallback);
      state.elapsed = Date.now() - start;
      state.clientAborted = !res.writableEnded;
    });
    return;
  }
  event("response.output_item.done", { item: tool ? { ...item, arguments: data }
    : { ...item, status: "completed", content: [{ type: "output_text", text: data }] } });
  event("response.completed", { response: { id: "resp_" + index, status: "completed",
    usage: { input_tokens: 100, output_tokens: tokens, total_tokens: 100 + tokens } } });
  res.end();
}

const provider = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  if (req.url === "/ping") { res.end(JSON.stringify({ ok: true })); return; }
  const index = capturedRequests.push(Buffer.concat(chunks).toString());
  stream(res, turns[index - 1] ?? answer, index);
});

let dir: string;
let daemon: ChildProcess;
let camelfs: string;
let endpoint: string;
let origin: string;
let routerOrigin: string;
const workers: Miniflare[] = [];
const lookups: string[] = [];
let catalogCalls = 0;
let routerEnded = false;
const routerRelease = Promise.withResolvers<void>();
const receipt = 0.037;
async function outbound(request: Request) {
  const url = new URL(request.url);
  if (url.origin === camelfs) {
    return fetch(request.url, { method: request.method, headers: request.headers,
      body: request.body ? await request.arrayBuffer() : undefined });
  }
  if (url.hostname !== "openrouter.ai") return new Response("unexpected host", { status: 599 });
  if (url.pathname === "/api/v1/models") {
    catalogCalls++;
    return Response.json({ data: [{ id: ROUTER.slice("openrouter/".length), pricing: { prompt: "0.000001", completion: "0.000004" } }] });
  }
  if (url.pathname === "/api/v1/generation") {
    const id = url.searchParams.get("id");
    if (id !== "gen-interrupted") return new Response("unknown generation", { status: 404 });
    lookups.push(id);
    return Response.json({ data: { id, total_cost: receipt } });
  }
  if (url.pathname !== "/api/v1/chat/completions") return new Response("unexpected path", { status: 599 });
  capturedRequests.push(await request.text());
  const fallback = setTimeout(() => { routerEnded = true; routerRelease.resolve(); }, 15_000);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const delta = { role: "assistant", content: output };
      const chunk = { id: "gen-interrupted", object: "chat.completion.chunk", choices: [{ index: 0, delta }] };
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
      // Hold the generation open until the run has failed and the receipt has settled.
      void routerRelease.promise.then(() => {
        clearTimeout(fallback);
        if (controller.desiredSize) controller.close();
      });
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function startWorker(router: boolean) {
  const name = "camelrun-worker-v2";
  const text = (value: string) => ({ type: "text", value });
  const binding = (exportName: string) => ({ type: "durable-object", worker: name, exportName });
  const mf = new Miniflare({
    workers: [{
      config: {
        name, compatibilityDate: "2026-11-05", compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
        manifest: { mainModule: "index.js", modules: loadDirModules(join(dir, "worker")) },
        exports: {
          TenantDO: { type: "durable-object", storage: "sqlite" },
          AgentDO: { type: "durable-object", storage: "sqlite" },
          VoiceCallDO: { type: "durable-object", storage: "sqlite" },
        },
        env: {
          ADMIN_SECRET: text(ADMIN), VAULT_SECRET: text("run-caps-fixture-vault-secret-32-bytes"),
          CAMELFS_URL: text(camelfs), CAMELFS_DEV_TOKEN: text(TOKEN), CAMELFS_VM_PREWARM: text("off"),
          DEFAULT_MODEL: text(router ? ROUTER : MODEL),
          ...(router ? { OPENROUTER_API_KEY: text("fixture-router"), PENDING_COST_RETRY_BASE_MS: text("20") }
            : { AZURE_OPENAI_SOL_API_KEY: text("fixture-sol"), AZURE_OPENAI_SOL_ENDPOINT: text(endpoint) }),
          TENANT_DO: binding("TenantDO"), AGENT_DO: binding("AgentDO"), VOICE_CALL_DO: binding("VoiceCallDO"),
          MEDIA_BUCKET: { type: "r2", name: "caps-media" },
        },
      },
      ...(router ? { dev: { outboundService: { type: "fetcher", handler: outbound } } } : {}),
    }],
  } as never);
  workers.push(mf);
  return (await mf.ready).origin;
}

before(async () => {
  assert.ok(existsSync(CAMELFSD_BIN), `build camelfsd first: ${CAMELFSD_BIN}`);
  dir = mkdtempSync(join(tmpdir(), "run-caps-"));
  bundleWorkers(join(dir, "worker"));
  const address = "127.0.0.1:" + await freePort();
  camelfs = "http://" + address;
  daemon = spawn(CAMELFSD_BIN, ["--listen", address, "--data-dir", join(dir, "data"), "--dev-token", TOKEN],
    { stdio: ["ignore", "ignore", "inherit"] });
  await waitForWorkerHealth(camelfs);
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  endpoint = "http://127.0.0.1:" + (provider.address() as { port: number }).port;
  origin = await startWorker(false);
  routerOrigin = await startWorker(true);
});

after(() => teardownAll([
  ["workers", () => Promise.all(workers.map(mf => mf.dispose()))],
  ["provider", () => { provider.closeAllConnections(); provider.close(); }],
  ["camelfsd", async () => { if (daemon?.kill()) await once(daemon, "exit"); }],
  ["tempdir", () => dir && rmSync(dir, { recursive: true, force: true })],
]));

async function tenant(name: string, baseUrl = origin) {
  const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN, name, initialCreditsUsd: 50 });
  const camel = new CamelRun({ baseUrl, apiKey });
  const mcp = createMcpClient({ defaultBearer: apiKey, send: init => fetch(baseUrl + "/mcp", { method: "POST", ...init }) });
  function agent(key: string, config: AgentConfig = {}) {
    return camel.agents.upsert(key, { model: MODEL, builtins: ["files"], ...config });
  }
  return { camel, agent, mcp, apiKey };
}

async function until(label: string, check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!await check()) {
    if (Date.now() > deadline) assert.fail("Timed out waiting for " + label);
    await sleep(25);
  }
}
function failed(run: RunRecord, code: string, requests = 1) {
  assert.equal(run.status, "failed", JSON.stringify(run.error));
  assert.equal(typeof run.error === "object" && run.error?.code, code, JSON.stringify(run.error));
  assert.equal(capturedRequests.length, requests, "exact provider turns, no retries");
}
async function aborted(run: RunRecord, code: string, requests = 1) {
  failed(run, code, requests);
  await until("upstream abort", () => upstream.clientAborted);
}
const opts = { throwOnError: false };

for (const field of ["spendLimitUsd", "maxCostUsd"] as const) {
  test(field + " closes a priced stream without waiting for usage", async () => {
    const { agent } = await tenant("priced-" + field.toLowerCase());
    const a = await agent("priced");
    script(partial);
    await aborted(await a.run("generate", { ...opts, [field]: CAP }), "spend_limit_exceeded");
  });
}

test("OpenRouter stops on estimated spend but debits only the generation receipt plus agent time", { timeout: 30_000 }, async t => {
  t.after(() => routerRelease.resolve());
  const { agent, camel } = await tenant("router", routerOrigin);
  const a = await agent("router", { model: ROUTER });
  const before = (await camel.me()).balanceUsd;
  script();
  const run = await a.run("generate", { ...opts, spendLimitUsd: CAP });
  failed(run, "spend_limit_exceeded");
  assert.ok(catalogCalls > 0);
  // The stream snapshot also includes agent time accrued before the request. The message rounds to six decimals.
  const agentTime = calculateAgentTimeCostUsd(run.usage.agentMs ?? 0);
  const estimate = Number(/\$([\d.]+)/.exec(JSON.stringify(run.error).replaceAll("\u2009", ""))?.[1]);
  const catalogCost = 450 * 4 / 1_000_000;
  assert.ok(estimate >= catalogCost && estimate <= catalogCost + agentTime + 0.0000005, JSON.stringify(run.error));
  await until("generation settlement", async () => (await camel.billing.get()).recent?.some(row =>
    row.refId.startsWith(`cost:${a.id}:${run.id}:`) && row.amountUsd === -receipt) ?? false);
  assert.deepEqual(lookups, ["gen-interrupted"]);
  assert.equal(routerEnded, false, "guard and settlement both preceded end of stream");
  const debit = before - (await camel.me()).balanceUsd;
  assert.ok(Math.abs(debit - agentTime - receipt) < 1e-8, String(debit));
});

for (const [field, value, code, optOut] of [
  ["maxCostUsd", CAP, "spend_limit_exceeded", { spendLimitUsd: null }],
  ["maxOutputTokens", 20, "output_limit_exceeded", { maxOutputTokens: null }],
] as const) {
  test(field + " defaults apply independently to tenant and agent runs and allow explicit opt-out", async () => {
    const { agent, camel } = await tenant("defaults-" + field.toLowerCase());
    const runLimits = { [field]: value };
    await camel.settings.update({ runLimits });
    const inherited = await agent("inherited");
    script(partial);
    await aborted(await inherited.run("inherit", opts), code);
    await camel.settings.update({ runLimits: null });
    const own = await agent("own", { runLimits });
    script(partial);
    await aborted(await own.run("own", opts), code);
    script({ data: output, tokens: 450 });
    const run = await own.run("override", optOut);
    assert.equal(run.status, "completed");
    assert.equal(run.usage.outputTokens, 450);
    assert.equal(run.text, output);
  });
}

test("the agent helper spend limit does not cap its own model turn", async () => {
  const { agent } = await tenant("helper");
  const a = await agent("helper", { spendLimitUsd: CAP });
  script({ data: output, tokens: 450 });
  const run = await a.run("own turn");
  assert.equal(run.status, "completed");
  assert.ok(run.usage.costUsd > CAP);
});

async function checkDebit(camel: CamelRun, before: number, run: RunRecord) {
  const { inputTokens, outputTokens, costUsd, agentMs } = run.usage;
  assert.ok(inputTokens > 0 && outputTokens > 0, JSON.stringify(run.usage));
  assert.ok(costUsd > calculateAgentTimeCostUsd(agentMs ?? 0), "model cost in addition to agent time");
  await until("interrupted run ledger row", async () => (await camel.billing.get()).recent?.some(row =>
    row.refId === "run:" + run.id && Math.abs(row.amountUsd + costUsd) < 1e-8) ?? false);
  const debit = before - (await camel.me()).balanceUsd;
  assert.ok(debit > 0 && Math.abs(debit - costUsd) < 1e-8, JSON.stringify({ debit, costUsd }));
}

test("per-turn output cap aborts and bills estimated input and output without usage", async () => {
  const { agent, camel } = await tenant("turn-output");
  const a = await agent("turn");
  const before = (await camel.me()).balanceUsd;
  script(partial);
  const run = await a.run("generate", { ...opts, maxTurnOutputTokens: 100 });
  await aborted(run, "output_limit_exceeded");
  await checkDebit(camel, before, run);
});

test("turn two exceeds only the remaining run output budget", async () => {
  const { agent } = await tenant("cumulative");
  const a = await agent("cumulative");
  // 40 reported + 70 estimated > 100. Neither stream can trip 100 by itself.
  script(write("first"), { data: "x".repeat(280), hold: true });
  const run = await a.run("write then explain", { ...opts, maxOutputTokens: 100 });
  await aborted(run, "output_limit_exceeded", 2);
  assert.equal(run.toolCalls[0]?.ok, true);
});

test("caller cancellation after a live text delta bills the interrupted generation", { timeout: 25_000 }, async () => {
  const { agent, camel } = await tenant("caller");
  const a = await agent("caller");
  const before = (await camel.me()).balanceUsd;
  script({ ...partial, trickle: true });
  const events = a.stream("generate");
  let cancelled = false;
  for await (const event of events) {
    if (!cancelled && event.type === "text_delta") {
      assert.ok(event.runId);
      await a.cancelRun(event.runId);
      cancelled = true;
    }
  }
  const run = await events.result;
  assert.ok(cancelled);
  assert.equal(run.status, "cancelled");
  assert.equal(capturedRequests.length, 1);
  await until("caller abort", () => upstream.clientAborted);
  await checkDebit(camel, before, run);
});

for (const [name, command, gate] of [
  ["short", "ls /workspace/out; ", 8192],
  ["structured", String.raw`cd /workspace/out\nfor file in *.js; do node "$file" >> results.log; done\n`, 26624],
] as const) {
  test(name + " repeated bash arguments stop before the old 32K threshold", async () => {
    const { agent } = await tenant("bash-" + name);
    const a = await agent("bash", { builtins: ["bash"] });
    const data = ('{"command":"' + command.repeat(500)).slice(0, gate);
    script({ data, tool: "bash", hold: true });
    await aborted(await a.run("run command", opts), "runaway_output");
    assert.equal(upstream.chars, gate);
    assert.ok(upstream.elapsed < 15_000);
  });
}

test("ordinary multi-turn writes of CSV, SVG and indentation complete and execute", async () => {
  const { agent } = await tenant("legitimate");
  const a = await agent("legitimate");
  script(write("zeros.csv", "0,0,0,0,0,0\n".repeat(3000)),
    write("drawing.svg", "<svg>" + '<path d="M0 0 L4 4"/>'.repeat(1700) + "</svg>"),
    write("indent.txt", "    \n".repeat(7200)), answer);
  const run = await a.run("write three files");
  assert.equal(run.status, "completed");
  assert.equal(capturedRequests.length, 4);
  assert.deepEqual(run.toolCalls.map(call => [call.name, call.ok]), Array(3).fill(["write", true]));
});

for (const [key, turn] of [["streamIdleTimeoutSeconds", idle], ["maxTurnDurationSeconds", trickle]] as const) {
  test(key + " stops the upstream once around one second", async () => {
    const { agent } = await tenant("stall-" + key.toLowerCase());
    const a = await agent("stall");
    script(turn);
    await aborted(await a.run("generate", { ...opts, [key]: 1 }), "model_stream_stalled");
    assert.ok(upstream.elapsed >= 750 && upstream.elapsed < 5000, JSON.stringify(upstream));
    if (turn === idle) assert.equal(upstream.chunks, 1);
    else assert.ok(upstream.chunks >= 3);
  });
}

for (const [name, paths] of [
  ["identical", ["a", "a", "a"]],
  ["alternating", ["a", "b", "a", "b", "a", "b"]],
  ["distinct", ["a", "b", "c", "d", "e", "f"]],
] as const) {
  test(name + " tool rounds under a three-round limit", async () => {
    const { agent } = await tenant(name);
    const a = await agent("loop");
    script(...paths.map((path, i) => write(path, "ok", i % 2 === 1)), answer);
    const run = await a.run("write files", { ...opts, maxIdenticalToolCalls: 3 });
    if (name === "distinct") {
      assert.equal(run.status, "completed", JSON.stringify(run.error));
      assert.equal(capturedRequests.length, paths.length + 1);
    } else failed(run, "tool_loop_detected", paths.length);
    assert.deepEqual(run.toolCalls.map(c => c.ok), paths.map(() => true));
  });
}

for (const [field, value, turn, status, code] of [
  ["maxCostUsd", CAP, partial, 402, "spend_limit_exceeded"],
  ["maxOutputTokens", 20, partial, 422, "output_limit_exceeded"],
  ["streamIdleTimeoutSeconds", 1, idle, 504, "model_stream_stalled"],
  ["maxTurnDurationSeconds", 1, trickle, 504, "model_stream_stalled"],
  ["maxIdenticalToolCalls", 2, { tool: "ping", data: "{}" }, 200, "tool_loop_detected"],
] as const) {
  test("POST /v2/runs enforces " + field, async () => {
    const { apiKey } = await tenant("stateless-" + field.toLowerCase());
    const loop = field === "maxIdenticalToolCalls";
    script(...(loop ? [turn, turn] : [turn]));
    const response = await fetch(origin + "/v2/runs", {
      method: "POST", headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
      body: JSON.stringify({ input: "generate", model: MODEL, [field]: value,
        tools: loop ? [{ name: "ping", description: "ping", parameters: { type: "object" }, url: endpoint + "/ping" }] : [] }),
    });
    const body = await response.json() as { status?: string; error?: { code?: string } };
    assert.equal(response.status, status, JSON.stringify(body));
    assert.equal(body.error?.code, code, JSON.stringify(body));
    assert.equal(capturedRequests.length, loop ? 2 : 1);
    if (loop) assert.equal(body.status, "failed");
    else await until("stateless abort", () => upstream.clientAborted);
  });
}

test("hosted MCP account, agent, message and stateless limits reach Pi", async () => {
  const { mcp } = await tenant("hosted");
  const settings = await mcp.call("account_settings_write", { action: "update_settings", confirm: true, runLimits: { maxOutputTokens: 20 } });
  assert.equal(settings.isError, false, settings.text);
  const upsert = await mcp.call("upsert_agent", { key: "hosted", model: MODEL, runLimits: { maxCostUsd: CAP } });
  assert.equal(upsert.isError, false, upsert.text);
  for (const [limits, code] of [
    [{ maxOutputTokens: null }, "spend_limit_exceeded"],
    [{ spendLimitUsd: null }, "output_limit_exceeded"],
    [{ spendLimitUsd: null, maxOutputTokens: null, runLimits: { maxTurnOutputTokens: 10 } }, "output_limit_exceeded"],
  ] as const) {
    script(partial);
    const message = await mcp.call("send_message", { agent: "hosted", message: "generate", ...limits });
    await aborted(message.json as RunRecord, code);
  }
  script(partial);
  const stateless = await mcp.call("utilities_run", { action: "run_stateless", model: MODEL, input: "generate",
    maxOutputTokens: null, maxCostUsd: CAP });
  assert.equal(stateless.isError, true);
  assert.match(stateless.text, /402 \(spend_limit_exceeded\)/);
  assert.equal(capturedRequests.length, 1);
  await until("MCP abort", () => upstream.clientAborted);
});
