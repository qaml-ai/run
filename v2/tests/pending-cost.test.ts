/**
 * P4 end to end in workerd: a 0-priced/variable-priced OpenRouter model (openrouter/openrouter/auto) whose response
 * carries no usage.cost is never billed at a guess. TenantDO owes it, its alarm reads OpenRouter's generation record
 * and settles the exact cost once; repeated failures (or no generation id) leave it unresolved, which pauses that
 * model for the tenant (503 model_cost_unresolved) until an operator settles or clears it. OpenRouter is a stub behind
 * Miniflare's outbound service.
 */
import { bundleWorkers, loadDirModules } from "./helpers/miniflare-bundle.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Miniflare } from "miniflare";
import { CamelRun } from "../sdk/src/index.ts";
import { calculateAgentTimeCostUsd } from "../worker/src/pi/models.ts";

const ADMIN = "pending-cost-admin-secret";
const ROUTER = "openrouter/openrouter/auto";
const PRICED = "openrouter/meta/muse-ember";

/** Generation lookups and /api/v1/models calls seen; `gen-ok` lags once then answers, `gen-never` never does. */
const lookups: Record<string, number> = {};
const spendCalls: Record<string, number> = {};
const outcomeCosts = new Map([["gen-agent", 0.11], ["gen-grader-1", 0.07], ["gen-grader-2", 0.03]]);
let graderAttempts = 0;
let modelsCalls = 0;
let modelsFail = false;
let compactionAttempts = 0;
const blankCalls: Record<string, string[]> = {};
let runawayAttempts = 0;

function chatStream(prompt: string): Response {
  const id = prompt.includes("case:noid")
    ? undefined
    : prompt.includes("case:never")
      ? "gen-never"
      : prompt.includes("case:ok")
        ? "gen-ok"
        : prompt.includes("case:reported-cost")
          ? "gen-reported"
          : "gen-priced";
  const base = id ? { id } : {};
  const usage = prompt.includes("case:reported-cost")
    ? { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, total_tokens: 2_000_000, cost: 0.59, is_byok: false }
    : prompt.includes("case:no-cost-estimate")
      ? { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, total_tokens: 2_000_000 }
      : { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
  const round = prompt.match(/"role":"tool"/g)?.length ?? 0;
  const multi = prompt.includes("case:multi");
  const empty = multi || /case:(empty|answer|only)-after-tool/.test(prompt);
  const lead = prompt.includes("case:answer-after-tool") ? "The answer is 42." : prompt.includes("case:only-after-tool") ? "" : "Checking history";
  const tool = empty && round < (multi ? 5 : 1);
  const delta = tool
    ? { role: "assistant", content: multi ? (round ? "" : "Reading is my favorite hobby.") : lead, tool_calls: [
        { index: 0, id: `call_${round}`, type: "function", function: { name: "write", arguments: JSON.stringify({ path: `answer-${round}.txt`, content: "42" }) } },
      ] }
    : { role: "assistant", content: empty ? "  " : "answer" };
  const chunks = [
    { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta }] },
    { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }], usage },
  ];
  return sse(chunks);
}

