import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { slowCallCeilingMs } from "../worker/src/lib/codemode-park-policy.ts";
import { workerHooks } from "./helpers/worker-hooks.ts";
import { agentContext, agentStorage } from "./helpers/agent-storage.ts";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { Agent } from "../worker/src/agent/context.ts";
import { RUN_STALL_AFTER_MS } from "../worker/src/agent/shared.ts";
import type { Engine } from "../worker/src/pi/engine-context.ts";
import type { RunReport } from "../worker/src/pi/run-report-outbox.ts";
import { emptyUsage, type AgentConfig, type Env, type RunRecord } from "../worker/src/types.ts";

const hooks = workerHooks();
const { AgentDO, TenantDO } = await import("../worker/src/index.ts");
const { enqueueOrRunPi, finalizeFollowers, reportStalledRuns, STALLED_RUN_FAIL_AFTER_MS, unstickRunQueue, waitForRunSettlement } = await import("../worker/src/agent/runs.ts");
const { ensureSql } = await import("../worker/src/agent/storage.ts");
const { claimBlankRetry, reattachActiveTracker, rehydrateTracker, trackSubmissionSettlement } = await import("../worker/src/pi/engine-run-tracker.ts");
hooks.deregister();

function objectState(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  const kv = new Map<string, unknown>();
  const storage = {
    ...agentStorage(db, kv),
    getAlarm: async () => null,
    setAlarm: async () => {},
    deleteAlarm: async () => {},
  };
  const { ctx, flushWaitUntil } = agentContext(storage);
  return { db, ctx, kv, flushWaitUntil };
}

function makeAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: "agent-1",
    tenantId: "tenant-1",
    key: "agent-key",
    model: "openai/gpt-4o-mini",
    systemPrompt: "",
    builtins: [],
    tools: [],
    mcpServers: [],
    approvalRequired: [],
    maxSteps: 10,
    queue: { mode: "queue", windowMs: 0 },
    sandbox: { instanceType: "standard-2" },
    limits: {},
    repoId: "repo-1",
    branch: "main",
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  } as AgentConfig;
}

function makeAgent(t: TestContext, env: Env, cfg = makeAgentConfig()) {
  const { db, ctx, kv, flushWaitUntil } = objectState(t);
  const instance = new AgentDO(ctx, env);
  const a = instance as unknown as Agent;
  ensureSql(a);
  a.ctx.storage.sql.exec(
    `INSERT OR REPLACE INTO config (id, config_json, updated_at) VALUES (1, ?1, ?2)`,
    JSON.stringify(cfg),
    cfg.updatedAt,
  );
  return { instance, a, db, ctx, kv, flushWaitUntil };
}

function insertRunRow(
  a: Agent,
  row: { id: string; status: string; startedAt: number; endedAt?: number | null; batchedInto?: string | null },
) {
  a.ctx.storage.sql.exec(
    `INSERT INTO runs (id, status, while_running, prompt, text, tool_calls_json, files_changed_json, usage_json, max_steps, started_at, ended_at, batched_into)
       VALUES (?1, ?2, 'queue', 'hi', '', '[]', '[]', ?3, 10, ?4, ?5, ?6)`,
    row.id,
    row.status,
    JSON.stringify(emptyUsage()),
    row.startedAt,
    row.endedAt ?? null,
    row.batchedInto ?? null,
  );
}

