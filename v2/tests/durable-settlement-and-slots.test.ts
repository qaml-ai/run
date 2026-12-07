import assert from "node:assert/strict";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { Agent } from "../worker/src/agent/context.ts";
import { SETTLEMENT_INLINE_ATTEMPTS } from "../worker/src/settlement.ts";
import { ApiError, emptyUsage, type AgentConfig, type Env } from "../worker/src/types.ts";

const hooks = registerHooks({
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
const { AgentDO } = await import("../worker/src/index.ts");
const { alarm, failRunsForCrashLoop } = await import("../worker/src/agent/maintenance.ts");
const { ensureSql } = await import("../worker/src/agent/storage.ts");
const { SLOT_RELEASE_JOB_FN } = await import("../worker/src/pi/agent-engine.ts");
const { runDecisionClassifier } = await import("../worker/src/decisions.ts");
const { executeStatelessRun } = await import("../worker/src/stateless-run.ts");
hooks.deregister();

interface AnalyticsPoint {
  blobs?: string[];
  doubles?: number[];
  indexes?: string[];
}

function captureConsoleErrors(): {
  lines: Array<Record<string, unknown>>;
  restore: () => void;
} {
  const lines: Array<Record<string, unknown>> = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => {
    for (const arg of args) {
      if (typeof arg === "string") {
        try {
          const parsed = JSON.parse(arg) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            lines.push(parsed as Record<string, unknown>);
          }
        } catch {
          // non-JSON diagnostic line
        }
      }
    }
  };
  return {
    lines,
    restore: () => {
      console.error = orig;
    },
  };
}

function makeAnalytics() {
  const points: AnalyticsPoint[] = [];
  const dataset = {
    writeDataPoint(point: AnalyticsPoint) {
      points.push(point);
    },
  } as unknown as AnalyticsEngineDataset;
  return { dataset, points };
}

function sseOpenAIResponses(text: string, inputTokens = 200, outputTokens = 40): string {
  const frame = (event: Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  return (
    frame({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } }) +
    frame({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text }) +
    frame({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text }] } }) +
    frame({ type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens } } })
  );
}

function sseOpenAIToolCall(callId: string, name: string, args: Record<string, unknown>): string {
  const frame = (event: Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  const argsJson = JSON.stringify(args);
  return (
    frame({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: callId, name, arguments: "" } }) +
    frame({ type: "response.function_call_arguments.delta", output_index: 0, delta: argsJson }) +
    frame({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: callId, name, arguments: argsJson } }) +
    frame({ type: "response.completed", response: { id: "resp_tool_1", status: "completed", output: [], usage: { input_tokens: 1_000, output_tokens: 100, total_tokens: 1_100 } } })
  );
}

