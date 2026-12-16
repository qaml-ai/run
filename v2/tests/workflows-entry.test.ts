/**
 * `/v2/workflows` (workflow-routes.ts) and the engine changes behind it:
 *
 * - Engine (in-process sandbox): the outer `wf` after an await inside a parallel `wf.map` is an error naming itemWf;
 *   itemWf after await and the outer wf in the synchronous prefix keep working and replay from the cache; explicit
 *   `stepKey`s (stable when steps are added before them, duplicate in one scope refused); unknown `wf.*` methods name
 *   what to use instead.
 * - Validate lint (pure): unknown methods, nondeterminism warnings, secret literals, the plan's counts.
 * - E2E in workerd (real codemode sandbox): host agents (default `workflow-host` vs `coder-<owner>--<repo>`), required
 *   budgets for scoped keys, `409 idempotency_conflict`, validate (syntax error line, hints, preflight), cursor paging
 *   over `workflow_events`, `notify.webhook` on completed / failed / cancelled / idle, and the durable wake turn across
 *   a DO restart.
 */
import { agentBindings } from "./helpers/agent-bindings.ts";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { CodemodeRemote } from "@earendil-works/pi-codemode/portable";
import { CamelRun } from "../sdk/src/index.ts";
import { startAgentWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";
import { executeAgentWorkflow, type WorkflowHostCallbacks, type WorkflowRecord } from "../worker/src/workflows.ts";
import { workflowEntryView } from "../worker/src/lib/workflow-host.ts";
import { lintWorkflowCode, wfMethodFixHint } from "../worker/src/lib/workflow-validate.ts";

// ---------------------------------------------------------------------------
// 1. Engine, with the script run in-process (the same wrapper the codemode sandbox runs)
// ---------------------------------------------------------------------------

function inProcessRemote(): CodemodeRemote {
  return {
    async execute(request, exchange) {
      let nextCallId = 1;
      const callGlobal = (name: string, spread: boolean) => async (...args: unknown[]) => {
        const id = nextCallId++;
        const rawArgs = spread ? JSON.stringify(args) : args.length ? JSON.stringify(args[0]) : undefined;
        const reply = await exchange([{ type: "call", id, target: "global", name, args: rawArgs }]);
        if (!reply || reply.type !== "result") throw new Error("Remote sandbox stopped");
        if (!reply.ok) throw new Error(reply.payload ?? "Host call failed");
        return reply.payload === undefined ? undefined : JSON.parse(reply.payload);
      };
      const names = request.data.globals.map((g) => g.name);
      const vals = request.data.globals.map((g) => callGlobal(g.name, g.spread));
      try {
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
          ...args: string[]
        ) => (...vals: unknown[]) => Promise<unknown>;
        const value = await new AsyncFunction(...names, request.data.code)(...vals);
        await exchange([{ type: "done", ok: true, value: value === undefined ? undefined : JSON.stringify(value), writes: "[]" }]);
      } catch (err) {
        await exchange([{
          type: "done",
          ok: false,
          error: JSON.stringify({ name: err instanceof Error ? err.name : "Error", message: err instanceof Error ? err.message : String(err) }),
        }]);
      }
    },
  };
}

function engineHost(cache = new Map<string, unknown>()) {
  const runs: Array<{ stepKey: string; prompt: unknown }> = [];
  const callbacks: WorkflowHostCallbacks = {
    getCachedStep: (s, k) => cache.get(`${s}|${k}`),
    putCachedStep: (s, k, v) => void cache.set(`${s}|${k}`, v),
    deleteCachedStep: (s, k) => void cache.delete(`${s}|${k}`),
    runAgentStep: async (prompt) => ({ text: `agent:${prompt}` }),
    runBashStep: async (cmd) => ({ exitCode: 0, stdout: cmd, stderr: "" }),
    runCommitStep: async () => ({ ref: "r" }),
    runToolStep: async (name) => ({ tool: name }),
    runOtherAgentStep: async (req) => {
      runs.push({ stepKey: req.stepKey, prompt: req.prompt });
      // Items finish out of order, as real children do.
      await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 15)));
      return { text: `ran:${String(req.prompt)}` };
    },
  };
  const run = (code: string, scope = "wf:test") =>
    executeAgentWorkflow("wf_test", scope, code, callbacks, { remote: inProcessRemote, timeoutMs: 20_000 });
  return { cache, runs, run };
}

