/**
 * Workflows over Hosted MCP (hosted-mcp-workflows.ts over workflow-routes.ts's core), through the real Worker,
 * TenantDO, AgentDO and codemode sandbox with mock models:
 * - tools/list: run_workflow with budgetUsd required and at most 50; validateOnly reports and creates nothing;
 * - the async loop end to end: run_workflow returns at once, task_status follows the workflow: handle by cursor
 *   (running, then done with the result) across a host DO restart, and the signed notify.webhook arrives exactly once;
 *   an agent's own background run_workflow wakes it exactly once per outcome (completed across a mid-workflow
 *   eviction, failed, cancelled, and each budget pause);
 * - failed, cancelled (task_cancel) and budget idle each notified once; a cancel never resumes an evicted workflow;
 *   cancel_all stops open workflows on any agent, and lists only what it stopped;
 * - an OAuth grant with scope mcp hosts and runs workflows;
 * - another account's workflow: handle reads and stops nothing; error codes are registered.
 */
import { agentBindings } from "./helpers/agent-bindings.ts";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { workerHooks } from "./helpers/worker-hooks.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { CamelRun } from "../sdk/src/index.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import { startAgentWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";
import { API_ERROR_CODES } from "../worker/src/lib/error-codes.ts";
import { parseTaskId } from "../worker/src/run-poll.ts";
import type { Tenant } from "../worker/src/tenant/context.ts";
import type { WorkflowRecord } from "../worker/src/workflows.ts";

const cfHooks = workerHooks();
const { waitWorkflowSliced } = await import("../worker/src/hosted-mcp-workflows.ts");
const { clearWorkflowAgents, markWorkflowAgent } = await import("../worker/src/tenant/task-control.ts");
const { resolveCamelRunDocTopic } = await import("../worker/src/hosted-mcp.ts");
cfHooks.deregister();

it("resolves every public guide and reference page to a hosted docs topic", () => {
  for (const dir of ["guides", "reference"]) {
    for (const name of readdirSync(new URL(`../../docs/${dir}/`, import.meta.url))) {
      if (name.endsWith(".md")) assert.ok(resolveCamelRunDocTopic(`docs/${dir}/${name}`), name);
    }
  }
  assert.equal(resolveCamelRunDocTopic("guides/missing.md"), undefined);
  assert.equal(resolveCamelRunDocTopic("guides/aws-role-credentials.md"), "auth");
  assert.equal(resolveCamelRunDocTopic("guides/definitions.md"), "agents");
  assert.equal(resolveCamelRunDocTopic("reference/cli.md"), "mcp");
});

const ADMIN_SECRET = "test-admin-secret-mcp-workflows";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("workflow handles and error codes", () => {
  it("parses workflow: handles and registers every code run_workflow answers", () => {
    assert.deepEqual(parseTaskId("workflow:coder-acme--app:wf_1"), { kind: "workflow", agentKey: "coder-acme--app", workflowId: "wf_1" });
    for (const code of ["invalid_task_id", "workflow_not_found", "agent_not_found", "budget_required", "workflow_host_conflict",
      "idempotency_conflict", "do_update_pending", "github_credential_not_found", "invalid_webhook_url"]) {
      assert.ok(code in API_ERROR_CODES, `${code} is registered`);
    }
  });

  const wfRec = (status: WorkflowRecord["status"], workflowId = "wf_slice"): WorkflowRecord => ({
    workflowId, scope: `wf:${workflowId}`, status, result: null, output: null, logs: [],
    stepsExecuted: 0, cachedSteps: 0, error: null, startedAt: 1, endedAt: null, resumeCount: 0, resumedAt: null,
  });

  it("waitWorkflowSliced emits progress heartbeats between slices and stops when settled", async () => {
    const calls: number[] = [];
    const statuses: WorkflowRecord["status"][] = ["running", "running", "completed"];
    const stub = {
      waitWorkflow: async (_id: string, ms: number) => {
        calls.push(ms);
        return wfRec(statuses[calls.length - 1] ?? "completed");
      },
    };
    const sent: Array<Record<string, unknown>> = [];
    const out = await waitWorkflowSliced(stub, "wf_slice", 500, {
      signal: new AbortController().signal,
      _meta: { progressToken: "tok" },
      sendNotification: async (n) => { sent.push(n); },
    }, wfRec("running"), 20);
    assert.equal(out?.status, "completed");
    assert.equal(calls.length, 3);
    assert.deepEqual(sent, [
      { method: "notifications/progress", params: { progressToken: "tok", progress: 1, message: "running" } },
      { method: "notifications/progress", params: { progressToken: "tok", progress: 2, message: "running" } },
    ]);
  });

  it("waitWorkflowSliced stops immediately when the client aborts mid-slice", async () => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    let calls = 0;
    const stub = {
      waitWorkflow: (_id: string, ms: number) => new Promise<WorkflowRecord>((resolve) => {
        calls++;
        const t = setTimeout(() => resolve(wfRec("running")), ms);
        timers.push(t);
      }),
    };
    const ac = new AbortController();
    const sent: Array<Record<string, unknown>> = [];
    const abortTimer = setTimeout(() => ac.abort(), 40);
    try {
      const t0 = Date.now();
      const initial = wfRec("running");
      const out = await waitWorkflowSliced(stub, "wf_slice", 30_000, {
        signal: ac.signal,
        _meta: { progressToken: "tok-abort" },
        sendNotification: async (n) => { sent.push(n); },
      }, initial, 5_000);
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 500, `expected early abort, took ${elapsed} ms`);
      assert.equal(out, initial);
      assert.equal(calls, 1);
      assert.equal(sent.length, 0);
    } finally {
      clearTimeout(abortTimer);
      for (const t of timers) clearTimeout(t);
    }
  });

  it("waitWorkflowSliced makes zero RPC calls when already aborted", async () => {
    let calls = 0;
    const stub = { waitWorkflow: async () => { calls++; return wfRec("completed"); } };
    const ac = new AbortController();
    ac.abort();
    const sent: Array<Record<string, unknown>> = [];
    const initial = wfRec("running");
    const out = await waitWorkflowSliced(stub, "wf_slice", 30_000, {
      signal: ac.signal,
      _meta: { progressToken: "tok-pre" },
      sendNotification: async (n) => { sent.push(n); },
    }, initial, 20);
    assert.equal(out, initial);
    assert.equal(calls, 0);
    assert.equal(sent.length, 0);
  });

  it("clearWorkflowAgents keeps same-millisecond marks and clears strictly older ones", () => {
    const sql = nodeSqlStorage();
    try {
      const tenant = { ctx: { storage: { sql } } } as unknown as Tenant;
      markWorkflowAgent(tenant, "agt_1");
      const markedAt = sql.exec<{ marked_at: number }>("SELECT marked_at FROM workflow_agents WHERE agent_id = ?1", "agt_1").one().marked_at;
      clearWorkflowAgents(tenant, ["agt_1"], markedAt - 1);
      assert.equal(sql.exec("SELECT agent_id FROM workflow_agents").toArray().length, 1);
      clearWorkflowAgents(tenant, ["agt_1"], markedAt);
      assert.equal(sql.exec("SELECT agent_id FROM workflow_agents").toArray().length, 1, "same-ms mark stays");
      clearWorkflowAgents(tenant, ["agt_1"], markedAt + 1);
      assert.equal(sql.exec("SELECT agent_id FROM workflow_agents").toArray().length, 0, "older mark cleared");
    } finally {
      sql.db.close();
    }
  });
});