test("finalizeFollowers emits one failure log on double finalization and preserves terminal state", (t) => {
  const { a } = makeAgent(t, {} as Env);
  insertRunRow(a, { id: "primary-1", status: "failed", startedAt: 1_000, endedAt: 2_000 });
  insertRunRow(a, { id: "follower-1", status: "queued", startedAt: 1_010 });
  insertRunRow(a, { id: "follower-done", status: "completed", startedAt: 1_005, endedAt: 1_500 });
  insertRunRow(a, { id: "follower-paused", status: "queued", startedAt: 1_020 });

  const errorCalls: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => errorCalls.push(args));

  const failedPrimary: RunRecord = {
    id: "primary-1",
    agentId: "agent-1",
    idempotencyKey: null,
    status: "failed",
    text: "",
    output: null,
    batchedInto: null,
    inputs: [],
    toolCalls: [],
    filesChanged: [],
    usage: emptyUsage(),
    error: { code: "internal_error", message: "boom" },
    startedAt: 1_000,
    endedAt: 2_000,
  };

  finalizeFollowers(a, failedPrimary, ["follower-1", "follower-done"]);
  const firstEndedAt = a.ctx.storage.sql
    .exec<{ ended_at: number | null; status: string }>("SELECT status, ended_at FROM runs WHERE id = ?1", "follower-1")
    .one();
  assert.equal(firstEndedAt.status, "failed");
  assert.ok(typeof firstEndedAt.ended_at === "number");

  // Second finalization call (simulating onRunSettled + executeSingleRunWithLease race) must be a no-op.
  t.mock.method(Date, "now", () => (firstEndedAt.ended_at ?? 0) + 5_000);
  finalizeFollowers(a, failedPrimary, ["follower-1", "follower-done"]);

  const afterSecond = a.ctx.storage.sql
    .exec<{ ended_at: number | null; status: string }>("SELECT status, ended_at FROM runs WHERE id = ?1", "follower-1")
    .one();
  assert.equal(afterSecond.ended_at, firstEndedAt.ended_at, "terminal follower ended_at must not be overwritten");

  const doneRow = a.ctx.storage.sql
    .exec<{ status: string; ended_at: number | null }>("SELECT status, ended_at FROM runs WHERE id = ?1", "follower-done")
    .one();
  assert.equal(doneRow.status, "completed");
  assert.equal(doneRow.ended_at, 1_500);

  const failedLogs = errorCalls.filter(
    (args) => typeof args[0] === "object" && args[0] !== null && (args[0] as { message?: string }).message === "Agent turn failed",
  );
  assert.equal(failedLogs.length, 1, "double finalizeFollowers must log failure once");

  // input_required pause does not overwrite already-terminal followers and transitions queued ones without logging failure.
  const pausedPrimary: RunRecord = { ...failedPrimary, status: "input_required", error: null, endedAt: undefined };
  finalizeFollowers(a, pausedPrimary, ["follower-paused", "follower-1"]);
  assert.equal(
    a.ctx.storage.sql.exec<{ status: string }>("SELECT status FROM runs WHERE id = ?1", "follower-paused").one().status,
    "input_required",
  );
  assert.equal(
    a.ctx.storage.sql.exec<{ status: string }>("SELECT status FROM runs WHERE id = ?1", "follower-1").one().status,
    "failed",
  );
  assert.equal(failedLogs.length, 1);
});