test("decisions failed-path settlement retries transient TenantDO errors and reports settlement_dropped on exhaustion", async (t) => {
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sseOpenAIResponses("not-json {{{", 180, 35));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

  const makeDecisionEnv = (failAttempts: number) => {
    const attempts: Array<Record<string, unknown>> = [];
    const { dataset, points } = makeAnalytics();
    const tenantStub = {
      async getProfile() {
        return { id: "t_dec", balanceUsd: 5 };
      },
      async getProviderSecret() {
        return null;
      },
      async getProviderSecretForScope() {
        return null;
      },
      async settleUsage(input: Record<string, unknown>) {
        attempts.push(input);
        if (attempts.length <= failAttempts) {
          throw new Error(`transient tenant outage #${attempts.length}`);
        }
        return { settled: true };
      },
    };
    const env = {
      AZURE_OPENAI_LUNA_ENDPOINT: origin,
      AZURE_OPENAI_LUNA_API_KEY: "platform-luna-key",
      ANALYTICS: dataset,
      TENANT_DO: { idFromName: (id: string) => id, get: () => tenantStub },
    } as unknown as Env;
    return { env, attempts, points };
  };

  // 1. Transient TenantDO failures on the error path retry with the same refId and succeed without dropping.
  await t.test("retries transient TenantDO failure on failed decision without dropping", async () => {
    const { env, attempts, points } = makeDecisionEnv(SETTLEMENT_INLINE_ATTEMPTS - 1);
    const logs = captureConsoleErrors();
    try {
      await assert.rejects(
        () =>
          runDecisionClassifier(env, "t_dec", {
            model: "azure/gpt-6-luna",
            state: "broken output",
            questions: { spam: { type: "noul", instructions: "Is this spam?" } },
          }),
        (err: unknown) => err instanceof ApiError && err.status === 502 && err.code === "decision_failed",
      );
    } finally {
      logs.restore();
    }
    assert.equal(attempts.length, SETTLEMENT_INLINE_ATTEMPTS, "failed-path settlement must retry up to inline limit");
    assert.equal(new Set(attempts.map((a) => a.refId)).size, 1, "every retry uses the same idempotent refId");
    assert.match(String(attempts[0]!.refId), /^dec:/);
    assert.equal(
      logs.lines.filter((l) => l.event === "settlement_dropped").length,
      0,
      "no settlement_dropped log when retry succeeds",
    );
    assert.equal(
      points.filter((p) => p.blobs?.[0] === "critical_signal" && p.blobs?.[6] === "settlement_dropped").length,
      0,
      "no settlement_dropped critical signal when retry succeeds",
    );
  });

  // 2. Exhausting retries logs settlement_dropped + emits critical signal while still propagating original 502 error.
  await t.test("logs settlement_dropped and records critical signal when all retries fail", async () => {
    const { env, attempts, points } = makeDecisionEnv(SETTLEMENT_INLINE_ATTEMPTS + 2);
    const logs = captureConsoleErrors();
    try {
      await assert.rejects(
        () =>
          runDecisionClassifier(env, "t_dec", {
            model: "azure/gpt-6-luna",
            state: "broken output",
            questions: { spam: { type: "noul", instructions: "Is this spam?" } },
          }),
        (err: unknown) => err instanceof ApiError && err.status === 502 && err.code === "decision_failed",
      );
    } finally {
      logs.restore();
    }
    assert.equal(attempts.length, SETTLEMENT_INLINE_ATTEMPTS);
    const refId = String(attempts[0]!.refId);
    const costUsd = Number(attempts[0]!.costUsd);
    assert.ok(costUsd > 0);
    const droppedLog = logs.lines.find((l) => l.event === "settlement_dropped");
    assert.ok(droppedLog, `expected settlement_dropped log, got ${JSON.stringify(logs.lines)}`);
    assert.equal(droppedLog.source, "POST /v2/decisions");
    assert.equal(droppedLog.tenantId, "t_dec");
    assert.equal(droppedLog.refId, refId);
    assert.equal(droppedLog.costUsd, costUsd);
    assert.equal(droppedLog.errorCode, "settlement_failed");

    const signal = points.find((p) => p.blobs?.[0] === "critical_signal" && p.blobs?.[6] === "settlement_dropped");
    assert.ok(signal, `expected settlement_dropped critical_signal point, got ${JSON.stringify(points)}`);
    assert.equal(signal.blobs?.[1], "t_dec");
    assert.match(signal.blobs?.[7] ?? "", new RegExp(`POST /v2/decisions ${refId}: settlement_failed`));
  });
});