function sse(chunks: unknown[], done = true) {
  return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : ""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function generation(id: string, finish: string, cost?: number, text = "answer") {
  const delta = { role: "assistant", content: finish === "stop" ? text : "" };
  const usage = { prompt_tokens: 10, completion_tokens: 80, completion_tokens_details: { reasoning_tokens: finish === "content_filter" ? 30 : 10 }, total_tokens: 90, cost, is_byok: false };
  return sse([{ id, choices: [{ index: 0, delta, finish_reason: finish }], usage }]);
}

async function fakeOpenRouter(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.hostname === "tools.example.com") return Response.json({ ok: true });
  if (url.hostname !== "openrouter.ai") return new Response("not stubbed", { status: 599 });
  if (url.pathname === "/api/v1/chat/completions") {
    const body = (await request.json()) as { model?: string; messages?: Array<{ content?: unknown }> };
    const prompt = JSON.stringify(body.messages ?? []);
    const blank = prompt.match(/case:blank-(\w+)/)?.[1];
    if (blank) {
      const attempt = (blankCalls[blank] ??= []).push(prompt);
      if (blank === "recover" && attempt === 1) return generation("gen-recover-1", "stop", undefined, "  ");
      return generation(`gen-${blank}-${attempt}`, "stop", 0.01, blank === "recover" && attempt === 2 ? "answer" : "");
    }
    if (prompt.includes("case:runaway")) {
      const id = "gen-runaway-" + ++runawayAttempts;
      if (runawayAttempts > 2) return generation(id, "stop");
      const delta = { role: "assistant", content: "oops".repeat(768) };
      // One generation reports counts before it is cut off. The other needs an estimate.
      const usage = runawayAttempts === 1 ? { prompt_tokens: 100, completion_tokens: 941, total_tokens: 1041 } : undefined;
      return sse([{ id, choices: [{ index: 0, delta }], usage }], false);
    }
    if (prompt.includes("case:grade-twice")) {
      if (!prompt.includes("You are a grader.")) return generation("gen-agent", "stop");
      const text = ++graderAttempts === 1 ? "invalid verdict" : '{"result":"satisfied","explanation":"Correct"}';
      return generation(`gen-grader-${graderAttempts}`, "stop", undefined, text);
    }
    const spendId = prompt.match(/case:(spend-(?:agent|stateless)-(?:high|low|lag|sum))/)?.[1];
    if (spendId) {
      spendCalls[spendId] = (spendCalls[spendId] ?? 0) + 1;
      const attempt = spendCalls[spendId];
      if (attempt > (spendId.endsWith("-sum") ? 2 : 1)) return generation("gen-final", "stop", 0);
      const delta = { role: "assistant", tool_calls: [
        { index: 0, id: `call_spend_${attempt}`, type: "function", function: { name: "write", arguments: '{"path":"spent.txt","content":"a"}' } },
      ] };
      // 100k of each costs $0.06 at the listed rate. The actual receipt can be higher or lower.
      return sse([{ id: attempt === 1 ? spendId : spendId + "-second", choices: [{ index: 0, delta, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 100_000, completion_tokens: 100_000, total_tokens: 200_000 } }]);
    }
    if (prompt.includes("case:drop-compact")) {
      if (++compactionAttempts > 1) return generation("gen-fallback", "stop", 0);
      return sse([{ id: "gen-drop-compact", choices: [{ index: 0, delta: { role: "assistant" } }] }], false);
    }
    if (prompt.includes("case:dream-length")) {
      return generation("gen-dream", "length", prompt.includes("inline") ? 0.23 : undefined);
    }
    const retry = prompt.match(/case:image-(lookup|inline)-(lookup|inline)/);
    if (retry) {
      const first = prompt.includes("image_url");
      const id = retry[0].slice(5) + (first ? "-original" : "-retry");
      return generation(id, first ? "content_filter" : "stop", retry[first ? 1 : 2] === "inline" ? 0.23 : undefined);
    }
    if (prompt.includes("case:flash-1214")) {
      assert.equal(body.model, "deepseek/deepseek-v4.1-flash-1214");
      return generation("gen-1214", "stop");
    }
    return chatStream(prompt);
  }
  if (url.pathname === "/api/v1/generation") {
    const id = url.searchParams.get("id") ?? "";
    lookups[id] = (lookups[id] ?? 0) + 1;
    // The fresh balance is below the settled charge, but still funds the retry.
    if (id === "gen-recover-1") return Response.json({ data: { id, total_cost: 3 } });
    if (outcomeCosts.has(id)) return Response.json({ data: { id, total_cost: outcomeCosts.get(id) } });
    if (id.startsWith("spend-") && (!id.endsWith("-lag") || lookups[id] > 1)) {
      return Response.json({ data: { id, total_cost: id.endsWith("-high") ? 0.17 : 0.037 } });
    }
    if (id === "gen-drop-compact" || id === "gen-dream" || id.startsWith("image-") || id.startsWith("gen-runaway-")) {
      return Response.json({ data: { id, total_cost: 0.17 } });
    }
    if (id === "gen-priced" || id === "gen-1214") return Response.json({ data: { id, total_cost: 0.37 } });
    if (id === "gen-ok" && lookups[id] >= 2) return Response.json({ data: { id, total_cost: 0.0123 } });
    return new Response(JSON.stringify({ error: { message: "Generation not found" } }), { status: 404 });
  }
  if (url.pathname === "/api/v1/models") {
    modelsCalls += 1;
    if (modelsFail) return new Response(JSON.stringify({ error: { message: "upstream unavailable" } }), { status: 503 });
    return Response.json({
      data: [
        { id: "openai/gpt-4o-mini", pricing: { prompt: "0.00000012", completion: "0.00000048" } },
        { id: "openrouter/auto", pricing: { prompt: "-1", completion: "-1" } },
        { id: "meta/muse-ember", pricing: { prompt: "0.00000012", completion: "0.00000048" } },
        { id: "deepseek/deepseek-v4.1-flash-1214", pricing: { prompt: "0.00000015", completion: "0.00000060" } },
        { id: "deepseek/deepseek-v4.1-flash", pricing: { prompt: "0.00000012", completion: "0.00000048" } },
      ],
    });
  }
  return new Response("not stubbed", { status: 599 });
}

let mf: Miniflare | undefined;
let dir: string | undefined;
test.after(async () => {
  await mf?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

let started: Promise<{ call: (path: string, init?: RequestInit & { bearer?: string; admin?: boolean }) => Promise<Response>; tenant: (name: string) => Promise<{ tenantId: string; apiKey: string }>; origin: string; mf: Miniflare }> | undefined;
function start() {
  return (started ??= startOnce());
}
async function startOnce() {
  dir = mkdtempSync(join(tmpdir(), "camelrun-pending-cost-"));
  const out = join(dir, "worker");
  bundleWorkers(out);
  mf = new Miniflare({
    resourcePersistencePath: join(dir, "do"),
    workers: [{
      config: {
        name: "camelrun-worker-v2",
        compatibilityDate: "2026-11-05",
        compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
        manifest: { mainModule: "index.js", modules: loadDirModules(out) },
        exports: {
          TenantDO: { type: "durable-object", storage: "sqlite" },
          AgentDO: { type: "durable-object", storage: "sqlite" },
          CamelfsLineageDO: { type: "durable-object", storage: "sqlite" },
          VoiceCallDO: { type: "durable-object", storage: "sqlite" },
        },
        env: {
          ADMIN_SECRET: { type: "text", value: ADMIN },
          VAULT_SECRET: { type: "text", value: "pending-cost-vault-secret-32-bytes!!" },
          DEFAULT_MODEL: { type: "text", value: "mock/default" },
          OPENROUTER_API_KEY: { type: "text", value: "sk-or-platform-test" },
          PENDING_COST_RETRY_BASE_MS: { type: "text", value: "20" },
          CAMELFS_LINEAGE_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "CamelfsLineageDO" },
          CAMELFS_BUCKET: { type: "r2", name: "pending-cfs" },
          MEDIA_BUCKET: { type: "r2", name: "pending-media" },
          CAMELFS_VM_PREWARM: { type: "text", value: "off" },
          TENANT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "TenantDO" },
          AGENT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "AgentDO" },
          VOICE_CALL_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "VoiceCallDO" },
        },
      },
      dev: { outboundService: { type: "fetcher", handler: fakeOpenRouter as never } },
    }],
  } as never);
  const origin = (await mf.ready).origin;
  const call = (path: string, init: RequestInit & { bearer?: string; admin?: boolean } = {}) => {
    const headers = new Headers(init.headers);
    if (init.bearer) headers.set("authorization", `Bearer ${init.bearer}`);
    if (init.admin) {
      headers.set("x-admin-key", ADMIN);
      headers.set("x-ops-viewer", "ops@test");
    }
    if (init.body) headers.set("content-type", "application/json");
    return fetch(`${origin}${path}`, { ...init, headers });
  };
  const tenant = async (name: string) => {
    const t = await CamelRun.createTenant({ baseUrl: origin, adminKey: ADMIN, name, initialCreditsUsd: 5 });
    return { tenantId: t.tenantId, apiKey: t.apiKey };
  };
  return { call, tenant, origin, mf: mf! };
}