test("reportStalledRuns suppresses queued false positives behind active/parked running primaries, honors read-time pi progress, and keeps stuck-queue detection", (t) => {
  const { a, db } = makeAgent(t, {} as Env);
  const now = 10_000_000;
  const stalls: Array<{ runId?: string; status?: string }> = [];
  t.mock.method(console, "error", (payload: unknown) => {
    if (payload && typeof payload === "object" && (payload as { event?: string }).event === "run_stalled") {
      stalls.push(payload as { runId?: string; status?: string });
    }
  });

  // 1) Running primary active in-memory (lastRunActivityAt < 5m ago) suppresses queued false stall (even without pi_entries/pi_tasks tables).
  insertRunRow(a, { id: "r-active", status: "running", startedAt: now - RUN_STALL_AFTER_MS - 60_000 });
  insertRunRow(a, { id: "q-behind-active", status: "queued", startedAt: now - RUN_STALL_AFTER_MS - 60_000 });
  a.lastRunActivityAt.set("r-active", now - 30_000);
  reportStalledRuns(a, now);
  assert.equal(stalls.length, 0);

  // 2) Running primary validly parked in parked_waits suppresses queued false stall.
  a.lastRunActivityAt.clear();
  a.ctx.storage.sql.exec(
    "INSERT INTO events (run_id, type, data_json, created_at) VALUES (?1, 'run_started', '{}', ?2)",
    "r-active",
    now - RUN_STALL_AFTER_MS - 60_000,
  );
  a.mayHaveParkedWaits = true;
  a.ctx.storage.sql.exec(
    "INSERT INTO parked_waits (task_id, run_id, kind, until_at) VALUES (1, 'r-active', 'tool', ?1)",
    now + 60_000,
  );
  reportStalledRuns(a, now);
  assert.equal(stalls.length, 0, "parked running primary must suppress queued false stall");

  // 3) Read-time pi_entries & pi_tasks progress prevents false stall after eviction.
  a.ctx.storage.sql.exec("DELETE FROM parked_waits");
  a.mayHaveParkedWaits = false;
  db.exec("CREATE TABLE pi_entries (id INTEGER PRIMARY KEY, record TEXT NOT NULL)");
  db.exec("CREATE TABLE pi_tasks (id INTEGER PRIMARY KEY, record TEXT NOT NULL)");
  db.prepare("INSERT INTO pi_entries (id, record) VALUES (1, ?)").run(
    JSON.stringify({ kind: "pi.assistant", model: [{ role: "assistant", timestamp: now - 45_000 }] }),
  );
  reportStalledRuns(a, now);
  assert.equal(stalls.length, 0, "recent pi_entries model[0].timestamp must prevent false stall");

  db.exec("DELETE FROM pi_entries");
  db.prepare("INSERT INTO pi_entries (id, record) VALUES (2, ?)").run(
    JSON.stringify({ kind: "pi.system", timestamp: now - 40_000 }),
  );
  reportStalledRuns(a, now);
  assert.equal(stalls.length, 0, "recent pi_entries top-level timestamp must prevent false stall");

  db.exec("DELETE FROM pi_entries");
  db.prepare("INSERT INTO pi_tasks (id, record) VALUES (1, ?)").run(
    JSON.stringify({ startedAt: now - 20_000 }),
  );
  reportStalledRuns(a, now);
  assert.equal(stalls.length, 0, "recent pi_tasks startedAt must prevent false stall");

  db.exec("DELETE FROM pi_tasks");
  db.prepare("INSERT INTO pi_tasks (id, record) VALUES (2, ?)").run(
    JSON.stringify({ startedAt: now - RUN_STALL_AFTER_MS - 30_000, updatedAt: now - 25_000 }),
  );
  reportStalledRuns(a, now);
  assert.equal(stalls.length, 0, "recent pi_tasks updatedAt must prevent false stall");

  // 4) Once running primary has NO recent progress (even stale pi_tasks) and NO valid park, BOTH running primary and queued run report stall.
  db.exec("DELETE FROM pi_tasks");
  db.prepare("INSERT INTO pi_tasks (id, record) VALUES (3, ?)").run(
    JSON.stringify({ startedAt: now - RUN_STALL_AFTER_MS - 30_000 }),
  );
  reportStalledRuns(a, now);
  assert.deepEqual(
    stalls.map((s) => [s.runId, s.status]),
    [["r-active", "running"], ["q-behind-active", "queued"]],
  );

  // 5) Real stuck queue with NO running primary reports stalled queued run even when recent-ish pi_entries exist from a prior run.
  stalls.length = 0;
  a.ctx.storage.sql.exec("DELETE FROM runs");
  db.prepare("INSERT INTO pi_entries (id, record) VALUES (3, ?)").run(
    JSON.stringify({ kind: "pi.assistant", model: [{ role: "assistant", timestamp: now - 10_000 }] }),
  );
  insertRunRow(a, { id: "q-orphan", status: "queued", startedAt: now - RUN_STALL_AFTER_MS - 1_000 });
  reportStalledRuns(a, now);
  assert.deepEqual(stalls.map((s) => [s.runId, s.status]), [["q-orphan", "queued"]]);
});

