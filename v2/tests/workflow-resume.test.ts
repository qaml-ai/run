/**
 * Durable workflow resume across AgentDO restarts:
 * - Unit tests for `wf.bash` mid-flight restart semantics (at-most-once default vs `retryOnResume: true`).
 * - E2E tests in workerd (Miniflare) with mock/default + real `CodemodeSandbox` + `ctx.abort()` DO eviction:
 *   - Multi-step `wait: false` workflow resumes automatically on DO alarm with finished steps replayed from
 *     `step_cache` (counted side effects = 1) and in-flight `wf.agent` reattached (run count = 1).
 *   - Workflow without `idempotencyKey` resumes under its durable internal scope (`wf:<workflowId>`).
 *   - Child-agent workflow (`spawn_agent` + `send_message(wait: true)`) reattaches to the running child run
 *     across parent DO restart without starting a second child run.
 *   - Bounded resume attempts (`WF_MAX_RESUME_ATTEMPTS = 5`) fail clearly with `workflow_resume_limit`.
 *   - 6-hour wall-time limit across resumes and legacy `code = NULL` fallback (`workflow_interrupted`).
 *   - `wait: true` workflow survives client HTTP disconnect and `GET` returns the completed record.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { CodemodeRemote } from "@earendil-works/pi-codemode/portable";
import { CamelRun } from "../sdk/src/index.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import { AlarmJobs } from "../worker/src/lib/alarm-jobs.ts";
import { definitionOfChildKey } from "../worker/src/lib/delegate-roster.ts";
import type { Agent } from "../worker/src/agent/context.ts";
import type { AgentConfig, Env } from "../worker/src/types.ts";
import {
  executeAgentWorkflow,
  WF_MAX_RESUME_ATTEMPTS,
  WF_MAX_WALL_MS,
  type WorkflowHostCallbacks,
  type WorkflowRecord,
} from "../worker/src/workflows.ts";

const cfHooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export class WorkflowEntrypoint {} export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class WorkerEntrypoint {} export class RpcTarget {}",
      };
    }
    return nextResolve(specifier, context);
  },
});
const { createCamelRunDelegateExtension } = await import("../worker/src/pi/extensions.ts");
const {
  resumeInterruptedWorkflows,
  WORKFLOW_CODE_MAX_BYTES,
  writeWorkflowRecord,
} = await import("../worker/src/agent/workflows.ts");
cfHooks.deregister();

const ADMIN_SECRET = "test-admin-secret-wf-resume";

function makeInProcessCodemodeRemote(): CodemodeRemote {
  return {
    async execute(request, exchange) {
      let nextCallId = 1;
      const callGlobal = (name: string, spread: boolean) => async (...args: unknown[]) => {
        const id = nextCallId++;
        const rawArgs = spread ? JSON.stringify(args) : args.length ? JSON.stringify(args[0]) : undefined;
        const reply = await exchange([{ type: "call", id, target: "global", name, args: rawArgs }]);
        if (!reply || reply.type !== "result") {
          throw new Error("Remote sandbox stopped");
        }
        if (!reply.ok) {
          throw new Error(reply.payload ?? "Host call failed");
        }
        return reply.payload === undefined ? undefined : JSON.parse(reply.payload);
      };
      const names = request.data.globals.map((g) => g.name);
      const vals = request.data.globals.map((g) => callGlobal(g.name, g.spread));
      try {
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
          ...args: string[]
        ) => (...vals: unknown[]) => Promise<unknown>;
        const fn = new AsyncFunction(...names, request.data.code);
        const value = await fn(...vals);
        await exchange([
          {
            type: "done",
            ok: true,
            value: value === undefined ? undefined : JSON.stringify(value),
            writes: "[]",
          },
        ]);
      } catch (err) {
        await exchange([
          {
            type: "done",
            ok: false,
            error: JSON.stringify({
              name: err instanceof Error ? err.name : "Error",
              message: err instanceof Error ? err.message : String(err),
            }),
          },
        ]);
      }
    },
  };
}

async function until<T>(
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  label: string,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ok(last)) return last;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}

// ---------------------------------------------------------------------------
// 1. Unit tests: wf.bash mid-flight restart semantics
// ---------------------------------------------------------------------------

describe("wf.bash mid-flight restart semantics", () => {
  it("at-most-once default fails with workflow_step_interrupted when an in-flight marker remains after a restart; retryOnResume re-runs safely", async () => {
    const cache = new Map<string, unknown>();
    let bash1Calls = 0;
    let bash2Calls = 0;

    // Simulate a crash mid-way through the second wf.bash (by throwing a sentinel without deleteCachedStep
    // mimicking a hard DO kill where catch/finally never runs).
    const crashCallbacks: WorkflowHostCallbacks = {
      getCachedStep: (scope, key) => cache.get(`${scope}:${key}`),
      putCachedStep: (scope, key, value) => { cache.set(`${scope}:${key}`, value); },
      // Intentionally omit deleteCachedStep to model a hard isolate kill mid-command.
      runAgentStep: async () => ({}),
      runCommitStep: async () => ({}),
      runToolStep: async () => ({}),
      runBashStep: async (cmd) => {
        if (cmd === "echo first") {
          bash1Calls++;
          return { exitCode: 0, stdout: "first\n", stderr: "" };
        }
        bash2Calls++;
        throw new Error("SIMULATED_HARD_ISOLATE_DEATH");
      },
    };

    const scriptDefault = `
      const a = await wf.bash("echo first");
      const b = await wf.bash("echo second >> log.txt");
      return { a: a.stdout.trim(), b: b.stdout.trim() };
    `;

    // Attempt 1 dies mid-flight inside the second bash step.
    const crashed = await executeAgentWorkflow("wf_bash_1", "wf:bash-default", scriptDefault, crashCallbacks, {
      remote: makeInProcessCodemodeRemote,
    });
    assert.equal(crashed.status, "failed");
    assert.equal(bash1Calls, 1);
    assert.equal(bash2Calls, 1);

    // Attempt 2 (resume after restart): bash1 replays from cache; bash2 sees the in-flight marker and
    // refuses to blindly re-execute, surfacing `workflow_step_interrupted`.
    const resumeCallbacks: WorkflowHostCallbacks = {
      getCachedStep: (scope, key) => cache.get(`${scope}:${key}`),
      putCachedStep: (scope, key, value) => { cache.set(`${scope}:${key}`, value); },
      deleteCachedStep: (scope, key) => { cache.delete(`${scope}:${key}`); },
      runAgentStep: async () => ({}),
      runCommitStep: async () => ({}),
      runToolStep: async () => ({}),
      runBashStep: async (cmd) => {
        if (cmd === "echo first") {
          bash1Calls++;
          return { exitCode: 0, stdout: "first-reexecuted\n", stderr: "" };
        }
        bash2Calls++;
        return { exitCode: 0, stdout: "second-rerun\n", stderr: "" };
      },
    };

    const resumedDefault = await executeAgentWorkflow("wf_bash_1", "wf:bash-default", scriptDefault, resumeCallbacks, {
      remote: makeInProcessCodemodeRemote,
    });
    assert.equal(resumedDefault.status, "failed");
    assert.equal(resumedDefault.error?.code, "workflow_step_interrupted");
    assert.match(resumedDefault.error?.message ?? "", /retryOnResume: true/);
    assert.equal(bash1Calls, 1, "completed wf.bash step must replay from cache without re-running");
    assert.equal(bash2Calls, 1, "mid-flight wf.bash must not re-run without retryOnResume: true");

    // Opt-in `{ retryOnResume: true }`: same cache key, sees in-flight marker, re-runs bash2 safely.
    const scriptRetry = `
      const a = await wf.bash("echo first");
      const b = await wf.bash("echo second >> log.txt", { retryOnResume: true });
      return { a: a.stdout.trim(), b: b.stdout.trim() };
    `;
    const resumedOptIn = await executeAgentWorkflow("wf_bash_1", "wf:bash-default", scriptRetry, resumeCallbacks, {
      remote: makeInProcessCodemodeRemote,
    });
    assert.equal(resumedOptIn.status, "completed", resumedOptIn.error?.message);
    assert.deepEqual(resumedOptIn.result, { a: "first", b: "second-rerun" });
    assert.equal(bash1Calls, 1, "completed wf.bash still replays from cache");
    assert.equal(bash2Calls, 2, "opt-in retryOnResume re-executes the interrupted wf.bash step");
    assert.equal(resumedOptIn.cachedSteps, 1);
    assert.equal(resumedOptIn.stepsExecuted, 1);
  });

  it("clears the in-flight marker on an in-process error so a later retry is not misclassified as a crash", async () => {
    const cache = new Map<string, unknown>();
    let calls = 0;
    const callbacks: WorkflowHostCallbacks = {
      getCachedStep: (scope, key) => cache.get(`${scope}:${key}`),
      putCachedStep: (scope, key, value) => { cache.set(`${scope}:${key}`, value); },
      deleteCachedStep: (scope, key) => { cache.delete(`${scope}:${key}`); },
      runAgentStep: async () => ({}),
      runCommitStep: async () => ({}),
      runToolStep: async () => ({}),
      runBashStep: async () => {
        calls++;
        if (calls === 1) throw new Error("transient sandbox error");
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    };
    const code = `return (await wf.bash("echo ok")).stdout;`;
    const first = await executeAgentWorkflow("wf_err_1", "wf:bash-err", code, callbacks, {
      remote: makeInProcessCodemodeRemote,
    });
    assert.equal(first.status, "failed");
    assert.equal(first.error?.code, "workflow_failed");

    const second = await executeAgentWorkflow("wf_err_2", "wf:bash-err", code, callbacks, {
      remote: makeInProcessCodemodeRemote,
    });
    assert.equal(second.status, "completed", second.error?.message);
    assert.equal(second.result, "ok");
    assert.equal(calls, 2);
  });
});

// ---------------------------------------------------------------------------
// 1b. Unit tests: PR #1744 review findings (1, 4, 5) + send_message without api
// ---------------------------------------------------------------------------

describe("workflow resume review-fix invariants (unit)", () => {
  it("Finding 1: synchronous throw in ensurePiEngine during resume does not wedge activeWorkflows", async (t) => {
    const sql = nodeSqlStorage();
    t.after(() => sql.db.close());
    sql.exec(`
      CREATE TABLE workflow_runs (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        status TEXT NOT NULL,
        record_json TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        code TEXT,
        resume_count INTEGER NOT NULL DEFAULT 0,
        resumed_at INTEGER,
        started_at_virtual INTEGER,
        seed INTEGER,
        sandbox_fingerprint TEXT
      );
      CREATE TABLE step_cache (
        scope TEXT NOT NULL,
        step_key TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        call_id INTEGER,
        delivery_seq INTEGER,
        delivered_at INTEGER,
        PRIMARY KEY (scope, step_key)
      );
    `);
    const storage = {
      sql,
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
      transactionSync<T>(fn: () => T): T { return fn(); },
    } as unknown as DurableObjectStorage;
    const waited: Promise<unknown>[] = [];
    const activeWorkflows = new Set<string>();
    let failEngine = true;
    const agent = {
      ctx: {
        storage,
        waitUntil(p: Promise<unknown>) { waited.push(p); },
      } as unknown as DurableObjectState,
      env: { CODEMODE_SANDBOX: { getByName: () => makeInProcessCodemodeRemote() } } as unknown as Env,
      sqlReady: true,
      destroying: false,
      activeWorkflows,
      workflowWaiters: new Map(),
      auxiliaryWork: new Set(),
      alarmJobs: new AlarmJobs(storage),
      readConfigOrNull: () => ({ id: "agt_sync_throw", key: "k" } as AgentConfig),
      requireConfig: () => ({ id: "agt_sync_throw", key: "k" } as AgentConfig),
      ensurePiEngine: () => {
        if (failEngine) throw new Error("transient engine init failure");
        return {
          executeBashStep: async () => ({}),
          executeCommitStep: async () => ({}),
          executeRegisteredTool: async () => ({}),
        };
      },
    } as unknown as Agent;

    const now = Date.now();
    const record: WorkflowRecord = {
      workflowId: "wf_throw_1",
      scope: "wf:wf_throw_1",
      status: "running",
      result: null,
      output: null,
      logs: [],
      stepsExecuted: 0,
      cachedSteps: 0,
      error: null,
      startedAt: now,
      endedAt: null,
      resumeCount: 0,
      resumedAt: null,
    };
    writeWorkflowRecord(agent, record, { code: `return "recovered";` });

    assert.throws(() => resumeInterruptedWorkflows(agent), /transient engine init failure/);
    assert.equal(activeWorkflows.has("wf_throw_1"), false, "activeWorkflows must not stay wedged after sync throw");

    // Once the transient error clears, the next resume succeeds and completes the workflow.
    failEngine = false;
    assert.equal(resumeInterruptedWorkflows(agent), 1);
    await Promise.allSettled(waited);
    const settled = sql
      .exec<{ status: string; record_json: string }>(`SELECT status, record_json FROM workflow_runs WHERE id = 'wf_throw_1'`)
      .one();
    assert.equal(settled.status, "completed");
    assert.equal((JSON.parse(settled.record_json) as WorkflowRecord).result, "recovered");
  });

  it("Findings 4 & 5 + CI fix: reattached failed/cancelled spawn_agent records 'failed', roster uses rosterChildKey, and send_message tolerates missing api.callId", async () => {
    const recorded: Array<{ id: string; childAgentId: string; childAgentKey: string; status: string }> = [];
    const childRuns = new Map<string, { id: string; status: string; text: string; output: null; usage: { costUsd: number } }>();
    const existingAgents = new Map<string, { id: string; key: string }>();
    const startCalls: Array<{ idempotencyKey?: string; prompt: string }> = [];

    const env = {
      VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!",
      TENANT_DO: {
        idFromName: (id: string) => id,
        get: () => ({
          getDefinition: async (slug: string) => ({ slug, config: { model: "mock/default", instructions: "helper", builtins: [] } }),
          resolveAgent: async (key: string) => existingAgents.get(key) ?? null,
          getMe: async () => ({ defaultModel: "mock/default" }),
          upsertAgentIndex: async () => {},
        }),
      },
      AGENT_DO: {
        idFromName: (id: string) => id,
        get: (id: string) => ({
          initAgent: async () => {},
          getRun: async (idemKey: string, byIdem?: boolean) => {
            const found = byIdem ? childRuns.get(`${id}:${idemKey}`) : undefined;
            if (!found) {
              const err = new Error("No run for that idempotency key") as Error & { code: string; status: number };
              err.code = "run_not_found";
              err.status = 404;
              throw err;
            }
            return found;
          },
          startRun: async (body: { prompt: string; idempotencyKey?: string }) => {
            startCalls.push({ prompt: body.prompt, idempotencyKey: body.idempotencyKey });
            return { id: "run_new", status: "queued", text: "", output: null, usage: { costUsd: 0 } };
          },
        }),
      },
    } as unknown as Env;

    // 1. Finding 4: reattaching a failed/cancelled existing child run records status: "failed" (not "running").
    const callId = "wftool_abcdef0123456789abcdef01";
    const expectedChildKey = "parent-key__sub_abcdef0123456789";
    existingAgents.set(expectedChildKey, { id: "agt_child_fail", key: expectedChildKey });
    childRuns.set(`agt_child_fail:wf:${callId}`, {
      id: "run_failed_1",
      status: "failed",
      text: "",
      output: null,
      usage: { costUsd: 0 },
    });

    const extNoRoster = createCamelRunDelegateExtension({
      env,
      getConfig: () => ({ id: "agt_parent", tenantId: "tnt_1", key: "parent-key", model: "mock/default", builtins: ["delegate"] } as unknown as AgentConfig),
      recordChildAgent: (rec) => { recorded.push(rec); },
      getChildAgent: (k) => (k === "sub_abcdef0123456789" || k === "agt_child_fail" || k === expectedChildKey
        ? { id: "sub_abcdef0123456789", childAgentId: "agt_child_fail", childAgentKey: expectedChildKey, status: "running", result: null }
        : null),
    });
    const spawnTool = extNoRoster.tools!.find((t) => t.name === "spawn_agent")!;
    const sendTool = extNoRoster.tools!.find((t) => t.name === "send_message")!;

    await spawnTool.execute({ prompt: "work" } as never, { callId } as never, BACKGROUND_CONTEXT);
    assert.ok(recorded.length >= 1);
    assert.equal(recorded.at(-1)!.status, "failed", "reattached failed child run must record status 'failed'");

    // CI regression test: send_message invoked with `{}` (no callId) or undefined api does not throw TypeError.
    await sendTool.execute({ childId: "sub_abcdef0123456789", prompt: "hi" } as never, {} as never, BACKGROUND_CONTEXT);
    await sendTool.execute({ childId: "sub_abcdef0123456789", prompt: "hi2" } as never, undefined as never, BACKGROUND_CONTEXT);
    assert.equal(startCalls.at(-1)?.idempotencyKey, undefined);

    // 2. Finding 5: with delegateRoster active, workflow spawn_agent composes rosterChildKey(def, handleId).
    recorded.length = 0;
    const extRoster = createCamelRunDelegateExtension({
      env,
      getConfig: () => ({
        id: "agt_parent_r",
        tenantId: "tnt_1",
        key: "parent-roster",
        model: "mock/default",
        builtins: ["delegate"],
        delegateRoster: { definitions: ["analyst"], inline: null },
      } as unknown as AgentConfig),
      recordChildAgent: (rec) => { recorded.push(rec); },
      getChildAgent: () => null,
    });
    const rosterSpawn = extRoster.tools!.find((t) => t.name === "spawn_agent")!;
    const res = (await rosterSpawn.execute(
      { definition: "analyst", prompt: "analyze" } as never,
      { callId } as never,
      BACKGROUND_CONTEXT,
    )) as { output: Array<{ text: string }> };
    const parsed = JSON.parse(res.output[0]!.text) as { id: string; childKey: string };
    assert.equal(definitionOfChildKey(parsed.childKey), "analyst", `expected rosterChildKey format, got ${parsed.childKey}`);
    assert.equal(startCalls.at(-1)?.idempotencyKey, `wf:${callId}`, "roster workflow spawn_agent still passes deterministic idempotencyKey");
  });
});

// ---------------------------------------------------------------------------
// 2. E2E tests in workerd (Miniflare) with genuine DO eviction (`ctx.abort`)
// ---------------------------------------------------------------------------

test("durable workflow resume E2E (workerd + mock/default + DO restart)", { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-wf-resume-"));
  const config = join(dir, "wrangler.json");

  // Local HTTP tool server to count side effects and synchronize DO restarts mid-step.
  const toolCounts = new Map<string, number>();
  let holdGate: { entered: () => void; release: () => void; wait: Promise<void> } | null = null;
  let holdEnteredCount = 0;
  let holdEnteredResolvers: Array<() => void> = [];

  const armHold = () => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    holdGate = {
      entered: () => {
        holdEnteredCount++;
        const pending = holdEnteredResolvers.splice(0);
        for (const r of pending) r();
      },
      release,
      wait,
    };
    return {
      waitEntered: (minCount: number) =>
        holdEnteredCount >= minCount
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              const check = () => {
                if (holdEnteredCount >= minCount) resolve();
                else holdEnteredResolvers.push(check);
              };
              holdEnteredResolvers.push(check);
            }),
      release,
    };
  };

  const toolServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const parsed = raw ? (JSON.parse(raw) as { tag?: string; args?: { tag?: string }; input?: { tag?: string } }) : {};
    const tag = parsed.args?.tag ?? parsed.input?.tag ?? parsed.tag ?? "default";

    if (req.url?.endsWith("/systemone")) {
      toolCounts.set(req.url, (toolCounts.get(req.url) ?? 0) + 1);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        answers: { spam: { type: "noul", noul: 0.2 } },
        usage: { input_tokens: 1000, output_tokens: 0, cost: 0.000042 },
      }));
      return;
    }

    if (req.url === "/tool/count") {
      const n = (toolCounts.get(tag) ?? 0) + 1;
      toolCounts.set(tag, n);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tag, count: n }));
      return;
    }

    if (req.url === "/tool/hold") {
      const n = (toolCounts.get(`hold:${tag}`) ?? 0) + 1;
      toolCounts.set(`hold:${tag}`, n);
      const gate = holdGate;
      gate?.entered();
      if (gate) {
        await Promise.race([gate.wait, new Promise<void>((r) => setTimeout(r, 10_000))]);
      }
      if (!res.destroyed) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ tag, held: true, attempt: n }));
      }
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => toolServer.listen(0, "127.0.0.1", resolve));
  const addr = toolServer.address();
  assert.ok(addr && typeof addr === "object");
  const toolUrl = `http://127.0.0.1:${addr.port}`;

  t.after(() => {
    holdGate?.release();
    toolServer.closeAllConnections();
    toolServer.close();
    rmSync(dir, { recursive: true, force: true });
  });

  writeFileSync(
    config,
    JSON.stringify({
      name: "camelrun-wf-resume-test",
      main: fileURLToPath(new URL("./fixtures/workflow-resume-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET,
        VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!",
        DEFAULT_MODEL: "mock/default",
        ALLOW_MOCK_MODEL: "true",
        ALLOW_PRIVATE_TOOL_URLS: "true",
      },
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
        ],
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }),
  );

  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const baseUrl = (await worker.url).origin;

  const { tenantId, apiKey } = await CamelRun.createTenant({
    baseUrl,
    adminKey: ADMIN_SECRET,
    name: "Workflow Resume Test",
    initialCreditsUsd: 5,
  });
  const camel = new CamelRun({ baseUrl, apiKey });
  t.after(() => camel.close());

  const peek = async (agentId: string) =>
    (await (await fetch(`${baseUrl}/test-wf/${agentId}/peek`)).json()) as {
      workflows: Array<{
        id: string;
        scope: string;
        status: string;
        started_at: number;
        ended_at: number | null;
        resume_count: number;
        resumed_at: number | null;
        has_code: number;
        record_json: string;
        state_json: string;
      }>;
      runs: Array<{ id: string; idempotency_key: string | null; status: string; prompt: string }>;
      children: Array<{ id: string; child_agent_id: string; child_agent_key: string; status: string }>;
      delegateSlots: Array<{ slot_id: string; task_id: number; state: string }>;
      stepCacheCount: number;
      jobs: string[];
      alarm: number | null;
    };

  const resetAgent = async (agentId: string) => {
    const res = await fetch(`${baseUrl}/test-wf/${agentId}/reset`);
    assert.equal(res.status, 204);
  };

  const wakeAgent = async (agentId: string) => {
    const res = await fetch(`${baseUrl}/test-wf/${agentId}/wake`);
    assert.equal(res.status, 204);
  };

  const countParams = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
  const makeAgent = (key: string, extraBuiltins: string[] = []) =>
    camel.agents.upsert(key, {
      model: "mock/default",
      builtins: [...extraBuiltins],
      tools: [
        { name: "count_side_effect", description: "Counts calls", parameters: countParams, url: `${toolUrl}/tool/count` },
        { name: "hold_step", description: "Holds until released", parameters: countParams, url: `${toolUrl}/tool/hold` },
      ],
    });

  await t.test("run_workflow decisions keep the parent scope and cached spend across eviction", async () => {
    const send = async (path: string, method: string, body: unknown) => {
      const res = await fetch(baseUrl + path, {
        method, headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.ok(res.ok, `${path} returned ${res.status}`);
      return res;
    };
    for (const scope of ["host", "override", null]) {
      const prefix = scope ? `/v2/key-scopes/${scope}` : "/v2";
      await send(`${prefix}/providers/openrouter`, "PUT", {
        apiKey: "test-only", baseUrl: `${toolUrl}/${scope ?? "tenant"}`,
      });
    }
    for (const keyScope of ["override", null]) {
      const tag = keyScope ?? "tenant";
      const path = `/v2/agents/wf-decision-${tag}`;
      const agent = await (await send(path, "PUT", {
        model: "mock/default", builtins: ["workflows"], keyScope: "host",
        tools: [{ name: "hold_step", description: "Hold", parameters: countParams, url: `${toolUrl}/tool/hold` }],
      })).json() as { id: string };
      const code = `
        const ask = state => wf.decide({ model: "typesafe/jev-1.14", state, questions: { spam: { type: "noul", instructions: "Spam?" } } });
        await ask("before");
        await wf.tool("hold_step", { tag: "${tag}" });
        return (await ask("after")).model;
      `;
      const gate = armHold();
      try {
        const args = JSON.stringify({ code, wait: false, budgetUsd: 1 });
        await send(path + "/runs", "POST", { prompt: `[CALL:run_workflow(${args})]`, keyScope, wait: true });
        const row = await until(async () => (await peek(agent.id)).workflows[0],
          w => !!w && (w.status !== "running" || toolCounts.has("hold:" + tag)), "decision before eviction");
        assert.equal(row.status, "running", row.record_json);
        assert.equal(toolCounts.get(`/${tag}/systemone`), 1);
        const state = JSON.parse(row.state_json);
        assert.equal(state.decisionKeyScope, keyScope);
        assert.equal(state.totalCostUsd, 0.000042);
        assert.equal(JSON.parse(row.record_json).costUsd, 0.000042);
        await resetAgent(agent.id);
      } finally {
        gate.release();
      }
      await wakeAgent(agent.id);
      const done = await until(async () => (await peek(agent.id)).workflows[0],
        w => !!w && w.status !== "running", "decision after eviction");
      assert.equal(done.status, "completed", done.record_json);
      assert.ok(done.resume_count > 0);
      const record = JSON.parse(done.record_json);
      assert.equal(record.result, "openrouter/typesafe/jev-1.14");
      assert.equal(record.costUsd, 0.000084);
      assert.deepEqual(record.perModel[record.result], { steps: 2, costUsd: 0.000084 });
      assert.equal(toolCounts.get(`/${tag}/systemone`), 2, "cached decision was not repeated");
      assert.equal(toolCounts.has("/host/systemone"), false);
    }
  });

  await t.test("revoking camelrun.decide stops fresh decisions in a running workflow", async () => {
    await camel.providers.set("openrouter", { apiKey: "test-only", baseUrl: `${toolUrl}/revocation` });
    const key = "wf-decision-revocation";
    const agent = await makeAgent(key);
    const gate = armHold();
    const started = await agent.runWorkflow(`
      const ask = state => wf.decide({ model: "typesafe/jev-1.14", state, questions: { spam: { type: "noul", instructions: "Spam?" } } });
      await ask("allowed");
      await wf.tool("hold_step", { tag: "revoke" });
      return await ask("revoked");
    `, { wait: false });
    const poll = () => agent.getWorkflow(started.workflowId!);
    try {
      const held = await until(poll, w => w.status !== "running" || toolCounts.has("hold:revoke"), "first decision");
      assert.equal(held.status, "running", JSON.stringify(held.error));
      assert.equal(toolCounts.get("/revocation/systemone"), 1);
      await camel.agents.upsert(key, { builtinTools: [] });
    } finally {
      gate.release();
    }
    const done = await until(poll, w => w.status !== "running", "revoked decision");
    assert.equal(done.status, "failed");
    assert.match(done.error?.message ?? "", /camelrun\.decide is disabled by builtinTools/);
    assert.equal(toolCounts.get("/revocation/systemone"), 1, "no second provider dispatch");
    assert.equal(done.costUsd, 0.000042);
  });

  await t.test("wait:false multi-step workflow resumes automatically via DO alarm after mid-run restart, replaying finished steps and reattaching wf.agent", async () => {
    const agent = await makeAgent("wf-resume-idem");
    const code = `
      const s1 = await wf.tool("count_side_effect", { tag: "idem-s1" });
      const s2 = await wf.agent("[DELAY:1000] step two analysis");
      const s3 = await wf.tool("count_side_effect", { tag: "idem-s3" });
      return { s1, s2Text: s2.text, s2Id: s2.id, s3 };
    `;

    const started = await agent.runWorkflow(code, { idempotencyKey: "resume-idem-1", wait: false });
    assert.equal(started.status, "running");
    assert.equal(started.resumeCount, 0);
    assert.equal(started.resumedAt, null);
    assert.equal(started.scope, "wf:resume-idem-1");

    // Wait until step 1 finished and step 2's agent run is in flight in SQLite.
    await until(
      async () => {
        const p = await peek(agent.id);
        return { s1: toolCounts.get("idem-s1") ?? 0, runs: p.runs.length, jobs: p.jobs, alarm: p.alarm };
      },
      (s) => s.s1 === 1 && s.runs >= 1,
      "step 1 done and step 2 run started",
    );
    const beforeReset = await peek(agent.id);
    assert.ok(beforeReset.jobs.includes("camelrun:workflow_active"), `expected recovery job in ${beforeReset.jobs}`);
    assert.ok(beforeReset.alarm !== null, "durable DO alarm must be pre-armed before reset");

    // Force a genuine AgentDO isolate restart mid-run.
    await resetAgent(agent.id);

    // Do NOT call GET /workflows/:id yet — wake ONLY via DO alarm to prove zero-caller-action resume!
    await wakeAgent(agent.id);

    // Wait via internal peek (no API call) until the workflow settles on its own!
    await until(
      async () => (await peek(agent.id)).workflows.find((w) => w.id === started.workflowId),
      (w) => w !== undefined && w.status !== "running",
      "alarm-resumed workflow to settle",
    );

    const finalRecord = await agent.getWorkflow<{
      s1: { tag: string; count: number };
      s2Text: string;
      s2Id: string;
      s3: { tag: string; count: number };
    }>(started.workflowId!);
    assert.equal(finalRecord.status, "completed", JSON.stringify(finalRecord.error));
    assert.equal(finalRecord.resumeCount, 1);
    assert.equal(typeof finalRecord.resumedAt, "number");
    assert.ok(finalRecord.resumedAt! >= finalRecord.startedAt!);
    assert.ok((finalRecord.cachedSteps ?? 0) >= 1, `expected >=1 cached step, got ${finalRecord.cachedSteps}`);
    assert.equal(toolCounts.get("idem-s1"), 1, "step 1 must be replayed from step_cache, not re-executed");
    assert.equal(toolCounts.get("idem-s3"), 1, "step 3 must execute once");
    assert.equal(finalRecord.result?.s1.count, 1);
    assert.match(finalRecord.result?.s2Text ?? "", /step two analysis/);
    assert.equal(finalRecord.result?.s3.count, 1);

    const after = await peek(agent.id);
    assert.equal(after.runs.length, 1, "wf.agent must reattach to the existing run instead of starting a second run");
    assert.equal(after.runs[0]!.id, finalRecord.result?.s2Id);
    assert.ok(!after.jobs.includes("camelrun:workflow_active"), "recovery alarm job must be cancelled once settled");
    const wfRow = after.workflows.find((w) => w.id === started.workflowId);
    assert.equal(wfRow?.has_code, 0, "stored code is cleared after terminal settlement");
  });

  await t.test("workflow without idempotencyKey also resumes using its durable internal scope", async () => {
    const agent = await makeAgent("wf-resume-noidem");
    const code = `
      const s1 = await wf.tool("count_side_effect", { tag: "noidem-s1" });
      const s2 = await wf.agent("[DELAY:1000] internal scope run");
      const s3 = await wf.tool("count_side_effect", { tag: "noidem-s3" });
      return { s1: s1.count, s2: s2.text, s3: s3.count };
    `;

    const started = await agent.runWorkflow(code, { wait: false });
    assert.equal(started.status, "running");
    assert.equal(started.scope, `wf:${started.workflowId}`);

    await until(
      async () => ({ s1: toolCounts.get("noidem-s1") ?? 0, runs: (await peek(agent.id)).runs.length }),
      (s) => s.s1 === 1 && s.runs >= 1,
      "no-idempotencyKey workflow to enter step 2",
    );

    await resetAgent(agent.id);
    await wakeAgent(agent.id);

    const done = await until(
      () => agent.getWorkflow<{ s1: number; s2: string; s3: number }>(started.workflowId!),
      (r) => r.status !== "running",
      "no-idempotencyKey workflow to complete after restart",
    );
    assert.equal(done.status, "completed", JSON.stringify(done.error));
    assert.equal(done.scope, `wf:${started.workflowId}`);
    assert.ok((done.resumeCount ?? 0) >= 1);
    assert.equal(typeof done.resumedAt, "number");
    assert.equal(toolCounts.get("noidem-s1"), 1, "step 1 must replay from durable internal scope");
    assert.equal(toolCounts.get("noidem-s3"), 1);
    assert.equal((await peek(agent.id)).runs.length, 1, "wf.agent must not duplicate run on resume");
  });

  await t.test("in-flight child run via spawn_agent + send_message(wait:true) reattaches without starting a second child run", async () => {
    const parent = await makeAgent("wf-resume-parent", ["delegate"]);
    const code = `
      const child = await wf.tool("spawn_agent", { prompt: "Child init" });
      const reply = await wf.tool("send_message", {
        childId: child.id,
        prompt: "[DELAY:1200] child heavy work",
        wait: true,
      });
      return { childAgentId: child.childAgentId, initRunId: child.runId, workRunId: reply.id, workText: reply.text };
    `;

    const started = await parent.runWorkflow(code, { idempotencyKey: "resume-child-1", wait: false });
    assert.equal(started.status, "running");

    // Wait until spawn_agent created the child and send_message started the second run on the child DO.
    const childId = await until(
      async () => {
        const p = await peek(parent.id);
        const child = p.children[0];
        if (!child) return null;
        const cp = await peek(child.child_agent_id);
        return cp.runs.length >= 2 ? child.child_agent_id : null;
      },
      (id) => id !== null,
      "child agent to start the send_message run",
    );

    // Crash and restart the PARENT DO while send_message(wait:true) is awaiting the child!
    await resetAgent(parent.id);
    await wakeAgent(parent.id);

    const done = await until(
      () =>
        parent.getWorkflow<{ childAgentId: string; initRunId: string; workRunId: string; workText: string }>(
          started.workflowId!,
        ),
      (r) => r.status !== "running",
      "parent workflow to reattach to child and finish",
    );
    assert.equal(done.status, "completed", JSON.stringify(done.error));
    assert.ok((done.resumeCount ?? 0) >= 1);
    assert.equal(done.result?.childAgentId, childId);
    assert.match(done.result?.workText ?? "", /child heavy work/);

    const childAfter = await peek(childId!);
    assert.equal(
      childAfter.runs.length,
      2,
      `child must have exactly 2 runs (spawn_agent + reattached send_message), got ${JSON.stringify(childAfter.runs)}`,
    );
    assert.equal(childAfter.runs[1]!.id, done.result?.workRunId);
  });

  await t.test("in-flight wf.tool('delegate') reattaches across parent DO restart with deterministic wftool_ handleId and consumed standaloneSignals", async () => {
    const parent = await camel.agents.upsert("wf-resume-delegate-parent", {
      model: "mock/default",
      builtins: ["delegate"],
      delegate: { maxParallel: 1 },
      tools: [
        { name: "count_side_effect", description: "Counts calls", parameters: countParams, url: `${toolUrl}/tool/count` },
      ],
    });
    const code = `
      const s1 = await wf.tool("count_side_effect", { tag: "del-s1" });
      const d1 = await wf.tool("delegate", { prompt: "[DELAY:1200] delegated part one" });
      const [d2, d3] = await wf.parallel([
        () => wf.tool("delegate", { prompt: "[DELAY:300] delegated part two" }),
        () => wf.tool("delegate", { prompt: "[DELAY:300] delegated part three" }),
      ]);
      const s3 = await wf.tool("count_side_effect", { tag: "del-s3" });
      return {
        s1: s1.count,
        d1ChildId: d1.childAgentId,
        d1RunId: d1.runId,
        d1Text: d1.text,
        d2Text: d2.text,
        d3Text: d3.text,
        s3: s3.count,
      };
    `;

    const started = await parent.runWorkflow(code, { idempotencyKey: "resume-delegate-1", wait: false });
    assert.equal(started.status, "running");

    // Wait until step 1 finished and d1's child agent + run are active.
    const d1ChildId = await until(
      async () => {
        const p = await peek(parent.id);
        const child = p.children[0];
        if (!child || (toolCounts.get("del-s1") ?? 0) < 1) return null;
        const cp = await peek(child.child_agent_id);
        return cp.runs.length >= 1 ? child.child_agent_id : null;
      },
      (id) => id !== null,
      "delegate step d1 child run to start",
    );

    // Crash and restart the PARENT DO while wf.tool("delegate") is parked on ChildRunSettled!
    await resetAgent(parent.id);
    await wakeAgent(parent.id);

    const done = await until(
      () =>
        parent.getWorkflow<{
          s1: number;
          d1ChildId: string;
          d1RunId: string;
          d1Text: string;
          d2Text: string;
          d3Text: string;
          s3: number;
        }>(started.workflowId!),
      (r) => r.status !== "running",
      "resumed delegate workflow to complete",
    );
    assert.equal(done.status, "completed", JSON.stringify(done.error));
    assert.ok((done.resumeCount ?? 0) >= 1);
    assert.equal(toolCounts.get("del-s1"), 1, "step 1 must replay from cache");
    assert.equal(toolCounts.get("del-s3"), 1, "step 3 must run once");
    assert.equal(done.result?.d1ChildId, d1ChildId);
    assert.match(done.result?.d1Text ?? "", /delegated part one/);
    assert.match(done.result?.d2Text ?? "", /delegated part two/);
    assert.match(done.result?.d3Text ?? "", /delegated part three/);

    const childAfter = await peek(d1ChildId!);
    assert.equal(
      childAfter.runs.length,
      1,
      `d1 child must have exactly 1 run (reattached, not duplicated), got ${JSON.stringify(childAfter.runs)}`,
    );
    assert.equal(childAfter.runs[0]!.id, done.result?.d1RunId);

    const parentAfter = await peek(parent.id);
    assert.equal(parentAfter.delegateSlots.length, 0, "all delegate_slots must be released after workflow settles");
  });

  await t.test("bounded retry cap stops a crash-looping workflow after WF_MAX_RESUME_ATTEMPTS with workflow_resume_limit", async () => {
    const agent = await makeAgent("wf-resume-cap");
    holdEnteredCount = 0;
    const gate = armHold();

    const code = `
      const r = await wf.tool("hold_step", { tag: "cap" });
      return r;
    `;
    const started = await agent.runWorkflow(code, { idempotencyKey: "resume-cap-1", wait: false });
    assert.equal(started.status, "running");

    // Initial attempt (0) + WF_MAX_RESUME_ATTEMPTS (5) resumes: each enters hold_step, then we crash the DO.
    for (let attempt = 1; attempt <= WF_MAX_RESUME_ATTEMPTS + 1; attempt++) {
      await gate.waitEntered(attempt);
      await resetAgent(agent.id);
      await wakeAgent(agent.id);
    }

    const failed = await until(
      () => agent.getWorkflow(started.workflowId!),
      (r) => r.status !== "running",
      "workflow to fail at resume retry cap",
    );
    gate.release();

    assert.equal(failed.status, "failed");
    assert.equal(failed.error?.code, "workflow_resume_limit");
    assert.match(failed.error?.message ?? "", new RegExp(`${WF_MAX_RESUME_ATTEMPTS}`));
    assert.equal(failed.resumeCount, WF_MAX_RESUME_ATTEMPTS);
    assert.equal(typeof failed.resumedAt, "number");
    assert.equal(typeof failed.endedAt, "number");
    assert.equal(toolCounts.get("hold:cap"), WF_MAX_RESUME_ATTEMPTS + 1, "initial + 5 resumes, then stopped");

    const after = await peek(agent.id);
    assert.ok(!after.jobs.includes("camelrun:workflow_active"), "recovery job must be removed once capped");
  });

  await t.test("6-hour wall-time limit across resumes and legacy code=NULL fallback", async () => {
    const agent = await makeAgent("wf-resume-wall");
    holdEnteredCount = 0;
    const gate = armHold();

    const started = await agent.runWorkflow(`return await wf.tool("hold_step", { tag: "wall" });`, {
      idempotencyKey: "resume-wall-1",
      wait: false,
    });
    await gate.waitEntered(1);
    await resetAgent(agent.id);

    // Backdate startedAt past the 6-hour total wall limit before waking.
    const backRes = await fetch(`${baseUrl}/test-wf/${agent.id}/backdate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflowId: started.workflowId, startedAt: Date.now() - WF_MAX_WALL_MS - 60_000 }),
    });
    assert.equal(backRes.status, 204);
    gate.release();

    const timedOut = await agent.getWorkflow(started.workflowId!);
    assert.equal(timedOut.status, "failed");
    assert.equal(timedOut.error?.code, "workflow_failed");
    assert.match(timedOut.error?.message ?? "", /Workflow time limit/);

    // A legacy pre-deploy running row (code = NULL) settles cleanly as workflow_interrupted.
    const seedRes = await fetch(`${baseUrl}/test-wf/${agent.id}/seed-legacy`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflowId: "wf_legacy_1", scope: "wf:legacy" }),
    });
    assert.equal(seedRes.status, 204);
    const legacy = await agent.getWorkflow("wf_legacy_1");
    assert.equal(legacy.status, "failed");
    assert.equal(legacy.error?.code, "workflow_interrupted");
    assert.equal(legacy.resumeCount, 0);
    assert.equal(legacy.resumedAt, null);
  });

  await t.test("wait:true call whose HTTP connection dies keeps running in the DO and GET returns the completed record", async () => {
    const agent = await makeAgent("wf-wait-disconnect");
    holdEnteredCount = 0;
    const gate = armHold();

    const ac = new AbortController();
    const dropCode = `const h = await wf.tool("hold_step", { tag: "drop" }); const c = await wf.tool("count_side_effect", { tag: "drop-after" }); return { held: h.held, count: c.count };`;
    const pendingReq = fetch(`${baseUrl}/v2/agents/${agent.key}/workflows`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        code: dropCode,
        idempotencyKey: "wait-drop-1",
        wait: true,
      }),
      signal: ac.signal,
    }).catch(() => null);

    // Wait until the workflow is actively running inside hold_step, then kill the client HTTP connection.
    await gate.waitEntered(1);
    const mid = await peek(agent.id);
    const wfRow = mid.workflows.find((w) => w.scope === "wf:wait-drop-1");
    assert.ok(wfRow, "wait:true workflow must be persisted as running");
    assert.equal(wfRow.status, "running");

    ac.abort();
    await pendingReq;

    // Also verify a wait:false poll with the same idempotencyKey (and code) returns the still-running workflow, not a duplicate.
    const attached = await agent.runWorkflow(dropCode, { idempotencyKey: "wait-drop-1", wait: false });
    assert.equal(attached.workflowId, wfRow.id);
    assert.equal(attached.status, "running");

    // Release hold_step and confirm the workflow finishes even though the original HTTP caller disconnected.
    gate.release();
    const completed = await until(
      () => agent.getWorkflow<{ held: boolean; count: number }>(wfRow.id),
      (r) => r.status !== "running",
      "disconnected wait:true workflow to finish",
    );
    assert.equal(completed.status, "completed", JSON.stringify(completed.error));
    assert.deepEqual(completed.result, { held: true, count: 1 });
    assert.equal(toolCounts.get("drop-after"), 1);
  });

  await t.test("Finding 2: attached wait:true callers reject immediately with 409 agent_deleting when agent deletion begins", async () => {
    const agent = await makeAgent("wf-delete-waiter");
    holdEnteredCount = 0;
    const gate = armHold();

    const delCode = `return await wf.tool("hold_step", { tag: "del" });`;
    const started = await agent.runWorkflow(delCode, {
      idempotencyKey: "wf-del-1",
      wait: false,
    });
    assert.equal(started.status, "running");
    await gate.waitEntered(1);

    // Attach a second caller with wait:true on the same idempotencyKey.
    const waiterResPromise = fetch(`${baseUrl}/v2/agents/${agent.key}/workflows`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ code: delCode, idempotencyKey: "wf-del-1", wait: true }),
    });

    // Give the waiter a moment to register in AgentDO.workflowWaiters, then begin deletion.
    await new Promise((r) => setTimeout(r, 150));
    const delRes = await fetch(`${baseUrl}/test-wf/${agent.id}/begin-delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId, agentId: agent.id }),
    });
    assert.equal(delRes.status, 200);

    const waiterRes = await waiterResPromise;
    gate.release();
    assert.equal(waiterRes.status, 409);
    const body = (await waiterRes.json()) as { error?: { code?: string }; code?: string };
    assert.equal(body.error?.code ?? body.code, "agent_deleting");
  });

  await t.test("Finding 3: workflow scripts exceeding WORKFLOW_CODE_MAX_BYTES (512 KiB) fail with 413 payload_too_large before writing SQLite", async () => {
    const agent = await makeAgent("wf-code-cap");
    const oversized = `return "${"x".repeat(WORKFLOW_CODE_MAX_BYTES)}";`;
    const res = await fetch(`${baseUrl}/v2/agents/${agent.key}/workflows`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ code: oversized, wait: false }),
    });
    assert.equal(res.status, 413);
    const body = (await res.json()) as { error?: { code?: string }; code?: string };
    assert.equal(body.error?.code ?? body.code, "payload_too_large");
    assert.equal((await peek(agent.id)).workflows.length, 0, "rejected oversized script must not write a workflow_runs row");
  });
});