async function waitFor<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test("OpenRouter calls bill reported cost with costSource recorded and generation lookup even with warm prices", async () => {
  const { call, tenant, origin, mf } = await start();
  const ledger = async (apiKey: string) =>
    ((await (await call("/v2/billing", { bearer: apiKey })).json()) as {
      recent: Array<{ refId: string; amountUsd: number; costSource?: string }>;
    }).recent;
  const run = (apiKey: string, model: string, input: string) =>
    call("/v2/runs", { method: "POST", bearer: apiKey, body: JSON.stringify({ model, input }) });

  const worker = await mf.getWorker("camelrun-worker-v2");
  await worker.scheduled({ cron: "*/15 * * * *", scheduledTime: new Date(Date.UTC(2026, 11, 10, 12, 35)) });
  assert.equal(modelsCalls, 1, "cron warmed /api/v1/models");

  const orTenant = await tenant("openrouter-e2e");
  for (const path of ["/v2/models?provider=openrouter&available=false", "/v2/models?provider=openrouter&detail=false&available=false"]) {
    const res = await call(path, { bearer: orTenant.apiKey });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Array<{ id: string; cost: unknown; pricingNote?: string; pricingUrl?: string }> | { models: Array<{ id: string; cost: unknown; pricingNote?: string; pricingUrl?: string }> };
    const ds = (Array.isArray(body) ? body : body.models).find((m) => m.id === "openrouter/deepseek/deepseek-v4.1-flash");
    assert.deepEqual([ds?.cost, ds?.pricingNote, ds?.pricingUrl], [null, "At cost via OpenRouter", "https://openrouter.ai/models"], path);
  }
  assert.equal(modelsCalls, 1, "subsequent /v2/models calls reuse warmed table");

  // Stateless run: reported usage.cost wins ($0.59, "openrouter"); missing cost settles from generation ($0.37) even though the table predicts $0.60.
  const reportedRun = await (await run(orTenant.apiKey, "openrouter/deepseek/deepseek-v4.1-flash", "case:reported-cost")).json() as { id: string; usage: { costUsd: number; costSource?: string } };
  assert.equal(reportedRun.usage.costUsd, 0.59);
  assert.equal(reportedRun.usage.costSource, "openrouter");
  const estRun = await (await run(orTenant.apiKey, "openrouter/deepseek/deepseek-v4.1-flash", "case:no-cost-estimate")).json() as { id: string; usage: { costUsd: number; costSource?: string } };
  assert.equal(estRun.usage.costUsd, 0);
  const charge = await waitFor("priced generation", async () => (await ledger(orTenant.apiKey)).find((r) => r.refId === `cost:${estRun.id}:0`));
  assert.equal(Math.abs(charge.amountUsd), 0.37);
  assert.equal(charge.costSource, "openrouter");
  const rows = await ledger(orTenant.apiKey);
  assert.equal(rows.find((r) => r.refId === `srun:${reportedRun.id}`)?.costSource, "openrouter");
  assert.equal(Math.abs(rows.find((r) => r.refId === `srun:${reportedRun.id}`)!.amountUsd), 0.59);
  assert.equal(Math.abs(rows.find((r) => r.refId === `srun:${estRun.id}`)?.amountUsd ?? 0), 0);

  // The alias follows the same generation lookup even with a known live rate.
  const flash = await (await run(orTenant.apiKey, "camelrun/deepseek-flash", "case:flash-1214")).json() as { id: string; usage: { costUsd: number } };
  assert.equal(flash.usage.costUsd, 0);
  const flashCharge = await waitFor("1214 generation", async () => (await ledger(orTenant.apiKey)).find(r => r.refId === `cost:${flash.id}:0`));
  assert.equal(Math.abs(flashCharge.amountUsd), 0.37);
  assert.equal(flashCharge.costSource, "openrouter");

  // Durable AgentDO run with OpenRouter reported cost records costSource: "openrouter".
  const camel = new CamelRun({ baseUrl: origin, apiKey: orTenant.apiKey });
  const agent = await camel.agents.upsert("deepseek-reporter", { builtins: ["files"], model: "openrouter/deepseek/deepseek-v4.1-flash", instructions: "Answer briefly." });
  const agentRun = await agent.run("case:reported-cost");
  assert.equal(agentRun.status, "completed", JSON.stringify(agentRun.error));
  const agentTimeUsd = calculateAgentTimeCostUsd(agentRun.usage?.agentMs ?? 0);
  assert.equal(Number((agentRun.usage!.costUsd - agentTimeUsd).toFixed(8)), 0.59, "model portion is OpenRouter's exact reported cost");
  assert.equal(agentRun.usage?.costSource, "openrouter");
  const agentRow = await waitFor("durable agent ledger", async () => (await ledger(orTenant.apiKey)).find((r) => r.refId === `run:${agentRun.id}`));
  assert.equal(agentRow.costSource, "openrouter");
  assert.equal(Number((Math.abs(agentRow.amountUsd) - agentTimeUsd).toFixed(8)), 0.59, "ledger row equals reported model cost + agent time");

  // A Chat Completions delta has no explicit phase. Preserve the text and charge both turns.
  const quiet = await agent.run("case:empty-after-tool case:reported-cost");
  assert.equal(quiet.status, "completed");
  assert.equal(quiet.text, "Checking history");
  assert.equal(quiet.toolCalls.length, 1);
  assert.equal(quiet.toolCalls[0]?.ok, true);
  const row = await waitFor("two-turn ledger", async () => (await ledger(orTenant.apiKey)).find((r) => r.refId === `run:${quiet.id}`));
  assert.equal(row.costSource, "openrouter");
  assert.equal(Number((Math.abs(row.amountUsd) - calculateAgentTimeCostUsd(quiet.usage.agentMs ?? 0)).toFixed(8)), 1.18);
});