test("a cold workflow sees signed MCP deadlines and only a live foreground call holds off the run watchdog", async t => {
  const renewals: number[] = [];
  const env = {
    TOOL_IDENTITY_ISSUER: "https://issuer.example.com",
    TOOL_IDENTITY_PRIVATE_JWK: JSON.stringify({ ...generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }), kid: "fixture" }),
    TENANT_DO: {
      idFromName: (id: string) => id,
      get: () => ({ async renewSlot(_run: string, _agent: string, ttl: number) { renewals.push(ttl); } }),
    },
  } as unknown as Env;
  const { a } = makeAgent(t, env, makeAgentConfig({
    mcpServers: [{ name: "remote", url: "https://tools.example.com/mcp", auth: { type: "runtime" } }],
  }));
  const engine = a.ensurePiEngine() as unknown as Engine;
  const now = Date.now();
  insertRunRow(a, { id: "r-long", status: "running", startedAt: now });
  const stop = new AbortController();
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { id, method } = JSON.parse(String(init.body));
    if (method === "tools/list") {
      if (!stop.signal.aborted) {
        stop.abort(new Error("workflow stopped during discovery"));
        assert.equal(init.signal?.reason, stop.signal.reason);
        init.signal?.throwIfAborted();
      }
      const tools = [{ name: "work", inputSchema: { type: "object" }, _meta: { "agent-runtime/timeoutMs": 540_000 } }];
      return Response.json({ jsonrpc: "2.0", id, result: { tools } });
    }
    assert.equal(method, "tools/call");
    const afterWatchdog = now + STALLED_RUN_FAIL_AFTER_MS + 1;
    assert.equal(engine.longMcpCalls.isWaiting("r-long", afterWatchdog), true);
    assert.equal(engine.longMcpCalls.isWaiting("other", afterWatchdog), false);
    assert.equal(engine.longMcpCalls.isWaiting("r-long", now + 28 * 60_000), false);
    assert.equal(await unstickRunQueue(a, afterWatchdog), null);
    return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "done" }] } });
  });
  const toolName = "remote__work";
  await assert.rejects(engine.workflowToolPolicy(toolName, false, stop.signal), /workflow stopped during discovery/);
  const policy = await engine.workflowToolPolicy(toolName, false);
  assert.equal(slowCallCeilingMs({ toolName, ...policy }), 550_000);
  const tool = engine.registry.snapshot().tools().find(entry => entry.tool.name === toolName)!.tool;
  await tool.execute({ timeoutMs: 900_000 }, { callId: "tc", taskId: 1 } as never, {} as never);
  assert.equal(engine.longMcpCalls.isWaiting("r-long", now), false);
  assert.equal(renewals.length, 1);
  assert.ok(renewals[0]! > 1_620_000 && renewals[0]! <= 1_740_000);
});

test("multi-input re-park flips running run back to input_required and releases slot while non-parked inputs still stall (M4/H2)", async (t) => {
  const releaseCalls: Array<{ runId: string; opts?: { agentId: string; report: RunReport } }> = [];
  const env = {
    DEFAULT_MODEL: "mock/default",
    TENANT_DO: {
      idFromName: (n: string) => n,
      get: () => ({
        async releaseSlot(runId: string, opts?: { agentId: string; report: RunReport }) {
          releaseCalls.push({ runId, opts });
          return { released: true, ...(opts?.report ? { reportAckSeq: opts.report.seq } : {}) };
        },
      }),
    },
  } as unknown as Env;
  const { a } = makeAgent(t, env);
  const now = 50_000_000;
  const stalls: Array<{ runId?: string; status?: string }> = [];
  t.mock.method(console, "error", (payload: unknown) => {
    if (payload && typeof payload === "object" && (payload as { event?: string }).event === "run_stalled") {
      stalls.push(payload as { runId?: string; status?: string });
    }
  });

  // H2: a running run with a pending input but NO parked_waits row must NOT suppress stall reporting.
  insertRunRow(a, { id: "r-stalled-input", status: "running", startedAt: now - STALLED_RUN_FAIL_AFTER_MS - 60_000 });
  a.ctx.storage.sql.exec(
    `INSERT INTO inputs (id, run_id, tool_call_id, kind, prompt_json, status, answer_json, pending_turn_json, expires_at)
       VALUES ('inp_stalled', 'r-stalled-input', 'tc_1/c2', 'question', '{"question":"Q2?"}', 'pending', NULL, '{}', ?1)`,
    now + 60_000,
  );
  reportStalledRuns(a, now);
  assert.deepEqual(stalls.map((s) => [s.runId, s.status]), [["r-stalled-input", "running"]]);

  // M4 (via reattachActiveTracker): when pi is parked (!isActive && !isSubmissionSettledOrMissing) and a second input
  // remains pending, the run flips back to input_required, stops agent time, and releases its concurrency slot.
  a.ctx.storage.sql.exec("DELETE FROM inputs");
  a.ctx.storage.sql.exec("DELETE FROM runs");
  insertRunRow(a, { id: "r-repark", status: "running", startedAt: now - 10_000 });
  a.ctx.storage.sql.exec(
    `INSERT INTO inputs (id, run_id, tool_call_id, kind, prompt_json, status, answer_json, pending_turn_json, expires_at)
       VALUES ('inp_1', 'r-repark', 'tc_1/c1', 'approval', '{"tool":"t1"}', 'answered', 'true', NULL, ?1),
              ('inp_2', 'r-repark', 'tc_1/c2', 'approval', '{"tool":"t2"}', 'pending', NULL, '{}', ?1)`,
    now + 60_000,
  );

  const engine = a.ensurePiEngine() as unknown as Engine;
  (engine as unknown as { harness: Engine["harness"] }).harness = {
    isOpen: () => true,
    isActive: () => false,
    isSubmissionSettledOrMissing: async () => false,
    waitWhileActive: async () => ({ parked: true }),
    pi: async () => ({ snapshot: async () => undefined }),
  } as unknown as Engine["harness"];

  const makeTracker = (runId: string) => ({
    ...rehydrateTracker(engine, {
      id: runId,
      status: "running",
      actor: null,
      output_schema_json: null,
      output_schema_retries: null,
      spend_limit_usd: null,
      baseline_entry_id: null,
      pi_progress_json: null,
      agent_seg_started_at: now - 1_000,
      billing_model: "mock/default",
      billing_key_scope: null,
    }),
    slotAcquired: true,
    pausedForInput: false,
  });

  // First check: if the only pending input is currently being answered (answeringInputs), must NOT repark prematurely.
  engine.activeTracker = makeTracker("r-repark");
  engine.answeringInputs.add("inp_2");
  await reattachActiveTracker(engine);
  assert.equal(a.ctx.storage.sql.exec<{ status: string }>("SELECT status FROM runs WHERE id = 'r-repark'").one().status, "running");
  assert.equal(releaseCalls.length, 0);
  engine.answeringInputs.delete("inp_2");

  // Once only remaining unanswered pending input exists, reattachActiveTracker flips back to input_required and releases slot.
  const settledPromise = waitForRunSettlement(a, "r-repark");
  await reattachActiveTracker(engine);
  const pausedRec = await settledPromise;
  assert.equal(pausedRec.status, "input_required");
  assert.equal(engine.activeTracker.pausedForInput, true);
  assert.equal(engine.activeTracker.agentSegStartedAt, null);
  assert.equal(a.ctx.storage.sql.exec<{ agent_seg_started_at: number | null }>("SELECT agent_seg_started_at FROM runs WHERE id = 'r-repark'").one().agent_seg_started_at, null);
  assert.equal(releaseCalls.length, 1);
  assert.equal(releaseCalls[0]!.runId, "r-repark");
  assert.equal(releaseCalls[0]!.opts?.report.status, "input_required");

  // M4 (via trackSubmissionSettlement outcome.parked): same re-park transition on parked settlement.
  a.ctx.storage.sql.exec("UPDATE runs SET status = 'running', agent_seg_started_at = ?1 WHERE id = 'r-repark'", now);
  const tracker2 = makeTracker("r-repark");
  engine.activeTracker = tracker2;
  await trackSubmissionSettlement(engine, tracker2, false);
  assert.equal(a.ctx.storage.sql.exec<{ status: string }>("SELECT status FROM runs WHERE id = 'r-repark'").one().status, "input_required");
  assert.equal(tracker2.pausedForInput, true);
  assert.equal(releaseCalls.length, 2);
});