test("stateless-run failed-path settlement retries transient TenantDO errors and reports settlement_dropped on exhaustion", async (t) => {
  let stepCalls = 0;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/tool/echo") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (pathname === "/openai/v1/responses") {
      stepCalls++;
      if (stepCalls % 2 === 1) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sseOpenAIToolCall("call_1", "echo", { x: 1 }));
        return;
      }
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "synthetic step-2 outage" } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const makeStatelessEnv = (failAttempts: number) => {
    const attempts: Array<Record<string, unknown>> = [];
    const { dataset, points } = makeAnalytics();
    const tenantStub = {
      async admitAbuseRun() {},
      async getProfile() {
        return { id: "t_srun", balanceUsd: 5 };
      },
      async getProviderSecret() {
        return null;
      },
      async getProviderSecretForScope() {
        return null;
      },
      async settleUsage(input: Record<string, unknown>) {
        attempts.push(input);
        if (attempts.length <= failAttempts) {
          throw new Error(`transient tenant outage #${attempts.length}`);
        }
        return { settled: true };
      },
    };
    const env = {
      AZURE_OPENAI_LUNA_ENDPOINT: origin,
      AZURE_OPENAI_LUNA_API_KEY: "platform-luna-key",
      ANALYTICS: dataset,
      TENANT_DO: { idFromName: (id: string) => id, get: () => tenantStub },
    } as unknown as Env;
    return { env, attempts, points };
  };

  await t.test("retries transient TenantDO failure on failed stateless run without dropping", async () => {
    const { env, attempts, points } = makeStatelessEnv(SETTLEMENT_INLINE_ATTEMPTS - 1);
    const logs = captureConsoleErrors();
    try {
      await assert.rejects(
        () =>
          executeStatelessRun(env, "t_srun", {
            model: "azure/gpt-6-luna",
            input: "call echo then fail on step 2",
            tools: [{ name: "echo", url: `${origin}/tool/echo` }],
          }),
        (err: unknown) => err instanceof ApiError && err.code !== "settlement_failed",
      );
    } finally {
      logs.restore();
    }
    assert.equal(attempts.length, SETTLEMENT_INLINE_ATTEMPTS);
    assert.equal(new Set(attempts.map((a) => a.refId)).size, 1, "every retry uses the same idempotent refId");
    assert.match(String(attempts[0]!.refId), /^srun:/);
    assert.equal(logs.lines.filter((l) => l.event === "settlement_dropped").length, 0);
    assert.equal(
      points.filter((p) => p.blobs?.[0] === "critical_signal" && p.blobs?.[6] === "settlement_dropped").length,
      0,
    );
  });

  await t.test("logs settlement_dropped and records critical signal when all retries fail", async () => {
    const { env, attempts, points } = makeStatelessEnv(SETTLEMENT_INLINE_ATTEMPTS + 2);
    const logs = captureConsoleErrors();
    try {
      await assert.rejects(
        () =>
          executeStatelessRun(env, "t_srun", {
            model: "azure/gpt-6-luna",
            input: "call echo then fail on step 2",
            tools: [{ name: "echo", url: `${origin}/tool/echo` }],
          }),
        (err: unknown) => err instanceof ApiError && err.code !== "settlement_failed",
      );
    } finally {
      logs.restore();
    }
    assert.equal(attempts.length, SETTLEMENT_INLINE_ATTEMPTS);
    const refId = String(attempts[0]!.refId);
    const costUsd = Number(attempts[0]!.costUsd);
    assert.ok(costUsd > 0);
    const droppedLog = logs.lines.find((l) => l.event === "settlement_dropped");
    assert.ok(droppedLog, `expected settlement_dropped log, got ${JSON.stringify(logs.lines)}`);
    assert.equal(droppedLog.source, "POST /v2/runs");
    assert.equal(droppedLog.tenantId, "t_srun");
    assert.equal(droppedLog.refId, refId);
    assert.equal(droppedLog.costUsd, costUsd);
    assert.equal(droppedLog.errorCode, "settlement_failed");

    const signal = points.find((p) => p.blobs?.[0] === "critical_signal" && p.blobs?.[6] === "settlement_dropped");
    assert.ok(signal, `expected settlement_dropped critical_signal point, got ${JSON.stringify(points)}`);
    assert.equal(signal.blobs?.[1], "t_srun");
    assert.match(signal.blobs?.[7] ?? "", new RegExp(`POST /v2/runs ${refId}: settlement_failed`));
  });
});