test("stateless OpenRouter BYOK reports prices and receipts without debiting tokens or looking up generations", async (t) => {
  const { call, tenant, origin } = await start();
  const { apiKey } = await tenant("byok-pricing");
  const camel = new CamelRun({ baseUrl: origin, apiKey });
  t.after(() => camel.close());
  await camel.providers.set("openrouter", { apiKey: "mock-tenant-key" });
  const before = { ...lookups };
  for (const [model, input, cost, source] of [
    ["meta/muse-ember", "case:no-cost-estimate", 0.60, "estimate"],
    ["meta/muse-ember", "case:reported-cost", 0.59, "openrouter"],
    ["openrouter/auto", "case:no-cost-estimate", 0, undefined],
  ] as const) {
    const res = await call("/v2/runs", { method: "POST", bearer: apiKey, body: JSON.stringify({ model: `openrouter/${model}`, input }) });
    assert.equal(res.status, 200, await res.clone().text());
    const { usage } = await res.json() as { usage: { byok: boolean; costUsd: number; costSource?: string } };
    assert.equal(usage.byok, true);
    assert.equal(usage.costUsd, cost);
    assert.equal(usage.costSource, source);
  }
  assert.equal((await camel.billing.get()).balanceUsd, 5);
  assert.deepEqual(lookups, before);
});