test("TenantDO.releaseSlot atomically applies RunReport and preserves backwards compatibility", async (t) => {
  const { ctx } = objectState(t);
  const env = { DEFAULT_MODEL: "mock/default" } as unknown as Env;
  const tenant = new TenantDO(ctx, env);
  await tenant.initTenant({
    tenantId: "t-rel",
    name: "Release test",
    initialCreditsUsd: 5,
    initialStarterCreditUsd: 0,
    initialInfraCreditUsd: 5,
    monthlyCapUsd: 0,
    keyId: "k1",
    keyPrefix: "k1",
    keyHash: "h1",
  });
  ctx.storage.sql.exec(
    `INSERT INTO agents_index (id, agent_key, token_hash, sealed_token, model, created_at, updated_at)
       VALUES ('ag-1', 'ag-key', 'th', '', 'mock/default', 1000, 1000)`,
  );
  await tenant.acquireSlot("run-piggy", "ag-1", 60_000);
  const at = Date.now();
  const res = await tenant.releaseSlot("run-piggy", {
    agentId: "ag-1",
    report: {
      runId: "run-piggy",
      seq: 7,
      status: "failed",
      at,
      errorCode: "model_error",
      providerError: "upstream_502",
    },
  });
  assert.deepEqual(res, { released: true, reportAckSeq: 7 });
  assert.equal(ctx.storage.sql.exec("SELECT 1 FROM active_leases WHERE run_id = 'run-piggy'").toArray().length, 0);
  const idx = ctx.storage.sql
    .exec<{ last_run_id: string; last_run_status: string; last_run_seq: number; last_run_error_code: string; last_run_provider_error: string }>(
      "SELECT last_run_id, last_run_status, last_run_seq, last_run_error_code, last_run_provider_error FROM agents_index WHERE id = 'ag-1'",
    )
    .one();
  assert.deepEqual({ ...idx }, {
    last_run_id: "run-piggy",
    last_run_status: "failed",
    last_run_seq: 7,
    last_run_error_code: "model_error",
    last_run_provider_error: "upstream_502",
  });
  assert.equal(ctx.storage.sql.exec("SELECT 1 FROM agent_run_failures WHERE run_id = 'run-piggy'").toArray().length, 1);

  // Backwards-compatible call without reportOpts.
  await tenant.acquireSlot("run-plain", "ag-1", 60_000);
  const plainRes = await tenant.releaseSlot("run-plain");
  assert.deepEqual(plainRes, { released: true });
  assert.equal(ctx.storage.sql.exec("SELECT 1 FROM active_leases WHERE run_id = 'run-plain'").toArray().length, 0);
});