type Received = { path: string; headers: IncomingHttpHeaders; body: string };

describe("run_workflow over Hosted MCP (workerd)", { timeout: 300_000 }, () => {
  let worker: Awaited<ReturnType<typeof startAgentWorker>> | undefined;
  let base = "";
  let key = "";
  let otherKey = "";
  let tempDir = "";
  let hookServer: Server | undefined;
  let hookBase = "";
  let secret = "";
  const received: Received[] = [];
  let rpcId = 1;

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
    } catch {}
    return { status: res.status, json, text };
  };

  async function rpc(method: string, params: Record<string, unknown>, auth = key): Promise<any> {
    const res = await fetch(`${base}/v2/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${auth}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
    });
    const raw = await res.text();
    const line = raw.includes("data:") ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).find((l) => l.includes("\"result\"") || l.includes("\"error\"")) ?? "{}" : raw;
    return JSON.parse(line);
  }

  async function call(name: string, args: Record<string, unknown>, auth = key): Promise<{ isError: boolean; text: string; json: any }> {
    const msg = await rpc("tools/call", { name, arguments: args }, auth);
    const text = msg.result?.content?.[0]?.text ?? JSON.stringify(msg.error ?? msg);
    let json: any = {};
    try {
      json = JSON.parse(text);
    } catch {}
    return { isError: Boolean(msg.result?.isError) || Boolean(msg.error), text, json };
  }

  async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 30_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const v = await fn();
      if (v) return v as T;
      await sleep(50);
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  const peek = async (agentId: string) =>
    (await (await fetch(`${base}/test-wf/${agentId}/peek`)).json()) as {
      workflows: Array<{ id: string; status: string; resume_count: number }>;
      runs: Array<{ id: string; idempotency_key: string | null; status: string; prompt: string }>;
    };
  const restart = async (agentId: string) => {
    await fetch(`${base}/test-wf/${agentId}/reset`);
    await fetch(`${base}/test-wf/${agentId}/wake`);
  };
  const hooks = (path: string) => received.filter((r) => r.path === path);
  const hookOnce = async (path: string) => {
    const first = await waitFor(path, async () => hooks(path)[0]);
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(first.headers["x-camelrun-signature"]));
    assert.ok(m, String(first.headers["x-camelrun-signature"]));
    assert.equal(m![2], createHmac("sha256", secret).update(`${m![1]}.${first.body}`).digest("hex"), "valid signature");
    return JSON.parse(first.body) as { type: string; data: Record<string, any> };
  };
  const assertStillOnce = (path: string) => {
    assert.equal(hooks(path).length, 1, `${path} delivered exactly once`);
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

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-mcp-workflows-"));
    worker = await startAgentWorker(tempDir, {
      name: "camelrun-mcp-workflows-test",
      main: "./fixtures/workflows-entry-worker.ts",
      vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "", DEFAULT_MODEL: "mock/default", ALLOW_MOCK_MODEL: "true" },
      ...agentBindings({ lineage: true, buckets: true, codemode: true }),
    });
    base = (await worker.url).origin;
    await waitForWorkerHealth(base);
    key = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "mcp-workflows", initialCreditsUsd: 10 })).apiKey;
    otherKey = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "mcp-workflows-b", initialCreditsUsd: 5 })).apiKey;
    secret = (await api("GET", "/v2/webhooks/notify-secret")).json.secret as string;
    assert.ok(secret);
  });

  after(async () => {
    await worker?.dispose();
    await new Promise<void>((r) => (hookServer ? hookServer.close(() => r()) : r()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("lists run_workflow with budgetUsd required (at most 50), and says when to pick it over delegate_task and fan_out", async () => {
    const list = await rpc("tools/list", {});
    const tool = list.result.tools.find((t: { name: string }) => t.name === "run_workflow");
    assert.ok(tool, "run_workflow is listed");
    const listing = list.result.tools.find((t: { name: string }) => t.name === "list_workflows");
    assert.equal(listing.annotations.readOnlyHint, true);
    assert.equal(listing.annotations.destructiveHint, false);
    assert.ok(tool.inputSchema.required.includes("budgetUsd"));
    assert.ok(tool.inputSchema.required.includes("code"));
    assert.equal(tool.inputSchema.properties.budgetUsd.maximum, 50);
    assert.equal(tool.inputSchema.properties.waitSeconds.maximum, 45);
    for (const field of ["input", "model", "description", "timeoutSeconds", "maxChildren"]) {
      assert.ok(field in tool.inputSchema.properties, `run_workflow schema includes ${field}`);
    }
    assert.match(tool.description, /delegate_task/);
    assert.match(tool.description, /fan_out/);
    assert.match(tool.description, /asynchronously/);
    assert.match(tool.description, /validateOnly/);
    assert.match(tool.description, /camelrun/);
    assert.match(tool.description, /model/);
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.match(init.result.instructions, /run_workflow/);
    const docs = await call("read_docs", { topic: "workflows" });
    assert.match(docs.text, /camelrun/);
    assert.match(docs.text, /perModel/);
    assert.match(docs.text, /itemWf/);
    assert.match(docs.text, /validateOnly/);
    assert.match(tool.description, /camelrun.agent has no tools.*web_fetch.*web_search/);
    assert.match(docs.text, /itemWf.run.*web_fetch/);
    for (const path of ["guides/workflows.md", "workflows.md", "/docs/guides/Workflows.MD", "skills/camelrun-workflows/SKILL.md"]) {
      assert.equal((await call("read_docs", { path })).text, docs.text);
    }

    for (const args of [{ code: "return 1;" }, { code: "return 1;", budgetUsd: 51 }, { code: "return 1;", budgetUsd: 0 }]) {
      const refused = await call("run_workflow", args);
      assert.ok(refused.isError, `refused: ${JSON.stringify(args)}`);
      assert.match(refused.text, /budget_required.*at most 50/, refused.text);
    }
  });

  it("validateOnly reports problems and creates nothing", async () => {
    const bad = await call("run_workflow", { code: "const a = 1;\nconst b = ;\nreturn a;", budgetUsd: 1, validateOnly: true });
    assert.equal(bad.isError, false, bad.text);
    assert.equal(bad.json.valid, false);
    assert.equal(bad.json.errors[0].code, "syntax_error");
    assert.equal(bad.json.errors[0].line, 2);
    const hint = await call("run_workflow", { code: "await wf.askHuman('ok?'); return 1;", budgetUsd: 1, validateOnly: true });
    assert.equal(hint.json.errors[0].code, "unknown_wf_method", hint.text);
    const ok = await call("run_workflow", {
      code: "return (await camelrun.run({ config: { model: 'mock/echo' } }, 'x')).text;",
      model: "mock/echo",
      budgetUsd: 2,
      validateOnly: true,
    });
    assert.equal(ok.json.valid, true, ok.text);
    assert.equal(ok.json.plan.hostAgentKey, "workflow-host");
    assert.ok(ok.json.plan.models.includes("mock/echo"), ok.text);
    assert.equal(ok.json.plan.budget.stopsAtUsd, 4);
    // The account key may omit a budget on REST; over MCP it is required and capped, and the plan says so.
    assert.equal(ok.json.plan.budget.required, true);
    assert.equal(ok.json.plan.budget.maxUsd, 50);

    for (const code of ["return camelrun.agent('x')", "return wf.map([1], (x,i,itemWf) => itemWf.agent('x'))"]) {
      const check = await call("run_workflow", { code, budgetUsd: 1, validateOnly: true });
      assert.equal(check.json.valid, true, check.text);
      assert.match(check.json.plan.warnings[0].message, /no tools/);
      assert.deepEqual(check.json.warnings, []);
      assert.match(check.json.plan.warnings[0].fixHint, /camelrun.run.*web_fetch/);
    }
    const lookup = await call("run_workflow", {
      code: 'return wf.run({ config: { builtins: ["web_fetch", "web_search"] } }, "lookup")',
      budgetUsd: 1, validateOnly: true,
    });
    assert.equal(lookup.json.valid, true, lookup.text);
    assert.deepEqual(lookup.json.warnings, []);
    assert.equal(lookup.json.plan.warnings, undefined);

    const badStepModel = await call("run_workflow", {
      code: "return (await camelrun.run({ config: { model: 'nonexistent/step-model' } }, 'x')).text;",
      budgetUsd: 1,
      validateOnly: true,
    });
    assert.equal(badStepModel.json.valid, false, badStepModel.text);
    assert.equal(badStepModel.json.errors[0].code, "unknown_model", badStepModel.text);
    assert.ok(badStepModel.json.errors[0].fixHint, badStepModel.text);

    const badTopModel = await call("run_workflow", {
      code: "return (await camelrun.agent('x')).text;",
      model: "nonexistent/host-model",
      budgetUsd: 1,
      validateOnly: true,
    });
    assert.equal(badTopModel.json.valid, false, badTopModel.text);
    assert.equal(badTopModel.json.errors[0].code, "unknown_model", badTopModel.text);
    assert.ok(badTopModel.json.errors[0].fixHint, badTopModel.text);

    const oversize = await call("run_workflow", {
      code: "return input;", input: "é".repeat(32_768), budgetUsd: 1, validateOnly: true,
    });
    assert.equal(oversize.json.valid, false, oversize.text);
    assert.equal(oversize.json.errors[0].code, "input_too_large");

    // Nothing was created: not even the host agent.
    assert.equal((await api("GET", "/v2/agents/workflow-host")).status, 404);
  });

  it("returns at once, follows by cursor across a host restart to the result, and notifies exactly once", async () => {
    const code = "await wf.sleep(1500); const c = await wf.run({ config: { model: 'mock/echo', builtins: [] } }, '[DELAY:2500] child says hi'); return { child: c.text };";
    const t0 = Date.now();
    const started = await call("run_workflow", {
      name: "async e2e",
      code,
      budgetUsd: 1,
      notify: { webhook: `${hookBase}/e2e` },
      idempotencyKey: "mcp-e2e-1",
    });
    const elapsed = Date.now() - t0;
    assert.equal(started.isError, false, started.text);
    assert.equal(started.json.status, "running", started.text);
    assert.ok(elapsed < 4_000, `returned in ${elapsed} ms, before the 4 s script finished`);
    assert.match(started.json.taskId, /^workflow:workflow-host:wf_/);
    assert.equal(started.json.notify, "webhook");
    assert.match(started.json.hint, /task_status/);
    assert.ok(!started.text.includes(`${hookBase}/e2e`), "the notify URL is not echoed");
    const taskId = started.json.taskId as string;

    const first = await call("task_status", { taskId, waitSeconds: 0, cursor: 0 });
    assert.equal(first.json.status, "running", first.text);
    assert.match(first.json.hint, /notify|task_status/);
    // Retrying the same call attaches to the same workflow.
    const again = await call("run_workflow", { name: "async e2e", code, budgetUsd: 1, requestId: "mcp-e2e-1" });
    assert.equal(again.json.taskId, taskId, again.text);
    const conflict = await call("run_workflow", { code: "return 2;", budgetUsd: 1, idempotencyKey: "mcp-e2e-1" });
    assert.ok(conflict.isError);
    assert.match(conflict.text, /idempotency_conflict/);

    // Evict the host mid-workflow: its recovery alarm resumes the script, and the child reattaches.
    const host = await api("GET", "/v2/agents/workflow-host");
    const hostId = String(host.json.id);
    await restart(hostId);

    const seen: Array<{ seq: number; type: string }> = [...(first.json.newEvents ?? [])];
    let cursor = first.json.cursor as number;
    let last = first.json;
    for (let i = 0; i < 20 && (last.status === "running"); i++) {
      const polled = await call("task_status", { taskId, cursor, waitSeconds: 10 });
      assert.equal(polled.isError, false, polled.text);
      seen.push(...(polled.json.newEvents ?? []));
      assert.ok(polled.json.cursor >= cursor);
      cursor = polled.json.cursor;
      last = polled.json;
    }
    assert.equal(last.status, "completed", JSON.stringify(last));
    assert.match(String(last.result.child), /child says hi/);
    assert.equal(new Set(seen.map((e) => e.seq)).size, seen.length, "no event twice");
    assert.ok(seen.some((e) => e.type === "workflow_status_ended"));
    const result = await call("task_result", { taskId });
    assert.equal(result.json.status, "completed");
    assert.deepEqual(result.json.result, last.result);

    const env = await hookOnce("/e2e");
    assert.equal(env.type, "task.completed");
    assert.equal(env.data.taskId, taskId);
    assert.match(String(env.data.result.child), /child says hi/);
    await sleep(2_000);
    assertStillOnce("/e2e");
    // A Hosted MCP caller has no camelRun agent to wake: the webhook (or polling) is its signal, and the host is not
    // charged a follow-up turn.
    const hostRuns = (await peek(hostId)).runs.filter((r) => r.idempotency_key?.startsWith("wfwake:"));
    assert.equal(hostRuns.length, 0);
  });

  it("bounds workflow replies to 40 KB with taskId, status and cursor first, and heartbeats while task_status waits", async () => {
    const big = await call("run_workflow", {
      code: "for (let i = 0; i < 120; i++) console.log('line ' + i + ' ' + 'l'.repeat(400)); return 'r'.repeat(300000);",
      budgetUsd: 1, waitSeconds: 20,
    });
    assert.equal(big.json.status, "completed", big.text.slice(0, 500));
    for (const res of [big, await call("task_status", { taskId: big.json.taskId, waitSeconds: 0, cursor: 0 }), await call("task_result", { taskId: big.json.taskId })]) {
      assert.ok(Buffer.byteLength(res.text) <= 41_000, `reply is ${Buffer.byteLength(res.text)} bytes`);
      assert.deepEqual(Object.keys(res.json).slice(0, 3), ["taskId", "status", "cursor"]);
      assert.match(res.json.truncated.result, /GET \/v2\/workflows/);
    }
    const full = await api("GET", `/v2/workflows/${big.json.taskId}`);
    assert.equal(full.json.result.length, 300000, "REST has the whole record");
    const page = await call("list_workflows", { agent: "workflow-host" });
    assert.ok(Buffer.byteLength(page.text) <= 41_000);
    assert.equal(page.json.workflows[0].taskId, big.json.taskId);
    assert.match(page.json.workflows[0].truncated.result, /task_status/);

    const slow = await call("run_workflow", { code: "await wf.sleep(9000); return 'late';", budgetUsd: 1 });
    const res = await fetch(`${base}/v2/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name: "task_status", arguments: { taskId: slow.json.taskId, waitSeconds: 12 }, _meta: { progressToken: "wf-beat" } } }),
    });
    const raw = await res.text();
    assert.match(raw, /notifications\/progress/, "a heartbeat while it waits");
    assert.match(raw, /wf-beat/);
    await call("task_cancel", { taskId: slow.json.taskId });
  });

  it("wait: true waits for the result", async () => {
    const res = await call("run_workflow", { code: "return 'waited';", budgetUsd: 1, wait: true });
    assert.equal(res.json.status, "completed", res.text);
    assert.equal(res.json.result, "waited");
  });

  it("validates and runs code with JSON input without treating the data as script", async () => {
    const input = ["wf.missing()", "\n` ${42} ' \" \\", { n: 0, flags: [false, null] }];
    const args = { code: "return input;", input, budgetUsd: 1 };
    const check = await call("run_workflow", { ...args, validateOnly: true });
    assert.equal(check.json.valid, true, check.text);
    assert.ok(!check.text.includes("wf.missing"));
    const run = await call("run_workflow", { ...args, wait: true });
    assert.equal(run.json.status, "completed", run.text);
    assert.deepEqual(run.json.result, input);
  });

  it("run_workflow wait emits progress heartbeats and stops waiting on client abort", async () => {
    const res = await fetch(`${base}/v2/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: rpcId++,
        method: "tools/call",
        params: { name: "run_workflow", arguments: { code: "await wf.sleep(7000); return 'rw-beat-ok';", budgetUsd: 1, wait: true }, _meta: { progressToken: "rw-beat" } },
      }),
    });
    const raw = await res.text();
    assert.match(raw, /notifications\/progress/, "a heartbeat while run_workflow waits");
    assert.match(raw, /rw-beat/);
    const line = raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).find((l) => l.includes("\"result\"")) ?? "{}";
    const reply = JSON.parse(JSON.parse(line).result.content[0].text);
    assert.equal(reply.status, "completed");
    assert.equal(reply.result, "rw-beat-ok");

    const hostRes = await api("GET", "/v2/agents/workflow-host");
    assert.equal(hostRes.status, 200, hostRes.text);
    const hostId = String(hostRes.json.id);
    const beforeIds = new Set((await peek(hostId)).workflows.map((w) => w.id));
    const ac = new AbortController();
    const abortRes = await fetch(`${base}/v2/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      signal: ac.signal,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: rpcId++,
        method: "tools/call",
        params: {
          name: "run_workflow",
          arguments: { code: "await wf.sleep(15000); return 'rw-abort-bg';", budgetUsd: 1, waitSeconds: 30, idempotencyKey: "mcp-rw-abort" },
          _meta: { progressToken: "rw-abort" },
        },
      }),
    });
    assert.equal(abortRes.status, 200);
    const wf = await waitFor("running workflow started", async () =>
      (await peek(hostId)).workflows.find((w) => !beforeIds.has(w.id) && (w.status === "running" || w.status === "parked")));
    const reading = abortRes.text();
    const tAbort = Date.now();
    ac.abort();
    await assert.rejects(reading);
    assert.ok(Date.now() - tAbort < 2_000, `expected early abort, took ${Date.now() - tAbort} ms`);
    const taskId = `workflow:workflow-host:${wf.id}`;
    const still = await call("task_status", { taskId, waitSeconds: 0 });
    assert.ok(still.json.status === "running" || still.json.status === "parked", still.text);
    await call("task_cancel", { taskId });
  });

  it("v3 managed starts and polls send progress, and disconnects leave the workflow running", async () => {
    const progress = async (name: string, args: Record<string, unknown>) => {
      const ac = new AbortController();
      const res = await fetch(`${base}/v3/mcp`, {
        method: "POST", signal: ac.signal,
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call",
          params: { name, arguments: { ...args, waitSeconds: 30 }, _meta: { progressToken: name } } }),
      });
      assert.equal(res.status, 200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let raw = "";
      while (!raw.includes(name)) {
        const chunk = await reader.read();
        assert.ok(!chunk.done, "expected progress before the end of the wait");
        raw += decoder.decode(chunk.value, { stream: true });
      }
      assert.match(raw, /notifications\/progress/);
      const pending = reader.read();
      ac.abort();
      await assert.rejects(pending, { name: "AbortError" });
    };
    await progress("start_workflow_entry", { code: "await wf.sleep(60000)", budgetUsd: 1, requestId: "v3-abort" });
    const list = await api("GET", "/v2/agents/workflow-host/workflows");
    const wf = list.json.workflows.find((row: { scope: string }) => row.scope === "wf:v3-abort");
    assert.ok(wf);
    const handle = `workflow:workflow-host:${wf.workflowId}`;
    await progress("get_workflow_entry", { handle, cursor: 0 });
    const still = await call("task_status", { taskId: handle, waitSeconds: 0 });
    assert.ok(["running", "parked"].includes(still.json.status));
    await call("task_cancel", { taskId: handle });
  });

  describe("an agent's own background run_workflow wakes it once per outcome", () => {
    const wakes = async (agentId: string) => (await peek(agentId)).runs.filter((r) => r.idempotency_key?.startsWith("wfwake:"));
    const startBg = async (key: string, args: Record<string, unknown>) => {
      const put = await api("PUT", `/v2/agents/${key}`, { model: "mock/default", builtins: ["workflows"] });
      assert.ok([200, 201].includes(put.status), put.text);
      const agentId = String(put.json.id);
      const turn = await api("POST", `/v2/agents/${key}/runs`, { prompt: `Start [CALL:run_workflow ${JSON.stringify({ wait: false, ...args })}]`, wait: true });
      assert.equal(turn.json.status, "completed", turn.text);
      const wf = await waitFor("workflow row", async () => (await peek(agentId)).workflows.at(-1));
      return { agentId, workflowId: wf.id };
    };

    it("completed: the agent is evicted mid-workflow, before any wake turn exists", async () => {
      const { agentId, workflowId } = await startBg("bg-done", {
        name: "BG done", code: "await wf.sleep(1500); return (await wf.run({ config: { model: 'mock/echo', builtins: [] } }, '[DELAY:1500] bg-answer')).text;",
      });
      assert.equal((await wakes(agentId)).length, 0, "nothing yet");
      await restart(agentId);
      const wake = await waitFor("wake turn", async () => (await wakes(agentId))[0], 30_000);
      assert.equal(wake.idempotency_key, `wfwake:${workflowId}`);
      assert.match(wake.prompt, /BG done.*completed/);
      await restart(agentId);
      await sleep(1_500);
      assert.equal((await wakes(agentId)).length, 1, "exactly one wake turn");
    });

    it("failed", async () => {
      const { agentId } = await startBg("bg-fail", { name: "BG fail", code: "await wf.sleep(200); throw new Error('bg boom');" });
      const wake = await waitFor("wake turn", async () => (await wakes(agentId))[0], 30_000);
      assert.match(wake.prompt, /BG fail.*failed.*bg boom/);
      await sleep(1_500);
      assert.equal((await wakes(agentId)).length, 1);
    });

    it("cancelled", async () => {
      const { agentId, workflowId } = await startBg("bg-cancel", {
        name: "BG cancel", code: "return (await wf.run({ config: { model: 'mock/echo', builtins: [] } }, '[DELAY:8000] slow')).text;",
      });
      const res = await api("POST", `/v2/workflows/workflow:bg-cancel:${workflowId}/cancel`);
      assert.equal(res.json.cancelled, true, res.text);
      const wake = await waitFor("wake turn", async () => (await wakes(agentId))[0], 30_000);
      assert.match(wake.prompt, /BG cancel.*stopped/);
      await sleep(2_000);
      assert.equal((await wakes(agentId)).length, 1);
    });

    it("budget idle, then the end", async () => {
      const { agentId, workflowId } = await startBg("bg-idle", {
        name: "BG idle", budgetUsd: 0.0015,
        code: "const w = { config: { model: 'mock/echo', builtins: [] } }; await wf.run(w, '[COST:0.002] one'); return (await wf.run(w, '[COST:0.002] two')).text;",
      });
      const wake = await waitFor("idle wake turn", async () => (await wakes(agentId))[0], 30_000);
      assert.match(wake.prompt, /BG idle.*paused at its budget/);
      assert.match(String(wake.idempotency_key), new RegExp(`^wfwake:${workflowId}:idle_\\d+$`));
      await sleep(1_500);
      assert.equal((await wakes(agentId)).length, 1, "one wake per pause");
      await api("POST", `/v2/workflows/workflow:bg-idle:${workflowId}/cancel`);
      await waitFor("end wake turn", async () => (await wakes(agentId)).length === 2, 30_000);
      assert.equal((await wakes(agentId)).filter((r) => r.idempotency_key === `wfwake:${workflowId}`).length, 1);
    });
  });

  it("notifies failed, cancelled (task_cancel) and budget idle once each; cancel_all stops open workflows", async () => {
    const failed = await call("run_workflow", { code: "throw new Error('boom');", budgetUsd: 1, notify: { webhook: `${hookBase}/failed` }, waitSeconds: 20 });
    assert.equal(failed.json.status, "failed", failed.text);
    assert.match((await hookOnce("/failed")).data.error.message, /boom/);

    const slow = await call("run_workflow", {
      code: "return (await wf.run({ config: { model: 'mock/echo', builtins: [] } }, '[DELAY:8000] slow')).text;",
      budgetUsd: 1, notify: { webhook: `${hookBase}/cancelled` },
    });
    assert.equal(slow.json.status, "running", slow.text);
    const cancelled = await call("task_cancel", { taskId: slow.json.taskId });
    assert.equal(cancelled.isError, false, cancelled.text);
    assert.equal(cancelled.json.cancelled, true);
    assert.equal(cancelled.json.status, "stopped");
    assert.equal((await hookOnce("/cancelled")).type, "task.cancelled");
    const twice = await call("task_cancel", { taskId: slow.json.taskId });
    assert.equal(twice.json.cancelled, false, twice.text);

    // Cancelling a workflow whose host was evicted stops it without resuming it first.
    const evicted = await call("run_workflow", { code: "return (await wf.run({ config: { model: 'mock/echo', builtins: [] } }, '[DELAY:8000] evicted')).text;", budgetUsd: 1 });
    const hostId = String((await api("GET", "/v2/agents/workflow-host")).json.id);
    await fetch(`${base}/test-wf/${hostId}/reset`);
    const stopped = await call("task_cancel", { taskId: evicted.json.taskId });
    assert.equal(stopped.json.cancelled, true, stopped.text);
    const row = (await peek(hostId)).workflows.find((w) => w.id === evicted.json.workflowId)!;
    assert.equal(row.status, "stopped");
    assert.equal(row.resume_count, 0, "not resumed to be cancelled");

    const paused = await call("run_workflow", {
      code: "const w = { config: { model: 'mock/echo', builtins: [] } }; await wf.run(w, '[COST:0.002] one'); return (await wf.run(w, '[COST:0.002] two')).text;",
      budgetUsd: 0.0015, notify: { webhook: `${hookBase}/idle` }, waitSeconds: 20,
    });
    assert.equal(paused.json.status, "idle", paused.text);
    assert.match(paused.json.hint, /task_cancel/);
    const idle = await hookOnce("/idle");
    assert.equal(idle.type, "task.idle");
    assert.equal(idle.data.budgetUsd, 0.0015);

    // A durable workflow on an agent of the account's own (not a workflow host) holds no busy slot either.
    assert.ok([200, 201].includes((await api("PUT", "/v2/agents/plain-agent", { model: "mock/echo", builtins: [] })).status));
    const plain = await api("POST", "/v2/agents/plain-agent/workflows", { wait: false, code: "return (await wf.run({ config: { model: 'mock/echo', builtins: [] } }, '[DELAY:8000] plain')).text;" });
    assert.equal(plain.status, 202, plain.text);

    const all = await call("cancel_all", { confirm: true });
    assert.equal(all.isError, false, all.text);
    assert.ok(all.json.workflowsCancelled.includes(paused.json.taskId), all.text);
    assert.ok(all.json.workflowsCancelled.includes(`workflow:plain-agent:${plain.json.workflowId}`), all.text);
    assert.equal(all.json.workflowsCancelled.includes(slow.json.taskId), false, "an already stopped workflow is not listed");
    assert.ok(all.json.agentsStopped.every((a: { cancelledRunIds: string[] }) => a.cancelledRunIds.length > 0), all.text);
    const again = await call("cancel_all", { confirm: true });
    assert.deepEqual(again.json.workflowsCancelled, [], again.text);
    assert.deepEqual(again.json.agentsStopped, [], again.text);
    const status = await call("task_status", { taskId: paused.json.taskId, waitSeconds: 0 });
    assert.equal(status.json.status, "stopped");
    // The idle workflow's webhook then hears it was cancelled: one event per outcome.
    await waitFor("task.cancelled after cancel_all", async () => hooks("/idle").length >= 2);
    // All three paths have delivered. Watch for duplicates together for two seconds.
    await sleep(2_000);
    assert.deepEqual(hooks("/idle").map((r) => r.headers["x-camelrun-event"]), ["task.idle", "task.cancelled"]);
    assertStillOnce("/failed");
    assertStillOnce("/cancelled");
  });

  it("an OAuth grant with scope mcp creates the host and runs workflows, as upsert_agent and delegate_task", async () => {
    const tenant = await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "mcp-workflows-oauth", initialCreditsUsd: 5 });
    const redirectUri = "http://127.0.0.1:51234/callback";
    const reg = await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Codex", redirect_uris: [redirectUri] }) });
    assert.equal(reg.status, 201, await reg.clone().text());
    const client = (await reg.json()) as { client_id: string };
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const code = `arc_${crypto.randomUUID()}`;
    const codeHash = createHash("sha256").update(code).digest("hex");
    const issued = await fetch(`${base}/test-oauth-code`, { method: "POST", body: JSON.stringify({
      codeHash, tenantId: tenant.tenantId, clientId: client.client_id, clientKind: "codex", clientName: "Codex", redirectUri,
      codeChallenge: challenge, scope: "mcp", email: null, login: null, createdAt: Date.now(), expiresAt: Date.now() + 600_000,
    }) });
    assert.equal(issued.status, 204);
    const tok = await fetch(`${base}/oauth/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      grant_type: "authorization_code", client_id: client.client_id, code, code_verifier: verifier, redirect_uri: redirectUri }) });
    const tokens = (await tok.json()) as { access_token?: string; scope?: string };
    assert.ok(tokens.access_token, JSON.stringify(tokens));
    const bearer = tokens.access_token!;
    const check = await call("run_workflow", { code: "return 1;", budgetUsd: 1, validateOnly: true }, bearer);
    assert.equal(check.json.valid, true, check.text);
    const run = await call("run_workflow", { code: "return 'via oauth';", budgetUsd: 1, waitSeconds: 20 }, bearer);
    assert.equal(run.json.status, "completed", run.text);
    assert.equal(run.json.hostCreated, true);
    assert.equal(run.json.result, "via oauth");
    const status = await call("task_status", { taskId: run.json.taskId, waitSeconds: 0 }, bearer);
    assert.equal(status.json.status, "completed", status.text);

    const scheduled = await call("add_schedule", {
      agent: "workflow-host", runAt: Date.now(),
      workflow: { code: "return input.message;", input: { message: "scheduled via oauth" }, budgetUsd: 1 },
    }, bearer);
    assert.equal(scheduled.isError, false, scheduled.text);
    const fired = await waitFor<WorkflowRecord>("OAuth workflow schedule", async () => {
      const list = await api("GET", "/v2/agents/workflow-host/workflows", undefined, tenant.apiKey);
      return list.json.workflows.find((w: WorkflowRecord) => w.workflowId !== run.json.workflowId && w.status !== "running");
    });
    assert.equal(fired.status, "completed", fired.error?.code);
    assert.equal(fired.result, "scheduled via oauth");

    const args = { agent: "workflow-host", status: "completed", limit: 1 };
    const page = await call("list_workflows", args, bearer);
    assert.equal(page.isError, false, page.text);
    assert.equal(page.json.workflows.length, 1);
    const [latest] = page.json.workflows;
    assert.equal(latest.workflowId, fired.workflowId);
    assert.equal(latest.result, fired.result);
    assert.equal(latest.status, fired.status);
    assert.equal(latest.costUsd, fired.costUsd);
    assert.equal(latest.logs, undefined);
    const poll = await call("task_status", { taskId: latest.taskId }, bearer);
    assert.equal(poll.json.result, fired.result);
    const older = await call("list_workflows", { ...args, cursor: page.json.nextCursor }, bearer);
    assert.equal(older.json.workflows[0].taskId, run.json.taskId);
    assert.equal(older.json.nextCursor, undefined);
    const failed = await call("list_workflows", { ...args, status: "failed" }, bearer);
    assert.deepEqual(failed.json.workflows, []);
  });

  it("never reads or stops another account's workflow", async () => {
    const mine = await call("run_workflow", {
      code: "return (await wf.run({ config: { model: 'mock/echo', builtins: [] } }, '[DELAY:6000] mine')).text;", budgetUsd: 1,
    });
    assert.equal(mine.json.status, "running", mine.text);
    const taskId = mine.json.taskId as string;
    for (const tool of ["task_status", "task_result", "task_cancel"]) {
      const res = await call(tool, { taskId, ...(tool === "task_status" ? { waitSeconds: 0 } : {}) }, otherKey);
      assert.ok(res.isError, `${tool}: ${res.text}`);
      assert.match(res.text, /agent_not_found|workflow_not_found/);
    }
    // The other account's own workflow host (once it has one) does not have it either.
    const theirs = await call("run_workflow", { code: "return 1;", budgetUsd: 1, waitSeconds: 10 }, otherKey);
    assert.equal(theirs.json.status, "completed", theirs.text);
    const listed = await call("list_workflows", { agent: "workflow-host" }, otherKey);
    assert.deepEqual(listed.json.workflows.map((w: { taskId: string }) => w.taskId), [theirs.json.taskId]);
    const cross = await call("task_cancel", { taskId }, otherKey);
    assert.match(cross.text, /workflow_not_found/);
    const otherAll = await call("cancel_all", { confirm: true }, otherKey);
    assert.ok(!JSON.stringify(otherAll.json).includes(taskId.split(":").pop()!));
    const still = await call("task_status", { taskId, waitSeconds: 0 });
    assert.equal(still.json.status, "running", still.text);
    await call("task_cancel", { taskId });
  });

  it("runs camelrun.* workflow with top-level model and per-step model override and reports perModel", async () => {
    const code = [
      "const a = await camelrun.agent('host step');",
      "const b = await camelrun.agent('echo step', { model: 'mock/echo' });",
      "const c = await camelrun.run({ config: { model: 'mock/echo', builtins: [] } }, 'child step');",
      "return { a: a.text, b: b.text, c: c.text };",
    ].join(" ");
    const res = await call("run_workflow", {
      code,
      model: "mock/default",
      description: "model parity test",
      timeoutSeconds: 60,
      maxChildren: 5,
      budgetUsd: 1,
      waitSeconds: 20,
    });
    assert.equal(res.isError, false, res.text);
    assert.equal(res.json.status, "completed", res.text);
    assert.ok(res.json.perModel?.["mock/default"]?.steps >= 1, res.text);
    assert.ok(res.json.perModel?.["mock/echo"]?.steps >= 2, res.text);
    const result = await call("task_result", { taskId: res.json.taskId });
    assert.equal(result.isError, false, result.text);
    assert.ok(result.json.perModel?.["mock/default"], result.text);
    assert.ok(result.json.perModel?.["mock/echo"], result.text);
  });
});