test("pending costs: read from OpenRouter afterwards, settled once, or unresolved and paused until an operator acts", async () => {
  const { call, tenant } = await start();
  type Pending = { refId: string; model: string; generationId: string | null; unresolvedAt: number | null };
  const pending = async (tenantId: string) =>
    ((await (await call(`/v2/admin/ops/account/pending-costs?tenantId=${encodeURIComponent(tenantId)}`, { admin: true })).json()) as { pendingCosts: Pending[] }).pendingCosts;
  const ledger = async (apiKey: string) =>
    ((await (await call("/v2/billing", { bearer: apiKey })).json()) as {
      recent: Array<{ refId: string; amountUsd: number; costSource?: string }>;
    }).recent;
  const run = (apiKey: string, model: string, input: string) =>
    call("/v2/runs", { method: "POST", bearer: apiKey, body: JSON.stringify({ model, input }) });

  // 1. No usage.cost: a pending charge, then the alarm's lookup (lagging once) settles the exact cost, once.
  const a = await tenant("pending-ok");
  const okRes = await run(a.apiKey, ROUTER, "case:ok");
  assert.equal(okRes.status, 200, await okRes.clone().text());
  const okRun = (await okRes.json()) as { id: string; usage: { costUsd: number } };
  assert.equal(okRun.usage.costUsd, 0, "nothing is guessed at response time");
  const refId = `cost:${okRun.id}:0`;
  const settled = await waitFor("the generation cost to settle", async () => {
    const row = (await ledger(a.apiKey)).filter((r) => r.refId === refId);
    return row.length > 0 ? row : undefined;
  });
  assert.equal(settled.length, 1, "billed once");
  assert.equal(Math.abs(settled[0]!.amountUsd), 0.0123, "the exact cost OpenRouter recorded");
  assert.equal(settled[0]!.costSource, "openrouter");
  assert.ok(lookups["gen-ok"]! >= 2, "the lookup was retried while OpenRouter lagged");
  assert.deepEqual(await pending(a.tenantId), []);
  assert.equal((await run(a.apiKey, ROUTER, "case:ok")).status, 200, "the model stays available");

  // 2. Lookups that keep failing: unresolved, the model is paused for this tenant, other models still work.
  const b = await tenant("pending-never");
  assert.equal((await run(b.apiKey, ROUTER, "case:never")).status, 200);
  const stuck = await waitFor("the charge to become unresolved", async () => {
    const rows = await pending(b.tenantId);
    return rows.find((r) => r.unresolvedAt !== null);
  });
  assert.equal(stuck.generationId, "gen-never");
  assert.equal(stuck.model, ROUTER);
  const paused = await run(b.apiKey, ROUTER, "case:ok");
  assert.equal(paused.status, 503);
  assert.equal(((await paused.json()) as { error: { code: string } }).error.code, "model_cost_unresolved");
  assert.equal((await run(b.apiKey, PRICED, "hello")).status, 200, "a priced model is not paused");
  assert.equal((await run(a.apiKey, ROUTER, "case:ok")).status, 200, "another tenant is not paused");

  // 3. No generation id at all: unresolved at once.
  const c = await tenant("pending-noid");
  assert.equal((await run(c.apiKey, ROUTER, "case:noid")).status, 200);
  const noId = (await pending(c.tenantId))[0];
  assert.ok(noId, "owed");
  assert.equal(noId.generationId, null);
  assert.notEqual(noId.unresolvedAt, null, "unresolved immediately");
  assert.equal((await run(c.apiKey, ROUTER, "case:ok")).status, 503);

  // 4. An operator settles one (billed at the amount given, audited) and clears the other; both models come back.
  const settle = await call("/v2/admin/ops/account/pending-cost", {
    method: "POST", admin: true,
    body: JSON.stringify({ tenantId: b.tenantId, refId: stuck.refId, action: "settle", costUsd: 0.05, reason: "amount from the OpenRouter dashboard" }),
  });
  assert.equal(settle.status, 200, await settle.clone().text());
  assert.equal(Math.abs((await ledger(b.apiKey)).find((r) => r.refId === stuck.refId)!.amountUsd), 0.05);
  await waitFor("the separate priced model to settle", async () => (await pending(b.tenantId)).length === 0 || undefined);
  assert.equal((await run(b.apiKey, ROUTER, "case:ok")).status, 200, "unpaused");

  const unauthorized = await call("/v2/admin/ops/account/pending-cost", {
    method: "POST", body: JSON.stringify({ tenantId: c.tenantId, refId: noId.refId, action: "clear", reason: "x" }),
  });
  assert.equal(unauthorized.status, 401, "operators only");
  const noReason = await call("/v2/admin/ops/account/pending-cost", {
    method: "POST", admin: true, body: JSON.stringify({ tenantId: c.tenantId, refId: noId.refId, action: "clear" }),
  });
  assert.equal(noReason.status, 400, "a reason is required");
  const clear = await call("/v2/admin/ops/account/pending-cost", {
    method: "POST", admin: true,
    body: JSON.stringify({ tenantId: c.tenantId, refId: noId.refId, action: "clear", reason: "provider confirmed no charge" }),
  });
  assert.equal(clear.status, 200, await clear.clone().text());
  assert.equal((await ledger(c.apiKey)).some((r) => r.refId === noId.refId), false, "cleared without a charge");
  assert.equal((await run(c.apiKey, ROUTER, "case:ok")).status, 200, "unpaused");
  const again = await call("/v2/admin/ops/account/pending-cost", {
    method: "POST", admin: true,
    body: JSON.stringify({ tenantId: c.tenantId, refId: noId.refId, action: "clear", reason: "again" }),
  });
  assert.equal(again.status, 404);
});