test("enqueueOrRunPi keeps billing hints on immediate starts and strips them when queuedBehind", async (t) => {
  const tenantStub = {
    admitAbuseRun: async () => {},
  };
  const env = {
    DEFAULT_MODEL: "openai/gpt-4o-mini",
    TENANT_DO: { idFromName: (n: string) => n, get: () => tenantStub },
  } as unknown as Env;

  const cfg = makeAgentConfig();
  const { a } = makeAgent(t, env, cfg);
  a.piEngine = {
    assertRunAdmission: async () => {},
    supersedePendingInputRuns: async () => [],
    willPiggybackSlotRelease: () => false,
  } as never;
  a.executeSingleRunWithLease = async () => {};
  a.drainRunQueue = async () => {};

  const billingHint = {
    balanceUsd: 10,
    starterCreditUsd: 0,
    monthlyCapUsd: 0,
    monthSpendUsd: 0,
  };
  await enqueueOrRunPi(
    a,
    { prompt: "immediate", wait: false },
    { runId: "r-imm", preacquiredSlot: true, prefetchedBilling: billingHint, prefetchedBalanceUsd: 10, runAdmitted: true },
  );
  assert.ok(a.preRunHints.get("r-imm")?.prefetchedBilling, "immediate run keeps prefetchedBilling");
  assert.equal(a.preRunHints.get("r-imm")?.prefetchedBalanceUsd, 10);

  // Simulate active open run: queued run (even with explicit model) must drop prefetchedBilling & prefetchedBalanceUsd.
  insertRunRow(a, { id: "r-running", status: "running", startedAt: Date.now() });
  await enqueueOrRunPi(
    a,
    { prompt: "queued-behind", wait: false },
    {
      runId: "r-queued",
      preacquiredSlot: true,
      defaultModel: "openai/gpt-4o-mini",
      prefetchedBilling: billingHint,
      prefetchedBalanceUsd: 10,
      runAdmitted: true,
    },
  );
  const queuedHints = a.preRunHints.get("r-queued");
  assert.ok(queuedHints, "queued run retains non-billing hints");
  assert.equal(queuedHints.prefetchedBilling, undefined);
  assert.equal(queuedHints.prefetchedBalanceUsd, undefined);
  assert.equal(queuedHints.preacquiredSlot, true);
  assert.equal(queuedHints.defaultModel, "openai/gpt-4o-mini");

  // Also test queuedBehind triggered solely by in-memory activeRunId when default model is requested.
  const { a: defaultAgent } = makeAgent(t, env, makeAgentConfig({ model: "camelrun/default" }));
  defaultAgent.piEngine = a.piEngine;
  defaultAgent.executeSingleRunWithLease = async () => {};
  defaultAgent.drainRunQueue = async () => {};
  defaultAgent.activeRunId = "r-mem";
  await enqueueOrRunPi(
    defaultAgent,
    { prompt: "queued-default", wait: false },
    {
      runId: "r-default-q",
      preacquiredSlot: true,
      defaultModel: "openai/gpt-4o-mini",
      prefetchedBilling: billingHint,
      prefetchedBalanceUsd: 10,
      runAdmitted: true,
    },
  );
  assert.deepEqual(defaultAgent.preRunHints.get("r-default-q"), {
    runId: "r-default-q",
    preacquiredSlot: true,
    refreshSlot: true,
  });
});