describe("workflow engine: map scope, explicit step keys, wf method hints", () => {
  it("refuses the outer wf after an await inside a parallel wf.map, naming itemWf", async () => {
    const { run, runs } = engineHost();
    const out = await run(`
      return await wf.map([1, 2, 3], async (n) => {
        await wf.sleep(0);
        return (await wf.run({ config: { model: "mock/echo" } }, "x" + n)).text;
      }, { concurrency: 3 });
    `);
    assert.equal(out.status, "failed");
    assert.match(out.error!.message, /outer wf after an await inside wf\.map\/wf\.parallel is ambiguous/);
    assert.match(out.error!.message, /itemWf after await/);
    assert.equal(runs.length, 0, "no child ran under an ambiguous key");
  });

  it("refuses it in wf.parallel too, and allows it when only one item runs at a time", async () => {
    const parallel = await engineHost().run(`
      return await wf.parallel([async () => { await wf.sleep(0); return wf.tool("t", {}); }, async () => 1]);
    `);
    assert.equal(parallel.status, "failed");
    assert.match(parallel.error!.message, /wf\.tool\(\) on the outer wf/);
    const sequential = await engineHost().run(`
      return await wf.map([1, 2], async (n) => { await wf.sleep(0); return (await wf.run("a", "s" + n)).text; }, { concurrency: 1 });
    `);
    assert.equal(sequential.status, "completed", JSON.stringify(sequential.error));
    assert.deepEqual(sequential.result, ["ran:s1", "ran:s2"]);
  });

  it("refuses the outer wf after an await inside a narrow inner map of a wide outer map", async () => {
    const out = await engineHost().run(`
      return await wf.map([1, 2], async (n, i, itemWf) =>
        itemWf.map([10], async () => { await itemWf.sleep(0); return wf.run("a", "x" + n); }, { concurrency: 1 }),
      { concurrency: 2 });
    `);
    assert.equal(out.status, "failed");
    assert.match(out.error!.message, /2 items can run at once/);
  });

  it("keeps the outer wf in the synchronous prefix and itemWf after await working, and replays both from the cache", async () => {
    const host = engineHost();
    const code = `
      const a = await wf.map([1, 2, 3, 4], (n) => wf.run("a", "pre" + n), { concurrency: 4 });
      const b = await wf.map([1, 2, 3, 4], async (n, i, itemWf) => {
        const first = await itemWf.run("a", "one" + n);
        const second = await itemWf.run("a", first.text + "/two");
        return second.text;
      }, { concurrency: 4 });
      return { a: a.map((r) => r.text), b };
    `;
    const first = await host.run(code);
    assert.equal(first.status, "completed", JSON.stringify(first.error));
    assert.deepEqual(first.result, {
      a: ["ran:pre1", "ran:pre2", "ran:pre3", "ran:pre4"],
      b: [1, 2, 3, 4].map((n) => `ran:ran:one${n}/two`),
    });
    assert.equal(host.runs.length, 12);
    // Each item's steps are keyed under its own scope, whatever order they finished in.
    for (const r of host.runs.filter((x) => String(x.prompt).startsWith("one"))) {
      const n = Number(String(r.prompt).slice(3));
      assert.match(r.stepKey, new RegExp(`^m1\\.i${n - 1}/s0:run:`), r.stepKey);
    }
    // Replay (a resume, or the same idempotencyKey again): every step from the cache, nothing runs, same result.
    host.runs.length = 0;
    const replay = await host.run(code);
    assert.equal(replay.status, "completed");
    assert.deepEqual(replay.result, first.result);
    assert.equal(host.runs.length, 0);
    assert.equal(replay.cachedSteps, 12);
  });

  it("names a step by an explicit stepKey: stable when steps are added before it, a duplicate in one scope fails", async () => {
    const host = engineHost();
    const keyed = await host.run(`return (await wf.run("a", "fetch", { stepKey: "fetch-a" })).text;`);
    assert.equal(keyed.status, "completed", JSON.stringify(keyed.error));
    assert.equal(host.runs[0]!.stepKey, "k:fetch-a:run");
    host.runs.length = 0;
    // A step added before it shifts positional keys, not the keyed one: it replays from the cache.
    const edited = await host.run(`await wf.run("a", "new first"); return (await wf.run("a", "fetch", { stepKey: "fetch-a" })).text;`);
    assert.equal(edited.status, "completed");
    assert.deepEqual(host.runs.map((r) => r.prompt), ["new first"]);
    assert.equal(edited.result, "ran:fetch");

    const dup = await engineHost().run(`
      await wf.bash("echo 1", { stepKey: "same" });
      await wf.bash("echo 2", { stepKey: "same" });
    `);
    assert.equal(dup.status, "failed");
    assert.equal(dup.error!.code, "workflow_duplicate_step_key");
    assert.match(dup.error!.message, /Duplicate stepKey "same"/);

    // The same key in each map item's own scope is fine.
    const perItem = await engineHost().run(`
      return await wf.map(["x", "y"], async (v, i, itemWf) => (await itemWf.tool("t", { v }, { stepKey: "lookup" })).tool, { concurrency: 2 });
    `);
    assert.equal(perItem.status, "completed", JSON.stringify(perItem.error));
    assert.deepEqual(perItem.result, ["t", "t"]);

    const bad = await engineHost().run(`return await wf.run("a", "x", { stepKey: "has space" });`);
    assert.equal(bad.status, "failed");
    assert.match(bad.error!.message, /stepKey must be 1-128 characters/);
  });

  it("answers an unknown wf method with what to use instead", async () => {
    const out = await engineHost().run(`return await wf.askHuman("Ship it?");`);
    assert.equal(out.status, "failed");
    assert.match(out.error!.message, /wf\/camelrun\.askHuman is not a workflow method: a workflow cannot wait for a person yet/);
    assert.match(out.error!.message, /Methods: wf\.run, wf\.map/);
    // Promise-like probes and JSON do not trip it.
    const ok = await engineHost().run(`const w = await Promise.resolve(wf); return typeof w.run + JSON.stringify({ k: typeof wf.toString });`);
    assert.equal(ok.status, "completed", JSON.stringify(ok.error));
  });
});