test("a blank stop after a successful tool preserves the answer or the completed action", async (t) => {
  const { tenant, origin } = await start();
  const { apiKey } = await tenant("post-tool");
  const camel = new CamelRun({ baseUrl: origin, apiKey });
  t.after(() => camel.close());
  for (const [kind, text] of [["answer", "The answer is 42."], ["only", ""]] as const) {
    const agent = await camel.agents.upsert(kind, { model: "openrouter/deepseek/deepseek-v4.1-flash", builtins: ["files"] });
    const run = await agent.run(`case:${kind}-after-tool case:reported-cost`, { throwOnError: false });
    assert.equal(run.toolCalls?.[0]?.ok, true);
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.equal(run.text ?? "", text);
  }
});

test("a quiet stop preserves the answer across five successful tool rounds in both run paths", async (t) => {
  const { tenant, origin, call } = await start();
  const model = "openrouter/deepseek/deepseek-v4.1-flash";
  const input = "case:multi";
  const { apiKey } = await tenant("multi-tool");
  const camel = new CamelRun({ baseUrl: origin, apiKey });
  t.after(() => camel.close());
  const agent = await camel.agents.upsert("multi", { model, builtins: ["files"] });
  const durable = await agent.run(input);
  const res = await call("/v2/runs", { method: "POST", bearer: apiKey, body: JSON.stringify({
    input, model, tools: [{ name: "write", description: "write", url: "https://tools.example.com/write" }],
  }) });
  assert.equal(res.status, 200, await res.clone().text());
  for (const run of [durable, await res.json() as typeof durable]) {
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.deepEqual(run.toolCalls.map((tc) => tc.ok), Array(5).fill(true));
    assert.equal(run.text, "Reading is my favorite hobby.");
  }
});

async function generationCharges(bearer: string, expected: number) {
  const { call } = await start();
  return waitFor("OpenRouter settlements", async () => {
    const { recent } = await (await call("/v2/billing", { bearer })).json() as {
      recent: Array<{ refId: string; amountUsd: number; costSource?: string }>;
    };
    const rows = recent.filter((r) => r.costSource === "openrouter" && r.amountUsd);
    return rows.length >= expected ? rows : undefined;
  });
}

