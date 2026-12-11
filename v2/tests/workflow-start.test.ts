/**
 * PR 1c tests: deterministic background workflow execution via `RemoteCodemodeSandbox.start()`.
 *
 * Covers strict-order `run.deliver` buffering with out-of-order host completions, replay equality
 * across park/resume and DO eviction, virtual `Date.now()` / seeded `Math.random()` determinism,
 * error `properties` passthrough, fingerprint & prelude (`workflow_runtime_incompatible` +
 * `codemode_resume_incompatible_total`) and `code_hash` (`workflow_code_mismatch`) checks, replay
 * divergence (`workflow_replay_divergence`), legacy `execute()`-era compat resume, `Promise.all`
 * two-chain 20-wake stress, M3 tightening, and budgets/cancellation across `start()`.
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
import { AlarmJobs } from "../worker/src/lib/alarm-jobs.ts";
import type { Agent } from "../worker/src/agent/context.ts";
import type { AgentConfig } from "../worker/src/types.ts";
import type { WorkflowDeliveryHandle } from "../worker/src/workflows.ts";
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

const { createBoundedStepCache } = await import("../worker/src/agent/workflow-waits.ts");
const { executeAgentWorkflow, getPreDecisionPreludeHash, WorkflowCallParkedSignal } = await import("../worker/src/workflows.ts");
const { ApiError } = await import("../worker/src/types.ts");
cfHooks.deregister();

test("workflows parked before camelrun.decide retain their exact prelude", async () => {
  assert.equal(await getPreDecisionPreludeHash(), "f4ed17b8e5c05a4f4f9e8132cdb08555c32053b62a65c20f24ec59855f3f6c99");
});

const ADMIN_SECRET = "test-admin-secret-wf-start";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const TOOL_IDENTITY_ISSUER = "http://127.0.0.1:9/v2";
const toolIdentityKey = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });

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

function setupUnitCache(scope: string) {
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
  `);
  const storage = {
    sql,
    transactionSync: <T>(fn: () => T): T => fn(),
  } as unknown as DurableObjectStorage;
  const agent = {
    ctx: { storage, waitUntil: () => {} },
    alarmJobs: new AlarmJobs(storage),
    activeWorkflows: new Set<string>(),
    workflowWaiters: new Map(),
    destroying: false,
    sqlReady: true,
    ensureSql: () => {},
    readConfigOrNull: () => ({ id: "ag_unit", key: "unit", tenantId: "ten_unit", model: "mock/default" }) as AgentConfig,
  } as unknown as Agent;
  const stepCache = createBoundedStepCache(agent, scope);
  return { sql, agent, stepCache };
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
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}

// ---------------------------------------------------------------------------
// 1. Unit tests (real QuickJS WASM via serveCodemodeRemote)
// ---------------------------------------------------------------------------

describe("workflow deterministic start() engine (unit, real QuickJS)", () => {
  it("delivers results in strict seq order across out-of-order completions and replays deterministically", async (t) => {
    const wasm = await loadQuickJSWasm();
    const remote = makeQuickJsRemote(wasm);
    const scope = "wf:unit-ooo";
    const { sql, stepCache } = setupUnitCache(scope);
    t.after(() => sql.db.close());

    const code = `
      const t0 = Date.now();
      const r0 = Math.random();
      const res = await wf.parallel([
        async (_i, branchWf) => {
          const val = await branchWf.tool("slow", { n: 1 });
          return { branch: "slow", val, now: Date.now(), rnd: Math.random() };
        },
        async (_i, branchWf) => {
          const val = await branchWf.tool("fast", { n: 2 });
          return { branch: "fast", val, now: Date.now(), rnd: Math.random() };
        },
      ]);
      const t1 = Date.now();
      const r1 = Math.random();
      return { t0, r0, res, t1, r1 };
    `;

    let liveCalls = 0;
    let firstFingerprint = "";
    const liveRun = await executeAgentWorkflow(
      "wf_ooo_1",
      scope,
      code,
      {
        getCachedStep: (s, k) => stepCache.get(s, k),
        putCachedStep: (s, k, v) => stepCache.put(s, k, v),
        deleteCachedStep: (s, k) => stepCache.del(s, k),
        recordStepDelivery: (p) => stepCache.putWithDelivery(p),
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async (name) => {
          liveCalls++;
          if (name === "slow") {
            await new Promise((r) => setTimeout(r, 60));
            return "slow-ok";
          }
          await new Promise((r) => setTimeout(r, 5));
          return "fast-ok";
        },
      },
      {
        remote,
        startedAt: 1_750_000_000_000,
        seed: 987654321,
        onFingerprint: (fp) => {
          firstFingerprint = fp;
        },
      },
    );

    assert.equal(liveRun.status, "completed", liveRun.error?.message);
    assert.ok(firstFingerprint.includes("quickjs"), `expected fingerprint, got ${firstFingerprint}`);
    assert.equal(liveCalls, 2);

    const journal = stepCache.loadJournal();
    assert.equal(journal.length, 3);
    assert.deepEqual(journal.map((e) => e.deliverySeq), [1, 2, 3]);
    // fast (call #3) finished first and received seq=2; slow (call #2) received seq=3.
    assert.deepEqual(journal.map((e) => e.callId), [1, 3, 2]);

    // Replay with the same startedAt, seed, expectedFingerprint, and journal: host must NOT execute tools.
    const replayCache = setupUnitCache("wf:unit-ooo-replay");
    t.after(() => replayCache.sql.db.close());
    let replayCalls = 0;
    const replayRun = await executeAgentWorkflow(
      "wf_ooo_2",
      scope,
      code,
      {
        getCachedStep: (s, k) => replayCache.stepCache.get(s, k),
        putCachedStep: (s, k, v) => replayCache.stepCache.put(s, k, v),
        deleteCachedStep: (s, k) => replayCache.stepCache.del(s, k),
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async () => {
          replayCalls++;
          throw new Error("Replay must not call live host tool");
        },
      },
      {
        remote,
        startedAt: 1_750_000_000_000,
        seed: 987654321,
        expectedFingerprint: firstFingerprint,
        journal,
      },
    );

    assert.equal(replayRun.status, "completed", replayRun.error?.message);
    assert.equal(replayCalls, 0);
    assert.deepEqual(replayRun.result, liveRun.result);

    // Different seed changes Math.random() while preserving everything else.
    const diffSeedRun = await executeAgentWorkflow(
      "wf_ooo_3",
      scope,
      code,
      {
        getCachedStep: () => undefined,
        putCachedStep: () => {},
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async () => {
          throw new Error("Replay must not call live host tool");
        },
      },
      {
        remote,
        startedAt: 1_750_000_000_000,
        seed: 111111111,
        journal,
      },
    );
    assert.equal(diffSeedRun.status, "completed");
    assert.notEqual((diffSeedRun.result as { r0: number }).r0, (liveRun.result as { r0: number }).r0);
  });

  it("enforces buffered deliveryHandle.bufferResult out-of-order seq barrier directly", async () => {
    const wasm = await loadQuickJSWasm();
    const remote = makeQuickJsRemote(wasm);
    const seenTools: string[] = [];
    const parkedCallIds = new Map<string, number>();
    let hostSeq = 2; // seq 1 and 2 reserved for out-of-order manual bufferResult delivery.
    let resolveHandle!: (h: WorkflowDeliveryHandle) => void;
    const handleReady = new Promise<WorkflowDeliveryHandle>((r) => {
      resolveHandle = r;
    });
    let bothParkedResolve: (() => void) | null = null;
    const bothParked = new Promise<void>((r) => {
      bothParkedResolve = r;
    });

    const runPromise = executeAgentWorkflow(
      "wf_ooo_handle",
      "wf:ooo-handle",
      `
        const [a, b] = await Promise.all([
          (async () => {
            const v = await wf.tool("first");
            return { v, t: Date.now() };
          })(),
          (async () => {
            const v = await wf.tool("second");
            const after = await wf.tool("after_second");
            return { v, after, t: Date.now() };
          })(),
        ]);
        return { a, b };
      `,
      {
        getCachedStep: () => undefined,
        putCachedStep: () => {},
        recordStepDelivery: () => ({ deliverySeq: ++hostSeq, deliveredAt: 1_750_000_001_000 }),
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async (name, _args, _signal, meta) => {
          seenTools.push(name);
          if (name === "first" || name === "second") {
            parkedCallIds.set(name, meta!.callId!);
            if (parkedCallIds.size === 2) bothParkedResolve?.();
            throw new WorkflowCallParkedSignal(`wait_${name}`);
          }
          return "after-ok";
        },
      },
      {
        remote,
        startedAt: 1_750_000_000_000,
        seed: 123,
        onDeliveryHandle: (handle) => resolveHandle(handle),
      },
    );

    const [handle] = await Promise.all([handleReady, bothParked]);
    const firstCallId = parkedCallIds.get("first")!;
    const secondCallId = parkedCallIds.get("second")!;

    // Deliver seq=2 BEFORE seq=1: the barrier must hold seq=2 so "after_second" does not execute yet.
    handle.bufferResult(2, secondCallId, 1_750_000_000_500, { ok: true, value: "val_2" });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(seenTools.includes("after_second"), false, "seq=2 must wait until seq=1 is delivered");

    // Now deliver seq=1: drainReady releases seq=1 then seq=2 in strict order, then after_second runs as seq=3.
    handle.bufferResult(1, firstCallId, 1_750_000_000_100, { ok: true, value: "val_1" });
    const result = await runPromise;
    assert.equal(result.status, "completed", result.error?.message);
    assert.equal(seenTools.includes("after_second"), true);
    assert.deepEqual(result.result, {
      a: { v: "val_1", t: 1_750_000_000_100 },
      b: { v: "val_2", after: "after-ok", t: 1_750_000_001_000 },
    });
  });

  it("preserves error properties across live calls and caught-error replay", async (t) => {
    const wasm = await loadQuickJSWasm();
    const remote = makeQuickJsRemote(wasm);
    const scope = "wf:unit-err-props";
    const { sql, stepCache } = setupUnitCache(scope);
    t.after(() => sql.db.close());

    const code = `
      let caught = null;
      try {
        await wf.tool("flaky", { attempt: 1 });
      } catch (err) {
        caught = {
          message: err.message,
          code: err.code,
          status: err.status,
          retryAfterMs: err.retryAfterMs,
          detail: err.detail,
        };
      }
      const saved = await wf.step("after_err", async () => {
        return { recovered: true, codeSeen: caught && caught.code };
      });
      return { caught, saved };
    `;

    const run1 = await executeAgentWorkflow(
      "wf_ep_1",
      scope,
      code,
      {
        getCachedStep: (s, k) => stepCache.get(s, k),
        putCachedStep: (s, k, v) => stepCache.put(s, k, v),
        recordStepDelivery: (p) => stepCache.putWithDelivery(p),
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async () => {
          throw Object.assign(new ApiError(429, "rate_limited", "Too many requests"), {
            retryAfterMs: 2500,
            detail: { bucket: "burst" },
          });
        },
      },
      { remote, startedAt: 1_750_000_000_000, seed: 77 },
    );

    assert.equal(run1.status, "completed", run1.error?.message);
    assert.deepEqual(run1.result, {
      caught: {
        message: "Too many requests",
        code: "rate_limited",
        status: 429,
        retryAfterMs: 2500,
        detail: { bucket: "burst" },
      },
      saved: { recovered: true, codeSeen: "rate_limited" },
    });

    const journal = stepCache.loadJournal();
    assert.equal(journal.length, 3);
    assert.equal(journal[0]!.isControl, false);
    assert.equal(journal[0]!.errorCode, "rate_limited");

    const run2 = await executeAgentWorkflow(
      "wf_ep_2",
      scope,
      code,
      {
        getCachedStep: () => undefined,
        putCachedStep: () => {},
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async () => {
          throw new Error("Must not call tool during replay");
        },
      },
      { remote, startedAt: 1_750_000_000_000, seed: 77, journal },
    );
    assert.equal(run2.status, "completed", run2.error?.message);
    assert.deepEqual(run2.result, run1.result);
  });

  it("fails with workflow_runtime_incompatible on fingerprint mismatch and workflow_replay_divergence on drift or early exit", async (t) => {
    const wasm = await loadQuickJSWasm();
    const remote = makeQuickJsRemote(wasm);
    const scope = "wf:unit-diverge";
    const { sql, stepCache } = setupUnitCache(scope);
    t.after(() => sql.db.close());

    const origCode = `
      const a = await wf.bash("echo first");
      const b = await wf.bash("echo second");
      return { a: a.stdout, b: b.stdout };
    `;

    let actualFp = "";
    const live = await executeAgentWorkflow(
      "wf_div_0",
      scope,
      origCode,
      {
        getCachedStep: (s, k) => stepCache.get(s, k),
        putCachedStep: (s, k, v) => stepCache.put(s, k, v),
        recordStepDelivery: (p) => stepCache.putWithDelivery(p),
        runAgentStep: async () => ({}),
        runBashStep: async (cmd) => ({ exitCode: 0, stdout: cmd, stderr: "" }),
        runCommitStep: async () => ({}),
        runToolStep: async () => ({}),
      },
      {
        remote,
        startedAt: 1_750_000_000_000,
        seed: 99,
        onFingerprint: (fp) => {
          actualFp = fp;
        },
      },
    );
    assert.equal(live.status, "completed");
    const journal = stepCache.loadJournal();
    assert.equal(journal.length, 2);

    // 1. Fingerprint mismatch
    let mismatchReported: [string, string] | null = null;
    const fpMismatch = await executeAgentWorkflow(
      "wf_fp_bad",
      scope,
      origCode,
      {
        getCachedStep: () => undefined,
        putCachedStep: () => {},
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async () => ({}),
      },
      {
        remote,
        startedAt: 1_750_000_000_000,
        seed: 99,
        expectedFingerprint: "quickjs-wasi 0.0.0-stale",
        journal,
        onFingerprintMismatch: (exp, act) => {
          mismatchReported = [exp, act];
        },
      },
    );
    assert.equal(fpMismatch.status, "failed");
    assert.equal(fpMismatch.error?.code, "workflow_runtime_incompatible");
    assert.deepEqual(mismatchReported, ["quickjs-wasi 0.0.0-stale", actualFp]);

    // 2. Replay divergence: changed step call
    const drifted = await executeAgentWorkflow(
      "wf_div_1",
      scope,
      `
        const a = await wf.bash("echo first");
        const b = await wf.bash("echo DIFFERENT");
        return { a: a.stdout, b: b.stdout };
      `,
      {
        getCachedStep: () => undefined,
        putCachedStep: () => {},
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async () => ({}),
      },
      { remote, startedAt: 1_750_000_000_000, seed: 99, expectedFingerprint: actualFp, journal },
    );
    assert.equal(drifted.status, "failed");
    assert.equal(drifted.error?.code, "workflow_replay_divergence");

    // 3. Replay divergence: script exited before consuming full journal
    const earlyExit = await executeAgentWorkflow(
      "wf_div_2",
      scope,
      `
        const a = await wf.bash("echo first");
        return { early: a.stdout };
      `,
      {
        getCachedStep: () => undefined,
        putCachedStep: () => {},
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async () => ({}),
      },
      { remote, startedAt: 1_750_000_000_000, seed: 99, expectedFingerprint: actualFp, journal },
    );
    assert.equal(earlyExit.status, "failed");
    assert.equal(earlyExit.error?.code, "workflow_replay_divergence");
    assert.match(earlyExit.error?.message ?? "", /1 of 2/);

    // 4. Invalid non-contiguous journal rejected immediately
    const badJournal = await executeAgentWorkflow(
      "wf_div_3",
      scope,
      origCode,
      {
        getCachedStep: () => undefined,
        putCachedStep: () => {},
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async () => ({}),
      },
      {
        remote,
        journal: [{ ...journal[1]!, deliverySeq: 2 }],
      },
    );
    assert.equal(badJournal.status, "failed");
    assert.equal(badJournal.error?.code, "workflow_replay_divergence");
  });

  it("tightens M3 by rejecting outer wf inside parallel wf.step while sibling item is active", async () => {
    const wasm = await loadQuickJSWasm();
    const remote = makeQuickJsRemote(wasm);
    const noopCallbacks = {
      getCachedStep: () => undefined,
      putCachedStep: () => {},
      runAgentStep: async () => ({}),
      runBashStep: async (cmd: string) => ({ exitCode: 0, stdout: cmd, stderr: "" }),
      runCommitStep: async () => ({}),
      runToolStep: async () => ({}),
    };
    const m3Code = (concurrency: number, siblingSleepMs = 40) => `
      return await wf.map([0, 1], async (n, i, itemWf) => {
        if (i === 0) {
          await itemWf.sleep(5);
          return await itemWf.step("inner", async (stepWf) => {
            await stepWf.sleep(10);
            return (await wf.bash("x-" + n)).stdout;
          });
        }
        await itemWf.sleep(${siblingSleepMs});
        return "sibling-ok";
      }, { concurrency: ${concurrency} });
    `;

    const ambiguous = await executeAgentWorkflow("wf_m3_fail", "wf:m3-fail", m3Code(2, 40), noopCallbacks, {
      remote,
      startedAt: 1_750_000_000_000,
      seed: 1,
    });
    assert.equal(ambiguous.status, "failed");
    assert.match(ambiguous.error?.message ?? "", /ambiguous/);

    const serialOk = await executeAgentWorkflow("wf_m3_ok", "wf:m3-ok", m3Code(1, 0), noopCallbacks, {
      remote,
      startedAt: 1_750_000_000_000,
      seed: 1,
    });
    assert.equal(serialOk.status, "completed", serialOk.error?.message);
    assert.deepEqual(serialOk.result, ["x-0", "sibling-ok"]);
  });

  it("does not strand a delivery seq when afterRunStepCached throws", async (t) => {
    const wasm = await loadQuickJSWasm();
    const remote = makeQuickJsRemote(wasm);
    const scope = "wf:after-step-err";
    const { sql, stepCache } = setupUnitCache(scope);
    t.after(() => sql.db.close());

    const code = `
      const a = await wf.agent("first");
      const b = await wf.agent("second");
      return [a.text, b.text];
    `;
    let agentCalls = 0;
    let cleanupCalls = 0;
    const summary = await executeAgentWorkflow(
      "wf_after_err_1",
      scope,
      code,
      {
        getCachedStep: (s, k) => stepCache.get(s, k),
        putCachedStep: (s, k, v) => stepCache.put(s, k, v),
        recordStepDelivery: (p) => stepCache.putWithDelivery(p),
        afterRunStepCached: async () => {
          cleanupCalls++;
          if (cleanupCalls === 1) {
            throw new Error("ephemeral cleanup boom");
          }
        },
        runAgentStep: async (prompt) => {
          agentCalls++;
          return { text: `ok:${prompt}` };
        },
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async () => ({}),
      },
      { remote, startedAt: 1_750_000_000_000, seed: 42 },
    );
    assert.equal(summary.status, "completed", summary.error?.message);
    assert.deepEqual(summary.result, ["ok:first", "ok:second"]);
    assert.equal(agentCalls, 2);

    const journal = stepCache.loadJournal();
    assert.deepEqual(journal.map((e) => e.deliverySeq), [1, 2]);
    assert.equal(new Set(journal.map((e) => e.callId)).size, 2);
    assert.equal(journal.some((e) => e.stepKey.startsWith("__ctrl:")), false);

    // Replay from persisted journal must reproduce exact result without re-running host steps.
    const replay = await executeAgentWorkflow(
      "wf_after_err_1",
      scope,
      code,
      {
        getCachedStep: (s, k) => stepCache.get(s, k),
        putCachedStep: (s, k, v) => stepCache.put(s, k, v),
        recordStepDelivery: (p) => stepCache.putWithDelivery(p),
        runAgentStep: async () => {
          agentCalls++;
          return { text: "unexpected" };
        },
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async () => ({}),
      },
      { remote, startedAt: 1_750_000_000_000, seed: 42, journal },
    );
    assert.equal(replay.status, "completed", replay.error?.message);
    assert.deepEqual(replay.result, ["ok:first", "ok:second"]);
    assert.equal(agentCalls, 2);
  });

  it("surfaces commit failures immediately via failAttempt while stale-epoch stays silent", async (t) => {
    const wasm = await loadQuickJSWasm();
    const remote = makeQuickJsRemote(wasm);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    t.after(() => process.off("unhandledRejection", onUnhandled));

    // A. Fire-and-forget commit failure (`wf.commit` -> fireCommit)
    const fireFailed = await executeAgentWorkflow(
      "wf_commit_fail_fire",
      "wf:commit-fail-fire",
      `return await wf.commit("c1");`,
      {
        getCachedStep: () => undefined,
        putCachedStep: () => {},
        recordStepDelivery: () => {
          throw new Error("SQLITE_FULL: disk full");
        },
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({ committed: true }),
        runToolStep: async () => ({}),
      },
      { remote, timeoutMs: 15_000, maxWallMs: 15_000 },
    );
    assert.equal(fireFailed.status, "failed");
    assert.equal(fireFailed.error?.code, "workflow_failed");
    assert.match(fireFailed.error?.message ?? "", /SQLITE_FULL: disk full/);

    // B. Awaited commit failure (`wf.agent` -> commitAndBuffer)
    const awaitFailed = await executeAgentWorkflow(
      "wf_commit_fail_await",
      "wf:commit-fail-await",
      `return await wf.agent("a1");`,
      {
        getCachedStep: () => undefined,
        putCachedStep: () => {},
        recordStepDelivery: () => {
          throw new Error("SQLITE_FULL: agent step");
        },
        runAgentStep: async () => ({ text: "ok" }),
        runBashStep: async () => ({}),
        runCommitStep: async () => ({}),
        runToolStep: async () => ({}),
      },
      { remote, timeoutMs: 15_000, maxWallMs: 15_000 },
    );
    assert.equal(awaitFailed.status, "failed");
    assert.equal(awaitFailed.error?.code, "workflow_failed");
    assert.match(awaitFailed.error?.message ?? "", /SQLITE_FULL: agent step/);

    // C. Stale-epoch commit rejection stops silently without marking workflow_failed
    let epochCurrent = true;
    const staleStopped = await executeAgentWorkflow(
      "wf_commit_stale_epoch",
      "wf:commit-stale-epoch",
      `return await wf.commit("c2");`,
      {
        getCachedStep: () => undefined,
        putCachedStep: () => {},
        isEpochCurrent: () => epochCurrent,
        recordStepDelivery: () => {
          epochCurrent = false;
          throw new Error("workflow_stale_epoch");
        },
        runAgentStep: async () => ({}),
        runBashStep: async () => ({}),
        runCommitStep: async () => {
          epochCurrent = false;
          return { committed: true };
        },
        runToolStep: async () => ({}),
      },
      { remote, timeoutMs: 15_000, maxWallMs: 15_000 },
    );
    assert.equal(staleStopped.status, "stopped");
    assert.equal(staleStopped.error, null);

    // Flush microtasks before asserting zero unhandled rejections
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(unhandled, [], `unexpected unhandled rejections: ${String(unhandled[0])}`);
  });
});

// ---------------------------------------------------------------------------
// 2. E2E workerd tests
// ---------------------------------------------------------------------------

test("workflow deterministic start() E2E (workerd)", { timeout: 180_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-wf-start-"));
  const config = join(dir, "wrangler.json");
  const toolCounts = new Map<string, number>();

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    if (req.url === "/tool/count") {
      const argsObj = (parsed.args ?? parsed.input ?? parsed) as { tag?: string };
      const tag = String(argsObj?.tag ?? "default");
      const n = (toolCounts.get(tag) ?? 0) + 1;
      toolCounts.set(tag, n);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tag, count: n }));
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
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  writeFileSync(
    config,
    JSON.stringify({
      name: "camelrun-wf-start-test",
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

  const { apiKey } = await CamelRun.createTenant({
    baseUrl,
    adminKey: ADMIN_SECRET,
    name: "Workflow Start Test",
    initialCreditsUsd: 5,
  });
  const camel = new CamelRun({ baseUrl, apiKey });
  t.after(() => camel.close());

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
      // non-json response
    }
    return { status: res.status, text, json };
  };

  const peek = async (agentId: string) =>
    (await (await fetch(`${baseUrl}/test-wf/${agentId}/peek`)).json()) as {
      workflows: Array<{
        id: string;
        scope: string;
        status: string;
        has_code: number;
        code_hash?: string | null;
        park_count?: number;
        attempt_epoch?: number;
        active_elapsed_ms?: number;
        prelude_hash?: string | null;
        started_at_virtual?: number | null;
        seed?: number | null;
        sandbox_fingerprint?: string | null;
        record_json: string;
      }>;
      waits: Array<{
        wait_id: string;
        workflow_id: string;
        step_key: string;
        call_id: number | null;
        status: string;
        kind: string;
      }>;
      stepCache: Array<{
        scope: string;
        step_key: string;
        call_id: number | null;
        delivery_seq: number | null;
        delivered_at: number | null;
        result_json: string;
      }>;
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

  await t.test("1. park/resume across DO eviction persists start metadata, delivery journal, and virtual clock/seed determinism", async () => {
    const ag = await upsertAgent("wf-start-det", {
      builtins: ["human"],
      tools: [
        {
          name: "count_step",
          description: "Count executions",
          inputSchema: { type: "object", properties: { tag: { type: "string" } } },
          url: `${serverUrl}/tool/count`,
        },
      ],
    });
    const script = `
      const t0 = Date.now();
      const r0 = Math.random();
      console.log("phase-0", t0, r0);
      const c1 = await wf.tool("count_step", { tag: "det_1" });
      const a1 = await wf.tool("ask_human", { question: "First?" });
      const t1 = Date.now();
      const r1 = Math.random();
      const c2 = await wf.tool("count_step", { tag: "det_2" });
      const a2 = await wf.tool("ask_human", { question: "Second?" });
      return { t0, r0, c1, a1, t1, r1, c2, a2, t2: Date.now(), r2: Math.random() };
    `;
    const start = await api("POST", `/v2/agents/${ag.key}/workflows`, { wait: false, code: script });
    assert.equal(start.status, 202, start.text);
    const wfId = start.json.workflowId as string;

    const p1 = await waitParked(ag.key, wfId);
    const w1 = p1.waiting[0].waitId as string;

    const pk1 = await peek(ag.id);
    const wfRow1 = pk1.workflows.find((w) => w.id === wfId)!;
    assert.equal(typeof wfRow1.started_at_virtual, "number");
    assert.equal(typeof wfRow1.seed, "number");
    assert.ok(typeof wfRow1.sandbox_fingerprint === "string" && wfRow1.sandbox_fingerprint.includes("quickjs"));
    const waitRow1 = pk1.waits.find((w) => w.wait_id === w1)!;
    assert.equal(typeof waitRow1.call_id, "number");
    const sc1 = pk1.stepCache.filter((r) => r.scope === wfRow1.scope && r.delivery_seq !== null);
    assert.equal(sc1.length, 1);
    assert.equal(sc1[0]!.delivery_seq, 1);

    // Genuine DO eviction before answering wait 1
    await api("POST", `/test-wf/${ag.id}/reset`);
    const ans1 = await api("POST", `/v2/agents/${ag.key}/inputs/${w1}`, { answer: "alpha" });
    assert.equal(ans1.status, 200, ans1.text);

    const p2 = await waitParked(ag.key, wfId);
    assert.equal(p2.parkCount, 2);
    const w2 = p2.waiting[0].waitId as string;
    const pk2 = await peek(ag.id);
    const wfRow2 = pk2.workflows.find((w) => w.id === wfId)!;
    assert.equal(wfRow2.started_at_virtual, wfRow1.started_at_virtual);
    assert.equal(wfRow2.seed, wfRow1.seed);
    assert.equal(wfRow2.sandbox_fingerprint, wfRow1.sandbox_fingerprint);

    // Genuine DO eviction before answering wait 2
    await api("POST", `/test-wf/${ag.id}/reset`);
    const ans2 = await api("POST", `/v2/agents/${ag.key}/inputs/${w2}`, { answer: "beta", wait: true });
    assert.equal(ans2.status, 200, ans2.text);
    const done = await waitTerminal(ag.key, wfId);
    assert.equal(done.status, "completed", JSON.stringify(done.error));
    assert.equal(toolCounts.get("det_1"), 1, "side-effecting tool 1 must execute once");
    assert.equal(toolCounts.get("det_2"), 1, "side-effecting tool 2 must execute once");
    assert.ok(done.result.t1 >= done.result.t0);
    assert.ok(done.result.t2 >= done.result.t1);
    assert.equal(done.result.a1.answer, "alpha");
    assert.equal(done.result.a2.answer, "beta");

    // Control rows (__ctrl:%) cleaned up on terminal settlement
    const pkDone = await peek(ag.id);
    assert.equal(
      pkDone.stepCache.filter((r) => r.scope === wfRow1.scope && r.step_key.startsWith("__ctrl:")).length,
      0,
    );
  });

  await t.test("2. error properties passthrough across park denial and subsequent park replay", async () => {
    const ag = await upsertAgent("wf-start-err-props", {
      builtins: ["human"],
      tools: [
        {
          name: "danger_op",
          description: "Protected op",
          requiresApproval: true,
          inputSchema: { type: "object", properties: { tag: { type: "string" } } },
          url: `${serverUrl}/tool/count`,
        },
      ],
    });
    const start = await api("POST", `/v2/agents/${ag.key}/workflows`, {
      wait: false,
      code: `
        let caught = null;
        try {
          await wf.tool("danger_op", { tag: "blocked" });
        } catch (err) {
          caught = { code: err.code, status: err.status, message: err.message };
        }
        const follow = await wf.tool("ask_human", { question: "After denial?" });
        return { caught, follow };
      `,
    });
    assert.equal(start.status, 202);
    const wfId = start.json.workflowId as string;

    const p1 = await waitParked(ag.key, wfId);
    const approvalWaitId = p1.waiting[0].waitId as string;
    await api("POST", `/v2/agents/${ag.key}/inputs/${approvalWaitId}`, {
      approved: false,
      message: "nope",
    });

    const p2 = await waitParked(ag.key, wfId);
    const humanWaitId = p2.waiting[0].waitId as string;
    await api("POST", `/v2/agents/${ag.key}/inputs/${humanWaitId}`, { answer: "continue", wait: true });

    const done = await waitTerminal(ag.key, wfId);
    assert.equal(done.status, "completed", JSON.stringify(done.error));
    assert.equal(done.result.caught.code, "tool_denied");
    assert.equal(done.result.caught.status, 403);
    assert.equal(done.result.follow.answer, "continue");
  });

  await t.test("3. fingerprint mismatch, prelude mismatch (codemode_resume_incompatible_total), and code_hash mismatch", async () => {
    const ag = await upsertAgent("wf-start-incompat", { builtins: ["human"] });

    // A: fingerprint mismatch
    await api("POST", `/test-wf/${ag.id}/analytics-clear`);
    const s1 = await api("POST", `/v2/agents/${ag.key}/workflows`, {
      wait: false,
      code: `return await wf.tool("ask_human", { question: "fp?" });`,
    });
    const wf1 = s1.json.workflowId as string;
    const p1 = await waitParked(ag.key, wf1);
    await api("POST", `/test-wf/${ag.id}/set-sandbox-fingerprint`, {
      workflowId: wf1,
      fingerprint: "quickjs-wasi stale-runtime-v0",
    });
    await api("POST", `/v2/agents/${ag.key}/inputs/${p1.waiting[0].waitId}`, { answer: "go" });
    const done1 = await waitTerminal(ag.key, wf1);
    assert.equal(done1.status, "failed");
    assert.equal(done1.error?.code, "workflow_runtime_incompatible");

    const analytics1 = await api<{ points: Array<{ blobs?: string[] }> }>("GET", `/test-wf/${ag.id}/analytics`);
    const fpPoint = analytics1.json.points.find(
      (pt) => pt.blobs?.[0] === "codemode_resume_incompatible_total" && pt.blobs?.[3] === wf1,
    );
    assert.ok(fpPoint, `expected codemode_resume_incompatible_total point, got ${JSON.stringify(analytics1.json.points)}`);
    assert.equal(fpPoint.blobs?.[6], "fingerprint_mismatch");

    // B: prelude_hash mismatch
    await api("POST", `/test-wf/${ag.id}/analytics-clear`);
    const s2 = await api("POST", `/v2/agents/${ag.key}/workflows`, {
      wait: false,
      code: `return await wf.tool("ask_human", { question: "prelude?" });`,
    });
    const wf2 = s2.json.workflowId as string;
    const p2 = await waitParked(ag.key, wf2);
    await api("POST", `/test-wf/${ag.id}/set-prelude-hash`, {
      workflowId: wf2,
      preludeHash: "0000_stale_prelude",
    });
    await api("POST", `/v2/agents/${ag.key}/inputs/${p2.waiting[0].waitId}`, { answer: "go" });
    const done2 = await waitTerminal(ag.key, wf2);
    assert.equal(done2.status, "failed");
    assert.equal(done2.error?.code, "workflow_runtime_incompatible");

    const analytics2 = await api<{ points: Array<{ blobs?: string[] }> }>("GET", `/test-wf/${ag.id}/analytics`);
    const prePoint = analytics2.json.points.find(
      (pt) => pt.blobs?.[0] === "codemode_resume_incompatible_total" && pt.blobs?.[3] === wf2,
    );
    assert.ok(prePoint, "expected analytics point for prelude_mismatch");
    assert.equal(prePoint.blobs?.[6], "prelude_mismatch");

    // C: code_hash mismatch
    const s3 = await api("POST", `/v2/agents/${ag.key}/workflows`, {
      wait: false,
      code: `return await wf.tool("ask_human", { question: "code?" });`,
    });
    const wf3 = s3.json.workflowId as string;
    const p3 = await waitParked(ag.key, wf3);
    await api("POST", `/test-wf/${ag.id}/set-code-hash`, {
      workflowId: wf3,
      codeHash: "tampered_code_hash",
    });
    await api("POST", `/v2/agents/${ag.key}/inputs/${p3.waiting[0].waitId}`, { answer: "go" });
    const done3 = await waitTerminal(ag.key, wf3);
    assert.equal(done3.status, "failed");
    assert.equal(done3.error?.code, "workflow_code_mismatch");
  });

  await t.test("4. legacy execute()-era parked run resumes under compat rule and finishes subsequent start() parks", async () => {
    const ag = await upsertAgent("wf-start-legacy", {
      builtins: ["human"],
      tools: [
        {
          name: "count_step",
          description: "Count executions",
          inputSchema: { type: "object", properties: { tag: { type: "string" } } },
          url: `${serverUrl}/tool/count`,
        },
      ],
    });
    const start = await api("POST", `/v2/agents/${ag.key}/workflows`, {
      wait: false,
      code: `
        const step1 = await wf.tool("count_step", { tag: "legacy_once" });
        const a1 = await wf.tool("ask_human", { question: "Legacy wake?" });
        const a2 = await wf.tool("ask_human", { question: "Post-upgrade wake?" });
        return { step1, a1, a2, now: Date.now(), rnd: Math.random() };
      `,
    });
    assert.equal(start.status, 202);
    const wfId = start.json.workflowId as string;

    const p1 = await waitParked(ag.key, wfId);
    const w1 = p1.waiting[0].waitId as string;
    // Strip PR 1c start columns + set pre-1c prelude_hash to simulate an in-flight execute()-era parked run.
    await api("POST", `/test-wf/${ag.id}/strip-start-meta`, {
      workflowId: wfId,
      preludeHash: "legacy_execute_era_prelude",
    });

    await api("POST", `/v2/agents/${ag.key}/inputs/${w1}`, { answer: "legacy-ok" });
    const p2 = await waitParked(ag.key, wfId);
    assert.equal(p2.parkCount, 2);
    const w2 = p2.waiting[0].waitId as string;

    // Bootstrapped with start metadata and current prelude_hash, ready for native start() park #2.
    const pk2 = await peek(ag.id);
    const row2 = pk2.workflows.find((w) => w.id === wfId)!;
    assert.equal(typeof row2.started_at_virtual, "number");
    assert.equal(typeof row2.seed, "number");
    assert.ok(typeof row2.sandbox_fingerprint === "string");
    assert.notEqual(row2.prelude_hash, "legacy_execute_era_prelude");

    await api("POST", `/v2/agents/${ag.key}/inputs/${w2}`, { answer: "native-ok", wait: true });
    const done = await waitTerminal(ag.key, wfId);
    assert.equal(done.status, "completed", JSON.stringify(done.error));
    assert.equal(toolCounts.get("legacy_once"), 1);
    assert.equal(done.result.a1.answer, "legacy-ok");
    assert.equal(done.result.a2.answer, "native-ok");
  });

  await t.test("5. Promise.all two-chain 20-wake stress test with wave-wake, out-of-order answers, and DO eviction", async () => {
    const ag = await upsertAgent("wf-start-20wake", { builtins: ["human"] });
    const start = await api("POST", `/v2/agents/${ag.key}/workflows`, {
      wait: false,
      code: `
        const runChain = async (side) => {
          const answers = [];
          for (let i = 0; i < 20; i++) {
            const res = await wf.tool("ask_human", { question: side + ":" + i }, { stepKey: side + "_" + i });
            answers.push(res.answer);
          }
          return answers;
        };
        const [left, right] = await Promise.all([runChain("L"), runChain("R")]);
        return { left, right };
      `,
    });
    assert.equal(start.status, 202, start.text);
    const wfId = start.json.workflowId as string;

    for (let wave = 0; wave < 20; wave++) {
      const rec = await until(
        async () => (await api("GET", `/v2/agents/${ag.key}/workflows/${wfId}`)).json,
        (r) => r?.status === "parked" && r?.parkCount === wave + 1,
        `20-wake wave ${wave}`,
      );
      const waiting = (rec.waiting ?? []) as Array<{ waitId: string; prompt?: { question?: string } }>;
      assert.equal(waiting.length, 2, `wave ${wave} must park with 2 waits`);
      // Alternate order: answer R before L on odd waves, L before R on even waves.
      const order = wave % 2 === 1 ? [waiting[1]!, waiting[0]!] : [waiting[0]!, waiting[1]!];

      const res1 = await api("POST", `/v2/agents/${ag.key}/inputs/${order[0]!.waitId}`, {
        answer: `ans:${order[0]!.prompt?.question ?? ""}`,
      });
      assert.equal(res1.status, 200, res1.text);
      assert.equal(res1.json.workflow.status, "parked", "first wait in wave keeps workflow parked");

      if (wave === 7 || wave === 14) {
        await api("POST", `/test-wf/${ag.id}/reset`);
      }

      const res2 = await api("POST", `/v2/agents/${ag.key}/inputs/${order[1]!.waitId}`, {
        answer: `ans:${order[1]!.prompt?.question ?? ""}`,
      });
      assert.equal(res2.status, 200, res2.text);
    }

    const done = await waitTerminal(ag.key, wfId);
    assert.equal(done.status, "completed", JSON.stringify(done.error));
    assert.equal(done.result.left.length, 20);
    assert.equal(done.result.right.length, 20);
    for (let i = 0; i < 20; i++) {
      assert.equal(done.result.left[i], `ans:L:${i}`);
      assert.equal(done.result.right[i], `ans:R:${i}`);
    }
    assert.equal(done.parkCount, 20);
  });

  await t.test("6. budgets and cancellation remain unchanged under start()", async () => {
    const ag = await upsertAgent("wf-start-budget-cancel", { builtins: ["human"] });

    // Budget pauseOnBudget -> idle -> resume -> completed
    const bStart = await api("POST", `/v2/agents/${ag.key}/workflows`, {
      wait: false,
      budgetUsd: 0.004,
      pauseOnBudget: true,
      code: `
        const a = await wf.run({ config: { model: "mock/echo", builtins: [] } }, "[COST:0.002] one");
        const h = await wf.tool("ask_human", { question: "Go?" });
        const b = await wf.run({ config: { model: "mock/echo", builtins: [] } }, "[COST:0.005] two");
        const c = await wf.run({ config: { model: "mock/echo", builtins: [] } }, "[COST:0.003] three");
        return { a: a.text, h: h.answer, b: b.text, c: c.text };
      `,
    });
    assert.equal(bStart.status, 202);
    const bId = bStart.json.workflowId as string;
    const bParked = await waitParked(ag.key, bId);
    await api("POST", `/v2/agents/${ag.key}/inputs/${bParked.waiting[0].waitId}`, { answer: "yes" });
    const bIdle = await until(
      async () => (await api("GET", `/v2/agents/${ag.key}/workflows/${bId}`)).json,
      (r) => r?.status === "idle",
      "workflow budget idle",
    );
    assert.equal(bIdle.status, "idle");
    const bResumed = await api("POST", `/v2/agents/${ag.key}/workflows/${bId}/resume`, { budgetUsd: 0.02, wait: true });
    assert.equal(bResumed.status, 200, bResumed.text);
    const bDone = await waitTerminal(ag.key, bId);
    assert.equal(bDone.status, "completed", JSON.stringify(bDone.error));
    assert.equal(bDone.result.h, "yes");

    // Cancel while parked
    const cStart = await api("POST", `/v2/agents/${ag.key}/workflows`, {
      wait: false,
      code: `return await wf.tool("ask_human", { question: "Cancel?" });`,
    });
    const cId = cStart.json.workflowId as string;
    const cParked = await waitParked(ag.key, cId);
    const cWaitId = cParked.waiting[0].waitId as string;
    const cCancel = await api("POST", `/v2/agents/${ag.key}/workflows/${cId}/cancel`);
    assert.equal(cCancel.status, 200);
    assert.equal(cCancel.json.status, "stopped");
    const pkCancel = await peek(ag.id);
    assert.equal(pkCancel.waits.find((w) => w.wait_id === cWaitId)?.status, "cancelled");
  });
});
