/**
 * PR 1d tests: remaining Class A parking & transaction/safety guarantees for background scripts:
 * - `wf.sleep(ms)` above 2 s parks durably on a `"timer"` wait instead of holding a VM or ScriptClock;
 * - `202` async webhook tools persist `workflow_waits` + inflight sentinel pre-POST, reattach mid-POST,
 *   settle fast callbacks without parking, handle sync 2xx inline, and reject with `tool_timeout` on expiry;
 * - `spec.client` and WebSocket `client_tool` calls park without `asyncTools`, with REST + Hosted MCP parity;
 * - `B-L4` atomic SQLite commit staging AgentDO SQLite mutations (`memory_write` / `memory_mounts`) with `step_cache`;
 * - Decision 8 owner-asserted mutating `wf.tool` guard (`CustomToolSpec.mutating`, `McpServerSpec.mutatingTools`,
 *   opt-in `{ mutating: true }`) failing closed with `workflow_step_interrupted` on mid-call restart.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadQuickJSWasm } from "@earendil-works/pi-codemode";
import { serveCodemodeRemote, type CodemodeRemote } from "@earendil-works/pi-codemode/portable";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { buildAgentWsUrl } from "../sdk/src/tools.ts";
import { AlarmJobs } from "../worker/src/lib/alarm-jobs.ts";
import {
  hasInteractiveWait,
  isInteractiveWaitKind,
  isInteractiveWorkflowWait,
  isOwnerMutatingTool,
  shouldParkSleep,
  WF_MAX_PARKS,
} from "../worker/src/lib/codemode-park-policy.ts";
import { apiError } from "../worker/src/lib/error-codes.ts";
import {
  executeAgentWorkflow,
  WF_COMMITTED_STEP_KEY,
  WF_STEP_ENVELOPE_KEY,
  WorkflowCallParkedSignal,
  wrapCommittedStepResult,
  wrapWorkflowStepValue,
  type WorkflowHostCallbacks,
} from "../worker/src/workflows.ts";
import type { Agent } from "../worker/src/agent/context.ts";
import type { LiveWorkflowAttempt, ParkedWaitSpec } from "../worker/src/agent/workflow-waits.ts";
import type { AgentConfig } from "../worker/src/types.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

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

const {
  buildExpiredWaitOutcome,
  createBoundedStepCache,
  expireDueWorkflowWaits,
  outcomeToStepCacheJson,
  parkWorkflowTx,
  registerLiveAttempt,
  resetScopeDeliveryJournal,
  respondToWorkflowWaitImpl,
  stepCacheRawToOutcome,
} = await import("../worker/src/agent/workflow-waits.ts");
const {
  clearMutatingToolInflightTx,
  commitToolStepAtomicallyTx,
  markMutatingToolInflightTx,
  prePostAsyncWebhookTx,
  runWithWorkflowLocalSqlTx,
  settleAsyncWebhookInlineTx,
  stageWorkflowLocalSqlWrite,
} = await import("../worker/src/agent/workflow-class-a.ts");
cfHooks.deregister();

const ADMIN_SECRET = "test-admin-secret-wf-1d";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const TOOL_IDENTITY_ISSUER = "http://127.0.0.1:9/v2";
const toolIdentityKey = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });

function setupUnitAgent() {
  const sql = nodeSqlStorage();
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
      state_json TEXT,
      code_hash TEXT,
      park_count INTEGER NOT NULL DEFAULT 0,
      attempt_epoch INTEGER NOT NULL DEFAULT 1,
      active_elapsed_ms INTEGER NOT NULL DEFAULT 0,
      prelude_hash TEXT,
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
    CREATE TABLE workflow_waits (
      wait_id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      step_key TEXT NOT NULL,
      call_id INTEGER,
      kind TEXT NOT NULL,
      tool_name TEXT,
      status TEXT NOT NULL,
      is_slow INTEGER NOT NULL DEFAULT 0,
      actor TEXT,
      key_id TEXT,
      prompt_json TEXT,
      meta_json TEXT,
      answer_json TEXT,
      created_at INTEGER NOT NULL,
      slow_at INTEGER,
      next_poll_at INTEGER,
      expires_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE TABLE runtime_kv (
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    );
    CREATE TABLE app_webhook_deliveries (
      id TEXT PRIMARY KEY,
      message_json TEXT NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      required INTEGER NOT NULL DEFAULT 0
    );
  `);
  const storage = {
    sql,
    transactionSync: <T>(fn: () => T): T => fn(),
  } as unknown as DurableObjectStorage;
  const alarmJobs = new AlarmJobs(storage);
  const agent = {
    ctx: { storage, waitUntil: () => {} },
    alarmJobs,
    activeWorkflows: new Set<string>(),
    workflowWaiters: new Map(),
    destroying: false,
    sqlReady: true,
    ensureSql: () => {},
    readConfigOrNull: () =>
      ({
        id: "ag_unit_1d",
        key: "unit-1d",
        tenantId: "ten_unit_1d",
        model: "mock/default",
      }) as AgentConfig,
  } as unknown as Agent;
  return { sql, agent };
}

function makeQuickJsRemote(wasm: Awaited<ReturnType<typeof loadQuickJSWasm>>): () => CodemodeRemote {
  return () => ({
    async execute(request, exchange) {
      await serveCodemodeRemote(request, exchange, {
        wasm,
        maxInterruptBudget: 1_000_000,
        maxMemoryLimitBytes: 32 * 1024 * 1024,
      });
    },
  });
}

async function until<T>(
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  label: string,
  timeoutMs = 25_000,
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
// 1. Unit tests
// ---------------------------------------------------------------------------

describe("PR 1d policy, ScriptClock, B-L4 SQLite tx, non-interactive waits (unit)", () => {
  it("classifies sleep park thresholds, interactive wait filtering (incl. wsTool), and owner mutating flags", () => {
    assert.equal(shouldParkSleep(0), false);
    assert.equal(shouldParkSleep(2_000), false);
    assert.equal(shouldParkSleep(2_001), true);

    assert.equal(isInteractiveWaitKind("human"), true);
    assert.equal(isInteractiveWaitKind("approval"), true);
    assert.equal(isInteractiveWaitKind("client_tool"), true);
    assert.equal(isInteractiveWaitKind("timer"), false);
    assert.equal(isInteractiveWaitKind("webhook_callback"), false);

    assert.equal(isInteractiveWorkflowWait({ kind: "client_tool" }), true);
    assert.equal(isInteractiveWorkflowWait({ kind: "client_tool", prompt: { wsTool: true } }), false);
    assert.equal(hasInteractiveWait([{ kind: "timer" }, { kind: "webhook_callback" }]), false);
    assert.equal(hasInteractiveWait([{ kind: "client_tool", prompt: { wsTool: true } }]), false);
    assert.equal(
      hasInteractiveWait([{ kind: "timer" }, { kind: "client_tool", prompt: { clientTool: true } }]),
      true,
    );

    const cfg = {
      id: "ag_1",
      key: "a1",
      tenantId: "ten_1",
      model: "mock/default",
      tools: [
        { name: "webhook_mut", url: "https://example.com/m", mutating: true },
        { name: "webhook_ro", url: "https://example.com/r", mutating: false },
      ],
      mcpServers: [
        { name: "srv", url: "https://mcp.example.com", mutatingTools: ["danger_op"] },
      ],
    } as AgentConfig;
    assert.equal(isOwnerMutatingTool("webhook_mut", cfg), true);
    assert.equal(isOwnerMutatingTool("webhook_ro", cfg), false);
    assert.equal(isOwnerMutatingTool("srv__danger_op", cfg), true);
    assert.equal(isOwnerMutatingTool("srv__safe_op", cfg), false);
    assert.equal(isOwnerMutatingTool("unknown_tool", cfg), false);
  });

  it("excludes durable sleep > 2 s from ScriptClock while counting short inline sleeps", async () => {
    const wasm = await loadQuickJSWasm();
    const remote = makeQuickJsRemote(wasm);
    const cache = new Map<string, unknown>();
    const baseCallbacks: WorkflowHostCallbacks = {
      getCachedStep: (s, k) => cache.get(`${s}:${k}`),
      putCachedStep: (s, k, v) => {
        cache.set(`${s}:${k}`, v);
      },
      runAgentStep: async () => ({}),
      runBashStep: async () => ({}),
      runCommitStep: async () => ({}),
      runToolStep: async () => ({}),
      runSleepStep: async (requestedMs) => {
        await new Promise((r) => setTimeout(r, 350));
        return { sleptMs: requestedMs };
      },
    };

    // Durable sleep > 2 s executes via clock.step -> does NOT trigger 200 ms ScriptClock timeout.
    const parkedSleep = await executeAgentWorkflow(
      "wf_clock_1",
      "wf:clock_1",
      "return await wf.sleep(2500);",
      baseCallbacks,
      { timeoutMs: 200, remote },
    );
    assert.equal(parkedSleep.status, "completed", parkedSleep.error?.message);
    assert.deepEqual(parkedSleep.result, { sleptMs: 2500 });

    // Inline sleep <= 2 s stays outside clock.step -> counts against ScriptClock and hits 190 ms script timeout.
    const inlineTooSlow = await executeAgentWorkflow(
      "wf_clock_2",
      "wf:clock_2",
      "await wf.sleep(150); await wf.sleep(150); return 'late';",
      baseCallbacks,
      { timeoutMs: 190, remote },
    );
    assert.equal(inlineTooSlow.status, "failed");
    assert.equal(inlineTooSlow.error?.code, "workflow_timeout");
  });

  it("commits staged B-L4 local SQLite writes atomically with step_cache and rolls back both on error or stale epoch", async () => {
    const { sql, agent } = setupUnitAgent();
    const wfId = "wf_bl4_unit";
    const scope = `wf:${wfId}`;
    sql.exec(
      `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, code, attempt_epoch)
         VALUES (?1, ?2, 'running', '{}', ?3, 'return 1;', 1)`,
      wfId,
      scope,
      Date.now(),
    );
    agent.activeWorkflows.add(wfId);
    const stepCache = createBoundedStepCache(agent, scope);
    const attempt: LiveWorkflowAttempt = {
      workflowId: wfId,
      scope,
      epoch: 1,
      attemptStartedAt: Date.now(),
      priorActiveElapsedMs: 0,
      parkAbortController: new AbortController(),
      stepCache,
      pendingParks: new Map(),
      parked: false,
      idled: false,
      finished: false,
    };
    registerLiveAttempt(agent, attempt);

    const { value, stagedWrites } = await runWithWorkflowLocalSqlTx(async () => {
      assert.equal(
        stageWorkflowLocalSqlWrite((s) => {
          s.exec(`INSERT INTO runtime_kv (k, v) VALUES ('bl4_key', 'bl4_val')`);
        }),
        true,
      );
      return { ok: true };
    });
    const deliv1 = commitToolStepAtomicallyTx(agent, attempt, scope, "tool:memory_write:1", 1, value, stagedWrites);
    assert.equal(deliv1.deliverySeq, 1);
    assert.equal(
      sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'bl4_key'`).one().v,
      "bl4_val",
    );
    const row1 = sql
      .exec<{ call_id: number | null; delivery_seq: number | null; delivered_at: number | null }>(
        `SELECT call_id, delivery_seq, delivered_at FROM step_cache WHERE step_key = 'tool:memory_write:1'`,
      )
      .one();
    assert.equal(row1.call_id, 1);
    assert.equal(row1.delivery_seq, 1);
    assert.equal(typeof row1.delivered_at, "number");
    assert.deepEqual(stepCache.get(scope, "tool:memory_write:1"), wrapWorkflowStepValue({ ok: true }));

    // Use a real SQLite transaction implementation to verify atomic rollback if a staged write throws.
    (agent.ctx.storage as { transactionSync: <T>(fn: () => T) => T }).transactionSync = <T>(fn: () => T): T => {
      sql.exec("BEGIN IMMEDIATE");
      try {
        const res = fn();
        sql.exec("COMMIT");
        return res;
      } catch (err) {
        sql.exec("ROLLBACK");
        throw err;
      }
    };
    assert.throws(() => {
      commitToolStepAtomicallyTx(agent, attempt, scope, "tool:memory_write:2", 2, { ok: true }, [
        (s) => {
          s.exec(`INSERT INTO runtime_kv (k, v) VALUES ('bl4_rollback', 'should_not_commit')`);
        },
        () => {
          throw new Error("boom inside staged write");
        },
      ]);
    }, /boom inside staged write/);
    assert.equal(sql.exec(`SELECT 1 FROM runtime_kv WHERE k = 'bl4_rollback'`).toArray().length, 0);
    assert.equal(sql.exec(`SELECT 1 FROM step_cache WHERE step_key = 'tool:memory_write:2'`).toArray().length, 0);
    assert.equal(stepCache.get(scope, "tool:memory_write:2"), undefined);

    // Stale epoch is refused without committing SQLite or BoundedStepCache.
    sql.exec(`UPDATE workflow_runs SET attempt_epoch = 2 WHERE id = ?1`, wfId);
    assert.throws(() => {
      commitToolStepAtomicallyTx(agent, attempt, scope, "tool:memory_write:3", 3, { ok: true }, [
        (s) => {
          s.exec(`INSERT INTO runtime_kv (k, v) VALUES ('bl4_stale', 'no')`);
        },
      ]);
    }, /workflow_stale_epoch/);
    assert.equal(sql.exec(`SELECT 1 FROM runtime_kv WHERE k = 'bl4_stale'`).toArray().length, 0);
    assert.equal(stepCache.get(scope, "tool:memory_write:3"), undefined);

    // HIGH 2: when a mutating tool executes and commitToolStepAtomicallyTx subsequently fails,
    // the pre-written inflight sentinel must remain intact (with delivery_seq NULL) so replay fails closed.
    sql.exec(`UPDATE workflow_runs SET attempt_epoch = 1 WHERE id = ?1`, wfId);
    markMutatingToolInflightTx(agent, attempt, scope, "tool:mut:commit_fail", undefined, 4);
    assert.throws(() => {
      commitToolStepAtomicallyTx(agent, attempt, scope, "tool:mut:commit_fail", 4, { ok: true }, [
        () => {
          throw new Error("simulated post-tool SQLite commit failure");
        },
      ]);
    }, /simulated post-tool SQLite commit failure/);
    const preserved = sql
      .exec<{ result_json: string; delivery_seq: number | null }>(
        `SELECT result_json, delivery_seq FROM step_cache WHERE scope = ?1 AND step_key = ?2`,
        scope,
        "tool:mut:commit_fail",
      )
      .one();
    assert.equal(JSON.parse(preserved.result_json).__camelrun_wf_inflight_v1__, true);
    assert.equal(preserved.delivery_seq, null);
    assert.throws(
      () => markMutatingToolInflightTx(agent, attempt, scope, "tool:mut:commit_fail", undefined, 4),
      (err: any) => err?.code === "workflow_step_interrupted",
    );
  });

  it("rejects manual responses on non-interactive waits and translates client_tool answers/declines/expirations", async () => {
    const { sql, agent } = setupUnitAgent();
    const wfId = "wf_waits_unit";
    const scope = `wf:${wfId}`;
    const now = Date.now();
    sql.exec(
      `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, code, attempt_epoch)
         VALUES (?1, ?2, 'parked', '{}', ?3, 'return 1;', 2)`,
      wfId,
      scope,
      now,
    );
    const insertWait = (waitId: string, stepKey: string, kind: string, metaJson: string, promptJson = "{}") => {
      sql.exec(
        `INSERT INTO workflow_waits (wait_id, workflow_id, scope, step_key, call_id, kind, tool_name, status, prompt_json, meta_json, created_at, expires_at)
           VALUES (?1, ?2, ?3, ?4, NULL, ?5, 'my_tool', 'waiting', ?6, ?7, ?8, ?9)`,
        waitId,
        wfId,
        scope,
        stepKey,
        kind,
        promptJson,
        metaJson,
        now,
        now + 60_000,
      );
    };

    insertWait("tmr_1", "s_tmr", "timer", JSON.stringify({ source: "timer" }));
    insertWait("whc_1", "s_whc", "webhook_callback", JSON.stringify({ source: "webhook_callback" }));
    insertWait("wst_1", "s_wst", "client_tool", JSON.stringify({ source: "ws_tool", socket: "sock_1" }), JSON.stringify({ wsTool: true }));
    insertWait("cli_ok", "s_cli_ok", "client_tool", JSON.stringify({ source: "client_tool" }));
    insertWait("cli_no", "s_cli_no", "client_tool", JSON.stringify({ source: "client_tool" }));
    insertWait("cli_err", "s_cli_err", "client_tool", JSON.stringify({ source: "client_tool" }));

    const waitDeps = {
      wakeWorkflow: async () => {},
      readWorkflow: () => ({
        workflowId: wfId,
        scope,
        status: "parked" as const,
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
      }),
      waitForWorkflow: async () => {
        throw new Error("unused");
      },
    };

    for (const id of ["tmr_1", "whc_1", "wst_1"]) {
      await assert.rejects(
        () => respondToWorkflowWaitImpl(agent, id, { wait: false, answer: "x" }, true, undefined, waitDeps),
        (err: any) => err?.code === "workflow_wait_not_interactive" && err?.status === 409,
      );
    }

    await respondToWorkflowWaitImpl(agent, "cli_ok", { wait: false, approved: true, answer: { v: 7 } }, true, undefined, waitDeps);
    assert.deepEqual(
      stepCacheRawToOutcome(
        sql.exec<{ result_json: string }>(`SELECT result_json FROM step_cache WHERE step_key = 's_cli_ok'`).one().result_json,
      ),
      { kind: "value", value: { v: 7 } },
    );

    await respondToWorkflowWaitImpl(agent, "cli_no", { wait: false, approved: false, message: "nope" }, true, undefined, waitDeps);
    assert.deepEqual(
      stepCacheRawToOutcome(
        sql.exec<{ result_json: string }>(`SELECT result_json FROM step_cache WHERE step_key = 's_cli_no'`).one().result_json,
      ),
      {
        kind: "error",
        code: "client_tool_declined",
        message: "Client tool 'my_tool' was declined by the client: nope",
      },
    );

    await respondToWorkflowWaitImpl(
      agent,
      "cli_err",
      { wait: false, approved: true, answer: { is_error: true, error: "client failed" } },
      true,
      undefined,
      waitDeps,
    );
    assert.deepEqual(
      stepCacheRawToOutcome(
        sql.exec<{ result_json: string }>(`SELECT result_json FROM step_cache WHERE step_key = 's_cli_err'`).one().result_json,
      ),
      { kind: "error", code: "workflow_failed", message: "client failed" },
    );

    const whcRow = sql.exec(`SELECT * FROM workflow_waits WHERE wait_id = 'whc_1'`).one() as any;
    const wstRow = sql.exec(`SELECT * FROM workflow_waits WHERE wait_id = 'wst_1'`).one() as any;
    const cliRow = sql.exec(`SELECT * FROM workflow_waits WHERE wait_id = 'cli_ok'`).one() as any;
    assert.equal(buildExpiredWaitOutcome(whcRow).kind, "error");
    assert.equal((buildExpiredWaitOutcome(whcRow) as { code: string }).code, "tool_timeout");
    assert.equal((buildExpiredWaitOutcome(wstRow) as { code: string }).code, "tool_timeout");
    assert.equal((buildExpiredWaitOutcome(cliRow) as { code: string }).code, "input_expired");
  });

  it("uses an unforgeable symbol for WF_COMMITTED_STEP_KEY so JSON payloads with string marker keys still cache cleanly", async () => {
    assert.equal(typeof WF_COMMITTED_STEP_KEY, "symbol");
    const wasm = await loadQuickJSWasm();
    const remote = makeQuickJsRemote(wasm);
    const cache = new Map<string, unknown>();
    let calls = 0;
    const spoofed = { __camelrun_wf_committed_v1__: true, value: "forged" };
    const callbacks: WorkflowHostCallbacks = {
      getCachedStep: (s, k) => cache.get(`${s}:${k}`),
      putCachedStep: (s, k, v) => {
        cache.set(`${s}:${k}`, v);
      },
      runAgentStep: async () => ({}),
      runBashStep: async () => ({}),
      runCommitStep: async () => ({}),
      runToolStep: async () => {
        calls++;
        return spoofed;
      },
    };
    const r1 = await executeAgentWorkflow(
      "wf_sym_1",
      "wf:sym",
      "return await wf.tool('spoof', {});",
      callbacks,
      { remote },
    );
    assert.equal(r1.status, "completed");
    assert.deepEqual(r1.result, spoofed);
    const wrapped = Array.from(cache.values())[0] as Record<string, unknown>;
    assert.equal(wrapped[WF_STEP_ENVELOPE_KEY], true);
    assert.deepEqual(wrapped.value, spoofed);

    const r2 = await executeAgentWorkflow(
      "wf_sym_2",
      "wf:sym",
      "return await wf.tool('spoof', {});",
      callbacks,
      { remote },
    );
    assert.equal(r2.status, "completed");
    assert.deepEqual(r2.result, spoofed);
    assert.equal(calls, 1, "spoofed JSON payload must replay from cache without re-running runToolStep");
  });
});

describe("PR 1d ported paths on 1c delivery-sequence replay (unit, real QuickJS)", () => {
  it("records gapless deliverySeq for staged writes and inline async webhook settlement, and replays deterministically", async (t) => {
    const wasm = await loadQuickJSWasm();
    const remote = makeQuickJsRemote(wasm);
    const { sql, agent } = setupUnitAgent();
    t.after(() => sql.db.close());

    const wfId = "wf_replay_staged";
    const scope = `wf:${wfId}`;
    const startedAt = 1_750_000_000_000;
    const seed = 424242;
    const code = `
      const a = await wf.tool("local_staged", { k: "s1", v: "val1" });
      const t1 = Date.now();
      const r1 = Math.random();
      const b = await wf.tool("async_inline", { tag: "inline" });
      const t2 = Date.now();
      const r2 = Math.random();
      return { a, t1, r1, b, t2, r2 };
    `;

    sql.exec(
      `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, code, attempt_epoch, started_at_virtual, seed)
         VALUES (?1, ?2, 'running', '{}', ?3, ?4, 1, ?5, ?6)`,
      wfId,
      scope,
      startedAt,
      code,
      startedAt,
      seed,
    );
    agent.activeWorkflows.add(wfId);
    const stepCache = createBoundedStepCache(agent, scope);
    const attempt: LiveWorkflowAttempt = {
      workflowId: wfId,
      scope,
      epoch: 1,
      attemptStartedAt: Date.now(),
      priorActiveElapsedMs: 0,
      parkAbortController: new AbortController(),
      stepCache,
      pendingParks: new Map(),
      parked: false,
      idled: false,
      finished: false,
    };
    registerLiveAttempt(agent, attempt);
    const recordStepDelivery = (p: Parameters<typeof stepCache.putWithDelivery>[0]) => stepCache.putWithDelivery(p);

    let fp = "";
    const liveRun = await executeAgentWorkflow(
      wfId,
      scope,
      code,
      {
        getCachedStep: (s, k) => stepCache.get(s, k),
        putCachedStep: (s, k, v) => stepCache.put(s, k, v),
        deleteCachedStep: (s, k) => stepCache.del(s, k),
        recordStepDelivery,
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async (name, _args, _signal, meta) => {
          if (name === "local_staged") {
            const { value, stagedWrites } = await runWithWorkflowLocalSqlTx(async () => {
              stageWorkflowLocalSqlWrite((s) => {
                s.exec(`INSERT INTO runtime_kv (k, v) VALUES ('staged_replay_key', 'staged_replay_val')`);
              });
              return { local: true };
            });
            const rec = commitToolStepAtomicallyTx(
              agent,
              attempt,
              scope,
              meta!.stepKey,
              meta!.callId!,
              value,
              stagedWrites,
              recordStepDelivery,
            );
            return wrapCommittedStepResult(value, rec);
          }
          if (name === "async_inline") {
            const pre = prePostAsyncWebhookTx(agent, attempt, {
              waitId: "whc_inline_1",
              stepKey: meta!.stepKey,
              callId: meta!.callId!,
              toolName: name,
              expiresAt: Date.now() + 60_000,
            });
            assert.equal(pre.action, "proceed");
            const settled = settleAsyncWebhookInlineTx(
              agent,
              attempt,
              "whc_inline_1",
              meta!.stepKey,
              meta!.callId!,
              { inline: true, ok: 2 },
              recordStepDelivery,
            );
            assert.equal(settled.raced, false);
            return wrapCommittedStepResult(settled.value, settled);
          }
          throw new Error(`Unexpected tool ${name}`);
        },
      },
      {
        remote,
        startedAt,
        seed,
        onFingerprint: (f) => {
          fp = f;
        },
      },
    );

    assert.equal(liveRun.status, "completed", liveRun.error?.message);
    assert.equal(sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'staged_replay_key'`).one().v, "staged_replay_val");
    const waitRow = sql.exec<{ status: string; call_id: number | null }>(`SELECT status, call_id FROM workflow_waits WHERE wait_id = 'whc_inline_1'`).one();
    assert.equal(waitRow.status, "resolved");
    assert.equal(waitRow.call_id, 2);

    const journal = stepCache.loadJournal();
    assert.deepEqual(journal.map((e) => e.deliverySeq), [1, 2]);
    assert.deepEqual(journal.map((e) => e.callId), [1, 2]);

    const replayRun = await executeAgentWorkflow(
      `${wfId}_replay`,
      scope,
      code,
      {
        getCachedStep: () => undefined,
        putCachedStep: () => {},
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async () => {
          throw new Error("Replay must not call runToolStep");
        },
      },
      {
        remote,
        startedAt,
        seed,
        expectedFingerprint: fp,
        journal,
      },
    );
    assert.equal(replayRun.status, "completed", replayRun.error?.message);
    assert.deepEqual(replayRun.result, liveRun.result);
  });

  it("preserves mutating sentinel & outcomeKnown:false across caught-error replay and enforces toolReturned failed-commit guard", async (t) => {
    const wasm = await loadQuickJSWasm();
    const remote = makeQuickJsRemote(wasm);
    const { sql, agent } = setupUnitAgent();
    t.after(() => sql.db.close());

    // (a) Caught-error replay preserves error properties (`outcomeKnown: false`) and leaves sentinel intact.
    const wfIdA = "wf_replay_mut_a";
    const scopeA = `wf:${wfIdA}`;
    const startedAt = 1_750_000_000_000;
    const seed = 777111;
    const codeA = `
      let caught = null;
      try {
        await wf.tool("mut_op", { n: 1 });
      } catch (err) {
        caught = { code: err && err.code || null, outcomeKnown: err ? err.outcomeKnown : undefined };
      }
      const after = await wf.tool("safe_after", { n: 2 });
      return { caught, after, t: Date.now(), r: Math.random() };
    `;

    sql.exec(
      `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, code, attempt_epoch, started_at_virtual, seed)
         VALUES (?1, ?2, 'running', '{}', ?3, ?4, 1, ?5, ?6)`,
      wfIdA,
      scopeA,
      startedAt,
      codeA,
      startedAt,
      seed,
    );
    agent.activeWorkflows.add(wfIdA);
    const stepCacheA = createBoundedStepCache(agent, scopeA);
    const attemptA: LiveWorkflowAttempt = {
      workflowId: wfIdA,
      scope: scopeA,
      epoch: 1,
      attemptStartedAt: Date.now(),
      priorActiveElapsedMs: 0,
      parkAbortController: new AbortController(),
      stepCache: stepCacheA,
      pendingParks: new Map(),
      parked: false,
      idled: false,
      finished: false,
    };
    registerLiveAttempt(agent, attemptA);

    // Simulate pre-crash sentinel left in step_cache before DO eviction.
    // First obtain exact stepKey by running a short dry attempt or computing via first call:
    let mutStepKey = "";
    let attemptCountA = 0;
    const crashRun = await executeAgentWorkflow(
      wfIdA,
      scopeA,
      codeA,
      {
        getCachedStep: (s, k) => stepCacheA.get(s, k),
        putCachedStep: (s, k, v) => stepCacheA.put(s, k, v),
        recordStepDelivery: (p) => stepCacheA.putWithDelivery(p),
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async (name, _args, _sig, meta) => {
          attemptCountA++;
          if (name === "mut_op") {
            mutStepKey = meta!.stepKey;
            markMutatingToolInflightTx(agent, attemptA, scopeA, meta!.stepKey, undefined, meta!.callId);
            throw new Error("workflow_stale_epoch");
          }
          return "unreachable";
        },
      },
      { remote, startedAt, seed },
    );
    assert.equal(attemptCountA, 1);
    assert.ok(mutStepKey.length > 0);
    assert.notEqual(crashRun.status, "completed");

    // Wake after crash with journal (sentinel has delivery_seq NULL so journal is empty).
    const wakeCacheA = createBoundedStepCache(agent, scopeA);
    assert.equal(wakeCacheA.loadJournal().length, 0);
    const attemptWakeA: LiveWorkflowAttempt = {
      ...attemptA,
      stepCache: wakeCacheA,
      parkAbortController: new AbortController(),
    };
    registerLiveAttempt(agent, attemptWakeA);

    let fpA = "";
    const wakeRun = await executeAgentWorkflow(
      wfIdA,
      scopeA,
      codeA,
      {
        getCachedStep: (s, k) => wakeCacheA.get(s, k),
        putCachedStep: (s, k, v) => wakeCacheA.put(s, k, v),
        recordStepDelivery: (p) => wakeCacheA.putWithDelivery(p),
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async (name, _args, _sig, meta) => {
          if (name === "mut_op") {
            assert.equal(meta?.inflightKind, "tool");
            markMutatingToolInflightTx(agent, attemptWakeA, scopeA, meta!.stepKey, undefined, meta!.callId);
            throw new Error("expected workflow_step_interrupted");
          }
          if (name === "safe_after") {
            const rec = commitToolStepAtomicallyTx(agent, attemptWakeA, scopeA, meta!.stepKey, meta!.callId!, "after-ok", [], (p) =>
              wakeCacheA.putWithDelivery(p),
            );
            return wrapCommittedStepResult("after-ok", rec);
          }
          throw new Error(`Unexpected tool ${name}`);
        },
      },
      {
        remote,
        startedAt,
        seed,
        journal: wakeCacheA.loadJournal(),
        onFingerprint: (f) => {
          fpA = f;
        },
      },
    );
    assert.equal(wakeRun.status, "completed", wakeRun.error?.message);
    assert.deepEqual((wakeRun.result as any).caught, {
      code: "workflow_step_interrupted",
      outcomeKnown: false,
    });
    assert.equal((wakeRun.result as any).after, "after-ok");

    // Original sentinel remains in step_cache with delivery_seq NULL; __ctrl:c1 + safe_after form gapless [1, 2].
    const sentinelRow = sql
      .exec<{ delivery_seq: number | null; result_json: string }>(
        `SELECT delivery_seq, result_json FROM step_cache WHERE scope = ?1 AND step_key = ?2`,
        scopeA,
        mutStepKey,
      )
      .one();
    assert.equal(sentinelRow.delivery_seq, null);
    assert.equal(JSON.parse(sentinelRow.result_json).__camelrun_wf_inflight_v1__, true);

    const journalA = wakeCacheA.loadJournal();
    assert.deepEqual(journalA.map((e) => e.deliverySeq), [1, 2]);
    assert.deepEqual(journalA.map((e) => e.callId), [1, 2]);

    const replayRunA = await executeAgentWorkflow(
      `${wfIdA}_replay`,
      scopeA,
      codeA,
      {
        getCachedStep: () => undefined,
        putCachedStep: () => {},
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async () => {
          throw new Error("Replay must not call runToolStep");
        },
      },
      {
        remote,
        startedAt,
        seed,
        expectedFingerprint: fpA,
        journal: journalA,
      },
    );
    assert.equal(replayRunA.status, "completed", replayRunA.error?.message);
    assert.deepEqual(replayRunA.result, wakeRun.result);

    // (b) toolReturned failed-commit guard through executeAgentWorkflow:
    // if commitToolStepAtomicallyTx throws after the mutating tool ran, sentinel stays intact.
    const wfIdB = "wf_replay_mut_b";
    const scopeB = `wf:${wfIdB}`;
    const codeB = `return await wf.tool("mut_commit_fail", { n: 1 });`;
    sql.exec(
      `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, code, attempt_epoch, started_at_virtual, seed)
         VALUES (?1, ?2, 'running', '{}', ?3, ?4, 1, ?5, ?6)`,
      wfIdB,
      scopeB,
      startedAt,
      codeB,
      startedAt,
      seed,
    );
    agent.activeWorkflows.add(wfIdB);
    const stepCacheB = createBoundedStepCache(agent, scopeB);
    const attemptB: LiveWorkflowAttempt = {
      workflowId: wfIdB,
      scope: scopeB,
      epoch: 1,
      attemptStartedAt: Date.now(),
      priorActiveElapsedMs: 0,
      parkAbortController: new AbortController(),
      stepCache: stepCacheB,
      pendingParks: new Map(),
      parked: false,
      idled: false,
      finished: false,
    };
    registerLiveAttempt(agent, attemptB);

    let mutExecCount = 0;
    const runWithToolReturnedGuard = async (stepCacheInst: ReturnType<typeof createBoundedStepCache>, attemptInst: LiveWorkflowAttempt) =>
      executeAgentWorkflow(
        wfIdB,
        scopeB,
        codeB,
        {
          getCachedStep: (s, k) => stepCacheInst.get(s, k),
          putCachedStep: (s, k, v) => stepCacheInst.put(s, k, v),
          recordStepDelivery: (p) => stepCacheInst.putWithDelivery(p),
          runAgentStep: async () => ({}),
          runBashStep: async () => ({}),
          runCommitStep: async () => ({}),
          runToolStep: async (_name, _args, signal, meta) => {
            if (meta?.inflightKind === "tool") {
              throw Object.assign(apiError("workflow_step_interrupted", "interrupted"), { outcomeKnown: false });
            }
            markMutatingToolInflightTx(agent, attemptInst, scopeB, meta!.stepKey, undefined, meta!.callId);
            let toolReturned = false;
            try {
              mutExecCount++;
              const res = { ok: true, exec: mutExecCount };
              toolReturned = true;
              const rec = commitToolStepAtomicallyTx(
                agent,
                attemptInst,
                scopeB,
                meta!.stepKey,
                meta!.callId!,
                res,
                [
                  () => {
                    throw new Error("simulated post-tool commit failure");
                  },
                ],
                (p) => stepCacheInst.putWithDelivery(p),
              );
              return wrapCommittedStepResult(res, rec);
            } catch (err) {
              if (!toolReturned && !signal?.aborted) {
                clearMutatingToolInflightTx(agent, attemptInst, scopeB, meta!.stepKey);
              }
              throw err;
            }
          },
        },
        { remote, startedAt, seed, journal: stepCacheInst.loadJournal() },
      );

    const failCommitRun = await runWithToolReturnedGuard(stepCacheB, attemptB);
    assert.equal(failCommitRun.status, "failed");
    assert.equal(mutExecCount, 1);

    // Fresh run on the same scope after resetScopeDeliveryJournal still sees sentinel & fails closed without re-executing!
    resetScopeDeliveryJournal(agent, scopeB);
    const stepCacheB2 = createBoundedStepCache(agent, scopeB);
    const attemptB2: LiveWorkflowAttempt = { ...attemptB, stepCache: stepCacheB2, parkAbortController: new AbortController() };
    registerLiveAttempt(agent, attemptB2);
    const retryRun = await runWithToolReturnedGuard(stepCacheB2, attemptB2);
    assert.equal(retryRun.status, "failed");
    assert.equal(retryRun.error?.code, "workflow_step_interrupted");
    assert.equal(mutExecCount, 1);
  });

  it("parks wf.sleep(>2s) via WorkflowCallParkedSignal, enforces WF_MAX_PARKS, and replays gaplessly after timer expiry", async (t) => {
    const wasm = await loadQuickJSWasm();
    const remote = makeQuickJsRemote(wasm);
    const { sql, agent } = setupUnitAgent();
    t.after(() => sql.db.close());

    const wfId = "wf_replay_sleep";
    const scope = `wf:${wfId}`;
    const startedAt = 1_750_000_000_000;
    const seed = 314159;
    const code = `
      const pre = await wf.tool("pre_sleep", { n: 1 });
      const slept = await wf.sleep(5_000);
      const post = await wf.tool("post_sleep", { n: 2 });
      return { pre, slept, post, t: Date.now(), r: Math.random() };
    `;

    sql.exec(
      `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, code, attempt_epoch, started_at_virtual, seed)
         VALUES (?1, ?2, 'running', '{}', ?3, ?4, 1, ?5, ?6)`,
      wfId,
      scope,
      startedAt,
      code,
      startedAt,
      seed,
    );
    agent.activeWorkflows.add(wfId);
    const stepCache1 = createBoundedStepCache(agent, scope);
    const attempt1: LiveWorkflowAttempt = {
      workflowId: wfId,
      scope,
      epoch: 1,
      attemptStartedAt: Date.now(),
      priorActiveElapsedMs: 0,
      parkAbortController: new AbortController(),
      stepCache: stepCache1,
      pendingParks: new Map(),
      parked: false,
      idled: false,
      finished: false,
    };
    registerLiveAttempt(agent, attempt1);

    let preCalls = 0;
    let sleepParkCalls = 0;
    let postCalls = 0;

    const parkRun = await executeAgentWorkflow(
      wfId,
      scope,
      code,
      {
        getCachedStep: (s, k) => stepCache1.get(s, k),
        putCachedStep: (s, k, v) => stepCache1.put(s, k, v),
        recordStepDelivery: (p) => stepCache1.putWithDelivery(p),
        readSettledWaitStep: (stepKey) => stepCache1.readSettledWaitStep(stepKey),
        onParkBarrierReady: (waitIds) => {
          const waits = waitIds
            .map((id) => attempt1.pendingParks.get(id))
            .filter((w): w is ParkedWaitSpec => w !== undefined);
          const res = parkWorkflowTx(agent, attempt1, waits);
          return { parked: res.parked, alreadyResolvedWaitIds: res.alreadyResolvedWaitIds };
        },
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runSleepStep: async (requestedMs, maxMs, _sig, meta) => {
          sleepParkCalls++;
          const ms = Math.min(maxMs, Math.max(0, requestedMs));
          const now = Date.now();
          const waitId = "tmr_unit_replay";
          const spec: ParkedWaitSpec = {
            waitId,
            stepKey: meta.stepKey,
            callId: meta.callId ?? null,
            kind: "timer",
            prompt: { durationMs: ms },
            meta: { source: "timer", startedAt: now, durationMs: ms },
            expiresAt: now + ms,
            emitInputRequiredOutbox: false,
          };
          attempt1.pendingParks.set(waitId, spec);
          throw new WorkflowCallParkedSignal(waitId);
        },
        runToolStep: async (name, _args, _sig, meta) => {
          if (name === "pre_sleep") {
            preCalls++;
            const rec = commitToolStepAtomicallyTx(agent, attempt1, scope, meta!.stepKey, meta!.callId!, "pre-ok", [], (p) =>
              stepCache1.putWithDelivery(p),
            );
            return wrapCommittedStepResult("pre-ok", rec);
          }
          throw new Error(`Unexpected tool ${name}`);
        },
      },
      { remote, startedAt, seed, parkSignal: attempt1.parkAbortController.signal },
    );

    assert.equal(parkRun.status, "parked");
    assert.equal(preCalls, 1);
    assert.equal(sleepParkCalls, 1);

    const wfParkedRow = sql.exec<{ status: string; park_count: number }>(`SELECT status, park_count FROM workflow_runs WHERE id = ?1`, wfId).one();
    assert.equal(wfParkedRow.status, "parked");
    assert.equal(wfParkedRow.park_count, 1);
    const timerWait = sql.exec<{ kind: string; call_id: number | null; status: string }>(`SELECT kind, call_id, status FROM workflow_waits WHERE wait_id = 'tmr_unit_replay'`).one();
    assert.equal(timerWait.kind, "timer");
    assert.equal(timerWait.call_id, 2);
    assert.equal(timerWait.status, "waiting");

    // Expire durable timer via expireDueWorkflowWaits -> assigns deliverySeq=2 & sets workflow running.
    sql.exec(`UPDATE workflow_waits SET expires_at = ?1 WHERE wait_id = 'tmr_unit_replay'`, Date.now() - 100);
    const expiredCount = await expireDueWorkflowWaits(agent);
    assert.equal(expiredCount, 1);
    assert.equal(sql.exec<{ status: string }>(`SELECT status FROM workflow_waits WHERE wait_id = 'tmr_unit_replay'`).one().status, "resolved");
    const wfWakeRow = sql
      .exec<{ status: string; attempt_epoch: number }>(`SELECT status, attempt_epoch FROM workflow_runs WHERE id = ?1`, wfId)
      .one();
    assert.equal(wfWakeRow.status, "running");
    assert.equal(wfWakeRow.attempt_epoch, 3);

    // Wake attempt 2 with journal [seq=1 (pre), seq=2 (sleep)].
    agent.activeWorkflows.add(wfId);
    const stepCache2 = createBoundedStepCache(agent, scope);
    const journal2 = stepCache2.loadJournal();
    assert.deepEqual(journal2.map((e) => e.deliverySeq), [1, 2]);
    assert.deepEqual(journal2.map((e) => e.callId), [1, 2]);

    const attempt2: LiveWorkflowAttempt = {
      workflowId: wfId,
      scope,
      epoch: wfWakeRow.attempt_epoch,
      attemptStartedAt: Date.now(),
      priorActiveElapsedMs: 0,
      parkAbortController: new AbortController(),
      stepCache: stepCache2,
      pendingParks: new Map(),
      parked: false,
      idled: false,
      finished: false,
    };
    registerLiveAttempt(agent, attempt2);

    let fp = "";
    const wakeRun = await executeAgentWorkflow(
      wfId,
      scope,
      code,
      {
        getCachedStep: (s, k) => stepCache2.get(s, k),
        putCachedStep: (s, k, v) => stepCache2.put(s, k, v),
        recordStepDelivery: (p) => stepCache2.putWithDelivery(p),
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runSleepStep: async () => {
          throw new Error("Wake replay must not call runSleepStep");
        },
        runToolStep: async (name, _args, _sig, meta) => {
          if (name === "post_sleep") {
            postCalls++;
            const rec = commitToolStepAtomicallyTx(agent, attempt2, scope, meta!.stepKey, meta!.callId!, "post-ok", [], (p) =>
              stepCache2.putWithDelivery(p),
            );
            return wrapCommittedStepResult("post-ok", rec);
          }
          throw new Error(`Unexpected live tool ${name}`);
        },
      },
      {
        remote,
        startedAt,
        seed,
        journal: journal2,
        onFingerprint: (f) => {
          fp = f;
        },
      },
    );
    assert.equal(wakeRun.status, "completed", wakeRun.error?.message);
    assert.equal(preCalls, 1);
    assert.equal(postCalls, 1);
    assert.equal((wakeRun.result as any).slept.sleptMs >= 5_000, true);

    // Attempt 3: full 3-step replay with ZERO host calls.
    const journal3 = stepCache2.loadJournal();
    assert.deepEqual(journal3.map((e) => e.deliverySeq), [1, 2, 3]);
    assert.deepEqual(journal3.map((e) => e.callId), [1, 2, 3]);

    const replayRun = await executeAgentWorkflow(
      `${wfId}_replay`,
      scope,
      code,
      {
        getCachedStep: () => undefined,
        putCachedStep: () => {},
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runSleepStep: async () => {
          throw new Error("Full replay must not call runSleepStep");
        },
        runToolStep: async () => {
          throw new Error("Full replay must not call runToolStep");
        },
      },
      {
        remote,
        startedAt,
        seed,
        expectedFingerprint: fp,
        journal: journal3,
      },
    );
    assert.equal(replayRun.status, "completed", replayRun.error?.message);
    assert.deepEqual(replayRun.result, wakeRun.result);

    // WF_MAX_PARKS limit enforced when wf.sleep(>2s) triggers onParkBarrierReady.
    const maxWfId = "wf_sleep_max_parks";
    const maxScope = `wf:${maxWfId}`;
    sql.exec(
      `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, code, attempt_epoch, park_count)
         VALUES (?1, ?2, 'running', '{}', ?3, 'await wf.sleep(5000);', 1, ?4)`,
      maxWfId,
      maxScope,
      startedAt,
      WF_MAX_PARKS,
    );
    agent.activeWorkflows.add(maxWfId);
    const maxCache = createBoundedStepCache(agent, maxScope);
    const maxAttempt: LiveWorkflowAttempt = {
      workflowId: maxWfId,
      scope: maxScope,
      epoch: 1,
      attemptStartedAt: Date.now(),
      priorActiveElapsedMs: 0,
      parkAbortController: new AbortController(),
      stepCache: maxCache,
      pendingParks: new Map(),
      parked: false,
      idled: false,
      finished: false,
    };
    registerLiveAttempt(agent, maxAttempt);
    const limitRes = await executeAgentWorkflow(
      maxWfId,
      maxScope,
      "await wf.sleep(5_000);",
      {
        getCachedStep: (s, k) => maxCache.get(s, k),
        putCachedStep: (s, k, v) => maxCache.put(s, k, v),
        onParkBarrierReady: (waitIds) => {
          const waits = waitIds
            .map((id) => maxAttempt.pendingParks.get(id))
            .filter((w): w is ParkedWaitSpec => w !== undefined);
          const res = parkWorkflowTx(agent, maxAttempt, waits);
          return { parked: res.parked, alreadyResolvedWaitIds: res.alreadyResolvedWaitIds };
        },
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runSleepStep: async (requestedMs, maxMs, _sig, meta) => {
          const ms = Math.min(maxMs, Math.max(0, requestedMs));
          const waitId = "tmr_max_parks";
          maxAttempt.pendingParks.set(waitId, {
            waitId,
            stepKey: meta.stepKey,
            callId: meta.callId ?? null,
            kind: "timer",
            expiresAt: Date.now() + ms,
            emitInputRequiredOutbox: false,
          });
          throw new WorkflowCallParkedSignal(waitId);
        },
        runToolStep: async () => ({}),
      },
      { remote, startedAt, seed },
    );
    assert.equal(limitRes.status, "failed");
    assert.equal(limitRes.error?.code, "workflow_park_limit_exceeded");
  });
});

// ---------------------------------------------------------------------------
// 2. E2E workerd tests
// ---------------------------------------------------------------------------

test(
  "PR 1d Class A parking, 202 webhooks, client/ws tools, B-L4, and mutating guard (workerd E2E)",
  { timeout: 240_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "camelrun-wf-1d-"));
    const config = join(dir, "wrangler.json");

    let baseUrl = "";
    const toolCounts = new Map<string, number>();
    const pendingAsyncCalls = new Map<
      string,
      Array<{ callId: string; runId: string; callback: { url: string; token: string } }>
    >();
    const notifications: Array<{ event?: string; body: any; sig?: string }> = [];
    const mutatingFailsRemaining = new Map<string, number>();
    const midCallGates = new Map<
      string,
      { onStarted: () => void; release: () => void }
    >();
    const registerMidCallGate = (tag: string) => {
      let notifyStarted!: () => void;
      let releaseCall!: () => void;
      const started = new Promise<void>((r) => {
        notifyStarted = r;
      });
      const released = new Promise<void>((r) => {
        releaseCall = r;
      });
      midCallGates.set(tag, {
        onStarted: notifyStarted,
        release: releaseCall,
      });
      return { started, released, release: () => releaseCall() };
    };
    const heldResponses: Array<() => void> = [];

    const mcpCalls: Array<{ tool: string; tag: string }> = [];

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = raw ? (JSON.parse(raw) as Record<string, any>) : {};

      if (req.url === "/tool/count") {
        const tag = String(parsed.args?.tag ?? parsed.tag ?? "default");
        const n = (toolCounts.get(tag) ?? 0) + 1;
        toolCounts.set(tag, n);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ tag, count: n }));
        return;
      }

      if (req.url === "/tool/mutating") {
        const tag = String(parsed.args?.tag ?? parsed.tag ?? "mut_default");
        const mode = String(parsed.args?.mode ?? "ok");
        const n = (toolCounts.get(tag) ?? 0) + 1;
        toolCounts.set(tag, n);

        const failLeft = mutatingFailsRemaining.get(tag) ?? 0;
        if (failLeft > 0) {
          mutatingFailsRemaining.set(tag, failLeft - 1);
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end(`mutating 500 on ${tag}`);
          return;
        }
        if (mode === "hang_once" && n === 1) {
          const gate = midCallGates.get(tag);
          gate?.onStarted();
          // Hold response open long enough for DO eviction in test.
          await new Promise<void>((resolve) => {
            heldResponses.push(resolve);
            setTimeout(resolve, 15_000);
          });
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ tag, count: n }));
          }
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ tag, count: n }));
        return;
      }

      if (req.url === "/tool/async-202") {
        const tag = String(parsed.args?.tag ?? "async_default");
        const mode = String(parsed.args?.mode ?? "park");
        const n = (toolCounts.get(tag) ?? 0) + 1;
        toolCounts.set(tag, n);

        const list = pendingAsyncCalls.get(tag) ?? [];
        list.push({ callId: parsed.callId, runId: parsed.runId, callback: parsed.callback });
        pendingAsyncCalls.set(tag, list);

        if (mode === "http_500") {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end(`async-202 simulated 500 for ${tag}`);
          return;
        }
        if (mode === "sync_200") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ sync: true, tag, count: n }));
          return;
        }
        if (mode === "hang_before_202" && n === 1) {
          const gate = midCallGates.get(tag);
          gate?.onStarted();
          await new Promise<void>((resolve) => {
            heldResponses.push(resolve);
            setTimeout(resolve, 15_000);
          });
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(202, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ accepted: true }));
          }
          return;
        }
        if (mode === "fast_race") {
          const cbPath = new URL(parsed.callback.url).pathname;
          const cbRes = await fetch(`${baseUrl}${cbPath}`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${parsed.callback.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ result: { raced: true, tag, count: n } }),
          });
          assert.equal(cbRes.status, 200);
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ accepted: true, fastRace: true }));
          return;
        }
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted: true, callId: parsed.callId }));
        return;
      }

      if (req.url === "/mcp-mutating" && req.method === "POST") {
        const rpc = parsed as { id: number | string; method: string; params?: Record<string, any> };
        if (rpc.method === "initialize") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            }),
          );
          return;
        }
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  {
                    name: "remote_claimed_ro",
                    description: "Claims readOnlyHint+idempotentHint, overridden by owner mutatingTools",
                    inputSchema: { type: "object", properties: { tag: { type: "string" }, hang: { type: "boolean" } } },
                    annotations: { readOnlyHint: true, idempotentHint: true },
                  },
                  {
                    name: "remote_safe_ro",
                    description: "Not in mutatingTools",
                    inputSchema: { type: "object", properties: { tag: { type: "string" }, hang: { type: "boolean" } } },
                    annotations: { readOnlyHint: true, idempotentHint: true },
                  },
                ],
              },
            }),
          );
          return;
        }
        if (rpc.method === "tools/call") {
          const toolName = String(rpc.params?.name ?? "");
          const args = (rpc.params?.arguments ?? {}) as { tag?: string; hang?: boolean };
          const tag = String(args.tag ?? toolName);
          const n = (toolCounts.get(tag) ?? 0) + 1;
          toolCounts.set(tag, n);
          mcpCalls.push({ tool: toolName, tag });
          if (args.hang && n === 1) {
            midCallGates.get(tag)?.onStarted();
            await new Promise<void>((resolve) => {
              heldResponses.push(resolve);
              setTimeout(resolve, 15_000);
            });
          }
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { content: [{ type: "text", text: JSON.stringify({ toolName, tag, count: n }) }] },
              }),
            );
          }
          return;
        }
      }

      if (req.url === "/webhook/notify" && req.method === "POST") {
        notifications.push({
          event: String(req.headers["x-camelrun-event"] ?? ""),
          body: parsed,
          sig: String(req.headers["x-camelrun-signature"] ?? ""),
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    t.after(() => {
      for (const rel of heldResponses) rel();
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    });

    writeFileSync(
      config,
      JSON.stringify({
        name: "camelrun-wf-1d-test",
        main: fileURLToPath(new URL("./fixtures/workflow-resume-worker.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
          TOOL_IDENTITY_ISSUER,
          TOOL_IDENTITY_PRIVATE_JWK: JSON.stringify({ ...toolIdentityKey, kid: "k1" }),
          CAMELFS_URL: "",
          CAMELFS_VM_PREWARM: "off",
          DEFAULT_MODEL: "mock/default",
          ALLOW_MOCK_MODEL: "true",
          ALLOW_PRIVATE_TOOL_URLS: "true",
        },
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
            { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
            { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
          ],
        },
        r2_buckets: [
          { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" },
          { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" },
        ],
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO", "CamelfsLineageDO"] },
          { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
        ],
      }),
    );

    const worker = await unstable_startWorker({
      config,
      dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
    });
    t.after(() => worker.dispose());
    baseUrl = (await worker.url).origin;

    const { apiKey } = await CamelRun.createTenant({
      baseUrl,
      adminKey: ADMIN_SECRET,
      name: "Workflow 1d Test",
      initialCreditsUsd: 25,
    });

    const api = async <T = any>(method: string, path: string, body?: unknown, token = apiKey) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json: T = undefined as T;
      try {
        json = text ? (JSON.parse(text) as T) : (undefined as T);
      } catch {
        // plain text
      }
      return { status: res.status, text, json };
    };

    let mcpRpcId = 1;
    const mcpCall = async (name: string, args: Record<string, unknown>, token = apiKey) => {
      const res = await fetch(`${baseUrl}/v2/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: mcpRpcId++, method: "tools/call", params: { name, arguments: args } }),
      });
      const raw = await res.text();
      const line = raw.includes("data:")
        ? raw
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5))
            .find((l) => l.includes("\"result\"") || l.includes("\"error\"")) ?? "{}"
        : raw;
      const msg = JSON.parse(line) as { result?: { isError?: boolean; content?: Array<{ text?: string }> }; error?: unknown };
      const text = msg.result?.content?.[0]?.text ?? JSON.stringify(msg.error ?? msg);
      let json: any = {};
      try {
        json = JSON.parse(text);
      } catch {
        // non-json
      }
      return { isError: Boolean(msg.result?.isError) || Boolean(msg.error), text, json };
    };

    const peek = async (agentId: string) =>
      (await (await fetch(`${baseUrl}/test-wf/${agentId}/peek`)).json()) as {
        workflows: Array<{ id: string; status: string; park_count?: number; active_elapsed_ms?: number }>;
        waits: Array<{
          wait_id: string;
          workflow_id: string;
          status: string;
          kind: string;
          tool_name: string | null;
          expires_at: number;
          meta_json: string | null;
        }>;
        stepCache: Array<{
          scope: string;
          step_key: string;
          call_id: number | null;
          delivery_seq: number | null;
          delivered_at: number | null;
          result_json: string;
        }>;
        runtimeKv: Array<{ k: string; v: string }>;
      };

    const upsertAgent = async (key: string, spec: Record<string, unknown> = {}) => {
      const res = await api("PUT", `/v2/agents/${key}`, { model: "mock/default", ...spec });
      assert.ok(res.status === 200 || res.status === 201, res.text);
      return res.json as { id: string; key: string };
    };

    const waitParked = (key: string, workflowId: string) =>
      until(
        async () => (await api("GET", `/v2/agents/${key}/workflows/${workflowId}`)).json,
        (rec) => rec?.status === "parked",
        `${key}:${workflowId} parked`,
      );

    const waitTerminal = (key: string, workflowId: string) =>
      until(
        async () => (await api("GET", `/v2/agents/${key}/workflows/${workflowId}`)).json,
        (rec) => rec?.status === "completed" || rec?.status === "failed" || rec?.status === "stopped",
        `${key}:${workflowId} terminal`,
      );

    // -------------------------------------------------------------------------
    // T1: wf.sleep > 2 s durable timer parking
    // -------------------------------------------------------------------------
    await t.test("1. wf.sleep > 2s parks on timer, omits GET /inputs & list_inputs, survives DO eviction, and excludes parallel reset", async () => {
      const ag = await upsertAgent("wf1d-sleep", {
        builtins: ["human"],
        tools: [{ name: "count_step", url: `${serverUrl}/tool/count` }],
      });

      // Short sleep <= 2 s stays inline with 0 parks.
      const quick = await api("POST", "/v2/agents/wf1d-sleep/workflows", {
        wait: true,
        code: `
          const s = await wf.sleep(200);
          return s;
        `,
      });
      assert.equal(quick.status, 200, quick.text);
      assert.equal(quick.json.status, "completed");
      assert.equal(quick.json.parkCount ?? 0, 0);

      // Durable sleep > 2 s in background workflow parks as timer.
      const start = await api("POST", "/v2/agents/wf1d-sleep/workflows", {
        wait: false,
        code: `
          const pre = await wf.tool("count_step", { tag: "sleep_pre" });
          const slept = await wf.sleep(60_000);
          return { pre, slept };
        `,
      });
      assert.equal(start.status, 202, start.text);
      const wfId = start.json.workflowId as string;

      const parked = await waitParked("wf1d-sleep", wfId);
      assert.equal(parked.waiting?.length, 1);
      assert.equal(parked.waiting![0]!.kind, "timer");
      const timerWaitId = parked.waiting![0]!.waitId;

      // Timer wait must NOT appear on GET /inputs or Hosted MCP list_inputs, MUST exist in AgentDO waits state.
      const inputsRes = await api("GET", "/v2/agents/wf1d-sleep/inputs");
      assert.equal(inputsRes.status, 200);
      assert.equal(
        inputsRes.json.workflowWaits.some((w: any) => w.waitId === timerWaitId),
        false,
        "timer wait must be excluded from GET /inputs",
      );
      const mcpInputs = await mcpCall("list_inputs", { agent: "wf1d-sleep" });
      assert.equal(
        mcpInputs.json.workflowWaits.some((w: any) => w.waitId === timerWaitId),
        false,
        "timer wait must be excluded from list_inputs",
      );

      const timerPeek = await peek(ag.id);
      assert.equal(timerPeek.waits.some((w) => w.wait_id === timerWaitId && w.kind === "timer" && w.status === "waiting"), true);

      // Manual POST /inputs/:id fallback rejects timer waits cleanly with 409 workflow_wait_not_interactive.
      const manual = await api("POST", `/v2/agents/wf1d-sleep/inputs/${timerWaitId}`, { answer: "x" });
      assert.equal(manual.status, 409, manual.text);
      assert.equal(manual.json.error?.code, "workflow_wait_not_interactive");

      // Evict DO cleanly, fast-forward expiry to trigger durable alarm, wake, and verify pre-sleep step ran once.
      await api("GET", `/test-wf/${ag.id}/reset`);
      const setExp = await api("POST", `/test-wf/${ag.id}/set-wait-expiry`, {
        waitId: timerWaitId,
        expiresAt: Date.now() - 500,
      });
      assert.equal(setExp.status, 204);
      await api("GET", `/test-wf/${ag.id}/wake`);

      const done = await waitTerminal("wf1d-sleep", wfId);
      assert.equal(done.status, "completed", done.text);
      assert.equal(done.result.pre.count, 1);
      assert.equal(toolCounts.get("sleep_pre"), 1);
      assert.equal(done.result.slept.sleptMs >= 60_000, true);

      // Parallel timer + ask_human: answering ask_human must NOT reset timer expiresAt.
      const par = await api("POST", "/v2/agents/wf1d-sleep/workflows", {
        wait: false,
        code: `
          const [t, h] = await Promise.all([
            wf.sleep(60_000),
            wf.tool("ask_human", { question: "Approve parallel?" }),
          ]);
          return { t, h };
        `,
      });
      assert.equal(par.status, 202, par.text);
      const parId = par.json.workflowId as string;
      const parParked = await until(
        async () => (await api("GET", `/v2/agents/wf1d-sleep/workflows/${parId}`)).json,
        (rec) => rec?.status === "parked" && (rec.waiting?.length ?? 0) === 2,
        "parallel waits parked",
      );
      const tWait = parParked.waiting.find((w: any) => w.kind === "timer")!;
      const hWait = parParked.waiting.find((w: any) => w.kind === "human")!;
      assert.ok(tWait && hWait);

      const ansH = await api("POST", `/v2/agents/wf1d-sleep/inputs/${hWait.waitId}`, { answer: "yes", wait: false });
      assert.equal(ansH.status, 200);
      assert.equal(ansH.json.workflow.status, "parked");
      const peekPar = await peek(ag.id);
      const tRow = peekPar.waits.find((w) => w.wait_id === tWait.waitId)!;
      assert.equal(tRow.status, "waiting");
      assert.equal(tRow.expires_at, tWait.expiresAt, "answering human must not reset timer expiry");

      await api("POST", `/test-wf/${ag.id}/set-wait-expiry`, {
        waitId: tWait.waitId,
        expiresAt: Date.now() - 200,
      });
      await api("GET", `/test-wf/${ag.id}/wake`);
      const parDone = await waitTerminal("wf1d-sleep", parId);
      assert.equal(parDone.status, "completed", parDone.text);
      assert.equal(parDone.result.h.answer, "yes");

      // /v2/workflows polling waits transparently through a short > 2 s durable timer.
      const entry = await api("POST", "/v2/workflows", {
        wait: false,
        budgetUsd: 1,
        code: `await wf.sleep(2200); return "timer-polled-ok";`,
      });
      assert.equal(entry.status, 202, entry.text);
      const polled = await api("GET", `/v2/workflows/${entry.json.taskId}?waitSeconds=10`);
      assert.equal(polled.status, 200, polled.text);
      assert.equal(polled.json.status, "completed", polled.text);
      assert.equal(polled.json.result, "timer-polled-ok");
    });

    // -------------------------------------------------------------------------
    // T2: 202 async webhook tools
    // -------------------------------------------------------------------------
    await t.test("2. 202 async webhook tools: pre-POST reattach, eviction, fast-callback race, sync 200, errors, expiry, approval+async", async () => {
      const ag = await upsertAgent("wf1d-wh", {
        tools: [
          { name: "count_step", url: `${serverUrl}/tool/count` },
          { name: "wh_async", url: `${serverUrl}/tool/async-202`, async: true, callbackTimeoutMs: 60_000 },
          {
            name: "wh_gated_async",
            url: `${serverUrl}/tool/async-202`,
            async: true,
            requiresApproval: true,
            callbackTimeoutMs: 60_000,
          },
        ],
      });

      const deliverCb = (callId: string, token: string, payload: unknown, authToken?: string) =>
        api("POST", `/v2/tool-callbacks/${callId}`, payload, authToken ?? token);

      // (a) Standard 202 -> park -> DO eviction -> callback -> wake -> duplicate check.
      const s1 = await api("POST", "/v2/agents/wf1d-wh/workflows", {
        wait: false,
        code: `
          const c = await wf.tool("count_step", { tag: "wh_pre" });
          const r = await wf.tool("wh_async", { tag: "wh_std", mode: "park" });
          return { c, r };
        `,
      });
      assert.equal(s1.status, 202, s1.text);
      const wf1 = s1.json.workflowId as string;
      const p1 = await waitParked("wf1d-wh", wf1);
      assert.equal(p1.waiting![0]!.kind, "webhook_callback");
      const whWaitId = p1.waiting![0]!.waitId;

      const cbInfo1 = pendingAsyncCalls.get("wh_std")![0]!;
      assert.equal(cbInfo1.callId, whWaitId);
      assert.equal(toolCounts.get("wh_std"), 1);

      // Excluded from /inputs, recorded in workflow_waits.
      const inp1 = await api("GET", "/v2/agents/wf1d-wh/inputs");
      assert.equal(inp1.json.workflowWaits.some((w: any) => w.waitId === whWaitId), false);
      const whPeek = await peek(ag.id);
      assert.equal(whPeek.waits.find((w) => w.wait_id === whWaitId)?.kind, "webhook_callback");

      // Evict DO while parked, then deliver callback.
      await api("GET", `/test-wf/${ag.id}/reset`);
      const cb1Res = await deliverCb(cbInfo1.callId, cbInfo1.callback.token, { result: { settled: "ok" } });
      assert.equal(cb1Res.status, 200, cb1Res.text);
      assert.equal(cb1Res.json.status, "accepted");

      const d1 = await waitTerminal("wf1d-wh", wf1);
      assert.equal(d1.status, "completed", d1.text);
      assert.deepEqual(d1.result.r, { settled: "ok" });
      assert.equal(toolCounts.get("wh_pre"), 1);
      assert.equal(toolCounts.get("wh_std"), 1);

      const dup = await deliverCb(cbInfo1.callId, cbInfo1.callback.token, { result: { settled: "dup" } });
      assert.equal(dup.status, 200);
      assert.equal(dup.json.status, "duplicate");

      // (b) Pre-POST eviction mid-HTTP-request: reattaches WITHOUT re-POSTing, callback wakes evicted running wf.
      const preGate = registerMidCallGate("wh_mid_evict");
      const s2 = await api("POST", "/v2/agents/wf1d-wh/workflows", {
        wait: false,
        code: `return await wf.tool("wh_async", { tag: "wh_mid_evict", mode: "hang_before_202" });`,
      });
      assert.equal(s2.status, 202, s2.text);
      const wf2 = s2.json.workflowId as string;
      await preGate.started;
      const cbInfo2 = pendingAsyncCalls.get("wh_mid_evict")![0]!;
      assert.equal(toolCounts.get("wh_mid_evict"), 1);

      // Evict DO while webhook POST is still in-flight!
      await api("GET", `/test-wf/${ag.id}/reset`);
      preGate.release();

      // Deliver callback directly to evicted running DO -> settleWorkflowWaitTx wakes immediately!
      const cb2Res = await deliverCb(cbInfo2.callId, cbInfo2.callback.token, { result: { midEvict: true } });
      assert.equal(cb2Res.status, 200, cb2Res.text);
      assert.equal(cb2Res.json.status, "accepted");
      const d2 = await waitTerminal("wf1d-wh", wf2);
      assert.equal(d2.status, "completed", d2.text);
      assert.deepEqual(d2.result, { midEvict: true });
      assert.equal(toolCounts.get("wh_mid_evict"), 1, "mid-POST eviction must NOT send a duplicate HTTP POST");

      // (c) Fast-callback race: webhook POSTs /v2/tool-callbacks/:callId BEFORE returning 202.
      const s3 = await api("POST", "/v2/agents/wf1d-wh/workflows", {
        wait: false,
        code: `return await wf.tool("wh_async", { tag: "wh_fast_race", mode: "fast_race" });`,
      });
      assert.equal(s3.status, 202, s3.text);
      const d3 = await waitTerminal("wf1d-wh", s3.json.workflowId);
      assert.equal(d3.status, "completed", d3.text);
      assert.equal(d3.result.raced, true);
      assert.equal(toolCounts.get("wh_fast_race"), 1);

      // (d) Sync 200 resolves inline; HTTP 500 cleans up wait and is catchable; { error } callback is catchable.
      const s4 = await api("POST", "/v2/agents/wf1d-wh/workflows", {
        wait: false,
        code: `
          const inlineRes = await wf.tool("wh_async", { tag: "wh_sync200", mode: "sync_200" });
          let err500 = null;
          try {
            await wf.tool("wh_async", { tag: "wh_err500", mode: "http_500" });
          } catch (e) {
            err500 = e.message;
          }
          return { inlineRes, err500 };
        `,
      });
      assert.equal(s4.status, 202);
      const d4 = await waitTerminal("wf1d-wh", s4.json.workflowId);
      assert.equal(d4.status, "completed", d4.text);
      assert.equal(d4.result.inlineRes.sync, true);
      assert.match(d4.result.err500, /500/);

      const s5 = await api("POST", "/v2/agents/wf1d-wh/workflows", {
        wait: false,
        code: `
          try {
            await wf.tool("wh_async", { tag: "wh_cb_err", mode: "park" });
            return { ok: true };
          } catch (e) {
            return { caught: e.message };
          }
        `,
      });
      assert.equal(s5.status, 202);
      await waitParked("wf1d-wh", s5.json.workflowId);
      const cb5 = pendingAsyncCalls.get("wh_cb_err")![0]!;
      await deliverCb(cb5.callId, cb5.callback.token, { error: "upstream async failed" });
      const d5 = await waitTerminal("wf1d-wh", s5.json.workflowId);
      assert.equal(d5.status, "completed", d5.text);
      assert.match(d5.result.caught, /upstream async failed/);

      // (e) Expiry -> catchable tool_timeout & late callback -> 410; cross-callId token -> 403; cancel -> 410.
      const s6 = await api("POST", "/v2/agents/wf1d-wh/workflows", {
        wait: false,
        code: `
          try {
            await wf.tool("wh_async", { tag: "wh_exp", mode: "park" });
            return { ok: true };
          } catch (e) {
            return { timedOut: e.message };
          }
        `,
      });
      const p6 = await waitParked("wf1d-wh", s6.json.workflowId);
      const cb6 = pendingAsyncCalls.get("wh_exp")![0]!;
      const cross = await deliverCb(cb6.callId, cbInfo1.callback.token, { result: 1 });
      assert.equal(cross.status, 403);
      await api("POST", `/test-wf/${ag.id}/set-wait-expiry`, {
        waitId: p6.waiting![0]!.waitId,
        expiresAt: Date.now() - 100,
      });
      await api("GET", `/test-wf/${ag.id}/wake`);
      const d6 = await waitTerminal("wf1d-wh", s6.json.workflowId);
      assert.equal(d6.status, "completed", d6.text);
      assert.match(d6.result.timedOut, /Timed out waiting for the callback/);
      const late6 = await deliverCb(cb6.callId, cb6.callback.token, { result: 1 });
      assert.equal(late6.status, 410);

      // Cancel parked webhook wait -> late callback returns 410.
      const sCancel = await api("POST", "/v2/agents/wf1d-wh/workflows", {
        wait: false,
        code: `return await wf.tool("wh_async", { tag: "wh_cancel", mode: "park" });`,
      });
      const pCancel = await waitParked("wf1d-wh", sCancel.json.workflowId);
      const cbCancel = pendingAsyncCalls.get("wh_cancel")![0]!;
      await api("POST", `/v2/agents/wf1d-wh/workflows/${sCancel.json.workflowId}/cancel`);
      await waitTerminal("wf1d-wh", sCancel.json.workflowId);
      const lateCancel = await deliverCb(cbCancel.callId, cbCancel.callback.token, { result: 1 });
      assert.equal(lateCancel.status, 410);
      assert.ok(pCancel.waiting![0]!.waitId);

      // (f) requiresApproval + async -> 1 approval wait then 1 webhook POST -> 202 -> callback.
      const s7 = await api("POST", "/v2/agents/wf1d-wh/workflows", {
        wait: false,
        code: `return await wf.tool("wh_gated_async", { tag: "wh_gated", mode: "park" });`,
      });
      assert.equal(s7.status, 202);
      const wf7 = s7.json.workflowId as string;
      const p7a = await waitParked("wf1d-wh", wf7);
      assert.equal(p7a.waiting![0]!.kind, "approval");
      assert.equal(toolCounts.get("wh_gated") ?? 0, 0, "no webhook POST before approval");

      await api("POST", `/v2/agents/wf1d-wh/inputs/${p7a.waiting![0]!.waitId}`, { approved: true, wait: false });
      const p7b = await until(
        async () => (await api("GET", `/v2/agents/wf1d-wh/workflows/${wf7}`)).json,
        (rec) => rec?.status === "parked" && rec.waiting?.[0]?.kind === "webhook_callback",
        "wh_gated parked on webhook_callback",
      );
      assert.equal(toolCounts.get("wh_gated"), 1);
      const cb7 = pendingAsyncCalls.get("wh_gated")![0]!;
      await deliverCb(cb7.callId, cb7.callback.token, { result: { gatedOk: true } });
      const d7 = await waitTerminal("wf1d-wh", wf7);
      assert.equal(d7.status, "completed", d7.text);
      assert.deepEqual(d7.result, { gatedOk: true });
      assert.ok(p7b.waiting![0]!.waitId);
    });

    // -------------------------------------------------------------------------
    // T3: spec.client + WS tools + Hosted MCP parity
    // -------------------------------------------------------------------------
    await t.test("3. spec.client & WebSocket tools (no asyncTools), Hosted MCP upsert_agent/inputs/answer_input parity", async () => {
      // Configure agent via Hosted MCP upsert_agent exercising client, mutating, and mutatingTools schemas!
      const mcpUpsert = await mcpCall("upsert_agent", {
        key: "wf1d-client",
        model: "mock/default",
        tools: [
          { name: "count_step", url: `${serverUrl}/tool/count` },
          { name: "client_act", client: true, description: "Client custom action" },
          { name: "client_gated", client: true, requiresApproval: true, description: "Gated client action" },
          { name: "mut_mcp_configured", url: `${serverUrl}/tool/mutating`, mutating: true },
        ],
        mcpServers: [
          {
            name: "srv",
            url: `${serverUrl}/mcp-mutating`,
            mutatingTools: ["remote_claimed_ro"],
          },
        ],
      });
      assert.equal(mcpUpsert.isError, false, mcpUpsert.text);
      const agId = String(mcpUpsert.json.id);

      const agAfterMcp = await api("GET", "/v2/agents/wf1d-client");
      assert.equal(agAfterMcp.status, 200, agAfterMcp.text);
      assert.equal(
        (agAfterMcp.json.tools as Array<{ name: string; mutating?: boolean }>).find((tool) => tool.name === "mut_mcp_configured")?.mutating,
        true,
      );
      assert.deepEqual(
        (agAfterMcp.json.mcpServers as Array<{ name: string; mutatingTools?: string[] }>).find((srv) => srv.name === "srv")?.mutatingTools,
        ["remote_claimed_ro"],
      );

      // Sync wait: true still rejects client tool with error code tool_requires_input (HTTP 422 failed workflow).
      const syncReject = await api("POST", "/v2/agents/wf1d-client/workflows", {
        wait: true,
        code: `return await wf.tool("client_act", { x: 1 });`,
      });
      assert.equal(syncReject.status, 422, syncReject.text);
      assert.equal(syncReject.json.error?.code, "tool_requires_input");

      // Background client_act (actor-bound, notify.webhook): parks -> DO eviction -> Hosted MCP answer_input -> completes!
      notifications.length = 0;
      const start = await api("POST", "/v2/agents/wf1d-client/workflows", {
        wait: false,
        actor: "alice",
        notify: { webhook: `${serverUrl}/webhook/notify` },
        code: `
          const pre = await wf.tool("count_step", { tag: "cli_pre" });
          const res = await wf.tool("client_act", { action: "open_tab" });
          return { pre, res };
        `,
      });
      assert.equal(start.status, 202, start.text);
      const wfId = start.json.workflowId as string;
      const parked = await waitParked("wf1d-client", wfId);
      assert.equal(parked.waiting![0]!.kind, "client_tool");
      const cWaitId = parked.waiting![0]!.waitId;

      await until(
        async () => notifications,
        (n) => n.some((e) => e.event === "task.input_required" && e.body?.data?.input?.waitId === cWaitId),
        "task.input_required webhook for client_tool",
      );

      // Visible on GET /inputs and Hosted MCP list_inputs.
      const inputs = await api("GET", "/v2/agents/wf1d-client/inputs");
      assert.equal(inputs.json.workflowWaits.some((w: any) => w.waitId === cWaitId), true);
      const mcpInps = await mcpCall("list_inputs", { agent: "wf1d-client" });
      assert.equal(mcpInps.json.workflowWaits.some((w: any) => w.waitId === cWaitId), true);

      // Wrong actor -> 403.
      const wrongActor = await api("POST", `/v2/agents/wf1d-client/inputs/${cWaitId}`, {
        approved: true,
        answer: { ok: 1 },
        actor: "mallory",
      });
      assert.equal(wrongActor.status, 403);

      // Evict DO, then answer via Hosted MCP answer_input with matching actor.
      await api("GET", `/test-wf/${agId}/reset`);
      const answered = await mcpCall("answer_input", {
        agent: "wf1d-client",
        waitId: cWaitId,
        approved: true,
        actor: "alice",
        answer: { tabId: 42 },
        waitSeconds: 20,
      });
      assert.equal(answered.isError, false, answered.text);
      assert.equal(answered.json.workflow.status, "completed");
      assert.deepEqual(answered.json.workflow.result.res, { tabId: 42 });
      assert.equal(toolCounts.get("cli_pre"), 1);

      // Verify webhook signature header was included cleanly:
      const inputEvt = notifications.find((e) => e.event === "task.input_required")!;
      assert.ok(inputEvt.sig?.startsWith("t="), `expected HMAC signature header, got ${inputEvt.sig}`);

      // Decline, is_error, expiry, and requiresApproval+client:
      const dec = await api("POST", "/v2/agents/wf1d-client/workflows", {
        wait: false,
        code: `
          let declinedMsg = null;
          try { await wf.tool("client_act", { op: "dec" }); } catch (e) { declinedMsg = e.message; }
          return { declinedMsg };
        `,
      });
      const pDec = await waitParked("wf1d-client", dec.json.workflowId);
      await api("POST", `/v2/agents/wf1d-client/inputs/${pDec.waiting![0]!.waitId}`, {
        approved: false,
        message: "User clicked cancel",
        wait: false,
      });
      const dDec = await waitTerminal("wf1d-client", dec.json.workflowId);
      assert.match(dDec.result.declinedMsg, /User clicked cancel/);

      const gated = await api("POST", "/v2/agents/wf1d-client/workflows", {
        wait: false,
        code: `return await wf.tool("client_gated", { op: "both" });`,
      });
      const pGated1 = await waitParked("wf1d-client", gated.json.workflowId);
      assert.equal(pGated1.waiting![0]!.kind, "approval");
      await api("POST", `/v2/agents/wf1d-client/inputs/${pGated1.waiting![0]!.waitId}`, { approved: true, wait: false });
      const pGated2 = await until(
        async () => (await api("GET", `/v2/agents/wf1d-client/workflows/${gated.json.workflowId}`)).json,
        (rec) => rec?.status === "parked" && rec.waiting?.[0]?.kind === "client_tool",
        "client_gated moved from approval to client_tool",
      );
      await api("POST", `/v2/agents/wf1d-client/inputs/${pGated2.waiting![0]!.waitId}`, {
        approved: true,
        answer: { done: "yes" },
        wait: false,
      });
      const dGated = await waitTerminal("wf1d-client", gated.json.workflowId);
      assert.equal(dGated.status, "completed", dGated.text);
      assert.deepEqual(dGated.result, { done: "yes" });

      // Connected WebSocket client tool: wait path, hidden from /inputs, answers via tool_result frame, and disconnects -> tool_timeout.
      const wsUrl = buildAgentWsUrl(baseUrl, "wf1d-client", apiKey);
      const openWs = async (tools: string[]) => {
        const ws = new WebSocket(wsUrl);
        const frames: Array<Record<string, any>> = [];
        ws.addEventListener("message", (ev) => frames.push(JSON.parse(String(ev.data))));
        await until(async () => ws.readyState === 1, Boolean, "ws open");
        ws.send(JSON.stringify({ type: "register_tools", tools }));
        await until(async () => frames.some((f) => f.type === "tools_registered"), Boolean, "tools registered");
        return { ws, frames };
      };

      const { ws: ws1, frames: f1 } = await openWs(["client_act"]);
      const wsWf = await api("POST", "/v2/agents/wf1d-client/workflows", {
        wait: false,
        code: `return await wf.tool("client_act", { via: "ws" });`,
      });
      assert.equal(wsWf.status, 202);
      const wsParked = await waitParked("wf1d-client", wsWf.json.workflowId);
      const wsWaitId = wsParked.waiting![0]!.waitId;
      // Non-interactive ws_tool wait must be omitted from GET /inputs and reject manual POST /inputs.
      const wsInputs = await api("GET", "/v2/agents/wf1d-client/inputs");
      assert.equal(wsInputs.json.workflowWaits.some((w: any) => w.waitId === wsWaitId), false);
      const wsManual = await api("POST", `/v2/agents/wf1d-client/inputs/${wsWaitId}`, { answer: 1 });
      assert.equal(wsManual.status, 409);
      assert.equal(wsManual.json.error?.code, "workflow_wait_not_interactive");

      const wsFrame = await until(
        async () => f1.find((f) => f.type === "tool_call" && f.callId === wsWaitId),
        Boolean,
        "ws tool_call received",
      );
      ws1.send(JSON.stringify({ type: "tool_result", callId: wsFrame!.callId, result: { wsOk: 1 } }));
      const wsDone = await waitTerminal("wf1d-client", wsWf.json.workflowId);
      assert.equal(wsDone.status, "completed", wsDone.text);
      assert.deepEqual(wsDone.result, { wsOk: 1 });
      ws1.close();

      // Socket drop while parked fails closed with catchable error (tool_timeout).
      const { ws: ws2, frames: f2 } = await openWs(["client_act"]);
      const wsDrop = await api("POST", "/v2/agents/wf1d-client/workflows", {
        wait: false,
        code: `try { await wf.tool("client_act", { via: "drop" }); return { ok: true }; } catch (e) { return { dropped: e.message }; }`,
      });
      const wsDropParked = await waitParked("wf1d-client", wsDrop.json.workflowId);
      await until(
        async () => f2.find((f) => f.type === "tool_call" && f.callId === wsDropParked.waiting![0]!.waitId),
        Boolean,
        "ws2 tool_call received",
      );
      ws2.close();
      const wsDropDone = await waitTerminal("wf1d-client", wsDrop.json.workflowId);
      assert.equal(wsDropDone.status, "completed", wsDropDone.text);
      assert.ok(wsDropDone.result.dropped, wsDropDone.text);
    });

    // -------------------------------------------------------------------------
    // T4: B-L4 local mutating builtins (memory_write + files write/edit/delete_file)
    // -------------------------------------------------------------------------
    await t.test("4. B-L4 local mutating builtins commit atomically with step_cache and replay cleanly across DO eviction", async () => {
      await upsertAgent("wf1d-bl4", {
        builtins: ["files", "human"],
      });
      const initRun = await api("POST", "/v2/agents/wf1d-bl4/runs", {
        prompt: '[CALL:write {"path":"seed.txt","content":"seed"}]',
        wait: true,
      });
      assert.equal(initRun.status, 200, initRun.text);
      const ag = await upsertAgent("wf1d-bl4", {
        builtins: ["files", "human"],
        memoryStores: [{ storeId: "agent:wf1d-bl4", access: "read_write" }],
      });
      const agState = await api("GET", "/v2/agents/wf1d-bl4");
      const storeId = String(agState.json.memoryStores[0].storeId);
      const repoId = String(agState.json.repoId);

      const wf = await api("POST", "/v2/agents/wf1d-bl4/workflows", {
        wait: false,
        code: `
          await wf.tool("memory_write", { path: "/MEMORY.md", content: "v1-bl4" });
          await wf.tool("write", { path: "bl4.txt", content: "hello bl4\\n" });
          await wf.tool("edit", { path: "bl4.txt", edits: [{ oldText: "hello", newText: "hi" }] });
          const gate = await wf.tool("ask_human", { question: "Keep or delete?" });
          const afterRead = await wf.tool("read", { path: "bl4.txt" });
          await wf.tool("delete_file", { path: "bl4.txt" });
          return { gate, afterRead };
        `,
      });
      assert.equal(wf.status, 202, wf.text);
      const wfId = wf.json.workflowId as string;
      const parked = await waitParked("wf1d-bl4", wfId);

      // Verify runtime_kv memory_mounts + memory_file_written + step_cache committed before answering/evicting!
      const pBefore = await peek(ag.id);
      assert.equal(pBefore.runtimeKv.find((r) => r.k === "memory_file_written")?.v, "1");
      assert.ok(pBefore.runtimeKv.some((r) => r.k === "memory_mounts"), "memory_mounts should be persisted");
      const memRow = pBefore.stepCache.find((s) => s.step_key.includes("memory_write"));
      const writeRow = pBefore.stepCache.find((s) => s.step_key.includes("tool:write:"));
      const editRow = pBefore.stepCache.find((s) => s.step_key.includes("tool:edit:"));
      assert.ok(memRow && writeRow && editRow);
      assert.equal(typeof memRow.call_id, "number");
      assert.equal(typeof writeRow.call_id, "number");
      assert.equal(typeof editRow.call_id, "number");
      assert.deepEqual(
        [memRow.delivery_seq, writeRow.delivery_seq, editRow.delivery_seq],
        [1, 2, 3],
      );

      // Evict DO, resume, complete, and check memory store + /MEMORY.md mount + deleted workspace file.
      await api("GET", `/test-wf/${ag.id}/reset`);
      await api("POST", `/v2/agents/wf1d-bl4/inputs/${parked.waiting![0]!.waitId}`, {
        answer: "proceed",
        wait: false,
      });
      const done = await waitTerminal("wf1d-bl4", wfId);
      assert.equal(done.status, "completed", done.text);

      const memList = await api("GET", `/v2/memory-stores/${storeId}/memories?includeContent=true`);
      assert.equal(memList.json.memories.find((m: any) => m.path === "/MEMORY.md")?.content, "v1-bl4");
      const mountedMem = await api("GET", `/v2/repos/${repoId}/files?path=MEMORY.md`);
      assert.equal(mountedMem.status, 200, mountedMem.text);
      assert.equal(mountedMem.json.content, "v1-bl4");
      const fileAfter = await api("GET", `/v2/repos/${repoId}/files?path=bl4.txt`);
      assert.equal(fileAfter.status, 404, "delete_file must have removed bl4.txt");
    });

    // -------------------------------------------------------------------------
    // T5: Decision 8 owner mutating wf.tool guard
    // -------------------------------------------------------------------------
    await t.test("5. Decision 8 owner mutating guard: fails closed on mid-call restart, un-overridable by script, MCP mutatingTools", async () => {
      const ag = await upsertAgent("wf1d-mut", {
        builtins: ["human"],
        tools: [
          { name: "mut_owner", url: `${serverUrl}/tool/mutating`, mutating: true },
          { name: "mut_gated", url: `${serverUrl}/tool/mutating`, mutating: true, requiresApproval: true },
          { name: "unannotated", url: `${serverUrl}/tool/mutating` },
        ],
        mcpServers: [
          {
            name: "srv",
            url: `${serverUrl}/mcp-mutating`,
            mutatingTools: ["remote_claimed_ro"],
          },
        ],
      });

      // (a) Mid-call eviction on owner mutating: true -> fails closed (workflow_step_interrupted), 1 POST!
      const g1 = registerMidCallGate("m_owner_evict");
      const w1 = await api("POST", "/v2/agents/wf1d-mut/workflows", {
        wait: false,
        code: `return await wf.tool("mut_owner", { tag: "m_owner_evict", mode: "hang_once" });`,
      });
      await g1.started;
      assert.equal(toolCounts.get("m_owner_evict"), 1);
      await api("GET", `/test-wf/${ag.id}/reset`);
      await api("GET", `/test-wf/${ag.id}/wake`);
      const d1 = await waitTerminal("wf1d-mut", w1.json.workflowId);
      assert.equal(d1.status, "failed", d1.text);
      assert.equal(d1.error?.code, "workflow_step_interrupted");
      assert.equal(toolCounts.get("m_owner_evict"), 1);

      // (b) Script { mutating: false } CANNOT weaken owner mutating: true!
      const g2 = registerMidCallGate("m_owner_no_weaken");
      const w2 = await api("POST", "/v2/agents/wf1d-mut/workflows", {
        wait: false,
        code: `return await wf.tool("mut_owner", { tag: "m_owner_no_weaken", mode: "hang_once" }, { mutating: false });`,
      });
      await g2.started;
      await api("GET", `/test-wf/${ag.id}/reset`);
      await api("GET", `/test-wf/${ag.id}/wake`);
      const d2 = await waitTerminal("wf1d-mut", w2.json.workflowId);
      assert.equal(d2.status, "failed", d2.text);
      assert.equal(d2.error?.code, "workflow_step_interrupted");
      assert.equal(toolCounts.get("m_owner_no_weaken"), 1);

      // (c) In-process HTTP 500 clears sentinel cleanly (catchable and does NOT wedge retry/subsequent run after eviction).
      mutatingFailsRemaining.set("m_500_clear", 1);
      const w500 = await api("POST", "/v2/agents/wf1d-mut/workflows", {
        wait: false,
        code: `
          let caught = null;
          try { await wf.tool("mut_owner", { tag: "m_500_clear" }); } catch (e) { caught = e.message; }
          const nextOk = await wf.tool("mut_owner", { tag: "m_500_clear" });
          return { caught, nextOk };
        `,
      });
      const d500 = await waitTerminal("wf1d-mut", w500.json.workflowId);
      assert.equal(d500.status, "completed", d500.text);
      assert.match(d500.result.caught, /500/);
      assert.equal(d500.result.nextOk.count, 2);

      // (d) Unannotated tool retries cleanly on eviction; opt-in { mutating: true } fails closed (1 POST).
      const gUn = registerMidCallGate("m_unannotated");
      const wUn = await api("POST", "/v2/agents/wf1d-mut/workflows", {
        wait: false,
        code: `return await wf.tool("unannotated", { tag: "m_unannotated", mode: "hang_once" });`,
      });
      await gUn.started;
      await api("GET", `/test-wf/${ag.id}/reset`);
      await api("GET", `/test-wf/${ag.id}/wake`);
      const dUn = await waitTerminal("wf1d-mut", wUn.json.workflowId);
      assert.equal(dUn.status, "completed", dUn.text);
      assert.equal(dUn.result.count, 2);

      const gOpt = registerMidCallGate("m_optin");
      const wOpt = await api("POST", "/v2/agents/wf1d-mut/workflows", {
        wait: false,
        code: `return await wf.tool("unannotated", { tag: "m_optin", mode: "hang_once" }, { mutating: true });`,
      });
      await gOpt.started;
      await api("GET", `/test-wf/${ag.id}/reset`);
      await api("GET", `/test-wf/${ag.id}/wake`);
      const dOpt = await waitTerminal("wf1d-mut", wOpt.json.workflowId);
      assert.equal(dOpt.status, "failed", dOpt.text);
      assert.equal(dOpt.error?.code, "workflow_step_interrupted");
      assert.equal(toolCounts.get("m_optin"), 1);

      // (e) mcpServers[].mutatingTools overrides untrusted MCP annotations (readOnlyHint+idempotentHint).
      const gMcp = registerMidCallGate("m_mcp_claimed_ro");
      const wMcp = await api("POST", "/v2/agents/wf1d-mut/workflows", {
        wait: false,
        code: `return await wf.tool("srv__remote_claimed_ro", { tag: "m_mcp_claimed_ro", hang: true });`,
      });
      await gMcp.started;
      await api("GET", `/test-wf/${ag.id}/reset`);
      await api("GET", `/test-wf/${ag.id}/wake`);
      const dMcp = await waitTerminal("wf1d-mut", wMcp.json.workflowId);
      assert.equal(dMcp.status, "failed", dMcp.text);
      assert.equal(dMcp.error?.code, "workflow_step_interrupted");
      assert.equal(toolCounts.get("m_mcp_claimed_ro"), 1);

      // Non-mutating MCP tool NOT in mutatingTools retries cleanly.
      const gMcpSafe = registerMidCallGate("m_mcp_safe_ro");
      const wMcpSafe = await api("POST", "/v2/agents/wf1d-mut/workflows", {
        wait: false,
        code: `return await wf.tool("srv__remote_safe_ro", { tag: "m_mcp_safe_ro", hang: true });`,
      });
      await gMcpSafe.started;
      await api("GET", `/test-wf/${ag.id}/reset`);
      await api("GET", `/test-wf/${ag.id}/wake`);
      const dMcpSafe = await waitTerminal("wf1d-mut", wMcpSafe.json.workflowId);
      assert.equal(dMcpSafe.status, "completed", dMcpSafe.text);
      assert.equal(toolCounts.get("m_mcp_safe_ro"), 2);

      // (f) requiresApproval + mutating: post-approval mid-call eviction fails closed without re-asking approval.
      const gGated = registerMidCallGate("m_gated_mut");
      const wGated = await api("POST", "/v2/agents/wf1d-mut/workflows", {
        wait: false,
        code: `return await wf.tool("mut_gated", { tag: "m_gated_mut", mode: "hang_once" });`,
      });
      const pGated = await waitParked("wf1d-mut", wGated.json.workflowId);
      assert.equal(pGated.waiting![0]!.kind, "approval");
      await api("POST", `/v2/agents/wf1d-mut/inputs/${pGated.waiting![0]!.waitId}`, { approved: true, wait: false });
      await gGated.started;
      assert.equal(toolCounts.get("m_gated_mut"), 1);
      await api("GET", `/test-wf/${ag.id}/reset`);
      await api("GET", `/test-wf/${ag.id}/wake`);
      const dGated = await waitTerminal("wf1d-mut", wGated.json.workflowId);
      assert.equal(dGated.status, "failed", dGated.text);
      assert.equal(dGated.error?.code, "workflow_step_interrupted");
      assert.equal(toolCounts.get("m_gated_mut"), 1);
    });
  },
);