test("the agent and both outcome grader attempts settle three OpenRouter generations independently", async (t) => {
  const { tenant, origin, call } = await start();
  const { apiKey } = await tenant("grade-twice");
  const camel = new CamelRun({ baseUrl: origin, apiKey });
  t.after(() => camel.close());
  const agent = await camel.agents.upsert("graded", { model: "openrouter/deepseek/deepseek-v4.1-flash", builtins: [] });
  const res = await call(`/v2/agents/${agent.id}/runs`, {
    method: "POST", bearer: apiKey,
    body: JSON.stringify({
      prompt: "case:grade-twice", wait: true,
      outcome: { id: "grade", description: "case:grade-twice", rubric: "Return an answer." },
    }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const run = await res.json() as { id: string; status: string; outcome: { evaluations: { result: string }[] } };
  assert.equal(run.status, "completed");
  assert.equal(run.outcome.evaluations[0]?.result, "satisfied");
  assert.equal(graderAttempts, 2);
  const charges = await generationCharges(apiKey, 3);
  const agentCharge = charges.find((row) => Math.abs(row.amountUsd) === outcomeCosts.get("gen-agent"));
  assert.ok(agentCharge && agentCharge.refId.startsWith(`cost:${agent.id}:${run.id}:`));
  const byRef = new Map(charges.map((row) => [row.refId, Math.abs(row.amountUsd)]));
  assert.equal(charges.length, 3);
  assert.equal(byRef.get(`${agentCharge.refId}:1`), outcomeCosts.get("gen-grader-1"));
  assert.equal(byRef.get(`${agentCharge.refId}:2`), outcomeCosts.get("gen-grader-2"));
  for (const id of outcomeCosts.keys()) assert.equal(lookups[id], 1, id);
});

test("OpenRouter bills two discarded text loops and the answer from three generation receipts", async (t) => {
  const { tenant, origin } = await start();
  const { apiKey } = await tenant("runaway");
  const camel = new CamelRun({ baseUrl: origin, apiKey });
  t.after(() => camel.close());
  const agent = await camel.agents.upsert("runaway", { model: PRICED, builtins: [] });
  const run = await agent.run("case:runaway");
  assert.equal(run.text, "answer");
  assert.equal(runawayAttempts, 3);
  assert.equal(run.usage.outputTokens, 941 + 768 + 80);
  assert.doesNotMatch(JSON.stringify(await agent.history()), /oopsoops/);
  const retries = (await agent.events({ runId: run.id })).filter(e => e.type === "runaway.retry");
  assert.deepEqual(retries.map(e => [e.attempt, e.channel]), [[2, "text"], [3, "text"]]);
  const { responses, totals } = await agent.getRun(run.id, { include: "responses" });
  assert.equal(totals?.reconciles, true);
  assert.deepEqual(responses?.map(r => [r.responseId, r.outputTokens, r.costPending]), [
    ["gen-runaway-1", 941, true], ["gen-runaway-2", 768, true], ["gen-runaway-3", 80, true],
  ]);
  const charges = await generationCharges(apiKey, 3);
  assert.deepEqual(charges.map(row => row.amountUsd), [-0.17, -0.17, -0.17]);
  for (const i of [1, 2, 3]) assert.equal(lookups["gen-runaway-" + i], 1);
});

test("an image rejection and retry each settle once with any combination of inline and pending costs", async (t) => {
  const { tenant, origin } = await start();
  for (const first of ["lookup", "inline"]) for (const second of ["lookup", "inline"]) {
    const id = `image-${first}-${second}`;
    const { apiKey } = await tenant(id);
    const camel = new CamelRun({ baseUrl: origin, apiKey });
    t.after(() => camel.close());
    const repo = await camel.repos.create({ name: "images" });
    const path = "tiny.png";
    const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const { commit } = await camel.repos.write(repo.repoId, { puts: [{ path, base64 }] });
    const agent = await camel.agents.upsert(id, { model: "openrouter/openai/gpt-4o-mini", repoId: repo.repoId, builtins: [] });
    const run = await agent.run(`case:${id}`, { files: [{ path, commit, contentType: "image/png" }], throwOnError: false });
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    assert.equal(run.usage?.outputTokens, 160);
    const pending = Number(first === "lookup") + Number(second === "lookup");
    const charges = await generationCharges(apiKey, pending + Number(pending < 2));
    const settlements = charges.filter((r) => r.refId.startsWith("cost:"));
    assert.deepEqual(settlements.map((r) => Math.abs(r.amountUsd)), Array(pending).fill(0.17));
    assert.equal(lookups[id + "-original"] ?? 0, Number(first === "lookup"));
    assert.equal(lookups[id + "-retry"] ?? 0, Number(second === "lookup"));
    const time = calculateAgentTimeCostUsd(run.usage?.agentMs ?? 0);
    assert.equal(Number((run.usage!.costUsd - time).toFixed(8)), (2 - pending) * 0.23);
    const { responses, totals } = await agent.getRun(run.id, { include: "responses" });
    assert.deepEqual(responses?.map(r => [r.responseId, r.outputTokens, r.reasoningTokens, r.costUsd, r.costSource, r.costPending]), [
      [id + "-original", 80, 30, first === "lookup" ? 0 : 0.23, first === "lookup" ? undefined : "openrouter", first === "lookup" || undefined],
      [id + "-retry", 80, 10, second === "lookup" ? 0 : 0.23, second === "lookup" ? undefined : "openrouter", second === "lookup" || undefined],
    ]);
    assert.equal(totals?.reasoningTokens, 40);
    assert.equal(totals?.reconciles, true);
    assert.equal(totals?.costPending, pending ? true : undefined);
  }
});

for (const scenario of ["drop-compact", "dream-length", "dream-length-inline"]) {
  test(`OpenRouter settles ${scenario} once`, async (t) => {
    const { tenant, origin, call } = await start();
    const { apiKey: bearer } = await tenant(scenario);
    const camel = new CamelRun({ baseUrl: origin, apiKey: bearer });
    t.after(() => camel.close());
    await camel.agents.upsert(scenario, { model: "openrouter/deepseek/deepseek-v4.1-flash", builtins: ["files"] });
    const post = (path: string, body = {}) => call(`/v2/agents/${scenario}/${path}`, { method: "POST", bearer, body: JSON.stringify(body) });
    const messages = Array.from({ length: 6 }, (_, i) => ({
      seq: i + 1, role: i % 2 ? "assistant" : "user", content: { text: `case:${scenario} message ${i}` },
      runId: `r_${Math.floor(i / 2)}`, tokensEst: 10, createdAt: Date.now() - 10000 + i,
    }));
    const seed = await post("import-history", { messages });
    assert.equal(seed.status, 200, await seed.clone().text());
    const dream = scenario.startsWith("dream");
    const res = await post(dream ? "dream" : "compact");
    assert.equal(res.status, dream ? 502 : 200, await res.clone().text());
    if (dream) assert.match(await res.text(), /output token limit/);
    else assert.equal(compactionAttempts, 2);
    const charges = await generationCharges(bearer, 1);
    assert.deepEqual(charges.map((r) => Math.abs(r.amountUsd)), [scenario.endsWith("inline") ? 0.23 : 0.17]);
    if (!scenario.endsWith("inline")) assert.equal(lookups[dream ? "gen-dream" : "gen-drop-compact"], 1);
  });
}

test("run limits count pending generations and replace estimates with actual receipts before the next call", async (t) => {
  const { tenant, origin, call } = await start();
  const model = "openrouter/deepseek/deepseek-v4.1-flash";
  for (const path of ["agent", "stateless"]) for (const scenario of ["high", "low", "lag", "sum"]) {
    await t.test(`${path} ${scenario}`, async (t) => {
      const id = `spend-${path}-${scenario}`;
      const input = `case:${id}`;
      const { apiKey } = await tenant(id);
      const spendLimitUsd = scenario === "high" ? 0.10 : 0.05;
      const camel = new CamelRun({ baseUrl: origin, apiKey });
      t.after(() => camel.close());
      const tools = [{ name: "write", description: "write", url: "https://tools.example.com/write" }];
      const run = path === "agent"
        ? await (await camel.agents.upsert(id, { model, builtins: ["files"] })).run(input, { spendLimitUsd, throwOnError: false })
        : await (await call("/v2/runs", {
            method: "POST", bearer: apiKey, body: JSON.stringify({ input, model, tools, spendLimitUsd }),
          })).json() as { status: string; error?: { code: string }; usage: { costUsd: number; agentMs?: number } };
      assert.equal(run.status, scenario === "low" ? "completed" : "failed", JSON.stringify(run.error));
      if (scenario !== "low") {
        assert.ok(run.error && typeof run.error === "object");
        assert.equal(run.error.code, "spend_limit_exceeded");
      }
      assert.equal(spendCalls[id], scenario === "low" || scenario === "sum" ? 2 : 1);
      assert.equal(run.usage.costUsd, calculateAgentTimeCostUsd(run.usage.agentMs ?? 0), "separate generation excluded from run bill");
      const expected = scenario === "sum" ? [0.037, 0.037] : [scenario === "high" ? 0.17 : 0.037];
      const rows = await generationCharges(apiKey, expected.length);
      assert.deepEqual(rows.filter((r) => r.refId.startsWith("cost:")).map((r) => Math.abs(r.amountUsd)), expected);
      assert.equal(lookups[id], scenario === "lag" ? 2 : 1);
    });
  }
});

test("natural blank stops settle chimes and retry addressed messages once", async (t) => {
  const { tenant, origin } = await start();
  const { apiKey } = await tenant("blank");
  const camel = new CamelRun({ baseUrl: origin, apiKey });
  t.after(() => camel.close());
  for (const [key, prefix, calls] of [
    ["chime", "The speaker's display name is Lee. This is an unprompted chime. Their message:", 1],
    ["stock", "⟦bot⟧ Nobody asked you, but you may join in. If quiet, answer only: (skip)", 1],
    ["recover", "The speaker's display name is Lee. This is an addressed message. Their message: This is an unprompted chime.", 2],
    ["twice", "Please explain", 2],
  ] as const) await t.test(key, async () => {
    const agent = await camel.agents.upsert(key, { model: PRICED, builtins: [] });
    const run = await agent.run(`${prefix} case:blank-${key}`, { throwOnError: false, spendLimitUsd: 4 });
    assert.equal(blankCalls[key]?.length, calls);
    assert.equal(new Set(blankCalls[key]).size, 1);
    assert.equal(run.status, key === "twice" ? "failed" : "completed", JSON.stringify(run.error));
    if (key === "twice") {
      assert.ok(run.error && typeof run.error === "object");
      assert.equal(run.error.code, "model_error");
    } else assert.equal(run.text ?? "", key === "recover" ? "answer" : "");
    if (key === "recover") {
      assert.equal(lookups["gen-recover-1"], 1);
      assert.equal((await agent.history()).filter(m => m.role === "assistant").length, 1);
    }
    assert.equal(run.usage.outputTokens, 80 * calls);
    const { responses } = await agent.getRun(run.id, { include: "responses" });
    assert.deepEqual(responses?.map(r => r.responseId), Array.from({ length: calls }, (_, i) => `gen-${key}-${i + 1}`));
  });
});
