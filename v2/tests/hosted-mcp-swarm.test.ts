/**
 * Swarms over Hosted MCP (hosted-mcp-swarm.ts, lib/fan-out.ts, swarm/service.ts) and task control (task-control.ts),
 * through the real Worker, TenantDO, AgentDO and Swarm DOs with mock models:
 * - fan_out's MCP defaults (concurrency 10, a $5 budget, the camelrun/shell preset), its presets, its 250-item cap and
 *   schema errors,
 *   with nothing created on a refusal;
 * - task_status on swarm: handles (progress, a completion cursor that yields every item exactly once), task_result
 *   pagination and task_item;
 * - per-task notify on runs and swarms (signed with the account's notify secret, the account webhooks' HMAC format)
 *   and the swarm.completed account event;
 * - task_cancel and cancel_all, each touching only the calling account;
 * - readable 402/429 guidance.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import {
  FAN_OUT_MAX_ITEM_PROMPT_CHARS,
  FAN_OUT_DEFAULT_BUDGET_USD, FAN_OUT_DEFAULT_CONCURRENCY, FAN_OUT_DEFAULT_PRESET, FAN_OUT_MAX_ITEMS, FAN_OUT_PRESETS,
  fanOutSwarmInput, renderItemPrompt,
} from "../worker/src/lib/fan-out.ts";
import { errorGuidance } from "../worker/src/lib/mcp-errors.ts";
import { runNotifyEventId, runNotifyPayload, TASK_NOTIFY_JSON_MAX } from "../worker/src/lib/task-notify.ts";
import { assertMayRunDefinitionWorkers } from "../worker/src/swarm/definition-access.ts";
import type { AuthContext } from "../worker/src/types.ts";

const ADMIN_SECRET = "test-admin-secret-mcp-swarm";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("fan_out core mapping (lib/fan-out.ts)", () => {
  it("applies the MCP defaults: concurrency 10, a $5 budget, the shell preset, no wait", () => {
    const { input, budgetUsd, concurrency, preset } = fanOutSwarmInput({ prompt: "Profile {{item}}: pricing", items: ["Acme", { name: "Beta" }] });
    assert.equal(concurrency, FAN_OUT_DEFAULT_CONCURRENCY);
    assert.equal(concurrency, 10);
    assert.equal(budgetUsd, FAN_OUT_DEFAULT_BUDGET_USD);
    assert.equal(input.spendLimitUsd, 5);
    assert.equal(input.concurrency, 10);
    assert.equal(input.wait, false);
    assert.equal(preset, "camelrun/shell");
    assert.equal(FAN_OUT_DEFAULT_PRESET, "camelrun/shell");
    const target = input.target as { config: { builtins: string[]; model?: string; instructions: string } };
    // dogfood-1: a default worker must be able to run the item's commands, and keep its web tools.
    assert.deepEqual(target.config.builtins, ["bash", "files", "web_search", "web_fetch"]);
    assert.match(target.config.instructions, /never push/);
    assert.equal(target.config.model, undefined, "no model: the account default");
    assert.deepEqual(input.metadata, { source: "fan_out", preset: "camelrun/shell" });
    assert.deepEqual(input.items, [{ prompt: "Profile Acme: pricing" }, { prompt: "Profile {\"name\":\"Beta\"}: pricing" }]);
  });

  it("presets: shell (default), research and plain; the limits apply to each", () => {
    assert.deepEqual(Object.keys(FAN_OUT_PRESETS).sort(), ["camelrun/plain", "camelrun/research", "camelrun/shell"]);
    const builtins = (preset: string) => (fanOutSwarmInput({ prompt: "x", items: ["a"], preset }).input.target as { config: { builtins: string[] } }).config.builtins;
    assert.deepEqual(builtins("research"), ["web_search", "web_fetch"], "research stays web-only (no sandbox)");
    assert.deepEqual(builtins("camelrun/plain"), []);
    assert.deepEqual(builtins("shell"), ["bash", "files", "web_search", "web_fetch"]);
    // A worker gets no credential from fan_out: an inline config with no credentials, sandbox env or network override.
    const cfg = (fanOutSwarmInput({ prompt: "x", items: ["a"] }).input.target as { config: Record<string, unknown> }).config;
    assert.deepEqual(Object.keys(cfg).sort(), ["builtins", "instructions"]);
    for (const preset of Object.keys(FAN_OUT_PRESETS)) {
      const { input, budgetUsd, concurrency } = fanOutSwarmInput({ prompt: "x", items: ["a", "b"], preset, itemBudgetUsd: 0.05 });
      assert.equal(budgetUsd, 5, preset);
      assert.equal(input.spendLimitUsd, 5, preset);
      assert.equal(input.itemSpendLimitUsd, 0.05, preset);
      assert.equal(concurrency, 10, preset);
      assert.throws(() => fanOutSwarmInput({ prompt: "x", items: ["a"], preset, budgetUsd: 51 }), /at most 50/);
    }
  });

  it("maps requestId, itemBudgetUsd, outputSchema, notify, definition and model", () => {
    const { input } = fanOutSwarmInput({
      prompt: "x", inputs: ["a"], definition: "my-worker", model: "mock/echo", budgetUsd: 2, itemBudgetUsd: 0.5, concurrency: 3,
      outputSchema: { type: "object" }, notify: { webhook: "https://hooks.example.com/a" }, requestId: "req-1",
    });
    assert.deepEqual(input.target, { definition: "my-worker", model: "mock/echo" });
    assert.equal(input.idempotencyKey, "req-1");
    assert.equal(input.itemSpendLimitUsd, 0.5);
    assert.equal(input.concurrency, 3);
    assert.deepEqual(input.outputSchema, { type: "object" });
    assert.deepEqual(input.notify, { webhook: "https://hooks.example.com/a" });
    assert.deepEqual(input.items, [{ prompt: "x\n\na" }], "no {{item}}: the item is appended");
  });

  it("refuses what it cannot do, by name", () => {
    const err = (fn: () => unknown, re: RegExp) => assert.throws(fn, (e: Error) => re.test(e.message));
    err(() => fanOutSwarmInput({ prompt: "x", items: Array.from({ length: FAN_OUT_MAX_ITEMS + 1 }, (_, i) => i) }), /at most 250 items/);
    err(() => fanOutSwarmInput({ prompt: "x", items: ["a"], inputs: ["b"] }), /not both/);
    err(() => fanOutSwarmInput({ prompt: "x", items: [] }), /non-empty/);
    err(() => fanOutSwarmInput({ prompt: "x", items: ["ok", ""] }), /items\[1\] is empty/);
    assert.equal(fanOutSwarmInput({ prompt: "x", items: ["a"] }).input.repo, undefined);
    const withRepo = fanOutSwarmInput({ prompt: "Check {{item}}", items: ["src/a.ts"], repo: "acme/app" });
    assert.equal(withRepo.input.repo, "acme/app");
    const withRepoInstr = (withRepo.input.target as { config: { instructions: string } }).config.instructions;
    assert.match(withRepoInstr, /\/workspace/);
    assert.match(withRepoInstr, /no \.git/);
    const withObjRepo = fanOutSwarmInput({ prompt: "Check {{item}}", items: ["b"], repo: { id: "repo_abcd1234", ref: "main" } });
    assert.deepEqual(withObjRepo.input.repo, { id: "repo_abcd1234", ref: "main" });
    err(() => fanOutSwarmInput({ prompt: "x", items: ["a"], preset: "coder" }), /camelrun\/shell.*delegate_task/);
    // Own keys only: an Object.prototype member is an unknown preset (404), not a crash.
    for (const preset of ["toString", "__proto__", "constructor"]) err(() => fanOutSwarmInput({ prompt: "x", items: ["a"], preset }), /Unknown fan_out preset/);
    err(() => fanOutSwarmInput({ prompt: "x", items: ["a"], preset: "nope" }), /Unknown fan_out preset/);
    err(() => fanOutSwarmInput({ prompt: "x", items: ["a"], budgetUsd: 51 }), /at most 50/);
    err(() => fanOutSwarmInput({ prompt: "x", items: ["a"], budgetUsd: 1, itemBudgetUsd: 2 }), /at most budgetUsd/);
    err(() => fanOutSwarmInput({ prompt: "x", items: ["a"], concurrency: 101 }), /1 to 100/);
    // A template repeating {{item}} cannot blow up memory: lengths are checked before any prompt is built.
    err(() => fanOutSwarmInput({ prompt: "{{item}}".repeat(10_000), items: ["x".repeat(1_000)] }), /at most 200000 per item/);
    err(() => fanOutSwarmInput({ prompt: "{{item}}", items: Array.from({ length: 250 }, () => "y".repeat(20_000)) }), /at most 4000000 per fan_out/);
    assert.equal((fanOutSwarmInput({ prompt: "x", items: ["a"], model: "   " }).input.target as { config: { model?: string } }).config.model, undefined);
    assert.equal(fanOutSwarmInput({ prompt: "x", items: Array.from({ length: 250 }, (_, i) => i) }).input.items.length, 250);
    assert.equal(renderItemPrompt("{{item}} and {{item}}", 7), "7 and 7");
    // Items are literal: no $-replacement patterns (which would also grow a prompt past its checked length).
    for (const item of ["$$", "$&", "$`", "$'", "costs $5 $$PID"]) assert.equal(renderItemPrompt("[{{item}}]", item), `[${item}]`);
    const sneaky = "$`".repeat(50_000);
    assert.equal(renderItemPrompt("a".repeat(1_000) + "{{item}}", sneaky).length, 1_000 + sneaky.length);
    err(() => fanOutSwarmInput({ prompt: "a".repeat(90_000) + "{{item}}".repeat(100), items: ["$`".repeat(1_000)] }),
      new RegExp(`at most ${FAN_OUT_MAX_ITEM_PROMPT_CHARS} per item`));
  });

  it("run notifications: one event id per input, the input's details, bounded output", () => {
    const data = { inputId: "inp_1", kind: "question", prompt: { question: "Which branch?" } };
    assert.equal(runNotifyEventId("run_a", "task.input_required", data), "evt_task_run_a_input_required_inp_1");
    assert.equal(runNotifyEventId("run_a", "task.input_required", { ...data, inputId: "inp_2" }), "evt_task_run_a_input_required_inp_2");
    assert.equal(runNotifyEventId("run_a", "task.completed", data), "evt_task_run_a_completed");
    const paused = runNotifyPayload({ agentId: "agt_1", agentKey: "k", runId: "run_a", eventType: "task.input_required", data });
    assert.deepEqual(paused.input, { inputId: "inp_1", kind: "question", prompt: { question: "Which branch?" } });
    assert.equal(paused.taskId, "run:k:run_a");
    const big = runNotifyPayload({ agentId: "agt_1", agentKey: "k", runId: "run_a", eventType: "task.completed",
      data: { text: "t".repeat(5_000), output: { blob: "o".repeat(TASK_NOTIFY_JSON_MAX) } } });
    assert.equal(big.output, undefined);
    assert.equal(big.outputTruncated, true);
    assert.equal((big.text as string).length, 2_000);
  });

  it("runs workers from a credential-bearing definition only for a key with a credential scope", () => {
    const withCreds = { credentials: [{ credential: "stripe" }] };
    const key = (scopes: string[], extra: Partial<AuthContext> = {}): AuthContext => ({ kind: "tenant", tenantId: "t", scopes, ...extra });
    const denied = (auth: AuthContext) => assert.throws(() => assertMayRunDefinitionWorkers(auth, "d", withCreds), (e: { status?: number }) => e.status === 403);
    denied({ kind: "oauth", tenantId: "t", scopes: ["agents", "mcp"] });
    denied(key(["agent:run", "mcp"]));
    denied(key(["member"], { memberGrant: true }));
    denied({ kind: "agent", tenantId: "t", agentId: "a", scopes: ["agent:run"] });
    assertMayRunDefinitionWorkers(key(["*"]), "d", withCreds);
    assertMayRunDefinitionWorkers(key(["agent:run", "credential:read"]), "d", withCreds);
    // A definition without credentials: any caller that may run.
    assertMayRunDefinitionWorkers({ kind: "oauth", tenantId: "t", scopes: ["agents"] }, "d", {});
    assertMayRunDefinitionWorkers(key(["member"], { memberGrant: true }), "d", { credentials: [] });
  });

  it("explains 402 and 429 refusals", () => {
    assert.match(errorGuidance({ status: 402, code: "insufficient_credits" }), /out of credit.*add credit/);
    assert.match(errorGuidance({ status: 402, code: "monthly_cap_exceeded" }), /monthly spending cap/);
    assert.match(errorGuidance({ status: 429, code: "concurrency_limit_exceeded", retryAfterSeconds: 4.2 }), /Retry in about 5 s.*lower concurrency/);
    assert.match(errorGuidance({ status: 429, code: "rate_limited" }), /Retry later/);
    assert.equal(errorGuidance({ status: 404, code: "agent_not_found" }), "");
  });
});

interface Received { path: string; headers: IncomingHttpHeaders; body: string }

describe("swarms and task control over Hosted MCP", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let base: string;
  let key: string;
  let otherKey: string;
  let hookServer: ReturnType<typeof createServer>;
  let hookBase: string;
  const received: Received[] = [];
  let rpcId = 1;

  async function api(method: string, path: string, body?: unknown, auth: string = key): Promise<{ status: number; json: Record<string, any>; text: string }> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${auth}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  }

  async function rpc(method: string, params: Record<string, unknown>, auth: string = key): Promise<Record<string, any>> {
    const res = await fetch(`${base}/v2/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${auth}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
    });
    const raw = await res.text();
    const line = raw.includes("data:") ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).find((l) => l.includes("\"result\"") || l.includes("\"error\"")) ?? "{}" : raw;
    return JSON.parse(line);
  }

  async function call(name: string, args: Record<string, unknown>, auth: string = key): Promise<{ isError: boolean; text: string; json: Record<string, any> }> {
    const msg = await rpc("tools/call", { name, arguments: args }, auth);
    const text = msg.result?.content?.[0]?.text ?? JSON.stringify(msg.error ?? msg);
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text);
    } catch {}
    return { isError: Boolean(msg.result?.isError) || Boolean(msg.error), text, json };
  }

  async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 30_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const v = await fn();
      if (v) return v;
      await sleep(50);
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  async function swarmCount(auth: string = key): Promise<number> {
    return ((await api("GET", "/v2/swarms?limit=100", undefined, auth)).json.swarms ?? []).length;
  }

  before(async () => {
    hookServer = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push({ path: req.url ?? "", headers: req.headers, body });
        if (req.url?.startsWith("/redirect")) {
          res.writeHead(302, { location: `${hookBase}/redirected` }).end();
          return;
        }
        res.writeHead(req.url?.startsWith("/fail") ? 500 : req.url?.startsWith("/bad") ? 400 : 200).end("ok");
      });
    });
    await new Promise<void>((r) => hookServer.listen(0, "127.0.0.1", () => r()));
    const addr = hookServer.address();
    hookBase = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-mcp-swarm-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-mcp-swarm-test",
      main: fileURLToPath(new URL("./fixtures/worker-with-codemode.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "", DEFAULT_MODEL: "mock/default" },
      r2_buckets: [
        { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" },
        { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" },
      ],
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
          { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
        ],
      },
      workflows: [{ name: "mcp-swarm-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
        { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }));
    const port = await getFreePort();
    worker = await unstable_startWorker({ config: configPath, dev: { persist: false, server: { hostname: "127.0.0.1", port }, logLevel: "none" } });
    base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 150; i++) {
      if ((await fetch(`${base}/healthz`).catch(() => null))?.ok) break;
      await sleep(100);
    }
    key = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "mcp-swarm", initialCreditsUsd: 10 })).apiKey;
    otherKey = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "mcp-swarm-b", initialCreditsUsd: 10 })).apiKey;
  });

  after(async () => {
    await worker?.dispose();
    await new Promise<void>((r) => hookServer?.close(() => r()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("lists the swarm and task tools with their caps", async () => {
    const list = await rpc("tools/list", {});
    const byName = new Map((list.result.tools as Array<{ name: string; inputSchema: Record<string, any>; description: string }>).map((t) => [t.name, t]));
    for (const name of ["fan_out", "task_status", "task_result", "task_item", "task_cancel", "cancel_all"]) assert.ok(byName.has(name), name);
    const fanOut = byName.get("fan_out")!;
    const { branch, collect, collectTo } = fanOut.inputSchema.properties;
    assert.equal(branch.type, "string");
    assert.match(branch.description, /none/);
    assert.equal(collect.type, "array");
    assert.equal(collect.items.type, "string");
    assert.equal(collectTo.type, "string");
    assert.equal(fanOut.inputSchema.properties.items.maxItems, 250);
    assert.equal(fanOut.inputSchema.properties.concurrency.maximum, 100);
    assert.deepEqual(fanOut.inputSchema.required, ["prompt"]);
    assert.match(fanOut.description, /default \$5/);
    // Every preset, each with when to use it; the default named.
    for (const slug of ["camelrun/shell", "camelrun/research", "camelrun/plain"]) assert.match(fanOut.description, new RegExp(`${slug} \\(`), slug);
    assert.match(fanOut.description, /camelrun\/shell \(the default: bash/);
    assert.match(fanOut.inputSchema.properties.preset.description, /default camelrun\/shell/);
    const init = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.match(String(init.result?.instructions ?? ""), /preset camelrun\/shell by default.*camelrun\/research is web-only/);
    assert.deepEqual(byName.get("cancel_all")!.inputSchema.required, ["confirm"]);
    assert.match(byName.get("task_status")!.description, /swarm:<id>/);
  });

  it("refuses bad fan_out input with readable errors and creates nothing", async () => {
    const before = await swarmCount();
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ prompt: "x", items: Array.from({ length: 251 }, (_, i) => `i${i}`) }, /250|too_big|Too big/i],
      [{ prompt: "x" }, /items must be a non-empty array/],
      [{ prompt: "x", items: ["a"], inputs: ["b"] }, /not both/],
      [{ prompt: "x", items: ["a"], budgetUsd: 0 }, /budgetUsd|too_small|Too small/i],
      [{ prompt: "x", items: ["a"], concurrency: 101 }, /concurrency|too_big|Too big/i],
      [{ prompt: "x", items: ["a"], repo: "ghp_1234567890abcdef123456" }, /invalid_request|secret/i],
      [{ prompt: "x", items: ["a"], repo: { id: "repo_abcd", github: "acme/app" } }, /exactly one/i],
      [{ prompt: "x", items: ["a"], notify: { webhook: "https://169.254.169.254/x" } }, /invalid_webhook_url/],
      [{ prompt: "x", items: ["a"], definition: "missing-def" }, /definition_not_found/],
    ];
    for (const [args, re] of cases) {
      const res = await call("fan_out", args);
      assert.ok(res.isError, `${JSON.stringify(args).slice(0, 80)} was accepted`);
      assert.match(res.text, re);
    }
    assert.equal(await swarmCount(), before, "a refused fan_out created a swarm");
  });

  it("fan_out runs with the MCP defaults; task_status's cursor yields every item once; task_result pages; task_item is full", async () => {
    const items = Array.from({ length: 12 }, (_, i) => `item-${i}`);
    const res = await call("fan_out", { prompt: "Echo {{item}} please", items, preset: "plain", model: "mock/echo", requestId: "fan-1" });
    assert.ok(!res.isError, res.text);
    const out = res.json;
    assert.match(out.taskId, /^swarm:swm_/);
    assert.equal(out.concurrency, 10);
    assert.equal(out.budgetUsd, 5);
    assert.equal(out.progress.total, 12);
    assert.equal(out.preset, "camelrun/plain");
    const swarmId = out.taskId.slice("swarm:".length);
    const rest = await api("GET", `/v2/swarms/${swarmId}?includeItems=false`);
    assert.equal(rest.json.concurrency, 10);
    assert.equal(rest.json.spendLimitUsd, 5);

    // The same requestId returns the same swarm.
    const again = await call("fan_out", { prompt: "Echo {{item}} please", items, preset: "plain", model: "mock/echo", requestId: "fan-1" });
    assert.equal(again.json.taskId, out.taskId);
    assert.equal(again.json.retried, true);

    const seen = new Map<number, number>();
    for (const it of out.newItems ?? []) seen.set(it.index, (seen.get(it.index) ?? 0) + 1);
    let cursor: number = out.cursor;
    let status = out.status;
    for (let i = 0; i < 40 && (status === "running" || (seen.size < 12)); i++) {
      const st = await call("task_status", { taskId: out.taskId, cursor, waitSeconds: 3 });
      assert.ok(!st.isError, st.text);
      for (const it of st.json.newItems) seen.set(it.index, (seen.get(it.index) ?? 0) + 1);
      assert.ok(st.text.indexOf('"cursor"') < st.text.indexOf('"newItems"'), "cursor comes before newItems");
      assert.ok(st.json.cursor >= cursor, "the cursor never goes back");
      cursor = st.json.cursor;
      status = st.json.status;
      assert.ok(st.json.progress.total === 12 && typeof st.json.progress.costUsd === "number");
      if (status === "running") assert.equal(typeof st.json.nextPollSeconds, "number");
    }
    assert.equal(status, "completed");
    assert.deepEqual([...seen.keys()].sort((a, b) => a - b), Array.from({ length: 12 }, (_, i) => i));
    assert.ok([...seen.values()].every((n) => n === 1), "an item came twice");
    const done = await call("task_status", { taskId: out.taskId, cursor, waitSeconds: 0 });
    assert.equal(done.json.state, "done");
    assert.deepEqual(done.json.newItems, []);
    assert.equal(done.json.progress.done, 12);
    assert.match(done.json.hint, /task_result/);

    const pages: number[][] = [];
    let next: number | null = 0;
    while (next !== null) {
      const page = await call("task_result", { taskId: out.taskId, cursor: next, limit: 5 });
      assert.ok(!page.isError, page.text);
      pages.push(page.json.items.map((r: { index: number }) => r.index));
      assert.equal(page.json.workerNote, undefined);
      assert.ok(page.text.indexOf('"nextCursor"') < page.text.indexOf('"items"'), "nextCursor comes before items");
      for (const row of page.json.items) {
        assert.equal(row.status, "completed");
        assert.ok(row.summary.length <= 400);
        assert.equal(typeof row.costUsd, "number");
      }
      next = page.json.nextCursor;
    }
    assert.deepEqual(pages, [[0, 1, 2, 3, 4], [5, 6, 7, 8, 9], [10, 11]]);

    assert.equal(out.workerNote, undefined);
    assert.equal(done.json.workerNote, undefined);

    const item = await call("task_item", { taskId: out.taskId, index: 3 });
    assert.ok(!item.isError, item.text);
    assert.deepEqual(Object.keys(item.json).slice(0, 3), ["taskId", "index", "status"]);
    assert.equal(item.json.index, 3);
    assert.match(item.json.text, /item-3/);
    assert.ok(item.json.runId && item.json.usage);
    const missing = await call("task_item", { taskId: out.taskId, index: 99 });
    assert.ok(missing.isError);
    assert.match(missing.text, /swarm_item_not_found/);
  });

  it("task_item bounds oversized items under 40 KB with taskId/index/status first and truncated hints", async () => {
    const bigRes = await call("fan_out", {
      prompt: `{{item}} ${"q".repeat(55_000)}`, items: ["p0"], preset: "research", model: "mock/echo", waitSeconds: 30,
    });
    assert.ok(!bigRes.isError, bigRes.text);
    assert.equal(bigRes.json.workerNote, undefined);
    let bigSt = bigRes.json;
    for (let i = 0; i < 20 && bigSt.status === "running"; i++) {
      bigSt = (await call("task_status", { taskId: bigRes.json.taskId, waitSeconds: 5 })).json;
    }
    assert.equal(bigSt.status, "completed");
    assert.equal(bigSt.workerNote, undefined);
    const bounded = await call("task_item", { taskId: bigRes.json.taskId, index: 0 });
    assert.ok(!bounded.isError, bounded.text);
    assert.ok(Buffer.byteLength(bounded.text) <= 40_000, `task_item reply was ${Buffer.byteLength(bounded.text)} bytes`);
    assert.deepEqual(Object.keys(bounded.json).slice(0, 3), ["taskId", "index", "status"]);
    assert.equal(bounded.json.filesChangedCount, 0);
    assert.match(bounded.json.truncated.text, new RegExp(`GET /v2/swarms/${bigRes.json.swarmId}/items/0`));
  });

  it("the default shell preset runs a worker that never uses its shell to completion, with no note and no repository", async () => {
    const reposBefore = (await api("GET", "/v2/repos")).json.repos.length;
    const res = await call("fan_out", { prompt: "Echo {{item}}", items: ["one", "two"], model: "mock/echo", waitSeconds: 30 });
    assert.ok(!res.isError, res.text);
    assert.equal(res.json.preset, "camelrun/shell");
    assert.equal(res.json.workerNote, undefined);
    let st = res.json;
    for (let i = 0; i < 20 && st.status === "running"; i++) st = (await call("task_status", { taskId: res.json.taskId, waitSeconds: 5 })).json;
    assert.equal(st.status, "completed", JSON.stringify(st));
    assert.equal(st.progress.completed, 2);
    // No run-start workspace for swarm workers (provisionRepoEarly): nothing created, so nothing to leak or clean up.
    assert.equal((await api("GET", "/v2/repos")).json.repos.length, reposBefore);
  });

  it("notify: a swarm and a run each POST one signed task event; account webhooks get swarm.completed", async () => {
    const secret = (await api("GET", "/v2/webhooks/notify-secret")).json.secret as string;
    assert.match(secret, /^whsec_/);
    assert.equal((await api("GET", "/v2/webhooks/notify-secret")).json.secret, secret, "stable until rotated");
    // Each account has its own secret: another account's key reads its own, never this one.
    assert.notEqual((await api("GET", "/v2/webhooks/notify-secret", undefined, otherKey)).json.secret, secret);
    const hook = await api("POST", "/v2/webhooks", { url: `${hookBase}/account`, events: ["swarm.completed"] });
    assert.ok(hook.status === 201 || hook.status === 200, hook.text);

    const verify = (r: Received) => {
      const sig = String(r.headers["x-camelrun-signature"]);
      const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sig);
      assert.ok(m, sig);
      const expected = createHmac("sha256", secret).update(`${m![1]}.${r.body}`).digest("hex");
      assert.equal(m![2], expected, "signed with the notify secret");
    };

    const res = await call("fan_out", {
      prompt: "{{item}}", items: ["a", "b", "c"], preset: "plain", model: "mock/echo", notify: { webhook: `${hookBase}/swarm-done` }, waitSeconds: 20,
    });
    assert.ok(!res.isError, res.text);
    assert.equal(res.json.notify, "webhook");
    assert.ok(!res.text.includes(`${hookBase}/swarm-done`), "the notify URL is not echoed");
    const swarmHook = await waitFor("swarm notify", async () => received.find((r) => r.path === "/swarm-done"));
    verify(swarmHook);
    assert.equal(swarmHook.headers["x-camelrun-event"], "task.completed");
    const env = JSON.parse(swarmHook.body);
    assert.equal(env.type, "task.completed");
    assert.equal(env.data.taskId, res.json.taskId);
    assert.equal(env.data.progress.completed, 3);
    const account = await waitFor("swarm.completed", async () => received.find((r) => r.path === "/account" && JSON.parse(r.body).data?.taskId === res.json.taskId));
    assert.equal(account.headers["x-camelrun-event"], "swarm.completed");

    // A run (REST, the same core delegate_task uses): one task.completed with its handle.
    assert.ok([200, 201].includes((await api("PUT", "/v2/agents/notify-bot", { model: "mock/echo", builtins: [] })).status));
    const run = await api("POST", "/v2/agents/notify-bot/runs", { prompt: "hello notify", notify: { webhook: `${hookBase}/run-done` }, wait: true });
    assert.equal(run.status, 200, run.text);
    const runHook = await waitFor("run notify", async () => received.find((r) => r.path === "/run-done"));
    verify(runHook);
    const runEnv = JSON.parse(runHook.body);
    assert.equal(runEnv.type, "task.completed");
    assert.equal(runEnv.data.taskId, `run:notify-bot:${run.json.id}`);
    assert.match(runEnv.data.text, /hello notify/);
    await sleep(500);
    assert.equal(received.filter((r) => r.path === "/run-done").length, 1, "one delivery per event");
    const bad = await api("POST", "/v2/agents/notify-bot/runs", { prompt: "x", notify: { webhook: "http://10.0.0.1/x" } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error?.code ?? bad.json.code, "invalid_webhook_url");

    // A receiver's 5xx is retried (the same delivery id); any other 4xx is final.
    const failing = await api("POST", "/v2/agents/notify-bot/runs", { prompt: "retry me", notify: { webhook: `${hookBase}/fail` }, wait: true });
    assert.equal(failing.status, 200, failing.text);
    const retried = await waitFor("a retried delivery", async () => {
      const hits = received.filter((r) => r.path === "/fail");
      return hits.length >= 2 ? hits : undefined;
    }, 20_000);
    assert.equal(new Set(retried.map((r) => r.headers["x-camelrun-delivery"])).size, 1, "a retry is the same event");
    const refused = await api("POST", "/v2/agents/notify-bot/runs", { prompt: "refuse me", notify: { webhook: `${hookBase}/bad` }, wait: true });
    assert.equal(refused.status, 200, refused.text);
    await waitFor("the refused delivery", async () => received.some((r) => r.path === "/bad"));
    // A redirect is refused and not followed or retried.
    const redirected = await api("POST", "/v2/agents/notify-bot/runs", { prompt: "redirect me", notify: { webhook: `${hookBase}/redirect` }, wait: true });
    assert.equal(redirected.status, 200, redirected.text);
    await waitFor("the redirected delivery", async () => received.some((r) => r.path === "/redirect"));
    // Both paths have now received a request. Observe both for the full retry window.
    await sleep(6_000);
    assert.equal(received.filter((r) => r.path === "/bad").length, 1, "a 400 is not retried");
    assert.equal(received.filter((r) => r.path === "/redirect").length, 1, "a redirect is not retried");
    assert.equal(received.filter((r) => r.path === "/redirected").length, 0, "a redirect is not followed");
    // A stateless run has no task to notify about.
    const stateless = await api("POST", "/v2/runs", { model: "mock/echo", prompt: "x", notify: { webhook: `${hookBase}/x` } });
    assert.equal(stateless.status, 400, stateless.text);

    // Only the account's own key (or an admin's) reads the secret: not a narrower scoped key.
    const minted = await api("POST", "/v2/tokens", { name: "runner", scopes: ["agent:run", "agent:read", "mcp"] });
    assert.equal(minted.status, 201, minted.text);
    const scoped = String(minted.json.token ?? minted.json.apiKey ?? minted.json.key ?? "");
    assert.equal((await api("GET", "/v2/webhooks/notify-secret", undefined, scoped)).status, 403);
    assert.equal((await api("POST", "/v2/webhooks/notify-secret/rotate", undefined, scoped)).status, 403);
    // Nor an agent's own token.
    const holder = await api("PUT", "/v2/agents/token-holder", { model: "mock/echo", builtins: [] });
    const agentToken = String(holder.json.agentToken ?? "");
    assert.ok(agentToken, "the upsert returned an agent token");
    assert.equal((await api("GET", "/v2/webhooks/notify-secret", undefined, agentToken)).status, 403);
    assert.equal((await api("POST", "/v2/cancel-all", { confirm: true }, agentToken)).status, 403);

    // Rotation: a new secret, returned once to its owner.
    const rotated = (await api("POST", "/v2/webhooks/notify-secret/rotate")).json.secret;
    assert.ok(rotated && rotated !== secret);
  });

  it("a definition that attaches credentials runs as workers only for a key with a credential scope (MCP and REST)", async () => {
    const cred = await api("PUT", "/v2/credentials/swarm-cred", { value: `canary-${crypto.randomUUID()}`, envName: "SWARM_KEY", allowedHosts: ["api.example.com"] });
    assert.ok(cred.status === 200 || cred.status === 201, cred.text);
    const def = await api("PUT", "/v2/definitions/cred-workers", { model: "mock/echo", builtins: [], credentials: [{ credential: "swarm-cred" }] });
    assert.ok(def.status === 200 || def.status === 201, def.text);
    const mint = async (scopes: string[]) => {
      const res = await api("POST", "/v2/tokens", { name: scopes.join("+"), scopes });
      assert.equal(res.status, 201, res.text);
      return String(res.json.token ?? res.json.apiKey ?? res.json.key ?? "");
    };
    const runner = await mint(["agent:run", "agent:read", "mcp"]);
    const before = await swarmCount();
    const viaMcp = await call("fan_out", { prompt: "{{item}}", items: ["a"], definition: "cred-workers" }, runner);
    assert.ok(viaMcp.isError);
    assert.match(viaMcp.text, /403.*credential:read or credential:write/);
    const viaRest = await api("POST", "/v2/swarms", { target: { definition: "cred-workers" }, items: ["a"] }, runner);
    assert.equal(viaRest.status, 403, viaRest.text);
    assert.equal(await swarmCount(), before, "a refused swarm was created");
    const credRunner = await mint(["agent:run", "agent:read", "mcp", "credential:read"]);
    const allowed = await call("fan_out", { prompt: "[DELAY:2000] {{item}}", items: ["a"], definition: "cred-workers" }, credRunner);
    assert.ok(!allowed.isError, allowed.text);
    await call("task_cancel", { taskId: allowed.json.taskId });
  });

  it("an agent:run-only key starts work but does not read tasks; the budget stops new workers", async () => {
    const res = await api("POST", "/v2/tokens", { name: "run-only", scopes: ["agent:run", "mcp"] });
    assert.equal(res.status, 201, res.text);
    const runOnly = String(res.json.token ?? res.json.apiKey ?? res.json.key ?? "");
    const started = await call("fan_out", { prompt: "[COST:0.005] {{item}}", items: Array.from({ length: 8 }, (_, i) => `b${i}`), preset: "plain", model: "mock/echo", concurrency: 1, budgetUsd: 0.015 }, runOnly);
    assert.ok(!started.isError, started.text);
    for (const name of ["task_status", "task_result", "task_item"]) {
      const denied = await call(name, { taskId: started.json.taskId, ...(name === "task_item" ? { index: 0 } : {}), ...(name === "task_status" ? { waitSeconds: 0 } : {}) }, runOnly);
      assert.ok(denied.isError, `${name} with an agent:run-only key`);
    }
    const done = await waitFor("the budgeted swarm", async () => {
      const st = await call("task_status", { taskId: started.json.taskId, waitSeconds: 5 });
      return st.json.status !== "running" ? st.json : undefined;
    }, 60_000);
    assert.equal(done.status, "completed");
    assert.equal(done.budgetExceeded, true);
    assert.equal(done.progress.completed, 3);
    assert.equal(done.progress.skipped, 5);
  });

  it("task_result pages stay under the result cap: a long table is cut by size with an exact nextCursor", async () => {
    const res = await call("fan_out", { prompt: `{{item}} ${"z".repeat(600)}`, items: Array.from({ length: 160 }, (_, i) => `row-${i}`), preset: "plain", model: "mock/echo", concurrency: 50 });
    assert.ok(!res.isError, res.text);
    await waitFor("160 items", async () => (await call("task_status", { taskId: res.json.taskId, waitSeconds: 10 })).json.status === "completed", 120_000);
    const first = await call("task_result", { taskId: res.json.taskId, limit: 200 });
    assert.ok(!first.isError, first.text);
    assert.ok(first.text.length < 100_000, `page of ${first.text.length} chars`);
    const n = first.json.items.length;
    assert.ok(n > 0 && n < 160, `cut at ${n}`);
    assert.equal(first.json.nextCursor, n);
    const seen = first.json.items.map((r: { index: number }) => r.index);
    let next: number | null = first.json.nextCursor;
    while (next !== null) {
      const page = await call("task_result", { taskId: res.json.taskId, cursor: next, limit: 200 });
      assert.ok(page.text.length < 100_000);
      seen.push(...page.json.items.map((r: { index: number }) => r.index));
      next = page.json.nextCursor;
    }
    assert.deepEqual(seen, Array.from({ length: 160 }, (_, i) => i));
  });

  it("an account without credit gets a readable 402 and no swarm", async () => {
    const broke = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "mcp-swarm-broke", initialCreditsUsd: 0 })).apiKey;
    const res = await call("fan_out", { prompt: "{{item}}", items: ["a"], preset: "plain", model: "azure/gpt-6.2-sol" }, broke);
    assert.ok(res.isError, res.text);
    assert.match(res.text, /^402 \((insufficient_credits|monthly_cap_exceeded)\).*Nothing was started/s);
    assert.equal(await swarmCount(broke), 0);
  });

  it("idempotent retries: return the existing swarm without re-checking funding, converge under concurrency, never revive a deleted one", async () => {
    // (a) A $0 account's swarm on a mock model (no funding needed), retried with a body that would need funding: the
    // retry returns the existing swarm, waiting or not, and starts nothing new.
    const broke = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "mcp-swarm-retry", initialCreditsUsd: 0 })).apiKey;
    const first = await api("POST", "/v2/swarms", { target: { config: { model: "mock/echo", builtins: [] } }, items: ["r1", "r2"], idempotencyKey: "retry-k" }, broke);
    assert.equal(first.status, 202, first.text);
    const paid = { target: { config: { model: "azure/gpt-6.2-sol", builtins: [] } }, items: ["other"], idempotencyKey: "retry-k" };
    const again = await api("POST", "/v2/swarms", paid, broke);
    assert.ok(again.status === 200 || again.status === 202, again.text);
    assert.equal(again.json.id, first.json.id);
    assert.equal(again.json.items, undefined, "a non-waiting retry answers a summary, as the first call did");
    const waited = await api("POST", "/v2/swarms", { ...paid, wait: true }, broke);
    assert.equal(waited.status, 200, waited.text);
    assert.equal(waited.json.id, first.json.id);
    assert.equal(waited.json.status, "completed");
    assert.deepEqual(waited.json.items.map((i: { index: number }) => i.index), [0, 1], "the original items, not the retry's");
    assert.equal(await swarmCount(broke), 1);
    // Without the key, the same paid body is refused: the retry path was the only thing that let it through.
    assert.equal((await api("POST", "/v2/swarms", { ...paid, idempotencyKey: undefined }, broke)).status, 402);

    // (b) Concurrent creates with one key converge on one swarm, which stays indexed (listed and cancellable).
    const body = { target: { config: { model: "mock/echo", builtins: [] } }, items: Array.from({ length: 30 }, (_, i) => `c${i}`), idempotencyKey: "race-k" };
    const before = await swarmCount();
    const racers = await Promise.all(Array.from({ length: 6 }, () => api("POST", "/v2/swarms", body)));
    for (const r of racers) assert.ok(r.status === 200 || r.status === 202, r.text);
    const ids = new Set(racers.map((r) => r.json.id));
    assert.equal(ids.size, 1, `converged on ${[...ids].join(", ")}`);
    const [raceId] = [...ids];
    assert.equal(await swarmCount(), before + 1);
    assert.ok((await api("GET", "/v2/swarms?limit=100")).json.swarms.some((sw: { id: string }) => sw.id === raceId));
    assert.equal((await api("GET", `/v2/swarms/${raceId}?includeItems=false`)).json.progress.total, 30);

    // (c) A deleted swarm is never revived under its id: a retry with its key is a new, fully checked swarm.
    const doomed = await api("POST", "/v2/swarms", { target: { config: { model: "mock/echo", builtins: [] } }, items: ["d"], idempotencyKey: "deleted-k" });
    assert.equal(doomed.status, 202, doomed.text);
    assert.equal((await api("DELETE", `/v2/swarms/${doomed.json.id}`)).status, 200);
    const revived = await api("POST", "/v2/swarms", { target: { config: { model: "mock/echo", builtins: [] } }, items: ["d2"], idempotencyKey: "deleted-k", wait: true });
    assert.equal(revived.status, 200, revived.text);
    assert.notEqual(revived.json.id, doomed.json.id);
    assert.equal((await api("GET", `/v2/swarms/${doomed.json.id}`)).status, 404);
    assert.equal((await api("GET", `/v2/swarms/${revived.json.id}?includeItems=false`)).status, 200);
  });

  it("task_cancel stops one swarm or one run; a finished one is reported, not an error", async () => {
    const slow = await call("fan_out", { prompt: "[DELAY:3000] {{item}}", items: ["a", "b", "c", "d"], preset: "plain", model: "mock/echo", concurrency: 1, notify: { webhook: `${hookBase}/swarm-cancelled` } });
    assert.ok(!slow.isError, slow.text);
    const cancelled = await call("task_cancel", { taskId: slow.json.taskId });
    assert.ok(!cancelled.isError, cancelled.text);
    assert.equal(cancelled.json.cancelled, true);
    assert.equal(cancelled.json.status, "cancelled");
    const st = await call("task_status", { taskId: slow.json.taskId, waitSeconds: 0 });
    assert.equal(st.json.state, "cancelled");
    const cancelHook = await waitFor("task.cancelled", async () => received.find((r) => r.path === "/swarm-cancelled"));
    assert.equal(JSON.parse(cancelHook.body).type, "task.cancelled");
    assert.equal(JSON.parse(cancelHook.body).data.taskId, slow.json.taskId);

    assert.ok([200, 201].includes((await api("PUT", "/v2/agents/cancel-bot", { model: "mock/echo", builtins: [] })).status));
    const started = await call("send_message", { agent: "cancel-bot", message: "[DELAY:8000] long", wait: false });
    assert.ok(!started.isError, started.text);
    const runCancel = await call("task_cancel", { taskId: started.json.taskId });
    assert.ok(!runCancel.isError, runCancel.text);
    assert.equal(runCancel.json.status, "cancelled");
    const again = await call("task_cancel", { taskId: started.json.taskId });
    assert.ok(!again.isError, again.text);
    assert.equal(again.json.status, "cancelled");
  });

  it("cancel_all needs confirm: true and stops only the calling account's work; other accounts cannot see or cancel its tasks", async () => {
    assert.ok([200, 201].includes((await api("PUT", "/v2/agents/busy-bot", { model: "mock/echo", builtins: [] })).status));
    const swarm = await call("fan_out", { prompt: "[DELAY:4000] {{item}}", items: ["a", "b", "c"], preset: "plain", model: "mock/echo", concurrency: 1 });
    assert.ok(!swarm.isError, swarm.text);
    const run = await call("send_message", { agent: "busy-bot", message: "[DELAY:10000] busy", wait: false });
    assert.ok(!run.isError, run.text);
    await waitFor("run running", async () => (await call("task_status", { taskId: run.json.taskId, waitSeconds: 0 })).json.status === "running");

    // Another account sees none of it.
    for (const name of ["task_status", "task_result", "task_cancel", "task_item"]) {
      const res = await call(name, { taskId: swarm.json.taskId, ...(name === "task_status" ? { waitSeconds: 0 } : name === "task_item" ? { index: 0 } : {}) }, otherKey);
      assert.ok(res.isError, `${name} from another account`);
      assert.match(res.text, /swarm_not_found/);
    }
    const otherRun = await call("task_cancel", { taskId: run.json.taskId }, otherKey);
    assert.ok(otherRun.isError);
    assert.match(otherRun.text, /agent_not_found/);
    const noConfirm = await call("cancel_all", { confirm: false });
    assert.ok(noConfirm.isError);
    assert.match(noConfirm.text, /confirmation_required.*Nothing was stopped/);
    const restNoConfirm = await api("POST", "/v2/cancel-all", {});
    assert.equal(restNoConfirm.status, 400);
    // A read-only key may follow tasks but neither start nor stop them.
    const reader = await api("POST", "/v2/tokens", { name: "reader", scopes: ["agent:read", "mcp"] });
    assert.equal(reader.status, 201, reader.text);
    const readKey = String(reader.json.token ?? reader.json.apiKey ?? reader.json.key ?? "");
    assert.equal((await call("task_status", { taskId: swarm.json.taskId, waitSeconds: 0 }, readKey)).json.status, "running");
    for (const [name, args] of [
      ["fan_out", { prompt: "x", items: ["a"], preset: "plain", model: "mock/echo" }],
      ["task_cancel", { taskId: swarm.json.taskId }],
      ["cancel_all", { confirm: true }],
    ] as const) {
      const res = await call(name, args, readKey);
      assert.ok(res.isError, `${name} with a read-only key`);
      assert.match(res.text, /403|forbidden|scope/i);
    }
    assert.equal((await api("POST", "/v2/cancel-all", { confirm: true }, readKey)).status, 403);
    const otherAll = await call("cancel_all", { confirm: true }, otherKey);
    assert.ok(!otherAll.isError, otherAll.text);
    assert.deepEqual(otherAll.json.swarmsCancelled, []);
    assert.equal(otherAll.json.runsCancelled, 0);
    assert.equal((await call("task_status", { taskId: swarm.json.taskId, waitSeconds: 0 })).json.status, "running");
    assert.equal((await call("task_status", { taskId: run.json.taskId, waitSeconds: 0 })).json.status, "running");

    const all = await call("cancel_all", { confirm: true });
    assert.ok(!all.isError, all.text);
    assert.ok(all.json.swarmsCancelled.includes(swarm.json.taskId.slice("swarm:".length)), all.text);
    assert.ok(all.json.agentsStopped.some((a: { key: string }) => a.key === "busy-bot"), all.text);
    assert.ok(all.json.runsCancelled >= 1);
    assert.deepEqual(all.json.failures, []);
    assert.equal((await call("task_status", { taskId: swarm.json.taskId, waitSeconds: 0 })).json.status, "cancelled");
    assert.equal((await call("task_status", { taskId: run.json.taskId, waitSeconds: 0 })).json.status, "cancelled");

    // The cursor continues after the agents a call reached; stateless runs (srun_* leases) are not agents to stop.
    const again = await call("send_message", { agent: "busy-bot", message: "[DELAY:10000] busy again", wait: false });
    await waitFor("run running", async () => (await call("task_status", { taskId: again.json.taskId, waitSeconds: 0 })).json.status === "running");
    const stateless = fetch(`${base}/v2/runs`, {
      method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/echo", prompt: "[DELAY:4000] stateless" }),
    }).then((r) => r.text()).catch(() => "");
    await sleep(500);
    const past = await api("POST", "/v2/cancel-all", { confirm: true, cursor: "~" });
    assert.equal(past.status, 200, past.text);
    assert.deepEqual(past.json.agentsStopped, []);
    assert.equal((await call("task_status", { taskId: again.json.taskId, waitSeconds: 0 })).json.status, "running");
    const now = await call("cancel_all", { confirm: true, cursor: null });
    assert.ok(!now.isError, now.text);
    assert.ok(now.json.agentsStopped.every((a: { id: string }) => !a.id.startsWith("srun_")), now.text);
    assert.deepEqual(now.json.failures, []);
    assert.equal((await call("task_status", { taskId: again.json.taskId, waitSeconds: 0 })).json.status, "cancelled");
    await stateless;
  });

  it("fan_out collects from a shared definition only with repo:write and returns paths in both task views", async () => {
    const repo = await api("POST", "/v2/repos", { name: "mcp-collect" });
    assert.equal(repo.status, 201, repo.text);
    const repoId = repo.json.repoId;
    const def = await api("PUT", "/v2/definitions/collector", { model: "mock/default", builtins: ["files"], repoId });
    assert.ok([200, 201].includes(def.status), def.text);
    const args = {
      prompt: '[CALL:write({"path":"/workspace/report.txt","content":"{{item}}"})]',
      items: ["east"], collect: ["*.txt"], collectTo: "reports", waitSeconds: 30,
    };
    const fork = await call("fan_out", { ...args, repo: repoId });
    assert.ok(fork.isError, fork.text);
    assert.match(fork.text, /collect_cross_lineage_unsupported/);
    const request = { ...args, definition: "collector" };
    const mint = async (scopes: string[]) => {
      const token = await api("POST", "/v2/tokens", { name: scopes.join("+"), scopes });
      assert.equal(token.status, 201);
      return token.json.token;
    };
    const scopes = ["agent:run", "agent:read", "mcp", "repo:read"];
    const denied = await call("fan_out", request, await mint(scopes));
    assert.ok(denied.isError, denied.text);
    assert.match(denied.text, /repo:write/);
    const writer = await mint([...scopes, "repo:write"]);
    const fan = await call("fan_out", request, writer);
    assert.equal(fan.isError, false, fan.text);
    const taskId = fan.json.taskId;
    const table = await call("task_result", { taskId }, writer);
    const item = await call("task_item", { taskId, index: 0 }, writer);
    assert.equal(item.json.status, "completed", item.text);
    assert.deepEqual(item.json.collected, ["reports/report.txt"]);
    assert.deepEqual(table.json.items[0].collected, item.json.collected);
    const file = await api("GET", `/v2/repos/${repoId}/files?path=reports/report.txt`);
    assert.equal(file.json.content, "east", file.text);
  });

  it("fan_out with camelFS repo: shallow fork per item, bounded task_item diff, and repo:read gating", async () => {
    const repoRes = await api("POST", "/v2/repos", { name: "mcp-swarm-repo" });
    assert.equal(repoRes.status, 201, repoRes.text);
    const repoId = repoRes.json.repoId as string;
    const writeRes = await api("POST", `/v2/repos/${repoId}/write`, {
      message: "init",
      puts: [
        { path: "README.md", content: "hello\n" },
        { path: "big.txt", content: `${"A".repeat(25_000)}\n` },
      ],
    });
    assert.equal(writeRes.status, 200, writeRes.text);
    const baseCommit = writeRes.json.commit as string;

    const fan = await call("fan_out", {
      prompt: "[CALL:write({\"path\":\"/workspace/out-{{item}}.txt\",\"content\":\"edited {{item}}\\n\"})]Done {{item}}",
      items: ["one", "two"],
      repo: repoId,
      model: "mock/default",
      budgetUsd: 2,
      waitSeconds: 30,
    });
    assert.ok(!fan.isError, fan.text);
    assert.equal(fan.json.repo?.repoId, repoId);
    let status = fan.json;
    for (let i = 0; i < 40 && status.status === "running"; i++) {
      status = (await call("task_status", { taskId: fan.json.taskId, waitSeconds: 2 })).json;
    }
    assert.equal(status.status, "completed", JSON.stringify(status));
    assert.equal(status.progress.completed, 2);

    const result = await call("task_result", { taskId: fan.json.taskId });
    assert.ok(!result.isError, result.text);
    assert.equal(result.json.items.length, 2);
    assert.ok(result.json.items[0].repoId, "changed item keeps fork repoId");
    assert.equal(result.json.items[0].diffStat.added, 1);

    // Default task_item includes diff when caller holds repo:read.
    const item0 = await call("task_item", { taskId: fan.json.taskId, index: 0 });
    assert.ok(!item0.isError, item0.text);
    assert.ok(item0.json.forkCommit && item0.json.forkCommit !== baseCommit, "shallow fork has its own root commit");
    assert.ok(item0.json.headCommit && item0.json.headCommit !== item0.json.forkCommit);
    assert.ok(item0.json.diff, "diff should be included by default with repo:read");
    assert.match(JSON.stringify(item0.json.diff), /edited one/);

    // Scoped key without repo:read cannot create a repo swarm, and on task_item gets no diff by default & 403 on explicit includeDiff: true.
    const noRepoTok = await api("POST", "/v2/tokens", { name: "no-repo-read", scopes: ["agent:read", "agent:run", "mcp"] });
    assert.equal(noRepoTok.status, 201, noRepoTok.text);
    const noRepoKey = noRepoTok.json.token as string;
    const deniedCreate = await call("fan_out", { prompt: "x", items: ["a"], repo: repoId }, noRepoKey);
    assert.ok(deniedCreate.isError);
    assert.match(deniedCreate.text, /repo:read/i);

    const itemNoDiff = await call("task_item", { taskId: fan.json.taskId, index: 0 }, noRepoKey);
    assert.ok(!itemNoDiff.isError, itemNoDiff.text);
    assert.equal(itemNoDiff.json.diff, undefined);
    assert.ok(itemNoDiff.json.diffStat);

    const itemExplicitDenied = await call("task_item", { taskId: fan.json.taskId, index: 0, includeDiff: true }, noRepoKey);
    assert.ok(itemExplicitDenied.isError);
    assert.match(itemExplicitDenied.text, /repo:read|forbidden/i);

    // Oversized text + diff is bounded cleanly to valid JSON <= 40 KB.
    const bigFan = await call("fan_out", {
      prompt: `[CALL:write({"path":"/workspace/large.txt","content":"${"B".repeat(25_000)}"})]Result ${"X".repeat(35_000)} {{item}}`,
      items: ["big"],
      repo: repoId,
      model: "mock/default",
      waitSeconds: 30,
    });
    assert.ok(!bigFan.isError, bigFan.text);
    let bigStatus = bigFan.json;
    for (let i = 0; i < 40 && bigStatus.status === "running"; i++) {
      bigStatus = (await call("task_status", { taskId: bigFan.json.taskId, waitSeconds: 2 })).json;
    }
    assert.equal(bigStatus.status, "completed");
    const bounded = await call("task_item", { taskId: bigFan.json.taskId, index: 0, diffMaxBytes: 32_768 });
    assert.ok(!bounded.isError, bounded.text);
    assert.ok(Buffer.byteLength(bounded.text, "utf8") <= 40_000, `Expected <= 40000 bytes, got ${Buffer.byteLength(bounded.text, "utf8")}`);
    assert.equal(bounded.json.taskId, bigFan.json.taskId);
    assert.ok(bounded.json.truncated, "oversized fields should be noted in truncated");
  });
});