function createAgentStorage(db: DatabaseSync) {
  let alarmAt: number | null = null;
  const kv = new Map<string, unknown>();
  const pending = new Set<Promise<unknown>>();
  let gate: Promise<unknown> = Promise.resolve();

  const sql = {
    exec(query: string, ...params: SQLInputValue[]) {
      const trimmed = query.trim();
      if (!params.length && (/^(CREATE|ALTER)/i.test(trimmed) || trimmed.includes(";"))) {
        db.exec(query);
        return { toArray: () => [], rowsWritten: 0, one: () => { throw new Error("no rows"); } };
      }
      const stmt = db.prepare(query);
      const bound = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p));
      const rows = /\?\d+/.test(query)
        ? stmt.all(Object.fromEntries(bound.map((value, i) => [String(i + 1), value])))
        : stmt.all(...bound);
      const iterator = rows.values();
      return {
        next: () => iterator.next(),
        [Symbol.iterator]: () => iterator,
        toArray: () => rows,
        rowsWritten: Number(db.prepare("SELECT changes() AS n").get()!.n),
        one: () => {
          assert.equal(rows.length, 1);
          return rows[0];
        },
      };
    },
  };

  const storage = {
    sql,
    get: async (k: string) => kv.get(k),
    put: async (k: string, v: unknown) => kv.set(k, v),
    list: async (opts?: { prefix?: string }) =>
      new Map([...kv].filter(([k]) => !opts?.prefix || k.startsWith(opts.prefix))),
    kv: {
      get: kv.get.bind(kv),
      put: kv.set.bind(kv),
      delete: kv.delete.bind(kv),
      list: (opts?: { prefix?: string }) =>
        [...kv.entries()].filter(([k]) => !opts?.prefix || k.startsWith(opts.prefix)),
    },
    getAlarm: async () => alarmAt,
    setAlarm: async (scheduledTime: number | Date) => {
      alarmAt = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
    },
    deleteAlarm: async () => {
      alarmAt = null;
    },
    transactionSync<T>(callback: () => T) {
      db.exec("SAVEPOINT sync_transaction");
      try {
        const value = callback();
        db.exec("RELEASE sync_transaction");
        return value;
      } catch (error) {
        db.exec("ROLLBACK TO sync_transaction");
        db.exec("RELEASE sync_transaction");
        throw error;
      }
    },
  };

  const ctx = {
    storage,
    getWebSockets: () => [],
    blockConcurrencyWhile<T>(fn: () => Promise<T>) {
      const p = gate.then(fn);
      gate = p.catch(() => {});
      return p;
    },
    waitUntil(p: Promise<unknown>) {
      pending.add(p);
      void p.then(() => pending.delete(p), () => pending.delete(p));
    },
  } as unknown as DurableObjectState;

  return {
    ctx,
    getAlarmAt: () => alarmAt,
    flushWaitUntil: async () => {
      while (pending.size > 0) {
        await Promise.allSettled([...pending]);
      }
    },
  };
}

function makeAgentConfig(): AgentConfig {
  return {
    id: "agent-crash-1",
    tenantId: "tenant-crash-1",
    key: "crash-agent",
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
  } as unknown as AgentConfig;
}