function repoAgent(t: TestContext) {
  const tenant = {
    async getProfile() { return {}; },
    async getRepo() { return null; },
    async releaseSlot() {},
    async renewSlot() {},
    async webProviderState() { return {}; },
    async settleUsage() {},
  };
  const env = { TENANT_DO: { idFromName: (id: string) => id, get: () => tenant } } as unknown as Env;
  const state = makeAgent(t, env, makeAgentConfig({
    model: "mock/echo",
    githubRepos: [{ id: "repo", url: "https://github.com/org/repo", mountPath: "/workspace/repo", checkout: null, hasToken: false }],
  }));
  Object.assign(state.ctx.storage, { transaction: async <T>(fn: () => Promise<T>) => fn() });
  const engine = state.a.ensurePiEngine() as unknown as Engine;
  async function restart() {
    await state.flushWaitUntil();
    await engine.dispose();
    const instance = new AgentDO(state.ctx, env);
    const restarted = instance as unknown as Agent;
    ensureSql(restarted);
    return { instance, engine: restarted.ensurePiEngine() as unknown as Engine };
  }
  return { ...state, engine, restart };
}

test("an alarm during GitHub clone leaves the prompt to the original submitter", async t => {
  const { instance, a, engine, db, flushWaitUntil } = repoAgent(t);
  insertRunRow(a, { id: "run_repo", status: "queued", startedAt: Date.now() });
  const submit = t.mock.method(engine.harness, "submit");
  let clones = 0;
  engine.host.prepareGitHubRepos = async () => {
    clones++;
    assert.equal(db.prepare("SELECT prompt_pending FROM runs WHERE id = 'run_repo'").get()!.prompt_pending, 1);
    await instance.alarm();
    await engine.activeTracker?.watchPromise;
    assert.equal(engine.host.materializeRunRecord("run_repo").status, "running");
    assert.equal(submit.mock.callCount(), 0);
  };
  const { record } = await a.ensurePiEngine().executeRun({
    runId: "run_repo", prompt: "hi", files: [], outputSchema: null, spendLimitUsd: null, slotAcquired: true,
  });
  await flushWaitUntil();
  assert.equal(record.status, "completed", JSON.stringify(record.error));
  assert.equal(clones, 1);
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(db.prepare("SELECT prompt_pending FROM runs WHERE id = 'run_repo'").get()!.prompt_pending, 0);
});

test("alarm recovers a pending prompt after eviction and prepares GitHub clones once", async t => {
  const { a, db, engine: original, restart, flushWaitUntil } = repoAgent(t);
  await original.ensureRoot();
  insertRunRow(a, { id: "run_repo", status: "running", startedAt: Date.now() });
  db.exec("UPDATE runs SET prompt_pending = 1, baseline_entry_id = 0");
  insertRunRow(a, { id: "follower", status: "running", startedAt: Date.now(), batchedInto: "run_repo" });
  db.exec("UPDATE runs SET prompt = 'follow up' WHERE id = 'follower'");
  const { instance, engine } = await restart();
  const submit = t.mock.method(engine.harness, "submit");
  let clones = 0;
  engine.host.prepareGitHubRepos = async () => {
    clones++;
    await engine.ensureStarted();
    assert.equal(submit.mock.callCount(), 0);
  };
  await instance.alarm();
  await engine.activeTracker?.watchPromise;
  const record = engine.host.materializeRunRecord("run_repo");
  await flushWaitUntil();
  assert.equal(record.status, "completed", JSON.stringify(record.error));
  assert.equal(clones, 1);
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(submit.mock.calls[0]!.arguments[0], "hi\n\nfollow up");
  assert.equal(db.prepare("SELECT prompt_pending FROM runs WHERE id = 'run_repo'").get()!.prompt_pending, 0);
});

test("a pending marker left after Pi accepted the request does not replay the prompt", async t => {
  const { a, db, engine: original, restart, flushWaitUntil } = repoAgent(t);
  await original.ensureRoot();
  await original.harness.submit("hi", { operationId: "run_repo" });
  await original.harness.wait("run_repo");
  insertRunRow(a, { id: "run_repo", status: "running", startedAt: Date.now() });
  db.exec("UPDATE runs SET prompt_pending = 1, baseline_entry_id = 0");
  const { instance, engine } = await restart();
  const submit = t.mock.method(engine.harness, "submit");
  engine.host.prepareGitHubRepos = async () => assert.fail("duplicate clone");
  await instance.alarm();
  await flushWaitUntil();
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(db.prepare("SELECT prompt_pending FROM runs WHERE id = 'run_repo'").get()!.prompt_pending, 0);
  assert.equal(engine.host.materializeRunRecord("run_repo").status, "completed");
});