describe("workflow validate lint", () => {
  it("flags unknown methods with hints and secret literals, allows Date.now/Math.random, and counts wf.run call sites", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const lint = lintWorkflowCode([
      `const items = await wf.step("items", () => [1, 2]);`,
      `const t = Date.now();`,
      `await wf.askHuman("ok?");`,
      `await wf.rn("a", "x");`,
      `const r = await wf.map(items, (n, i, itemWf) => itemWf.run({ definition: "classifier" }, "x" + n));`,
      `if (Math.random() > 2) await wf.run("a", "never");`,
      `const leaked = "${token}";`,
    ].join("\n"));
    const byCode = (c: string) => lint.errors.filter((e) => e.code === c);
    assert.deepEqual(byCode("unknown_wf_method").map((e) => e.line), [3, 4]);
    assert.match(byCode("unknown_wf_method")[0]!.fixHint, /cannot wait for a person/);
    assert.equal(byCode("unknown_wf_method")[1]!.fixHint, "did you mean wf.run?");
    assert.equal(byCode("secret_literal")[0]!.line, 7);
    assert.ok(!JSON.stringify(lint).includes(token), "the secret is not echoed");
    assert.deepEqual(lint.warnings, []);
    assert.equal(lint.wfRunCallSites, 2);
    assert.deepEqual(lint.definitions, ["classifier"]);
    assert.deepEqual(lint.methods, ["map", "run", "step"]);
    assert.equal(wfMethodFixHint("totallyUnknown").startsWith("use one of wf.run"), true);
  });
});

describe("workflowEntryView hint encoding", () => {
  const baseRecord = (status: WorkflowRecord["status"]): WorkflowRecord => ({
    workflowId: "wf_enc1",
    scope: "wf:wf_enc1",
    status,
    result: null,
    output: null,
    logs: [],
    stepsExecuted: 0,
    cachedSteps: 0,
    error: null,
    startedAt: 1,
    endedAt: null,
    resumeCount: 0,
    resumedAt: null,
  });

  it("encodes taskId and agentKey path segments in running and idle REST hints", () => {
    const agentKey = "org:team/bot?v=1#frag";
    const running = workflowEntryView(agentKey, baseRecord("running"), { cursor: 0 }, 0);
    assert.equal(running.taskId, `workflow:${agentKey}:wf_enc1`);
    const runningPath = String(running.hint).match(/GET (\S+)/)?.[1];
    assert.ok(runningPath, String(running.hint));
    const runningUrl = new URL(`https://example.test${runningPath}`);
    assert.equal(runningUrl.pathname, `/v2/workflows/${encodeURIComponent(String(running.taskId))}`);
    assert.equal(decodeURIComponent(runningUrl.pathname.slice("/v2/workflows/".length)), String(running.taskId));
    assert.equal(runningUrl.searchParams.get("cursor"), "<cursor>");
    assert.equal(runningUrl.searchParams.get("waitSeconds"), "45");

    const idle = workflowEntryView(agentKey, baseRecord("idle"), { cursor: 0 }, 0);
    const idlePath = String(idle.hint).match(/POST (\S+)/)?.[1];
    assert.ok(idlePath, String(idle.hint));
    const idleUrl = new URL(`https://example.test${idlePath}`);
    assert.equal(idleUrl.pathname, `/v2/agents/${encodeURIComponent(agentKey)}/workflows/wf_enc1/resume`);
  });
});

// ---------------------------------------------------------------------------
// 2. E2E in workerd
// ---------------------------------------------------------------------------

const ADMIN_SECRET = "test-admin-secret-workflows-entry";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const PAT = `github_pat_${crypto.randomUUID().replaceAll("-", "")}`;

type Received = { path: string; headers: IncomingHttpHeaders; body: string };