test("failRunsForCrashLoop schedules durable SLOT_RELEASE_JOB_FN alarm jobs that survive eviction and TenantDO retries", async (t: TestContext) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  const released: string[] = [];
  let failReleaseAttempts = 2;
  const tenantStub = {
    async releaseSlot(runId: string) {
      if (failReleaseAttempts > 0) {
        failReleaseAttempts--;
        throw new Error(`tenant_do unavailable for ${runId}`);
      }
      released.push(runId);
    },
  };
  const env = {
    TENANT_DO: { idFromName: (id: string) => id, get: () => tenantStub },
  } as unknown as Env;

  const first = createAgentStorage(db);
  const agent1 = new AgentDO(first.ctx, env) as unknown as Agent;
  ensureSql(agent1);
  await first.flushWaitUntil();

  const cfg = makeAgentConfig();
  agent1.ctx.storage.sql.exec(
    `INSERT OR REPLACE INTO config (id, config_json, updated_at) VALUES (1, ?1, ?2)`,
    JSON.stringify(cfg),
    cfg.updatedAt,
  );
  const startedAt = Date.now() - 2_000;
  for (const row of [
    { id: "run-crash-running", status: "running", seg: startedAt },
    { id: "run-crash-paused", status: "input_required", seg: null },
  ]) {
    agent1.ctx.storage.sql.exec(
      `INSERT INTO runs (id, status, while_running, prompt, text, tool_calls_json, files_changed_json, usage_json, max_steps, started_at, agent_seg_started_at)
       VALUES (?1, ?2, 'queue', 'hi', '', '[]', '[]', ?3, 10, ?4, ?5)`,
      row.id,
      row.status,
      JSON.stringify(emptyUsage()),
      startedAt,
      row.seg,
    );
  }
  agent1.ctx.storage.sql.exec(
    `INSERT INTO inputs (id, run_id, tool_call_id, kind, prompt_json, status, expires_at)
     VALUES ('inp-1', 'run-crash-paused', 'tc-1', 'approval', '{}', 'pending', ?1)`,
    startedAt + 60_000,
  );

  // 1. Crash-loop fails both runs, records durable SLOT_RELEASE_JOB_FN jobs (retry: "retry"), and arms the alarm.
  const beforeFail = Date.now();
  await failRunsForCrashLoop(agent1, 3);
  assert.deepEqual(released, [], "slot release is handed to durable alarm jobs, not fire-and-forget RPC");
  const armedAt = first.getAlarmAt();
  assert.notEqual(armedAt, null, "DO platform alarm must be armed for immediate slot release");
  assert.ok(armedAt! <= Date.now() + 50 && armedAt! >= beforeFail, `expected immediate alarm, got ${armedAt}`);

  const jobsAfterFail = db
    .prepare(`SELECT id, fn, payload, retry, errors FROM camelrun_alarm_jobs WHERE fn = ?1 ORDER BY id`)
    .all(SLOT_RELEASE_JOB_FN) as Array<{ id: string; fn: string; payload: string; retry: string; errors: number }>;
  assert.deepEqual(
    jobsAfterFail.map((j) => ({ id: j.id, fn: j.fn, payload: JSON.parse(j.payload), retry: j.retry, errors: j.errors })),
    [
      { id: `${SLOT_RELEASE_JOB_FN}:run-crash-paused`, fn: SLOT_RELEASE_JOB_FN, payload: { runId: "run-crash-paused" }, retry: "retry", errors: 0 },
      { id: `${SLOT_RELEASE_JOB_FN}:run-crash-running`, fn: SLOT_RELEASE_JOB_FN, payload: { runId: "run-crash-running" }, retry: "retry", errors: 0 },
    ],
  );

  const failedRuns = db
    .prepare(`SELECT id, status, error_json, agent_seg_started_at FROM runs ORDER BY id`)
    .all() as Array<{ id: string; status: string; error_json: string; agent_seg_started_at: number | null }>;
  assert.deepEqual(
    failedRuns.map((r) => ({ id: r.id, status: r.status, code: JSON.parse(r.error_json).code, seg: r.agent_seg_started_at })),
    [
      { id: "run-crash-paused", status: "failed", code: "recovery_crash_loop", seg: null },
      { id: "run-crash-running", status: "failed", code: "recovery_crash_loop", seg: null },
    ],
  );
  const cancelledInput = db.prepare(`SELECT status FROM inputs WHERE id = 'inp-1'`).get() as { status: string };
  assert.equal(cancelledInput.status, "cancelled");

  // 2. Simulate DO eviction/restart over the same SQLite DB; first alarm sees transient TenantDO failures and retries.
  const second = createAgentStorage(db);
  const agent2 = new AgentDO(second.ctx, env) as unknown as Agent;
  const logs = captureConsoleErrors();
  try {
    // Ensure slot-release jobs are due right now (leave any future periodic job alone).
    db.prepare(`UPDATE camelrun_alarm_jobs SET time = ?1 WHERE fn = ?2`).run(Date.now() - 1, SLOT_RELEASE_JOB_FN);
    await alarm(agent2);
    await second.flushWaitUntil();
  } finally {
    logs.restore();
  }

  assert.deepEqual(released, [], "both initial releaseSlot attempts failed transiently");
  const jobsAfterFirstError = db
    .prepare(`SELECT id, retry, errors, time FROM camelrun_alarm_jobs WHERE fn = ?1 ORDER BY id`)
    .all(SLOT_RELEASE_JOB_FN) as Array<{ id: string; retry: string; errors: number; time: number }>;
  assert.equal(jobsAfterFirstError.length, 2, "failed slot-release jobs stay persisted for retry");
  assert.ok(jobsAfterFirstError.every((j) => j.retry === "retry" && j.errors === 1));
  assert.notEqual(second.getAlarmAt(), null, "alarm must remain armed for retry backoff");

  // 3. Simulate backoff elapsing (fresh isolate again): TenantDO recovers and both slots are released.
  const third = createAgentStorage(db);
  const agent3 = new AgentDO(third.ctx, env) as unknown as Agent;
  db.prepare(`UPDATE camelrun_alarm_jobs SET time = ?1 WHERE fn = ?2`).run(Date.now() - 1, SLOT_RELEASE_JOB_FN);
  await alarm(agent3);
  await third.flushWaitUntil();

  assert.deepEqual(released.sort(), ["run-crash-paused", "run-crash-running"]);
  const remainingJobs = db.prepare(`SELECT id FROM camelrun_alarm_jobs WHERE fn = ?1`).all(SLOT_RELEASE_JOB_FN);
  assert.deepEqual(remainingJobs, [], "slot-release jobs are cleared once TenantDO acknowledges release");
});
