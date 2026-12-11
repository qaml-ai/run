/**
 * PR 1e: Timer Class B (`slow_call`), keep-alive (`B-B1`), cold-start reconcile (`B-M1`),
 * hard per-call ceiling & `tool_timeout` normalization (`B-M2`), child threshold / tail park (`B-H4`),
 * and folded PR 2 / PR 1c follow-ups.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { AlarmJobs } from "../worker/src/lib/alarm-jobs.ts";
import {
  buildToolTimeoutError,
  buildToolTimeoutProperties,
  isOwnerIdempotentTool,
  isTransportTimeoutError,
  resolveWfAutoParkThresholdMs,
  resolveWfChildParkThresholdMs,
  slowCallCeilingMs,
  WF_AUTO_PARK_MAX_THRESHOLD_MS,
  WF_AUTO_PARK_THRESHOLD_MS,
  WF_CHILD_PARK_THRESHOLD_MS,
  WF_COMMIT_CEILING_MS,
  WF_HUMAN_MAX_TTL_MS,
} from "../worker/src/lib/codemode-park-policy.ts";
import { EGRESS_DEADLINES } from "../worker/src/lib/egress.ts";
import { DeadlineError, FetchError } from "../worker/src/lib/reliable.ts";
import { loadQuickJSWasm } from "@earendil-works/pi-codemode";
import { serveCodemodeRemote, type CodemodeRemote } from "@earendil-works/pi-codemode/portable";
import {
  executeAgentWorkflow,
  WF_INFLIGHT_ENVELOPE_KEY,
  type WorkflowHostCallbacks,
} from "../worker/src/workflows.ts";
import type { Agent } from "../worker/src/agent/context.ts";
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
  processDueWorkflowCallTimers,
  shortenChildWaitSlowAtTx,
  stepCacheRawToOutcome,
  WF_CALL_TIMER_JOB,
} = await import("../worker/src/agent/workflow-waits.ts");
const {
  assertNoPostDeliveryStagedWrites,
  requireNumericStepCallId,
} = await import("../worker/src/agent/workflows.ts");
cfHooks.deregister();

const ADMIN_SECRET = "test-admin-secret-wf-1e";
const VAULT_SECRET = "test-vault-secret-wf-1e-32bytes-min";
const TOOL_IDENTITY_ISSUER = "https://camelrun.test";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(
  read: () => Promise<T>,
  pred: (value: T) => boolean,
  label: string,
  timeoutMs = 25_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (pred(last)) return last;
    await sleep(60);
  }
  throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}

// ---------------------------------------------------------------------------
// 1. Pure policy & error normalization unit tests
// ---------------------------------------------------------------------------

describe("PR 1e park policy, ceilings, idempotency, and timeout normalization", () => {
  test("resolveWfAutoParkThresholdMs & resolveWfChildParkThresholdMs validate, clamp, and reject bad values (L1)", () => {
    assert.equal(resolveWfAutoParkThresholdMs(undefined), WF_AUTO_PARK_THRESHOLD_MS);
    assert.equal(resolveWfAutoParkThresholdMs({}), 15_000);
    assert.equal(resolveWfAutoParkThresholdMs({ WF_AUTO_PARK_THRESHOLD_MS: "" }), 15_000);
    assert.equal(resolveWfAutoParkThresholdMs({ WF_AUTO_PARK_THRESHOLD_MS: "   " }), 15_000);
    assert.equal(resolveWfAutoParkThresholdMs({ WF_AUTO_PARK_THRESHOLD_MS: "250" }), 250);
    assert.equal(resolveWfAutoParkThresholdMs({ WF_AUTO_PARK_THRESHOLD_MS: " 15000 " }), 15_000);
    assert.equal(resolveWfAutoParkThresholdMs({ WF_AUTO_PARK_THRESHOLD_MS: "25000" }), WF_AUTO_PARK_MAX_THRESHOLD_MS);
    for (const offVal of ["0", "off", "OFF", " Off ", "false", "FALSE", "disabled", "DISABLED"]) {
      assert.equal(resolveWfAutoParkThresholdMs({ WF_AUTO_PARK_THRESHOLD_MS: offVal }), null);
      assert.equal(resolveWfChildParkThresholdMs({ WF_CHILD_PARK_THRESHOLD_MS: offVal }), null);
    }

    assert.equal(resolveWfChildParkThresholdMs(undefined), WF_CHILD_PARK_THRESHOLD_MS);
    assert.equal(resolveWfChildParkThresholdMs({}), 120_000);
    assert.equal(resolveWfChildParkThresholdMs({ WF_CHILD_PARK_THRESHOLD_MS: "" }), 120_000);
    assert.equal(resolveWfChildParkThresholdMs({ WF_CHILD_PARK_THRESHOLD_MS: "   " }), 120_000);
    assert.equal(resolveWfChildParkThresholdMs({ WF_CHILD_PARK_THRESHOLD_MS: "750" }), 750);
    assert.equal(resolveWfChildParkThresholdMs({ WF_CHILD_PARK_THRESHOLD_MS: "9999999999" }), WF_HUMAN_MAX_TTL_MS);

    for (const bad of ["no", "0.0", "00", "01", "-1", "1.5", "1e3", "abc", "null", "Infinity"]) {
      assert.throws(
        () => resolveWfAutoParkThresholdMs({ WF_AUTO_PARK_THRESHOLD_MS: bad }),
        /Invalid WF_AUTO_PARK_THRESHOLD_MS=/,
        `expected WF_AUTO_PARK_THRESHOLD_MS=${JSON.stringify(bad)} to throw`,
      );
      assert.throws(
        () => resolveWfChildParkThresholdMs({ WF_CHILD_PARK_THRESHOLD_MS: bad }),
        /Invalid WF_CHILD_PARK_THRESHOLD_MS=/,
        `expected WF_CHILD_PARK_THRESHOLD_MS=${JSON.stringify(bad)} to throw`,
      );
    }
  });

  test("slowCallCeilingMs returns ceilings (+10s) for slow-capable calls and null otherwise", () => {
    assert.equal(slowCallCeilingMs({ toolName: "delegate" }), null);
    assert.equal(slowCallCeilingMs({ toolName: "wait_agent" }), null);
    assert.equal(slowCallCeilingMs({ toolName: "ask_human" }), null);
    assert.equal(
      slowCallCeilingMs({
        toolName: "wh_async",
        extensionName: "camelrun-custom",
        customTool: { url: "https://example.com/hook", async: true },
      }),
      null,
    );
    assert.equal(
      slowCallCeilingMs({
        toolName: "client_only",
        extensionName: "camelrun-custom",
        customTool: { client: true },
      }),
      null,
    );
    assert.equal(
      slowCallCeilingMs({
        toolName: "ws_only",
        extensionName: "camelrun-custom",
        customTool: {},
      }),
      null,
    );
    assert.equal(
      slowCallCeilingMs({
        toolName: "wh_sync",
        extensionName: "camelrun-custom",
        customTool: { url: "https://example.com/sync" },
      }),
      EGRESS_DEADLINES.webhookMs + 10_000,
    );
    assert.equal(
      slowCallCeilingMs({ toolName: "srv__op", extensionName: "camelrun-mcp" }),
      EGRESS_DEADLINES.mcpCallMs + 10_000,
    );
    assert.equal(
      slowCallCeilingMs({ toolName: "browser_open", extensionName: "camelrun-browser" }),
      EGRESS_DEADLINES.mcpCallMs + 10_000,
    );
    assert.equal(
      slowCallCeilingMs({ toolName: "web_fetch" }),
      EGRESS_DEADLINES.webFetchMs + 10_000,
    );
    assert.equal(
      slowCallCeilingMs({ toolName: "web_search" }),
      EGRESS_DEADLINES.mediaMs + 10_000,
    );
    assert.equal(
      slowCallCeilingMs({ toolName: "render_image", extensionName: "camelrun-images" }),
      EGRESS_DEADLINES.mediaMs + 10_000,
    );
    assert.equal(
      slowCallCeilingMs({ toolName: "channel_send", extensionName: "camelrun-channel" }),
      EGRESS_DEADLINES.mediaMs + 10_000,
    );
    assert.equal(
      slowCallCeilingMs({ toolName: "bash", args: { timeoutSeconds: 180 } }),
      190_000,
    );
    assert.equal(slowCallCeilingMs({ toolName: "read" }), null);
    assert.equal(slowCallCeilingMs({ toolName: "memory_write" }), null);
    assert.equal(WF_COMMIT_CEILING_MS, EGRESS_DEADLINES.mediaMs + 10_000);
  });

  test("isOwnerIdempotentTool honors owner config, lets mutating win, and ignores untrusted MCP hints", () => {
    const cfg: Pick<AgentConfig, "tools" | "mcpServers"> = {
      tools: [
        { name: "wh_idem", description: "d", parameters: {}, url: "https://x.test/1", idempotent: true },
        { name: "wh_both", description: "d", parameters: {}, url: "https://x.test/3", idempotent: true, mutating: true },
        { name: "wh_plain", description: "d", parameters: {}, url: "https://x.test/4" },
      ],
      mcpServers: [
        {
          name: "srv",
          url: "https://mcp.test/rpc",
          idempotentTools: ["read_item"],
          readOnlyTools: ["list_items"],
          mutatingTools: ["read_item"], // mutating overrides idempotentTools
        },
      ],
    };

    assert.equal(isOwnerIdempotentTool("wh_idem", cfg), true);
    assert.equal(isOwnerIdempotentTool("wh_both", cfg), false);
    assert.equal(isOwnerIdempotentTool("wh_plain", cfg), false);
    assert.equal(isOwnerIdempotentTool("srv__list_items", cfg), true);
    assert.equal(isOwnerIdempotentTool("srv__read_item", cfg), false);
    assert.equal(isOwnerIdempotentTool("srv__unannotated", cfg), false);
    assert.equal(isOwnerIdempotentTool("web_fetch", cfg), true);
    assert.equal(isOwnerIdempotentTool("web_search", cfg), true);
  });

  test("isTransportTimeoutError & buildToolTimeoutError classify timeouts accurately and never misclassify plain aborts", () => {
    assert.equal(isTransportTimeoutError(new DeadlineError("mcp", 5_000)), true);
    assert.equal(isTransportTimeoutError(new FetchError("hook", "timeout", "https://x.test", "timed out")), true);
    assert.equal(
      isTransportTimeoutError(new FetchError("hook", "aborted", "https://x.test", "aborted", { cause: new DeadlineError("x", 100) })),
      true,
    );
    assert.equal(isTransportTimeoutError(Object.assign(new Error("Request timed out"), { code: -32001 })), true);
    assert.equal(isTransportTimeoutError(Object.assign(new Error("Aborted"), { name: "AbortError" })), false);

    const props = buildToolTimeoutProperties({ tool: "srv__slow", callId: 3, stepKey: "s2:tool:abc", elapsedMs: 1234.6 });
    assert.deepEqual(props, {
      error: "tool_timeout",
      code: "tool_timeout",
      tool: "srv__slow",
      callId: 3,
      stepKey: "s2:tool:abc",
      elapsedMs: 1235,
      retryable: true,
      outcomeKnown: false,
    });
    const err = buildToolTimeoutError({ tool: "srv__slow", callId: 3, stepKey: "s2:tool:abc", elapsedMs: 500 });
    assert.equal(err.code, "tool_timeout");
    assert.equal(err.outcomeKnown, false);
    assert.equal(err.retryable, true);
  });

  test("1c Low #1: parkBarrierCheck routes recordStepDelivery stale-epoch error to handleCommitFailure instead of crashing", async () => {
    const cache = new Map<string, unknown>();
    let epochCurrent = true;
    const callbacks: WorkflowHostCallbacks = {
      getCachedStep: (scope, key) => cache.get(`${scope}:${key}`),
      putCachedStep: (scope, key, val) => { cache.set(`${scope}:${key}`, val); },
      isEpochCurrent: () => epochCurrent,
      runAgentStep: async () => ({}),
      runBashStep: async () => ({}),
      runCommitStep: async () => ({}),
      runToolStep: async () => {
        const { WorkflowCallParkedSignal } = await import("../worker/src/workflows.ts");
        throw new WorkflowCallParkedSignal("wait_already_done");
      },
      recordStepDelivery: () => {
        epochCurrent = false;
        throw new Error("workflow_stale_epoch");
      },
      onParkBarrierReady: () => ({ parked: false, alreadyResolvedWaitIds: ["wait_already_done"] }),
      readSettledWaitStep: () => ({
        kind: "outcome",
        outcome: { ok: true, value: { ok: true } },
        deliverySeq: null,
        deliveredAt: null,
      }),
    };

    const wasm = await loadQuickJSWasm();
    const res = await executeAgentWorkflow(
      "wf_1c_low1",
      "wf:low1",
      `return await wf.tool("x", {});`,
      callbacks,
      {
        remote: () => ({
          async execute(request, exchange) {
            await serveCodemodeRemote(request, exchange, {
              wasm,
              maxInterruptBudget: 1_000_000,
              maxMemoryLimitBytes: 32 * 1024 * 1024,
            });
          },
        } satisfies CodemodeRemote),
      },
    );
    assert.equal(res.status, "stopped");
  });

  test("WF_CALL_TIMER_JOB with missing heldCall reconciles immediately without waiting for expires_at", async () => {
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
      heldCalls: new Map(),
      liveChildWaiters: new Map(),
      recentChildSettlements: new Map(),
      destroying: false,
      sqlReady: true,
      ensureSql: () => {},
      readConfigOrNull: () => ({ id: "ag_u", key: "u", tenantId: "ten_u", model: "mock/default" }) as AgentConfig,
    } as unknown as Agent;

    const now = Date.now();
    // 1. Unannotated overdue slow_call with missing held call and expires_at +300s -> fail closed + wake immediately
    sql.exec(
      `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, code, attempt_epoch) VALUES ('wf_fail', 'wf:wf_fail', 'parked', '{}', ?1, 'return 1;', 2)`,
      now - 20_000,
    );
    sql.exec(
      `INSERT INTO workflow_waits (wait_id, workflow_id, scope, step_key, call_id, kind, tool_name, status, is_slow, meta_json, created_at, slow_at, expires_at)
       VALUES ('slow_missing_1', 'wf_fail', 'wf:wf_fail', 's1:tool:k1', 1, 'slow_call', 'wh_sync', 'waiting', 0, ?1, ?2, ?3, ?4)`,
      JSON.stringify({ source: "slow_call", tool: "wh_sync", idempotent: false }),
      now - 16_000,
      now - 50,
      now + 300_000,
    );
    // 2. Owner-idempotent overdue slow_call with missing held call -> clears inflight + wakes to retry immediately
    sql.exec(
      `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, code, attempt_epoch) VALUES ('wf_retry', 'wf:wf_retry', 'parked', '{}', ?1, 'return 1;', 2)`,
      now - 20_000,
    );
    sql.exec(
      `INSERT INTO step_cache (scope, step_key, result_json, created_at, call_id) VALUES ('wf:wf_retry', 's1:tool:k2', ?1, ?2, 1)`,
      JSON.stringify({ [WF_INFLIGHT_ENVELOPE_KEY]: true, kind: "slow_call", waitId: "slow_missing_2", workflowId: "wf_retry" }),
      now - 16_000,
    );
    sql.exec(
      `INSERT INTO workflow_waits (wait_id, workflow_id, scope, step_key, call_id, kind, tool_name, status, is_slow, meta_json, created_at, slow_at, expires_at)
       VALUES ('slow_missing_2', 'wf_retry', 'wf:wf_retry', 's1:tool:k2', 1, 'slow_call', 'wh_idem', 'waiting', 0, ?1, ?2, ?3, ?4)`,
      JSON.stringify({ source: "slow_call", tool: "wh_idem", idempotent: true }),
      now - 16_000,
      now - 50,
      now + 300_000,
    );
    alarmJobs.pushSync({ id: WF_CALL_TIMER_JOB, fn: "camelrun_wf_call_timer", time: now - 50, retry: "retry" });

    const woken: string[] = [];
    const processed = await processDueWorkflowCallTimers(agent, async (_t, wfId) => {
      woken.push(wfId);
    });
    assert.equal(processed, 2);
    assert.deepEqual(woken.sort(), ["wf_fail", "wf_retry"]);

    const failWait = sql.exec<{ status: string }>(`SELECT status FROM workflow_waits WHERE wait_id = 'slow_missing_1'`).one();
    assert.equal(failWait.status, "resolved");
    const failCache = sql.exec<{ result_json: string }>(`SELECT result_json FROM step_cache WHERE scope = 'wf:wf_fail' AND step_key = 's1:tool:k1'`).one();
    const parsedFail = stepCacheRawToOutcome(failCache.result_json);
    assert.equal(parsedFail?.kind, "error");
    assert.equal(parsedFail?.code, "workflow_step_interrupted");

    const retryWait = sql.exec<{ status: string }>(`SELECT status FROM workflow_waits WHERE wait_id = 'slow_missing_2'`).one();
    assert.equal(retryWait.status, "cancelled");
    const retryCacheCount = sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM step_cache WHERE scope = 'wf:wf_retry'`).one().c;
    assert.equal(Number(retryCacheCount), 0, "owner-idempotent inflight marker must be cleared for clean retry");
    assert.equal(alarmJobs.get(WF_CALL_TIMER_JOB), undefined);
  });

  test("M1: shortenChildWaitSlowAtTx never arms slow_at on rows with slow_at = NULL (child park off)", () => {
    const sql = nodeSqlStorage();
    sql.exec(`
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
    `);
    const storage = {
      sql,
      transactionSync: <T>(fn: () => T): T => fn(),
    } as unknown as DurableObjectStorage;
    const alarmJobs = new AlarmJobs(storage);
    const liveChildWaiters = new Map<string, unknown>([
      ["chld_null", { waitId: "chld_null" }],
      ["chld_armed", { waitId: "chld_armed" }],
    ]);
    const agent = {
      ctx: { storage, waitUntil: () => {} },
      alarmJobs,
      liveChildWaiters,
      heldCalls: new Map(),
    } as unknown as Agent;

    const now = Date.now();
    const startedAt = now - 20_000;
    sql.exec(
      `INSERT INTO workflow_waits (wait_id, workflow_id, scope, step_key, call_id, kind, tool_name, status, is_slow, meta_json, created_at, slow_at, expires_at)
       VALUES ('chld_null', 'wf_tail', 'wf:wf_tail', 's1', 1, 'child_run', 'wf.run', 'waiting', 0, ?1, ?2, NULL, ?3)`,
      JSON.stringify({ startedAt }),
      startedAt,
      now + 300_000,
    );
    sql.exec(
      `INSERT INTO workflow_waits (wait_id, workflow_id, scope, step_key, call_id, kind, tool_name, status, is_slow, meta_json, created_at, slow_at, expires_at)
       VALUES ('chld_armed', 'wf_tail', 'wf:wf_tail', 's2', 2, 'child_run', 'wf.run', 'waiting', 0, ?1, ?2, ?3, ?4)`,
      JSON.stringify({ startedAt }),
      startedAt,
      startedAt + 120_000,
      now + 300_000,
    );

    const res = shortenChildWaitSlowAtTx(agent, "wf_tail", [1, 2], 15_000, now);
    assert.deepEqual(res.dueWaitIds, ["chld_armed"]);

    const nullRow = sql.exec<{ slow_at: number | null }>(`SELECT slow_at FROM workflow_waits WHERE wait_id = 'chld_null'`).one();
    assert.equal(nullRow.slow_at, null, "child_run with slow_at = NULL must stay NULL");
    const armedRow = sql.exec<{ slow_at: number | null }>(`SELECT slow_at FROM workflow_waits WHERE wait_id = 'chld_armed'`).one();
    assert.equal(armedRow.slow_at, startedAt + 15_000);
  });

  test("PR 2 #2 & 1c Low #2/#3: fail closed when callId is missing or stagedWrites appear after delivery", () => {
    assert.throws(() => requireNumericStepCallId(undefined, "failMcpTaskCreate"), /numeric callId/);
    assert.throws(() => requireNumericStepCallId(undefined, "asyncWebhook.settleInline"), /numeric callId/);
    assert.equal(requireNumericStepCallId(7, "failMcpTaskCreate"), 7);
    assert.doesNotThrow(() => assertNoPostDeliveryStagedWrites("tool:ok:1", []));
    assert.throws(
      () => assertNoPostDeliveryStagedWrites("tool:bad:1", [() => {}]),
      /staged SQLite writes after result delivery/,
    );
  });

  test("wf.parallel replay preserves tool_timeout (both uncaught and try/catch) instead of false workflow_replay_divergence", async () => {
    const wasm = await loadQuickJSWasm();
    const remote = () => ({
      async execute(request: Parameters<typeof serveCodemodeRemote>[0], exchange: Parameters<typeof serveCodemodeRemote>[1]) {
        await serveCodemodeRemote(request, exchange, {
          wasm,
          maxInterruptBudget: 1_000_000,
          maxMemoryLimitBytes: 32 * 1024 * 1024,
        });
      },
    } satisfies CodemodeRemote);
    const noopCallbacks: WorkflowHostCallbacks = {
      getCachedStep: () => undefined,
      putCachedStep: () => {},
      runAgentStep: async () => ({}),
      runBashStep: async () => ({}),
      runCommitStep: async () => ({}),
      runToolStep: async () => ({}),
    };

    const propsA = buildToolTimeoutProperties({ tool: "a", callId: 2, stepKey: "p0.b0/k:a:tool:a", elapsedMs: 25 });
    const propsB = buildToolTimeoutProperties({ tool: "b", callId: 3, stepKey: "p0.b1/k:b:tool:b", elapsedMs: 30 });
    const journal = [
      {
        deliverySeq: 1,
        callId: 1,
        deliveredAt: 10,
        stepKey: "__ctrl:c1",
        isControl: true,
        ctrlOp: "wf:parallel_begin",
        outcome: { ok: true as const, value: { parallelScope: "p0" } },
      },
      {
        deliverySeq: 2,
        callId: 2,
        deliveredAt: 20,
        stepKey: "p0.b0/k:a:tool:a",
        isControl: false,
        errorCode: "tool_timeout",
        outcome: {
          ok: false as const,
          message: `Tool 'a' exceeded execution ceiling after 25 ms`,
          properties: { ...propsA },
        },
      },
      {
        deliverySeq: 3,
        callId: 3,
        deliveredAt: 30,
        stepKey: "p0.b1/k:b:tool:b",
        isControl: false,
        errorCode: "tool_timeout",
        outcome: {
          ok: false as const,
          message: `Tool 'b' exceeded execution ceiling after 30 ms`,
          properties: { ...propsB },
        },
      },
    ];

    const uncaught = await executeAgentWorkflow(
      "wf_par_err_uncaught",
      "wf:par_err_uncaught",
      `return await wf.parallel([
        (_, w) => w.tool("a", {}, { stepKey: "a" }),
        (_, w) => w.tool("b", {}, { stepKey: "b" }),
      ]);`,
      noopCallbacks,
      { remote, startedAt: 1_750_000_000_000, seed: 42, journal },
    );
    assert.equal(uncaught.status, "failed");
    assert.equal(uncaught.error?.code, "tool_timeout", JSON.stringify(uncaught.error));

    const caught = await executeAgentWorkflow(
      "wf_par_err_caught",
      "wf:par_err_caught",
      `try {
        await wf.parallel([
          (_, w) => w.tool("a", {}, { stepKey: "a" }),
          (_, w) => w.tool("b", {}, { stepKey: "b" }),
        ]);
        return { ok: true };
      } catch (e) {
        return { ok: false, code: e.code, tool: e.tool, retryable: e.retryable, outcomeKnown: e.outcomeKnown };
      }`,
      noopCallbacks,
      { remote, startedAt: 1_750_000_000_000, seed: 42, journal },
    );
    assert.equal(caught.status, "completed", JSON.stringify(caught));
    assert.deepEqual(caught.result, {
      ok: false,
      code: "tool_timeout",
      tool: "a",
      retryable: true,
      outcomeKnown: false,
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Real workerd E2E tests
// ---------------------------------------------------------------------------

describe("PR 1e workerd E2E (slow_call, keep-alive, B-M1, B-M2, child 120s/tail, follow-ups)", { timeout: 240_000 }, () => {
  test("covers timer park, fast inline, keep-alive, cold-start B-M1, ceiling tool_timeout B-M2, children B-H4, cancel, and PR 2 #1", { timeout: 180_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "camelrun-wf-1e-test-"));
    const configPath = join(dir, "wrangler.jsonc");
    const toolIdentityKey = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });

    const counts = new Map<string, number>();
    const bump = (key: string) => {
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return n;
    };

    interface Gate {
      started: Promise<void>;
      resolve: (val?: unknown) => void;
      aborted: Promise<void>;
    }
    const gates = new Map<string, {
      onStarted: () => void;
      started: Promise<void>;
      onRes?: (val: unknown) => void;
      onAbort: () => void;
      aborted: Promise<void>;
      wasAborted: boolean;
    }>();
    const regGate = (tag: string): Gate => {
      let onStarted!: () => void;
      let onAbort!: () => void;
      const started = new Promise<void>((r) => { onStarted = r; });
      const aborted = new Promise<void>((r) => { onAbort = r; });
      const entry: {
        onStarted: () => void;
        started: Promise<void>;
        onRes?: (val: unknown) => void;
        onAbort: () => void;
        aborted: Promise<void>;
        wasAborted: boolean;
      } = { onStarted, started, onAbort, aborted, wasAborted: false };
      gates.set(tag, entry);
      return {
        started,
        aborted,
        resolve: (val = { ok: true, tag }) => entry.onRes?.(val),
      };
    };

    const mcpTasks = new Map<string, { status: "working" | "completed"; result: unknown }>();
    let mcpTaskSeq = 1;
    let lateParkRelease: (() => void) | null = null;
    let lateParkReleased = false;
    let fastParkStarted: (() => void) | null = null;
    const fastParkReady = new Promise<void>((r) => { fastParkStarted = r; });

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");

      if (req.url === "/hook/fast" && req.method === "POST") {
        const parsed = JSON.parse(raw) as { tag?: string; delayMs?: number; args?: { tag?: string; delayMs?: number } };
        const body = parsed.args ?? parsed;
        const n = bump(`hook:${body.tag ?? "fast"}`);
        if (body.delayMs) await sleep(body.delayMs);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, count: n, tag: body.tag }));
        return;
      }

      if (req.url?.startsWith("/hook/gate") && req.method === "POST") {
        const parsed = JSON.parse(raw) as {
          tag?: string;
          hang?: boolean;
          failTimeout?: boolean;
          hangOnceThenOk?: boolean;
          args?: { tag?: string; hang?: boolean; failTimeout?: boolean; hangOnceThenOk?: boolean };
        };
        const body = parsed.args ?? parsed;
        const tag = body.tag ?? "";
        const n = bump(`hook:${tag}`);
        const g = gates.get(tag);
        g?.onStarted();
        let resolveHang: (() => void) | undefined;
        res.once("close", () => {
          if (!res.writableEnded && g && !g.wasAborted) {
            g.wasAborted = true;
            g.onAbort();
          }
          resolveHang?.();
        });
        if (body.hangOnceThenOk && n > 1) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, retriedCount: n, tag }));
          return;
        }
        if (body.hang || (body.hangOnceThenOk && n === 1)) {
          await new Promise<void>((resolve) => {
            resolveHang = resolve;
            if (g) g.onRes = () => resolve();
          });
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, tag, count: n }));
          }
          return;
        }
        if (body.failTimeout) {
          // Hang longer than worker transport timeout unless aborted
          await new Promise((r) => setTimeout(r, 30_000));
          if (!res.writableEnded) {
            res.writeHead(504);
            res.end("timeout");
          }
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, count: n }));
        return;
      }

      if (req.url === "/mcp-plain" && req.method === "POST") {
        const rpc = JSON.parse(raw) as { id?: number | string; method: string; params?: Record<string, unknown> };
        if (rpc.method === "initialize") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-11-25",
              serverInfo: { name: "plain-mcp", version: "1.0.0" },
              capabilities: { tools: {} },
            },
          }));
          return;
        }
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "slow_op",
                  description: "Slow plain MCP tool",
                  inputSchema: { type: "object", properties: { tag: { type: "string" }, hang: { type: "boolean" }, delayMs: { type: "number" } } },
                },
                {
                  name: "idem_op",
                  description: "Owner marked idempotent",
                  inputSchema: { type: "object", properties: { tag: { type: "string" }, hangOnceThenOk: { type: "boolean" } } },
                },
                {
                  name: "untrusted_ro",
                  description: "Claims readOnlyHint in untrusted annotations",
                  inputSchema: { type: "object", properties: { tag: { type: "string" }, hangOnceThenOk: { type: "boolean" } } },
                  annotations: { readOnlyHint: true, idempotentHint: true },
                },
              ],
            },
          }));
          return;
        }
        if (rpc.method === "tools/call") {
          const tool = String(rpc.params?.name ?? "");
          const args = (rpc.params?.arguments ?? {}) as { tag?: string; hang?: boolean; delayMs?: number; hangOnceThenOk?: boolean };
          const tag = args.tag ?? tool;
          const n = bump(`mcp:${tag}`);
          const g = gates.get(tag);
          g?.onStarted();
          let resolveHang: (() => void) | undefined;
          res.once("close", () => {
            if (!res.writableEnded && g && !g.wasAborted) {
              g.wasAborted = true;
              g.onAbort();
            }
            resolveHang?.();
          });
          let val: Record<string, unknown> = { ok: true, count: n, tag };
          if (args.delayMs) {
            await sleep(args.delayMs);
          } else if (args.hangOnceThenOk && n === 1) {
            await new Promise<void>((resolve) => {
              resolveHang = resolve;
              if (g) g.onRes = (v) => { val = (v as Record<string, unknown>) ?? val; resolve(); };
            });
          } else if (args.hang) {
            await new Promise<void>((resolve) => {
              resolveHang = resolve;
              if (g) g.onRes = (v) => { val = (v as Record<string, unknown>) ?? val; resolve(); };
            });
          }
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: JSON.stringify(val) }], structuredContent: val },
            }));
          }
          return;
        }
      }

      if (req.url === "/mcp-tasks" && req.method === "DELETE") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.url === "/mcp-tasks" && req.method === "POST") {
        const rpc = JSON.parse(raw) as { id?: number | string; method: string; params?: Record<string, unknown> };
        if (rpc.method === "notifications/initialized" || rpc.method?.startsWith("notifications/")) {
          res.writeHead(202);
          res.end();
          return;
        }
        if (rpc.method === "initialize") {
          res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sess_tasks_1" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2026-07-28",
              serverInfo: { name: "tasks-mcp", version: "2.0.0" },
              capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } },
            },
          }));
          return;
        }
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                { name: "fast_park", description: "Creates task quickly", inputSchema: { type: "object" }, execution: { taskSupport: "required" } },
                { name: "late_park", description: "Creates task after barrier", inputSchema: { type: "object" }, execution: { taskSupport: "required" } },
              ],
            },
          }));
          return;
        }
        if (rpc.method === "tools/call") {
          const tool = String(rpc.params?.name ?? "");
          bump(`task_create:${tool}`);
          if (tool === "fast_park") {
            const taskId = `tsk_${mcpTaskSeq++}`;
            mcpTasks.set(taskId, { status: "working", result: { from: "fast_park" } });
            fastParkStarted?.();
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { resultType: "task", taskId, status: "working", pollIntervalMs: 1_000, ttlMs: 60_000 },
            }));
            return;
          }
          if (tool === "late_park") {
            // Wait until the workflow barrier has parked, then return CreateTaskResult!
            await new Promise<void>((r) => { lateParkRelease = () => { lateParkReleased = true; r(); }; });
            const taskId = `tsk_${mcpTaskSeq++}`;
            mcpTasks.set(taskId, { status: "completed", result: { from: "late_park_survived" } });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { resultType: "task", taskId, status: "working", pollIntervalMs: 1_000, ttlMs: 60_000 },
            }));
            return;
          }
        }
        if (rpc.method === "tasks/get") {
          const taskId = String(rpc.params?.taskId ?? "");
          const task = mcpTasks.get(taskId);
          if (task && task.status === "working" && lateParkReleased) {
            task.status = "completed";
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          if (task?.status === "completed") {
            res.end(JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                resultType: "complete",
                taskId,
                status: "completed",
                ttlMs: 60_000,
                result: {
                  content: [{ type: "text", text: JSON.stringify(task.result) }],
                },
              },
            }));
            return;
          }
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { resultType: "complete", taskId, status: "working", ttlMs: 60_000, pollIntervalMs: 1_000 },
          }));
          return;
        }
        if (rpc.method === "tasks/cancel") {
          bump("tasks_cancel_called");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "complete", taskId: rpc.params?.taskId, status: "cancelled" } }));
          return;
        }
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    t.after(() => {
      lateParkRelease?.();
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    });

    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-wf-1e-test",
        main: fileURLToPath(new URL("./fixtures/workflow-resume-worker.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
          TOOL_IDENTITY_ISSUER,
          TOOL_IDENTITY_PRIVATE_JWK: JSON.stringify({ ...toolIdentityKey, kid: "k1" }),
          DEFAULT_MODEL: "mock/default",
          ALLOW_MOCK_MODEL: "true",
          ALLOW_PRIVATE_TOOL_URLS: "true",
          WF_AUTO_PARK_THRESHOLD_MS: "250",
          WF_CHILD_PARK_THRESHOLD_MS: "1500",
        },
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
            { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
          ],
        },
        r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" }],
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO"] },
          { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
        ],
      }),
    );

    const worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
    });
    t.after(() => worker.dispose());
    const baseUrl = (await worker.url).origin;

    const { apiKey } = await CamelRun.createTenant({
      baseUrl,
      adminKey: ADMIN_SECRET,
      name: "WF 1e Test",
      initialCreditsUsd: 5,
    });
    const api = async <T = any>(method: string, path: string, body?: unknown) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json: T = undefined as T;
      try {
        json = text ? (JSON.parse(text) as T) : (undefined as T);
      } catch {}
      return { status: res.status, text, json };
    };
    const peek = async (agentId: string) => (await api("GET", `/test-wf/${agentId}/peek`)).json;
    const waitWf = (agentKey: string, wfId: string, wantStatuses: string[], timeoutMs = 20_000) =>
      until(
        async () => (await api("GET", `/v2/agents/${agentKey}/workflows/${wfId}`)).json,
        (rec) => Boolean(rec && wantStatuses.includes(rec.status)),
        `wf ${wfId} -> ${wantStatuses.join("|")}`,
        timeoutMs,
      );

    const hookParams = { type: "object", properties: { tag: { type: "string" }, delayMs: { type: "number" }, hang: { type: "boolean" }, hangOnceThenOk: { type: "boolean" } } };

    // Upsert primary test agent
    const up = await api("PUT", "/v2/agents/wf-1e", {
      model: "mock/default",
      builtins: ["delegate"],
      delegate: { maxParallel: 4 },
        tools: [
        { name: "fast_hook", description: "Fast sync hook", parameters: hookParams, url: `${serverUrl}/hook/fast` },
        { name: "gate_hook", description: "Gated unannotated hook", parameters: hookParams, url: `${serverUrl}/hook/gate` },
        { name: "idem_hook", description: "Idempotent hook", parameters: hookParams, url: `${serverUrl}/hook/gate`, idempotent: true },
      ],
      mcpServers: [
        {
          name: "plain",
          url: `${serverUrl}/mcp-plain`,
          idempotentTools: ["idem_op"],
        },
        {
          name: "tasksrv",
          url: `${serverUrl}/mcp-tasks`,
        },
      ],
    });
    assert.ok(up.status === 200 || up.status === 201, up.text);
    const agentId = up.json.id as string;

    await t.test("1. Fast call stays inline (parkCount=0), slow call >= 250ms parks VM with WORKFLOW_ACTIVE_JOB keep-alive and delivers once", async () => {
      // 1a. Fast inline call
      const fastStart = await api("POST", "/v2/agents/wf-1e/workflows", {
        wait: false,
        code: `return await wf.tool("fast_hook", { tag: "fast1", delayMs: 40 });`,
      });
      assert.equal(fastStart.status, 202, fastStart.text);
      const fastDone = await waitWf("wf-1e", fastStart.json.workflowId, ["completed", "failed"]);
      assert.equal(fastDone.status, "completed", fastDone.text);
      assert.equal(fastDone.parkCount ?? 0, 0);
      assert.equal(fastDone.result.count, 1);

      // 1b. Slow plain MCP call (> 250 ms threshold): parks VM, keeps WORKFLOW_ACTIVE_JOB armed, completes once without DO restart
      const gSlow = regGate("mcp_slow_1");
      const slowStart = await api("POST", "/v2/agents/wf-1e/workflows", {
        wait: false,
        code: `return await wf.tool("plain__slow_op", { tag: "mcp_slow_1", hang: true });`,
      });
      await gSlow.started;
      const parked = await waitWf("wf-1e", slowStart.json.workflowId, ["parked", "failed"]);
      assert.equal(parked.status, "parked", parked.text);
      assert.equal(parked.parkCount, 1);
      assert.equal(parked.waiting?.[0]?.kind, "slow_call");

      const pkDuring = await peek(agentId);
      assert.equal(pkDuring.heldCallsCount, 1, "AgentDO must hold the live fetch across VM teardown");
      assert.ok(pkDuring.jobs.includes("camelrun:workflow_active"), "WORKFLOW_ACTIVE_JOB must stay armed while slow_call is held (B-B1)");
      const bootBefore = pkDuring.bootCount;

      gSlow.resolve({ ok: true, delivered: "once" });
      const slowDone = await waitWf("wf-1e", slowStart.json.workflowId, ["completed", "failed"]);
      assert.equal(slowDone.status, "completed", slowDone.text);
      assert.equal(slowDone.result.delivered, "once");
      assert.equal(counts.get("mcp:mcp_slow_1"), 1, "slow_call result must be delivered once without re-running");

      const pkAfter = await peek(agentId);
      assert.equal(pkAfter.bootCount, bootBefore, "DO must not restart during live held call");
      assert.equal(pkAfter.heldCallsCount, 0);
      assert.ok(!pkAfter.jobs.includes("camelrun:workflow_active"), "WORKFLOW_ACTIVE_JOB must cancel once workflow completes");
    });

    await t.test("2. B-M1 cold-start recovery: unannotated, untrusted-annotation & script mutating fail closed; owner idempotent retries", async () => {
      // 2a. Unannotated slow_call evicted -> workflow_step_interrupted (outcomeKnown: false)
      const gUn = regGate("evict_unannotated");
      const wUn = await api("POST", "/v2/agents/wf-1e/workflows", {
        wait: false,
        code: `
          try {
            return await wf.tool("gate_hook", { tag: "evict_unannotated", hangOnceThenOk: true });
          } catch (e) {
            return { caught: true, code: e.code, outcomeKnown: e.outcomeKnown, stepKey: e.stepKey };
          }
        `,
      });
      await gUn.started;
      await waitWf("wf-1e", wUn.json.workflowId, ["parked"]);
      await api("GET", `/test-wf/${agentId}/reset`);
      await api("GET", `/test-wf/${agentId}/wake`);
      const dUn = await waitWf("wf-1e", wUn.json.workflowId, ["completed", "failed"]);
      assert.equal(dUn.status, "completed", dUn.text);
      assert.equal(dUn.result.caught, true);
      assert.equal(dUn.result.code, "workflow_step_interrupted");
      assert.equal(dUn.result.outcomeKnown, false);
      assert.equal(counts.get("hook:evict_unannotated"), 1);

      // 2b. Owner idempotent: tools[].idempotent and mcpServers[].idempotentTools retry cleanly
      const gIdem = regGate("evict_idem_hook");
      const wIdem = await api("POST", "/v2/agents/wf-1e/workflows", {
        wait: false,
        code: `return await wf.tool("idem_hook", { tag: "evict_idem_hook", hangOnceThenOk: true });`,
      });
      await gIdem.started;
      await waitWf("wf-1e", wIdem.json.workflowId, ["parked"]);
      await api("GET", `/test-wf/${agentId}/reset`);
      await api("GET", `/test-wf/${agentId}/wake`);
      const dIdem = await waitWf("wf-1e", wIdem.json.workflowId, ["completed", "failed"]);
      assert.equal(dIdem.status, "completed", dIdem.text);
      assert.equal(dIdem.result.retriedCount, 2);

      const gMcpIdem = regGate("evict_mcp_idem");
      const wMcpIdem = await api("POST", "/v2/agents/wf-1e/workflows", {
        wait: false,
        code: `return await wf.tool("plain__idem_op", { tag: "evict_mcp_idem", hangOnceThenOk: true });`,
      });
      await gMcpIdem.started;
      await waitWf("wf-1e", wMcpIdem.json.workflowId, ["parked"]);
      await api("GET", `/test-wf/${agentId}/reset`);
      await api("GET", `/test-wf/${agentId}/wake`);
      const dMcpIdem = await waitWf("wf-1e", wMcpIdem.json.workflowId, ["completed", "failed"]);
      assert.equal(dMcpIdem.status, "completed", dMcpIdem.text);
      assert.equal(dMcpIdem.result.count, 2);

      // 2c. Untrusted MCP ToolAnnotations (readOnlyHint: true) WITHOUT owner allowlist still fail closed
      const gUntrusted = regGate("evict_untrusted_ro");
      const wUntrusted = await api("POST", "/v2/agents/wf-1e/workflows", {
        wait: false,
        code: `return await wf.tool("plain__untrusted_ro", { tag: "evict_untrusted_ro", hangOnceThenOk: true });`,
      });
      await gUntrusted.started;
      await waitWf("wf-1e", wUntrusted.json.workflowId, ["parked"]);
      await api("GET", `/test-wf/${agentId}/reset`);
      await api("GET", `/test-wf/${agentId}/wake`);
      const dUntrusted = await waitWf("wf-1e", wUntrusted.json.workflowId, ["completed", "failed"]);
      assert.equal(dUntrusted.status, "failed");
      assert.equal(dUntrusted.error?.code, "workflow_step_interrupted");
      assert.equal(counts.get("mcp:evict_untrusted_ro"), 1);

      // 2d. M2: script `{ mutating: true }` overrides owner `tools[].idempotent` and fails closed when evicted after slow_call promotion
      const gScriptMut = regGate("evict_idem_script_mutating");
      const wScriptMut = await api("POST", "/v2/agents/wf-1e/workflows", {
        wait: false,
        code: `
          try {
            return await wf.tool("idem_hook", { tag: "evict_idem_script_mutating", hangOnceThenOk: true }, { mutating: true });
          } catch (e) {
            return { caught: true, code: e.code, outcomeKnown: e.outcomeKnown };
          }
        `,
      });
      await gScriptMut.started;
      await waitWf("wf-1e", wScriptMut.json.workflowId, ["parked"]);
      await api("GET", `/test-wf/${agentId}/reset`);
      await api("GET", `/test-wf/${agentId}/wake`);
      const dScriptMut = await waitWf("wf-1e", wScriptMut.json.workflowId, ["completed", "failed"]);
      assert.equal(dScriptMut.status, "completed", dScriptMut.text);
      assert.equal(dScriptMut.result.caught, true);
      assert.equal(dScriptMut.result.code, "workflow_step_interrupted");
      assert.equal(dScriptMut.result.outcomeKnown, false);
      assert.equal(counts.get("hook:evict_idem_script_mutating"), 1, "script { mutating: true } must fail closed, not retry");
    });

    await t.test("3. B-M2 hard ceiling expiry produces structured tool_timeout (catchable + replayed deterministically)", async () => {
      const gCeil = regGate("ceiling_expire");
      const wCeil = await api("POST", "/v2/agents/wf-1e/workflows", {
        wait: false,
        code: `
          let errInfo = null;
          try {
            await wf.tool("gate_hook", { tag: "ceiling_expire", hang: true });
          } catch (e) {
            errInfo = {
              error: e.error,
              code: e.code,
              tool: e.tool,
              callId: e.callId,
              stepKey: e.stepKey,
              elapsedMs: e.elapsedMs,
              retryable: e.retryable,
              outcomeKnown: e.outcomeKnown,
            };
          }
          await wf.sleep(2100);
          return errInfo;
        `,
      });
      await gCeil.started;
      const parked = await waitWf("wf-1e", wCeil.json.workflowId, ["parked"]);
      const waitId = parked.waiting?.[0]?.waitId;
      assert.ok(waitId);
      // Force the durable ceiling expiry alarm (`expires_at <= now`)
      await api("POST", `/test-wf/${agentId}/set-wait-expiry`, { waitId, expiresAt: Date.now() - 10 });
      await api("GET", `/test-wf/${agentId}/wake`);
      // Let it park on sleep(2100) then finish cleanly (also replays caught tool_timeout from step_cache!)
      const done = await waitWf("wf-1e", wCeil.json.workflowId, ["completed", "failed"]);
      assert.equal(done.status, "completed", done.text);
      assert.equal(done.result.error, "tool_timeout");
      assert.equal(done.result.code, "tool_timeout");
      assert.equal(done.result.tool, "gate_hook");
      assert.equal(typeof done.result.callId, "number");
      assert.equal(typeof done.result.stepKey, "string");
      assert.equal(typeof done.result.elapsedMs, "number");
      assert.equal(done.result.retryable, true);
      assert.equal(done.result.outcomeKnown, false);
      // Verify aborted upstream socket cleanly when ceiling expired
      await gCeil.aborted;
    });

    await t.test("4. B-H4 child runs: stay inline past 250ms, park past 1500ms at $0 (no active alarm), and wf.map pool-drained tail parks early", async () => {
      // 4a. Delegate taking 450ms (> 250ms Class B, < 1500ms child threshold) stays inline (parkCount === 0)
      const wShortChild = await api("POST", "/v2/agents/wf-1e/workflows", {
        wait: false,
        code: `return await wf.tool("delegate", { prompt: "[DELAY:450] short child" });`,
      });
      const dShort = await waitWf("wf-1e", wShortChild.json.workflowId, ["completed", "failed"]);
      assert.equal(dShort.status, "completed", JSON.stringify(dShort));
      assert.equal(dShort.parkCount ?? 0, 0, "Child < WF_CHILD_PARK_THRESHOLD_MS must NOT park at 250ms!");

      // 4b. Delegate taking 1900ms (> 1500ms child threshold) parks into child_run with WORKFLOW_ACTIVE_JOB cancelled ($0)
      const wLongChild = await api("POST", "/v2/agents/wf-1e/workflows", {
        wait: false,
        code: `return await wf.tool("delegate", { prompt: "[DELAY:1900] long child" });`,
      });
      const pChild = await waitWf("wf-1e", wLongChild.json.workflowId, ["parked", "failed"]);
      assert.equal(pChild.status, "parked", JSON.stringify(pChild));
      assert.equal(pChild.waiting?.[0]?.kind, "child_run");
      const pkChild = await peek(agentId);
      assert.ok(
        !pkChild.jobs.includes("camelrun:workflow_active"),
        "WORKFLOW_ACTIVE_JOB must be cancelled during parked child_run ($0 parent hibernation)",
      );
      const dLong = await waitWf("wf-1e", wLongChild.json.workflowId, ["completed", "failed"]);
      assert.equal(dLong.status, "completed", JSON.stringify(dLong));
      assert.ok(dLong.result?.runId);

      // 4c. Host wf.agent taking 1900ms (> 1500ms) also parks via child_run and wakes cleanly
      const wAgent = await api("POST", "/v2/agents/wf-1e/workflows", {
        wait: false,
        code: `return await wf.agent("[DELAY:1900] long host agent step");`,
      });
      const pAgent = await waitWf("wf-1e", wAgent.json.workflowId, ["parked", "failed"]);
      assert.equal(pAgent.status, "parked", JSON.stringify(pAgent));
      assert.equal(pAgent.waiting?.[0]?.kind, "child_run");
      const dAgent = await waitWf("wf-1e", wAgent.json.workflowId, ["completed", "failed"]);
      assert.equal(dAgent.status, "completed", JSON.stringify(dAgent));
      assert.equal(dAgent.result.status, "completed");

      // 4d. wf.map pool-drained tail park: 2 fast children finish while 1 straggler (~1000ms, < 1500ms child threshold!)
      // Wait: 1000ms < 1500ms, so normally it wouldn't park; once fast items finish, pool drains and straggler parks at 250ms!
      const wTail = await api("POST", "/v2/agents/wf-1e/workflows", {
        wait: false,
        code: `
          return await wf.map(
            ["[DELAY:40] f1", "[DELAY:40] f2", "[DELAY:1000] tail_straggler"],
            (p, _i, itemWf) => itemWf.run({ config: { model: "mock/default" } }, p),
            { concurrency: 3 }
          );
        `,
      });
      const pTail = await waitWf("wf-1e", wTail.json.workflowId, ["parked", "failed"]);
      assert.equal(pTail.status, "parked", JSON.stringify(pTail));
      assert.equal(pTail.waiting?.[0]?.kind, "child_run");
      const dTail = await waitWf("wf-1e", wTail.json.workflowId, ["completed", "failed"]);
      assert.equal(dTail.status, "completed", JSON.stringify(dTail));
      assert.equal(dTail.result.length, 3);
    });

    await t.test("5. Explicit cancel while slow_call is held aborts upstream socket and marks workflow stopped", async () => {
      const gStop = regGate("stop_held_call");
      const wStop = await api("POST", "/v2/agents/wf-1e/workflows", {
        wait: false,
        code: `return await wf.tool("gate_hook", { tag: "stop_held_call", hang: true });`,
      });
      await gStop.started;
      await waitWf("wf-1e", wStop.json.workflowId, ["parked"]);
      const cancelRes = await api("POST", `/v2/agents/wf-1e/workflows/${wStop.json.workflowId}/cancel`);
      assert.equal(cancelRes.status, 200, cancelRes.text);
      const stopped = await waitWf("wf-1e", wStop.json.workflowId, ["stopped", "failed"]);
      assert.equal(stopped.status, "stopped");
      await gStop.aborted;
      const pk = await peek(agentId);
      assert.equal(pk.heldCallsCount, 0);
    });

    await t.test("6. PR 2 follow-up #1: late MCP task park after barrier keeps Window B wait row and reattaches on wake", async () => {
      const wLate = await api("POST", "/v2/agents/wf-1e/workflows", {
        wait: false,
        code: `
          return await wf.parallel([
            async (_i, w) => w.tool("tasksrv__fast_park", {}),
            async (_i, w) => w.tool("tasksrv__late_park", {}),
          ]);
        `,
      });
      assert.equal(wLate.status, 202, wLate.text);
      await fastParkReady;
      const parked1 = await waitWf("wf-1e", wLate.json.workflowId, ["parked", "completed", "failed"]);
      assert.equal(parked1.status, "parked", parked1.text);
      // Barrier has fired (`parkAbortController` is aborted). Now release the in-flight `late_park` CreateTaskResult!
      lateParkRelease?.();
      await sleep(250);
      // Verify `late_park` Window B wait row was KEPT (not cancelled!) and `tasks/cancel` was NOT called for it.
      const pkAfterLate = await peek(agentId);
      const lateWait = pkAfterLate.waits.find(
        (w: any) => w.tool_name === "tasksrv__late_park" && w.kind === "mcp_task",
      );
      assert.ok(lateWait, "Window B wait row for late_park must remain persisted");
      assert.notEqual(lateWait.status, "cancelled", "Window B wait row must NOT be cancelled on barrier abort");
      assert.equal(counts.get("task_create:late_park"), 1, "late_park must be created only once (reattached on wake)");
      assert.equal(counts.get("tasks_cancel_called") ?? 0, 0, "tasks/cancel must not be called on late barrier race");

      const done = await waitWf("wf-1e", wLate.json.workflowId, ["completed", "failed"]);
      assert.equal(done.status, "completed", done.text);
      assert.equal(counts.get("task_create:late_park"), 1, "wake replay must reattach instead of re-creating late_park");
      assert.deepEqual(done.result, [{ from: "fast_park" }, { from: "late_park_survived" }]);
    });
  });

  test("M1: WF_AUTO_PARK_THRESHOLD_MS=off & WF_CHILD_PARK_THRESHOLD_MS=off disable all slow_call & child parking (including drained wf.map tail) while keeping ceilings & tool_timeout", { timeout: 180_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "camelrun-wf-1e-off-"));
    const configPath = join(dir, "wrangler.jsonc");
    const toolIdentityKey = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");

      if (req.url === "/hook/fast" && req.method === "POST") {
        const parsed = JSON.parse(raw) as { delayMs?: number; args?: { delayMs?: number } };
        const body = parsed.args ?? parsed;
        if (body.delayMs) await sleep(body.delayMs);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.url === "/mcp-plain" && req.method === "POST") {
        const rpc = JSON.parse(raw) as { id?: number | string; method: string; params?: Record<string, unknown> };
        if (rpc.method === "initialize") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-11-25",
              serverInfo: { name: "plain-mcp", version: "1.0.0" },
              capabilities: { tools: {} },
            },
          }));
          return;
        }
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "slow_op",
                  description: "Plain MCP tool",
                  inputSchema: { type: "object", properties: { timeoutErr: { type: "boolean" } } },
                },
              ],
            },
          }));
          return;
        }
        if (rpc.method === "tools/call") {
          const args = (rpc.params?.arguments ?? {}) as { timeoutErr?: boolean };
          if (args.timeoutErr) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32001, message: "Request timed out" },
            }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }], structuredContent: { ok: true } },
          }));
          return;
        }
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    t.after(() => {
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    });

    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-wf-1e-off-test",
        main: fileURLToPath(new URL("./fixtures/workflow-resume-worker.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
          TOOL_IDENTITY_ISSUER,
          TOOL_IDENTITY_PRIVATE_JWK: JSON.stringify({ ...toolIdentityKey, kid: "k1" }),
          DEFAULT_MODEL: "mock/default",
          ALLOW_MOCK_MODEL: "true",
          ALLOW_PRIVATE_TOOL_URLS: "true",
          WF_AUTO_PARK_THRESHOLD_MS: "off",
          WF_CHILD_PARK_THRESHOLD_MS: "off",
        },
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
            { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
          ],
        },
        r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" }],
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO"] },
          { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
        ],
      }),
    );

    const worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
    });
    t.after(() => worker.dispose());
    const baseUrl = (await worker.url).origin;

    const { apiKey } = await CamelRun.createTenant({
      baseUrl,
      adminKey: ADMIN_SECRET,
      name: "WF 1e Off Test",
      initialCreditsUsd: 5,
    });
    const api = async <T = any>(method: string, path: string, body?: unknown) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json: T = undefined as T;
      try {
        json = text ? (JSON.parse(text) as T) : (undefined as T);
      } catch {}
      return { status: res.status, text, json };
    };
    const peek = async (agentId: string) => (await api("GET", `/test-wf/${agentId}/peek`)).json;
    const waitWf = (agentKey: string, wfId: string, wantStatuses: string[], timeoutMs = 20_000) =>
      until(
        async () => (await api("GET", `/v2/agents/${agentKey}/workflows/${wfId}`)).json,
        (rec) => Boolean(rec && wantStatuses.includes(rec.status)),
        `wf ${wfId} -> ${wantStatuses.join("|")}`,
        timeoutMs,
      );

    const up = await api("PUT", "/v2/agents/wf-1e-off", {
      model: "mock/default",
      builtins: ["delegate"],
      delegate: { maxParallel: 4 },
      tools: [
        {
          name: "fast_hook",
          description: "Sync hook",
          parameters: { type: "object", properties: { delayMs: { type: "number" } } },
          url: `${serverUrl}/hook/fast`,
        },
      ],
      mcpServers: [{ name: "plain", url: `${serverUrl}/mcp-plain` }],
    });
    assert.ok(up.status === 200 || up.status === 201, up.text);
    const agentId = up.json.id as string;

    // 1. Slow external call stays inline (no slow_call promotion, no held calls)
    const wHook = await api("POST", "/v2/agents/wf-1e-off/workflows", {
      wait: false,
      code: `return await wf.tool("fast_hook", { delayMs: 400 });`,
    });
    assert.equal(wHook.status, 202, wHook.text);
    const dHook = await waitWf("wf-1e-off", wHook.json.workflowId, ["completed", "failed"]);
    assert.equal(dHook.status, "completed", dHook.text);
    assert.equal(dHook.parkCount ?? 0, 0);
    assert.equal(dHook.result.ok, true);
    const pkHook = await peek(agentId);
    assert.equal(pkHook.heldCallsCount, 0);

    // 2. Delegate child run AND drained wf.map tail complete with parkCount === 0 (no child park)
    const wChild = await api("POST", "/v2/agents/wf-1e-off/workflows", {
      wait: false,
      code: `return await wf.tool("delegate", { prompt: "[DELAY:400] child off" });`,
    });
    assert.equal(wChild.status, 202, wChild.text);
    const dChild = await waitWf("wf-1e-off", wChild.json.workflowId, ["completed", "failed"]);
    assert.equal(dChild.status, "completed", JSON.stringify(dChild));
    assert.equal(dChild.parkCount ?? 0, 0);

    const wTail = await api("POST", "/v2/agents/wf-1e-off/workflows", {
      wait: false,
      code: `
        return await wf.map(
          ["[DELAY:40] f1", "[DELAY:40] f2", "[DELAY:500] tail_off"],
          (p, _i, itemWf) => itemWf.run({ config: { model: "mock/default" } }, p),
          { concurrency: 3 }
        );
      `,
    });
    assert.equal(wTail.status, 202, wTail.text);
    const dTail = await waitWf("wf-1e-off", wTail.json.workflowId, ["completed", "failed"]);
    assert.equal(dTail.status, "completed", JSON.stringify(dTail));
    assert.equal(dTail.parkCount ?? 0, 0, "drained wf.map tail must NOT park when WF_CHILD_PARK_THRESHOLD_MS=off");
    assert.equal(dTail.result.length, 3);

    // 3. Per-call ceilings and tool_timeout normalization remain active with both switches off
    const wTimeout = await api("POST", "/v2/agents/wf-1e-off/workflows", {
      wait: false,
      code: `
        try {
          await wf.tool("plain__slow_op", { timeoutErr: true });
          return { caught: false };
        } catch (e) {
          return {
            caught: true,
            error: e.error,
            code: e.code,
            tool: e.tool,
            callId: e.callId,
            stepKey: e.stepKey,
            elapsedMs: e.elapsedMs,
            retryable: e.retryable,
            outcomeKnown: e.outcomeKnown,
          };
        }
      `,
    });
    assert.equal(wTimeout.status, 202, wTimeout.text);
    const dTimeout = await waitWf("wf-1e-off", wTimeout.json.workflowId, ["completed", "failed"]);
    assert.equal(dTimeout.status, "completed", dTimeout.text);
    assert.equal(dTimeout.result.caught, true);
    assert.equal(dTimeout.result.error, "tool_timeout");
    assert.equal(dTimeout.result.code, "tool_timeout");
    assert.equal(dTimeout.result.tool, "plain__slow_op");
    assert.equal(typeof dTimeout.result.callId, "number");
    assert.equal(typeof dTimeout.result.stepKey, "string");
    assert.equal(dTimeout.result.retryable, true);
    assert.equal(dTimeout.result.outcomeKnown, false);
  });
});