test("abort on a cold engine never submits a pending prompt", async t => {
  const { a, db, engine: original, restart, flushWaitUntil } = repoAgent(t);
  await original.ensureRoot();
  insertRunRow(a, { id: "run_repo", status: "running", startedAt: Date.now() });
  db.exec("UPDATE runs SET prompt_pending = 1");
  const { engine } = await restart();
  const submit = t.mock.method(engine.harness, "submit");
  engine.host.prepareGitHubRepos = async () => assert.fail("clone during abort");
  await engine.abortRuns();
  await flushWaitUntil();
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(engine.host.materializeRunRecord("run_repo").status, "cancelled");
});

test("legacy runs without a pending marker report a missing Pi record without replay", async t => {
  const { a, db, engine: original, restart, flushWaitUntil } = repoAgent(t);
  await original.ensureRoot();
  insertRunRow(a, { id: "run_repo", status: "running", startedAt: Date.now() });
  db.exec("ALTER TABLE runs DROP COLUMN prompt_pending");
  const { instance, engine } = await restart();
  const submit = t.mock.method(engine.harness, "submit");
  await instance.alarm();
  await flushWaitUntil();
  assert.equal(submit.mock.callCount(), 0);
  const record = engine.host.materializeRunRecord("run_repo");
  assert.equal(record.error?.code, "not_found");
  assert.match(record.error!.message, /Pi has no record/);
});

test("blank retry claim survives tracker eviction before the second request", (t) => {
  const { a } = makeAgent(t, {} as Env);
  insertRunRow(a, { id: "blank", status: "running", startedAt: Date.now() });
  a.ctx.storage.sql.exec("UPDATE runs SET baseline_entry_id = 0 WHERE id = 'blank'");
  const engine = a.ensurePiEngine() as unknown as Engine;
  assert.equal(claimBlankRetry(engine, 42), true);
  engine.activeTracker = null;
  assert.equal(claimBlankRetry(engine, 42), false);
  assert.equal(claimBlankRetry(engine, 43), false);
});

test("committed blank validation records the operation without retrying", async t => {
  const { engine } = repoAgent(t);
  const points: string[][] = [];
  engine.host.env.ANALYTICS = { writeDataPoint(point) {
    if (point?.blobs?.[0] === "blank_stop_decision") points.push(point.blobs as string[]);
  } };
  const answer = { role: "assistant", provider: "azure", model: "gpt-6-luna", stopReason: "stop", content: [] };
  Object.assign(engine.harness, { rootConversation: async () => ({
    id: 1, entries: async () => ({ items: [{ id: 2, model: [answer] }] }),
  }), open: async () => ({
    storage: { submissionByRequest: async () => ({ id: 1 }) },
    pi: { submission: async () => ({ wait: async () => ({ status: "done", entry: 1, answer: 2 }) }) },
  }) });
  assert.deepEqual(await engine.harness.wait("run_committed"), {
    operationId: "run_committed", status: "unanswered", reason: "model_error",
    detail: "The model stopped without producing an answer or a tool call.",
  });
  assert.deepEqual(points[0]!.slice(3, 7), ["run_committed", "recorded", "azure/gpt-6-luna", "skipped:committed_validation"]);
});

test("blank claim reports the first durable veto without changing the claim", t => {
  const { a } = makeAgent(t, {} as Env);
  const engine = a.ensurePiEngine() as unknown as Engine;
  const reasons: string[] = [];
  const denied = (reason: string) => reasons.push(reason);
  assert.equal(claimBlankRetry(engine, 42, denied), false);
  insertRunRow(a, { id: "blank", status: "running", startedAt: Date.now() });
  a.ctx.storage.sql.exec("UPDATE runs SET baseline_entry_id = 0 WHERE id = 'blank'");
  assert.equal(claimBlankRetry(engine, 42, denied), true);
  assert.equal(claimBlankRetry(engine, 43, denied), false);
  engine.activeTracker!.aborted = true;
  assert.equal(claimBlankRetry(engine, 43, denied), false);
  assert.equal(engine.activeTracker!.blankRetryTask, 42);
  assert.deepEqual(reasons, ["no_tracker", "already_claimed", "tracker_aborted"]);
});
