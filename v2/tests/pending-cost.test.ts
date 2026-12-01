/**
 * P4 end to end in workerd: a 0-priced/variable-priced OpenRouter model (openrouter/openrouter/auto) whose response
 * carries no usage.cost is never billed at a guess. TenantDO owes it, its alarm reads OpenRouter's generation record
 * and settles the exact cost once; repeated failures (or no generation id) leave it unresolved, which pauses that
 * model for the tenant (503 model_cost_unresolved) until an operator settles or clears it. OpenRouter is a stub behind
 * Miniflare's outbound service.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { CamelRun } from "../sdk/src/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ADMIN = "pending-cost-admin-secret";
const ROUTER = "openrouter/openrouter/auto";
const PRICED = "openrouter/meta/muse-ember";

function loadDirModules(dir: string) {
  const modules: Record<string, { type: "esm" | "wasm"; contents: string | Uint8Array<ArrayBuffer> }> = {};
  for (const entry of readdirSync(dir)) {
    if (entry.endsWith(".map") || entry === "README.md") continue;
    const full = join(dir, entry);
    if (entry.endsWith(".wasm")) {
      const buf = readFileSync(full);
      modules[entry] = { type: "wasm", contents: new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)) };
    } else if (entry.endsWith(".js") || entry.endsWith(".mjs")) {
      modules[entry] = { type: "esm", contents: readFileSync(full, "utf8") };
    }
  }
  return modules;
}

/** Generation lookups seen, by id; `gen-ok` lags once then answers, `gen-never` never does. */
const lookups: Record<string, number> = {};

function chatStream(prompt: string): Response {
  // The prompt says which case: its generation id (none for "case:noid"), and no usage.cost in any of them.
  const id = prompt.includes("case:noid") ? undefined : prompt.includes("case:never") ? "gen-never" : prompt.includes("case:ok") ? "gen-ok" : "gen-priced";
  const base = id ? { id } : {};
  const chunks = [
    { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "answer" } }] },
    { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } },
  ];
  return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

async function fakeOpenRouter(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.hostname !== "openrouter.ai") return new Response("not stubbed", { status: 599 });
  if (url.pathname === "/api/v1/chat/completions") {
    const body = (await request.json()) as { messages?: Array<{ content?: unknown }> };
    return chatStream(JSON.stringify(body.messages ?? []));
  }
  if (url.pathname === "/api/v1/generation") {
    const id = url.searchParams.get("id") ?? "";
    lookups[id] = (lookups[id] ?? 0) + 1;
    if (id === "gen-ok" && lookups[id] >= 2) return Response.json({ data: { id, total_cost: 0.0123 } });
    return new Response(JSON.stringify({ error: { message: "Generation not found" } }), { status: 404 });
  }
  if (url.pathname === "/api/v1/models") return Response.json({ data: [] });
  return new Response("not stubbed", { status: 599 });
}

let mf: Miniflare | undefined;
let dir: string | undefined;
test.after(async () => {
  await mf?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function start() {
  dir = mkdtempSync(join(tmpdir(), "camelrun-pending-cost-"));
  const out = join(dir, "worker");
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "-c", "worker/wrangler.jsonc", "--outdir", out], {
    cwd: ROOT, env: { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_LOG_PATH: join(ROOT, ".wrangler/logs") }, stdio: "pipe",
  });
  mf = new Miniflare({
    resourcePersistencePath: join(dir, "do"),
    workers: [{
      config: {
        name: "camelrun-worker-v2",
        compatibilityDate: "2026-03-24",
        compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
        manifest: { mainModule: "index.js", modules: loadDirModules(out) },
        exports: {
          TenantDO: { type: "durable-object", storage: "sqlite" },
          AgentDO: { type: "durable-object", storage: "sqlite" },
          VoiceCallDO: { type: "durable-object", storage: "sqlite" },
        },
        env: {
          ADMIN_SECRET: { type: "text", value: ADMIN },
          VAULT_SECRET: { type: "text", value: "pending-cost-vault-secret-32-bytes!!" },
          DEFAULT_MODEL: { type: "text", value: "mock/default" },
          OPENROUTER_API_KEY: { type: "text", value: "sk-or-platform-test" },
          PENDING_COST_RETRY_BASE_MS: { type: "text", value: "20" },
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
  return { call, tenant };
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

test("pending costs: read from OpenRouter afterwards, settled once, or unresolved and paused until an operator acts", async () => {
  const { call, tenant } = await start();
  type Pending = { refId: string; model: string; generationId: string | null; unresolvedAt: number | null };
  const pending = async (tenantId: string) =>
    ((await (await call(`/v2/admin/ops/account/pending-costs?tenantId=${encodeURIComponent(tenantId)}`, { admin: true })).json()) as { pendingCosts: Pending[] }).pendingCosts;
  const ledger = async (apiKey: string) =>
    ((await (await call("/v2/billing", { bearer: apiKey })).json()) as { recent: Array<{ refId: string; amountUsd: number }> }).recent;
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
  assert.deepEqual(await pending(b.tenantId), []);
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