describe("/v2/workflows (workerd)", { timeout: 240_000 }, () => {
  let worker: Awaited<ReturnType<typeof startAgentWorker>> | undefined;
  let base = "";
  let key = "";
  let tempDir = "";
  let hookServer: Server | undefined;
  let hookBase = "";
  const received: Received[] = [];

  const api = async (method: string, path: string, body?: unknown, auth = key) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${auth}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = {};
    }
    return { status: res.status, json, text };
  };
  const errCode = (j: any) => j?.error?.code ?? j?.code;

  async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 30_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const v = await fn();
      if (v) return v as T;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  const peek = async (agentId: string) =>
    (await (await fetch(`${base}/test-wf/${agentId}/peek`)).json()) as {
      workflows: Array<{ id: string; status: string }>;
      runs: Array<{ id: string; idempotency_key: string | null; status: string; prompt: string }>;
    };

  before(async () => {
    hookServer = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push({ path: req.url ?? "", headers: req.headers, body });
        res.writeHead(200).end("ok");
      });
    });
    await new Promise<void>((r) => hookServer!.listen(0, "127.0.0.1", () => r()));
    const addr = hookServer.address();
    hookBase = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-workflows-entry-"));
    worker = await startAgentWorker(tempDir, {
      name: "camelrun-workflows-entry-test",
      main: "./fixtures/workflows-entry-worker.ts",
      vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "", DEFAULT_MODEL: "mock/default", ALLOW_MOCK_MODEL: "true" },
      ...agentBindings({ lineage: true, buckets: true, codemode: true }),
    });
    base = (await worker.url).origin;
    await waitForWorkerHealth(base);
    key = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "workflows-entry", initialCreditsUsd: 10 })).apiKey;
  });

  after(async () => {
    await worker?.dispose();
    await new Promise<void>((r) => (hookServer ? hookServer.close(() => r()) : r()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("runs on the account's default host agent (builtins []), with a workflow: handle and a capped wait", async () => {
    const res = await api("POST", "/v2/workflows", { code: `return { answer: 42 };`, waitSeconds: 20 });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.status, "completed");
    assert.deepEqual(res.json.result, { answer: 42 });
    assert.equal(res.json.agentKey, "workflow-host");
    assert.equal(res.json.taskId, `workflow:workflow-host:${res.json.workflowId}`);
    assert.equal(res.json.hostCreated, true);
    assert.ok(typeof res.json.cursor === "number" && res.json.cursor > 0);
    assert.ok(res.json.newEvents.some((e: { type: string }) => e.type === "workflow_status_ended"));
    const host = await api("GET", "/v2/agents/workflow-host");
    assert.equal(host.status, 200, host.text);
    assert.deepEqual(host.json.builtins, []);
    const again = await api("POST", "/v2/workflows", { code: `return 1;`, wait: false });
    assert.equal(again.json.hostCreated, false, "the host agent is reused");

    const got = await api("GET", `/v2/workflows/${encodeURIComponent(res.json.taskId)}?waitSeconds=1`);
    assert.equal(got.status, 200, got.text);
    assert.equal(got.json.status, "completed");
    assert.equal(got.json.cursor, res.json.cursor, "without a cursor: the latest seq, no events");
    assert.equal(got.json.newEvents, undefined);
    assert.equal((await api("GET", "/v2/workflows/run:workflow-host:run_1")).status, 400);
    assert.equal(errCode((await api("GET", `/v2/workflows/workflow:workflow-host:wf_nope`)).json), "workflow_not_found");
  });

  it("never changes an existing agent to host: a person's own workflow-host is a 409, and a first host needs agent:admin", async () => {
    const other = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "workflows-entry-b", initialCreditsUsd: 5 })).apiKey;
    // A scoped key without agent:admin cannot create the first host: validate says so, and so does the start.
    const minted = await api("POST", "/v2/tokens", { name: "wf-fresh", scopes: ["agent:run", "agent:read"] }, other);
    const fresh = String(minted.json.token ?? minted.json.apiKey ?? minted.json.key ?? "");
    const check = await api("POST", "/v2/workflows/validate", { code: "return 1;", budgetUsd: 1 }, fresh);
    assert.equal(check.json.valid, false, check.text);
    assert.match(JSON.stringify(check.json.errors), /agent:admin/);
    const start = await api("POST", "/v2/workflows", { code: "return 1;", budgetUsd: 1 }, fresh);
    assert.equal(start.status, 403, start.text);
    assert.match(start.text, /agent:admin/);
    // A person's own agent under the host key is never reconfigured or used as the host.
    assert.ok([200, 201].includes((await api("PUT", "/v2/agents/workflow-host", { model: "mock/default", builtins: ["bash"] }, other)).status));
    const clash = await api("POST", "/v2/workflows", { code: "return 1;" }, other);
    assert.equal(clash.status, 409, clash.text);
    assert.equal(errCode(clash.json), "workflow_host_conflict");
    const after = await api("GET", "/v2/agents/workflow-host", undefined, other);
    assert.deepEqual(after.json.builtins, ["bash"], "unchanged");
    // On this tenant the managed host exists: another model is a conflict, not a change.
    const model = await api("POST", "/v2/workflows", { code: "return 1;", model: "mock/echo" });
    assert.equal(errCode(model.json), "workflow_host_conflict", model.text);
    // An OAuth token is refused by name on the REST routes (connected apps use Hosted MCP).
    assert.equal((await api("POST", "/v2/workflows", { code: "return 1;" }, "aro_not_a_real_token")).status, 401);
  });

  it("requires budgetUsd for a scoped key, and answers 409 idempotency_conflict for other code under a used key", async () => {
    const minted = await api("POST", "/v2/tokens", { name: "wf-runner", scopes: ["agent:run", "agent:read"] });
    assert.equal(minted.status, 201, minted.text);
    const scoped = String(minted.json.token ?? minted.json.apiKey ?? minted.json.key ?? "");
    const noBudget = await api("POST", "/v2/workflows", { code: "return 1;" }, scoped);
    assert.equal(noBudget.status, 400, noBudget.text);
    assert.equal(errCode(noBudget.json), "budget_required");
    assert.equal((await api("POST", "/v2/workflows", { code: "return 1;", budgetUsd: 0 }, scoped)).status, 400);
    const ok = await api("POST", "/v2/workflows", { code: "return 1;", budgetUsd: 0.5, waitSeconds: 20 }, scoped);
    assert.equal(ok.status, 200, ok.text);

    const first = await api("POST", "/v2/workflows", { code: "return 'v1';", idempotencyKey: "idem-a", waitSeconds: 20 });
    assert.equal(first.json.status, "completed", first.text);
    const conflict = await api("POST", "/v2/workflows", { code: "return 'v2';", idempotencyKey: "idem-a" });
    assert.equal(conflict.status, 409, conflict.text);
    assert.equal(errCode(conflict.json), "idempotency_conflict");
    assert.match(conflict.text, new RegExp(first.json.workflowId));
    const same = await api("POST", "/v2/workflows", { code: "return 'v1';", idempotencyKey: "idem-a", waitSeconds: 20 });
    assert.equal(same.status, 200, same.text);
    assert.equal(same.json.result, "v1");
    // The agent-scoped route checks the same.
    const agentRoute = await api("POST", "/v2/agents/workflow-host/workflows", { code: "return 'v3';", idempotencyKey: "idem-a" });
    assert.equal(agentRoute.status, 409, agentRoute.text);
    // A key that must start with a budget may raise it, never remove it.
    const removed = await api("POST", `/v2/agents/workflow-host/workflows/${ok.json.workflowId}/resume`, { budgetUsd: null }, scoped);
    assert.equal(removed.status, 400, removed.text);
    assert.equal(errCode(removed.json), "budget_required");
  });

  it("passes JSON values to both entry points and rejects changed input under the same key", async () => {
    const agent = "/v2/agents/workflow-host/workflows";
    const input = { ["__proto__"]: { marker: true }, message: "hello" };
    const body = { code: "return JSON.stringify(input);", input, idempotencyKey: "input-retry" };
    const started = await api("POST", "/v2/workflows", { ...body, waitSeconds: 20 });
    assert.equal(started.status, 200, started.text);
    assert.deepEqual(JSON.parse(started.json.result), input);
    const retry = await api("POST", agent, body);
    assert.equal(retry.status, 200, retry.text);
    assert.equal(retry.json.result, started.json.result);
    const conflict = await api("POST", agent, { ...body, input: { message: "changed" } });
    assert.equal(conflict.status, 409, conflict.text);
    assert.equal(errCode(conflict.json), "idempotency_conflict");

    const concurrent = await Promise.all([0, 1].map(input =>
      api("POST", agent, { code: "return input;", input, idempotencyKey: "input-race" })));
    assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 409]);

    for (const value of [null, false, 0, "", undefined]) {
      const run = await api("POST", agent, { code: "return typeof input === 'undefined' ? 'absent' : input;", input: value });
      assert.equal(run.status, 200, run.text);
      assert.equal(run.json.result, value === undefined ? "absent" : value);
    }
  });

  it("caps input at 64 KiB of serialized UTF-8, including the JSON quotes", async () => {
    const code = "return input.length;";
    const input = "é".repeat(32_767);
    const ok = await api("POST", "/v2/workflows", { code, input, waitSeconds: 20 });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.result, input.length);
    const tooLarge = { code, input: input + "!" };
    const check = await api("POST", "/v2/workflows/validate", tooLarge);
    assert.equal(check.json.valid, false, check.text);
    assert.equal(check.json.errors[0].code, "input_too_large");
    for (const path of ["/v2/workflows", "/v2/agents/workflow-host/workflows"]) {
      const rejected = await api("POST", path, tooLarge);
      assert.equal(rejected.status, 413, rejected.text);
      assert.equal(errCode(rejected.json), "payload_too_large");
    }
  });

  it("validates without spending: syntax error line, method hints, lint warnings and preflight", async () => {
    const syntax = await api("POST", "/v2/workflows/validate", { code: "const a = 1;\nconst b = ;\nreturn a;" });
    assert.equal(syntax.status, 200, syntax.text);
    assert.equal(syntax.json.valid, false);
    assert.equal(syntax.json.errors[0].code, "syntax_error");
    assert.equal(syntax.json.errors[0].line, 2, syntax.text);
    // Text that would close the engine's wrapper early is a syntax error here too, and runs nothing.
    const breakout = await api("POST", "/v2/workflows/validate", { code: "return 1; }; return true; async () => {" });
    assert.equal(breakout.json.valid, false, breakout.text);
    assert.equal(breakout.json.errors[0].code, "syntax_error");

    const lint = await api("POST", "/v2/workflows/validate", {
      code: "const t = Date.now();\nconst m = 'mock/echo';\nawait wf.askHuman('ok?');\nreturn wf.run({ definition: 'no-such-def', model: m }, 'x');",
      notify: { webhook: "https://169.254.169.254/x" },
    });
    assert.equal(lint.json.valid, false);
    const codes = lint.json.errors.map((e: { code: string }) => e.code);
    for (const c of ["unknown_wf_method", "invalid_webhook_url", "definition_not_found"]) assert.ok(codes.includes(c), `${c} in ${codes}`);
    assert.match(lint.json.errors.find((e: { code: string }) => e.code === "unknown_wf_method").fixHint, /cannot wait for a person/);
    assert.deepEqual(lint.json.warnings.map((w: { code: string }) => w.code), ["dynamic_model"]);

    const minted = await api("POST", "/v2/tokens", { name: "wf-validate", scopes: ["agent:run", "agent:read"] });
    const scoped = String(minted.json.token ?? minted.json.apiKey ?? minted.json.key ?? "");
    const noBudget = await api("POST", "/v2/workflows/validate", { code: "return 1;" }, scoped);
    assert.ok(noBudget.json.errors.some((e: { code: string }) => e.code === "budget_required"), noBudget.text);
    const noCred = await api("POST", "/v2/workflows/validate", { code: "return 1;", budgetUsd: 1, repo: "acme/app" }, scoped);
    assert.ok(noCred.json.errors.some((e: { message: string }) => /credential:read or credential:write/.test(e.message)), noCred.text);

    const valid = await api("POST", "/v2/workflows/validate", {
      code: "const r = await wf.map([1, 2], (n, i, itemWf) => itemWf.run({ config: { model: 'mock/echo' } }, 'x' + n));\nreturn wf.run('a', 'b');",
      budgetUsd: 2,
    });
    assert.equal(valid.json.valid, true, valid.text);
    assert.equal(valid.json.plan.wfRunCallSites, 2);
    assert.equal(valid.json.plan.hostAgentKey, "workflow-host");
    assert.equal(valid.json.plan.budget.stopsAtUsd, 4);
    // Nothing ran: no workflow with this code on the host.
    const list = await api("GET", "/v2/agents/workflow-host/workflows?limit=200");
    assert.ok(!JSON.stringify(list.json).includes("'b'"));
  });

  it("hosts a workflow with repo on the repository's coder agent, with its stored credential", async () => {
    const missing = await api("POST", "/v2/workflows", { code: "return 1;", repo: "acme/app", model: "mock/default" });
    assert.equal(missing.status, 404, missing.text);
    assert.equal(errCode(missing.json), "github_credential_not_found");
    assert.equal((await api("GET", "/v2/agents/coder-acme--app")).status, 404, "nothing was created");
    const token = await api("POST", "/v2/workflows", { code: "return 1;", repo: "acme/app", credential: PAT });
    assert.equal(token.status, 400, "a raw token is refused as a credential key");
    assert.ok(!token.text.includes(PAT), "the token is not echoed");

    const put = await api("PUT", "/v2/credentials/github-acme-app", { value: PAT, envName: "GITHUB_PAT", allowedHosts: ["github.com", "api.github.com"] });
    assert.equal(put.status, 201, put.text);
    const res = await api("POST", "/v2/workflows", { code: "return 'on coder';", repo: "https://github.com/Acme/App", model: "mock/default", waitSeconds: 20 });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.agentKey, "coder-acme--app");
    assert.equal(res.json.credential, "github-acme-app");
    assert.equal(res.json.taskId, `workflow:coder-acme--app:${res.json.workflowId}`);
    assert.equal(res.json.result, "on coder");
    const agent = await api("GET", "/v2/agents/coder-acme--app");
    assert.equal(agent.json.githubRepos[0].credential, "github-acme-app");
    assert.ok(!agent.text.includes(PAT));
  });

  it("refuses wf.run({ definition }) workers that wield stored credentials to a key without a credential scope", async () => {
    const def = await api("PUT", "/v2/definitions/credentialed", { model: "mock/echo", builtins: [], credentials: [{ credential: "github-acme-app", env: "GH_TOKEN" }] });
    assert.ok([200, 201].includes(def.status), def.text);
    const minted = await api("POST", "/v2/tokens", { name: "wf-nocred", scopes: ["agent:run", "agent:read"] });
    const scoped = String(minted.json.token ?? minted.json.apiKey ?? minted.json.key ?? "");
    const code = `return (await wf.run({ definition: "credentialed" }, "hi")).text;`;
    const check = await api("POST", "/v2/workflows/validate", { code, budgetUsd: 1 }, scoped);
    assert.equal(check.json.valid, false, check.text);
    assert.match(JSON.stringify(check.json.errors), /credential:read or credential:write/);
    for (const path of ["/v2/workflows", "/v2/agents/workflow-host/workflows"]) {
      const res = await api("POST", path, { code, budgetUsd: 1, waitSeconds: 20, ...(path.includes("agents") ? { wait: true } : {}) }, scoped);
      assert.equal(res.json.status, "failed", res.text);
      assert.match(JSON.stringify(res.json.error), /credential:read or credential:write/);
    }
    // A padded slug is the same definition to the worker (normalizeSwarmTarget trims it), so the check sees it too.
    const padded = `return (await wf.run({ definition: " credentialed ", builtins: ["bash"], instructions: "x" }, "hi")).text;`;
    for (const path of ["/v2/workflows", "/v2/agents/workflow-host/workflows"]) {
      const res = await api("POST", path, { code: padded, budgetUsd: 1, waitSeconds: 20, ...(path.includes("agents") ? { wait: true } : {}) }, scoped);
      assert.equal(res.json.status, "failed", res.text);
      assert.match(JSON.stringify(res.json.error), /credential:read or credential:write/);
    }
    // The account key may.
    const okRes = await api("POST", "/v2/workflows", { code, waitSeconds: 20 });
    assert.equal(okRes.json.status, "completed", okRes.text);
  });

  it("counts wf.agent spend against the budget: it pauses there", async () => {
    const res = await api("POST", "/v2/workflows", {
      code: "await wf.agent('[COST:0.002] one'); return (await wf.agent('[COST:0.002] two')).text;",
      budgetUsd: 0.0015,
      waitSeconds: 20,
    });
    assert.equal(res.json.status, "idle", res.text);
    assert.ok(res.json.costUsd >= 0.002, res.text);
    await api("POST", `/v2/workflows/${encodeURIComponent(res.json.taskId)}/cancel`);
  });

  it("pages a workflow's events by cursor (50 per page)", async () => {
    const res = await api("POST", "/v2/workflows", {
      code: "for (let i = 0; i < 40; i++) await wf.phase('p' + i, async () => i); return 'done';",
      waitSeconds: 30,
    });
    assert.equal(res.json.status, "completed", res.text);
    const handle = encodeURIComponent(res.json.taskId);
    const seen: Array<{ seq: number; type: string; text?: string }> = [];
    let cursor = 0;
    for (let page = 0; page < 5; page++) {
      const got = await api("GET", `/v2/workflows/${handle}?cursor=${cursor}`);
      assert.equal(got.status, 200, got.text);
      assert.ok(got.json.newEvents.length <= 50);
      seen.push(...got.json.newEvents);
      if (!got.json.moreEvents) break;
      assert.ok(got.json.cursor > cursor);
      cursor = got.json.cursor;
    }
    const phases = seen.filter((e) => e.type === "workflow_phase_started");
    assert.equal(phases.length, 40);
    assert.equal(phases[39]!.text, "p39");
    assert.equal(new Set(seen.map((e) => e.seq)).size, seen.length, "no event twice");
    assert.ok(seen.some((e) => e.type === "workflow_status_ended"));
  });

  it("notifies the webhook on completed, failed, cancelled and idle, signed with the notify secret", async () => {
    const secret = (await api("GET", "/v2/webhooks/notify-secret")).json.secret as string;
    const verify = (r: Received) => {
      const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(r.headers["x-camelrun-signature"]));
      assert.ok(m, String(r.headers["x-camelrun-signature"]));
      assert.equal(m![2], createHmac("sha256", secret).update(`${m![1]}.${r.body}`).digest("hex"));
    };
    const hook = (path: string) => waitFor(path, async () => received.find((r) => r.path === path));

    const done = await api("POST", "/v2/workflows", { code: "return { ok: true };", notify: { webhook: `${hookBase}/wf-done` }, waitSeconds: 20 });
    assert.ok(!done.text.includes(`${hookBase}/wf-done`), "the notify URL is not echoed");
    const doneHook = await hook("/wf-done");
    verify(doneHook);
    assert.equal(doneHook.headers["x-camelrun-event"], "task.completed");
    const doneEnv = JSON.parse(doneHook.body);
    assert.equal(doneEnv.data.taskId, done.json.taskId);
    assert.equal(doneEnv.data.kind, "workflow");
    assert.deepEqual(doneEnv.data.result, { ok: true });

    await api("POST", "/v2/workflows", { code: "throw new Error('boom');", notify: { webhook: `${hookBase}/wf-failed` }, waitSeconds: 20 });
    const failedEnv = JSON.parse((await hook("/wf-failed")).body);
    assert.equal(failedEnv.type, "task.failed");
    assert.match(failedEnv.data.error.message, /boom/);

    const slow = await api("POST", "/v2/workflows", {
      code: "return (await wf.run({ config: { model: 'mock/echo', builtins: [] } }, '[DELAY:8000] slow')).text;",
      notify: { webhook: `${hookBase}/wf-cancelled` },
    });
    assert.equal(slow.status, 202, slow.text);
    const cancelled = await api("POST", `/v2/workflows/${encodeURIComponent(slow.json.taskId)}/cancel`);
    assert.equal(cancelled.status, 200, cancelled.text);
    assert.equal(cancelled.json.status, "stopped");
    const cancelledEnv = JSON.parse((await hook("/wf-cancelled")).body);
    assert.equal(cancelledEnv.type, "task.cancelled");
    // The attempt settling after the cancel sends nothing more.
    await new Promise((r) => setTimeout(r, 2_000));
    assert.equal(received.filter((r) => r.path === "/wf-cancelled").length, 1);

    const paused = await api("POST", "/v2/workflows", {
      code: "const w = { config: { model: 'mock/echo', builtins: [] } }; await wf.run(w, '[COST:0.002] one'); return (await wf.run(w, '[COST:0.002] two')).text;",
      budgetUsd: 0.0015,
      notify: { webhook: `${hookBase}/wf-idle` },
    });
    const idleEnv = JSON.parse((await hook("/wf-idle")).body);
    assert.equal(idleEnv.type, "task.idle");
    assert.equal(idleEnv.data.budgetUsd, 0.0015);
    const idleRecord = await api("GET", `/v2/workflows/${encodeURIComponent(paused.json.taskId)}`);
    assert.equal(idleRecord.json.status, "idle");
    assert.match(idleRecord.json.hint, /resume/);
    await api("POST", `/v2/workflows/${encodeURIComponent(paused.json.taskId)}/cancel`);
  });

  it("delivers a background workflow's wake turn exactly once across a DO restart", async () => {
    const agent = await api("PUT", "/v2/agents/waker", { model: "mock/echo", builtins: [] });
    assert.ok([200, 201].includes(agent.status), agent.text);
    const agentId = String(agent.json.id);
    const started = await api("POST", "/v2/agents/waker/workflows", {
      wait: false,
      notifyOnComplete: true,
      idempotencyKey: "wake-restart",
      code: "return (await wf.run({ config: { model: 'mock/echo', builtins: [] } }, '[DELAY:2500] slow child')).text;",
    });
    assert.equal(started.status, 202, started.text);
    const workflowId = String(started.json.workflowId);
    // Evict the agent mid-workflow; its recovery alarm resumes the script and the child run reattaches.
    await fetch(`${base}/test-wf/${agentId}/reset`);
    await fetch(`${base}/test-wf/${agentId}/wake`);
    await waitFor("workflow settles", async () => (await peek(agentId)).workflows.find((w) => w.id === workflowId && w.status === "completed"), 60_000);
    const wake = await waitFor("wake turn", async () => (await peek(agentId)).runs.find((r) => r.idempotency_key === `wfwake:${workflowId}`), 30_000);
    assert.match(wake.prompt, new RegExp(`Workflow ${workflowId} completed`));
    // Evict again after the turn: a redelivery would find the same run, never start a second.
    await fetch(`${base}/test-wf/${agentId}/reset`);
    await fetch(`${base}/test-wf/${agentId}/wake`);
    await new Promise((r) => setTimeout(r, 1_500));
    const runs = (await peek(agentId)).runs.filter((r) => r.idempotency_key === `wfwake:${workflowId}`);
    assert.equal(runs.length, 1);
  });

  it("URL-encodes agent keys with ':' in workflowEntryView idle resume hints", async () => {
    const colonKey = "team:wf-colon";
    const put = await api("PUT", `/v2/agents/${encodeURIComponent(colonKey)}`, { model: "mock/echo", builtins: [] });
    assert.ok([200, 201].includes(put.status), put.text);
    const started = await api("POST", `/v2/agents/${encodeURIComponent(colonKey)}/workflows`, {
      wait: false,
      budgetUsd: 0.0015,
      code: "const w = { config: { model: 'mock/echo', builtins: [] } }; await wf.run(w, '[COST:0.002] one'); return (await wf.run(w, '[COST:0.002] two')).text;",
    });
    assert.equal(started.status, 202, started.text);
    const taskId = `workflow:${colonKey}:${started.json.workflowId}`;
    const idle = await waitFor("idle workflow", async () => {
      const r = await api("GET", `/v2/workflows/${encodeURIComponent(taskId)}`);
      return r.json.status === "idle" ? r : null;
    });
    const resumePath = String(idle.json.hint).match(/POST (\/v2\/agents\/\S+\/resume)/)?.[1];
    assert.ok(resumePath, idle.text);
    assert.ok(resumePath.includes("team%3Awf-colon"), resumePath);
    const resumed = await api("POST", resumePath, { budgetUsd: 1 });
    assert.equal(resumed.status, 200, resumed.text);
    const done = await waitFor("resumed workflow completed", async () => {
      const r = await api("GET", `/v2/workflows/${encodeURIComponent(taskId)}`);
      return r.json.status === "completed" ? r : null;
    });
    assert.equal(done.json.status, "completed");
  });
});
