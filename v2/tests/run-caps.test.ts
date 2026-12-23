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
import { calculateAgentTimeCostUsd, calculatePiCostUsd } from "../worker/src/pi/models.ts";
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
type Turn = { data: string; tool?: string; hold?: boolean; trickle?: boolean; tokens?: number; chunkSize?: number; finalOnly?: boolean; slowPrefix?: boolean };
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
  attempts.length = 0;
  turns = plan;
  capturedRequests.length = 0;
}
function upstreamState() {
  return { clientAborted: false, chars: 0, chunks: 0, elapsed: 0 };
}
let upstream = upstreamState();
const attempts: typeof upstream[] = [];
async function stream(res: ServerResponse, turn: Turn, index: number) {
  const state = upstream = upstreamState();
  attempts.push(state);
  const start = Date.now();
  const { tool, data, tokens = 40, chunkSize = 512 } = turn;
  const custom = tool === "apply_patch";
  const item = custom
    ? { type: "custom_tool_call", id: "ctc_" + index, call_id: "call_" + index, name: tool, input: "" }
    : tool
    ? { type: "function_call", id: "fc_" + index, call_id: "call_" + index, name: tool, arguments: "" }
    : { type: "message", id: "msg_" + index, role: "assistant", status: "in_progress", content: [] };
  res.writeHead(200, { "content-type": "text/event-stream" });
  function event(type: string, body: object) {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, output_index: 0, ...body })}\n\n`);
  }
  function delta(value: string) {
    state.chars += value.length;
    state.chunks++;
    event(custom ? "response.custom_tool_call_input.delta" : tool ? "response.function_call_arguments.delta" : "response.output_text.delta", { content_index: 0, delta: value });
  }
  event("response.output_item.added", { item });
  for (let i = 0; !turn.finalOnly && i < data.length; i += chunkSize) {
    delta(data.slice(i, i + chunkSize));
    if (i === 0 && turn.slowPrefix) await sleep(350);
  }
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
  event("response.output_item.done", { item: custom ? { ...item, input: data } : tool ? { ...item, arguments: data }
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
  await stream(res, turns[index - 1] ?? answer, index);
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
  assert.equal(capturedRequests.length, requests, "exact provider attempts");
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
  assert.equal(run.usage.costSource, "estimate");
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

for (const attempt of [1, 2]) test("caller cancellation bills interrupted attempt " + attempt, { timeout: 25_000 }, async () => {
  const { agent, camel } = await tenant("caller-" + attempt);
  const a = await agent("caller");
  const before = (await camel.me()).balanceUsd;
  const loop = { data: "oops".repeat(768), hold: true, slowPrefix: true };
  script(...(attempt === 2 ? [loop] : []), { ...partial, trickle: true });
  const events = a.stream("generate");
  let cancelled = false;
  let current = 1;
  for await (const event of events) {
    if (event.type === "runaway.retry") {
      assert.equal(event.replaceFrom, 0);
      current++;
    }
    if (!cancelled && current === attempt && event.type === "text_delta") {
      assert.ok(event.runId);
      await a.cancelRun(event.runId);
      cancelled = true;
    }
  }
  const run = await events.result;
  assert.ok(cancelled);
  assert.equal(run.status, "cancelled");
  assert.equal(capturedRequests.length, attempt);
  assert.ok(run.usage.outputTokens > (attempt - 1) * 768);
  assert.doesNotMatch(run.text ?? "", /oopsoops/);
  await until("caller abort", () => upstream.clientAborted);
  await checkDebit(camel, before, run);
});

for (const [name, command, gate] of [
  ["short", "ls /workspace/out; ", 8192],
  ["structured", String.raw`cd /workspace/out\nfor file in *.js; do node "$file" >> results.log; done\n`, 10240],
] as const) {
  test(name + " repeated bash arguments stop before the old 32K threshold", async () => {
    const { agent, camel } = await tenant("bash-" + name);
    const a = await agent("bash", { builtins: ["bash"] });
    const data = ('{"command":"' + command.repeat(500)).slice(0, gate);
    const loop = { data, tool: "bash", hold: true };
    const before = (await camel.me()).balanceUsd;
    script(loop, loop, loop);
    const run = await a.run("run command", opts);
    await aborted(run, "runaway_output", 3);
    assert.deepEqual(run.toolCalls, []);
    const speed = run.usage as typeof run.usage & { firstTokenMs?: number; firstToolMs?: number };
    const retryAt = (await a.events({ runId: run.id })).find(e => e.type === "runaway.retry")?.createdAt;
    assert.ok(retryAt !== undefined && speed.firstTokenMs !== undefined && run.startedAt + speed.firstTokenMs <= retryAt,
      "the first partial tool call counts as output before any retries");
    assert.equal(speed.firstToolMs, undefined, "no aborted tool call started a task");
    assert.doesNotMatch(JSON.stringify(await a.history()), /call_[123]|workspace\/out/);
    assert.equal(run.usage.outputTokens, 3 * gate / 4);
    const { responses, totals } = await a.getRun(run.id, { include: "responses" });
    assert.equal(totals?.reconciles, true);
    assert.deepEqual(responses?.map(r => [r.outputTokens, r.costSource]), Array(3).fill([gate / 4, "estimate"]));
    const modelCost = calculatePiCostUsd(MODEL, run.usage.inputTokens, run.usage.outputTokens);
    assert.equal(Number((run.usage.costUsd - calculateAgentTimeCostUsd(run.usage.agentMs ?? 0)).toFixed(8)), modelCost);
    await checkDebit(camel, before, run);
    assert.equal(upstream.chars, gate);
    assert.ok(upstream.elapsed < 15_000);
  });
}

test("camelrun/default retains patch access after history import and fork with a pre-patch allowlist", async () => {
  const { agent, apiKey, camel } = await tenant("patch-default");
  const builtinTools = ["read", "edit", "write"];
  const a = await agent("original", { model: "camelrun/default", builtinTools });
  const imported = await fetch(`${origin}/v2/agents/${a.id}/import-history`, {
    method: "POST", headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
    body: JSON.stringify({ messages: [
      { seq: 1, runId: null, role: "user", content: { text: "An old message" }, tokensEst: 3, createdAt: 1700000001000 },
      { seq: 2, runId: null, role: "assistant", content: { text: "OK" }, tokensEst: 1, createdAt: 1700000002000 },
    ] }),
  });
  assert.equal(imported.status, 200);
  const patch = (body: string) => ({ tool: "apply_patch", data: `*** Begin Patch\n${body}\n*** End Patch` });
  const check = async (handle: typeof a, body: string) => {
    script(patch(body), patch("*** Add File: unwanted\n+x\n*** Delete File: source"), answer);
    const run = await handle.run("Change source");
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    const { tools, model } = JSON.parse(capturedRequests[0]);
    assert.equal(model, "gpt-6.2-sol");
    assert.equal(tools.find((t: { name: string }) => t.name === "apply_patch")?.type, "custom");
    assert.ok(!tools.some((t: { name: string }) => t.name === "edit"));
    assert.deepEqual(run.toolCalls.map(tc => [tc.name, tc.ok]), [["apply_patch", true], ["apply_patch", false]]);
    assert.match(capturedRequests.at(-1)!, /delete_file is disabled by builtinTools/);
    const { summary } = await camel.agents.get(handle.id);
    assert.equal(summary.model, "camelrun/default");
    await assert.rejects(camel.repos.read(summary.repoId!, { path: "unwanted" }), { status: 404 });
  };
  await check(a, "*** Add File: source\n+one");
  await check(await a.fork({ key: "child" }), "*** Update File: source\n-one\n+two");
});

test("Azure Terra streams a patch, executes an unadvertised edit and commits only complete patches", async () => {
  const { agent, camel } = await tenant("patch");
  const a = await agent("patch", { model: "azure/gpt-6.1-terra" });
  const patch = (body: string) => ({ tool: "apply_patch", data: `*** Begin Patch\n${body}\n*** End Patch`, chunkSize: 7 });
  script(
    patch("*** Add File: source\n+zero\n*** Update File: ./source\n-zero\n+one\n*** Add File: old\n+remove"),
    { tool: "edit", data: JSON.stringify({ path: "source", edits: [{ oldText: "one", newText: "two" }] }) },
    patch("*** Update File: source\n*** Move to: temp\n@@\n-two\n+middle\n*** Update File: temp\n*** Move to: dest\n-middle\n+three\n*** Delete File: old"),
    patch("*** Add File: unwanted\n+bad\n*** Update File: dest\n-three\n+partial\n*** Update File: /workspace/dest\n-missing\n+four"),
    answer,
  );
  const run = await a.run("Update files");
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  const { tools } = JSON.parse(capturedRequests[0]);
  assert.equal(tools.find((t: { name: string }) => t.name === "apply_patch")?.type, "custom");
  assert.ok(!tools.some((t: { name: string }) => t.name === "edit"));
  assert.deepEqual(run.toolCalls.map(tc => [tc.name, tc.ok]), [
    ["apply_patch", true], ["edit", true], ["apply_patch", true], ["apply_patch", false],
  ]);
  assert.ok(capturedRequests.at(-1)!.includes("apply_patch verification failed: Failed to find expected lines in /workspace/dest:\\nmissing"));
  const repo = (await camel.agents.get(a.id)).repoId!;
  assert.equal((await camel.repos.read(repo, { path: "dest" })).content, "three\n");
  for (const path of ["old", "source", "temp", "unwanted"]) {
    await assert.rejects(camel.repos.read(repo, { path }), { status: 404 });
  }
  const history = await camel.repos.history(repo, { limit: 10 });
  assert.equal(history.commits.filter(c => c.message === "apply_patch").length, 2);
});

test("the shots.py bash loop is cut off and the retry can write a larger non-repeating file", async () => {
  const { agent, camel } = await tenant("shots-loop");
  const a = await agent("shots", { builtins: ["bash", "files"] });
  const command = "head -25 shots.py 2>/dev/null | :;".repeat(2600);
  const data = JSON.stringify({ command }).slice(0, 81_926);
  const content = Array.from({ length: 4000 }, (_, i) => `export const shot${i} = ${i * 17};\n`).join("");
  assert.ok(content.length > data.length);
  script({ tool: "bash", data, hold: true }, write("shots.ts", content), answer);
  const run = await a.run("Prepare the shots file");
  assert.equal(run.status, "completed");
  await until("first bash stream abort", () => attempts[0]!.clientAborted);
  assert.equal(capturedRequests.length, 3);
  assert.equal(capturedRequests[1], capturedRequests[0]);
  assert.deepEqual(run.toolCalls.map(tc => [tc.name, tc.ok]), [["write", true]]);
  const retries = (await a.events({ runId: run.id })).filter(e => e.type === "runaway.retry");
  assert.deepEqual(retries.map(e => [e.attempt, e.channel]), [[2, "toolcall"]]);
  assert.doesNotMatch(JSON.stringify([await a.history(), capturedRequests]), /head -25 shots\.py/);
  const repo = (await camel.agents.get(a.id)).repoId!;
  assert.equal((await camel.repos.read(repo, { path: "shots.ts" })).content, content);
  assert.equal(run.usage.costSource, "estimate");
});

test("a final-only bash call with repeated redirects is discarded before tool dispatch", async () => {
  const { agent } = await tenant("final-loop");
  const a = await agent("final", { builtins: ["bash"] });
  const command = "head -35 shots.py 2>/dev/null || :; " + "head -40 shots.py 2>/dev/null || :; ".repeat(2300);
  script({ tool: "bash", data: JSON.stringify({ command }), finalOnly: true, tokens: 21456 }, answer);
  const run = await a.run("Check the file");
  assert.equal(run.text, answer.data);
  assert.deepEqual(run.toolCalls, []);
  assert.equal(run.usage.outputTokens, 21456 + 40);
  const { responses, totals } = await a.getRun(run.id, { include: "responses" });
  assert.deepEqual(responses?.map(r => r.outputTokens), [21456, 40]);
  assert.equal(totals?.reconciles, true);
  assert.equal(run.usage.costSource, undefined);
  assert.equal(capturedRequests[0], capturedRequests[1]);
  assert.doesNotMatch(JSON.stringify(await a.history()), /shots\.py/);
});

test("discarded output counts against the remaining run output limit on retry", async () => {
  const { agent } = await tenant("loop-output-cap");
  const a = await agent("loop");
  script({ data: "oops".repeat(768), hold: true }, partial);
  const run = await a.run("generate", { ...opts, maxOutputTokens: 800 });
  await aborted(run, "output_limit_exceeded", 2);
  assert.equal(run.usage.outputTokens, 768 + 128);
});

test("a single looping delta that consumes the spend limit cannot launch a retry", async () => {
  const { agent } = await tenant("loop-spend-cap");
  const a = await agent("loop");
  script({ data: "oops".repeat(768), chunkSize: 3072, hold: true });
  await aborted(await a.run("generate", { ...opts, spendLimitUsd: CAP }), "spend_limit_exceeded");
});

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

test("POST /v2/runs retries the same request and counts both responses", async () => {
  const { apiKey } = await tenant("stateless-loop");
  script({ data: "oops".repeat(768), hold: true }, answer);
  const response = await fetch(origin + "/v2/runs", {
    method: "POST", headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
    body: JSON.stringify({ input: "generate", model: MODEL }),
  });
  const run = await response.json() as RunRecord;
  assert.equal(response.status, 200, JSON.stringify(run.error));
  assert.equal(run.text, "done");
  assert.equal(capturedRequests.length, 2);
  assert.equal(capturedRequests[1], capturedRequests[0]);
  assert.equal(run.usage.outputTokens, 768 + 40);
  assert.equal(run.usage.costSource, "estimate");
});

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
