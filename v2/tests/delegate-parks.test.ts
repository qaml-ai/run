import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";
import type { AgentConfig, Env } from "../worker/src/types.ts";
import { FakeToolRuntime, runOnce, runParked } from "./helpers/fake-tool-api.ts";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class WorkflowEntrypoint {} export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class RpcTarget {}
        `)}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

const { createCamelRunDelegateExtension } = await import("../worker/src/pi/extensions.ts");
const { ChildRunSettled } = await import("../worker/src/pi/park-signals.ts");
const { promoteWaitingDelegateSlots } = await import("../worker/src/pi/engine-extensions.ts");

const VAULT_SECRET = "test-vault-secret-delegate-parks-32bytes!";

function parentConfig(): AgentConfig {
  return {
    id: "agt_parent01", tenantId: "tnt_01", key: "parent-agent", model: "mock/default", keyScope: null,
    instructions: "Parent", builtins: ["delegate"], tools: [], mcpServers: [], queue: { mode: "each", windowMs: 0 },
    repoId: null, lineage: null, branch: "refs/heads/main", spendLimitUsd: 10, idleTtlSeconds: 300,
    dreaming: { enabled: false, idleSeconds: 3600 }, createdAt: 1, updatedAt: 1,
  } as AgentConfig;
}

function harness(opts: { legacy?: boolean; startStatus?: string; failGetRun?: boolean; maxParallel?: number } = {}) {
  const calls: string[] = [];
  const startBodies: Array<{ body: Record<string, unknown>; parent: Record<string, unknown> }> = [];
  const parks: Array<{ taskId: number; kind: string; until: number }> = [];
  const unparks: number[] = [];
  const acquiredSlots: string[] = [];
  const releasedSlots: string[] = [];
  const children = new Map<string, { id: string; childAgentId: string; childAgentKey: string; status: string; result: unknown }>();
  const recordOrder: string[] = [];
  let runRecord: Record<string, unknown> = { id: "run_child_1", status: "running", text: "", usage: { costUsd: 0 } };
  const childStub = {
    async initAgent(config: Record<string, unknown>) { return { config, created: true }; },
    async startDelegatedRun(body: Record<string, unknown>, parent: Record<string, unknown>) {
      calls.push("startDelegatedRun");
      recordOrder.push("start");
      startBodies.push({ body, parent });
      return { ...runRecord, status: opts.startStatus ?? "running" };
    },
    async startRun() { calls.push("startRun"); return runRecord; },
    async getRun(id: string) {
      calls.push(`getRun:${id}`);
      if (opts.failGetRun) throw new Error("child DO unavailable");
      return runRecord;
    },
    async getState() { return { lastRun: runRecord, branch: "refs/heads/main" }; },
    async childWorkspace() {
      if (opts.legacy) throw new Error('RPC receiver does not implement the method "childWorkspace"');
      return { branch: "refs/heads/main", lastRunId: runRecord.id };
    },
    async watchChildRun(id: string, parent: Record<string, unknown>) {
      calls.push(`watchChildRun:${id}:${parent.taskId}`);
      return runRecord;
    },
    async waitForChildRun() {
      if (opts.legacy) throw new Error('RPC receiver does not implement the method "waitForChildRun"');
      return runRecord;
    },
    async cancelRun(id: string) { calls.push(`cancelRun:${id}`); },
    async abortRuns() { calls.push("abortRuns"); return { aborted: true, cancelledRunIds: [] }; },
  };
  const tenantStub = {
    async getDefinition() { return null; },
    async resolveAgent() { return null; },
    async upsertAgentIndex() {},
    async updateAgentModel() {},
  };
  const env = {
    VAULT_SECRET,
    TENANT_DO: { idFromName: (n: string) => n, get: () => tenantStub },
    AGENT_DO: { idFromName: (n: string) => n, get: () => childStub },
  } as unknown as Env;
  const ext = createCamelRunDelegateExtension({
    env,
    config: parentConfig(),
    getRunId: () => "run_parent_1",
    recordChildAgent: (entry) => {
      recordOrder.push(`record:${entry.status}`);
      children.set(entry.id, entry);
      children.set(entry.childAgentId, entry);
    },
    getChildAgent: (id) => children.get(id) ?? null,
    onPark: (info) => parks.push(info),
    onUnpark: (taskId) => unparks.push(taskId),
    acquireDelegateSlot: ({ slotId }) => {
      acquiredSlots.push(slotId);
      return true;
    },
    releaseDelegateSlot: (slotId) => {
      releasedSlots.push(slotId);
    },
    waitAgentTimeoutMs: 30_000,
    delegateTimeoutMs: 3_600_000,
  });
  const tool = (name: string) => ext.tools!.find((t) => t.name === name)! as unknown as Parameters<typeof runParked>[0];
  return { calls, startBodies, parks, unparks, acquiredSlots, releasedSlots, children, recordOrder, tool, setRun: (r: Record<string, unknown>) => { runRecord = r; } };
}

const text = (res: Record<string, unknown>) =>
  String((res as { output?: Array<{ text?: string }> }).output?.[0]?.text ?? "");

describe("delegate parks instead of holding the parent's invocation", () => {
  it("starts the child without waiting, parks on the child's run signal, and returns its answer on the signal", async () => {
    const h = harness();
    const rt = new FakeToolRuntime(11);
    const res = await runParked(h.tool("delegate"), { prompt: "research" }, rt, (park, runtime) => {
      assert.deepEqual(park.signals, [ChildRunSettled.key("run_child_1")]);
      assert.equal(park.until, 1_000_000 + 3_600_000);
      assert.deepEqual(h.parks, [{ taskId: 11, kind: "delegate", until: park.until }]);
      h.setRun({ id: "run_child_1", status: "completed", text: "the answer", output: null, filesChanged: [], usage: { costUsd: 0.1 } });
      runtime.deliver(ChildRunSettled, "run_child_1", { runId: "run_child_1", childAgentId: "x", status: "completed", at: 1 });
    });
    assert.equal(rt.parks.length, 1);
    const out = JSON.parse(text(res));
    assert.equal(out.status, "completed");
    assert.equal(out.text, "the answer");
    assert.equal(out.runId, "run_child_1");
    // The child run starts once, not waiting, with who to tell; the child is recorded before it starts.
    assert.equal(h.startBodies.length, 1);
    assert.equal(h.startBodies[0]!.body.wait, false);
    assert.match(String(h.startBodies[0]!.body.idempotencyKey), /^delegate:/);
    assert.deepEqual(h.startBodies[0]!.parent, { agentId: "agt_parent01", taskId: 11, tenantId: "tnt_01" });
    assert.deepEqual(h.recordOrder.slice(0, 2), ["record:running", "start"]);
    assert.ok(h.recordOrder.includes("record:completed"));
    assert.deepEqual(h.unparks, [11]);
    assert.equal(h.calls.filter((c) => c === "startRun").length, 0, "delegate no longer holds the child's startRun({wait:true})");
  });

  it("a rerun after a crash before the park finds the same child (memoized plan, same idempotency key)", async () => {
    const h = harness();
    const rt = new FakeToolRuntime();
    const first = await runOnce(h.tool("delegate"), { prompt: "go", key: "kid" }, rt);
    assert.equal(first.kind, "sleep");
    const second = await runOnce(h.tool("delegate"), { prompt: "go", key: "kid" }, rt);
    assert.equal(second.kind, "sleep");
    assert.equal(h.startBodies.length, 1, "the child run starts once");
    assert.equal(h.recordOrder.filter((e) => e === "start").length, 1);
  });

  it("a child that finished before the parent parked: the kept signal answers at once, without a second start", async () => {
    const h = harness();
    const rt = new FakeToolRuntime();
    await runOnce(h.tool("delegate"), { prompt: "go" }, rt); // parks; the park is "lost" (crash before it was stored)
    h.setRun({ id: "run_child_1", status: "completed", text: "early", output: null, filesChanged: [], usage: { costUsd: 0 } });
    rt.deliver(ChildRunSettled, "run_child_1", { runId: "run_child_1", childAgentId: "x", status: "completed", at: 1 });
    const res = await runOnce(h.tool("delegate"), { prompt: "go" }, rt);
    assert.equal(JSON.parse(text(res)).text, "early");
    assert.equal(h.startBodies.length, 1);
  });

  it("a child already settled when it starts returns without parking", async () => {
    const h = harness({ startStatus: "failed" });
    const rt = new FakeToolRuntime();
    const res = await runOnce(h.tool("delegate"), { prompt: "go" }, rt);
    assert.equal(res.kind, undefined);
    // A failed child is a failed delegate call: the child's error first, then its record.
    assert.equal((res as { isError?: boolean }).isError, true);
    const blocks = (res as { output: Array<{ text: string }> }).output;
    assert.match(blocks[0]!.text, /^Child agent '.+' run .* failed: /);
    assert.equal(JSON.parse(blocks[1]!.text).status, "failed");
    assert.equal(h.parks.length, 0);
  });

  it("cancel aborts the child and clears the park", async () => {
    const h = harness();
    const rt = new FakeToolRuntime(5);
    const parked = await runOnce(h.tool("delegate"), { prompt: "go" }, rt);
    rt.checkpoint = parked.checkpoint;
    await (h.tool("delegate") as unknown as { cancel: (a: never, api: never, c: never) => Promise<void> }).cancel(
      { prompt: "go" } as never, rt.api(), {} as never);
    assert.ok(h.calls.includes("abortRuns"));
    assert.ok(!h.calls.some(call => call.startsWith("cancelRun:")));
    assert.deepEqual(h.unparks, [5]);
  });

  it("a timeout aborts the child and returns an error result", async () => {
    const h = harness();
    const rt = new FakeToolRuntime();
    const res = await runParked(h.tool("delegate"), { prompt: "go", key: "slowpoke" }, rt, (_park, runtime) => {
      runtime.expire(ChildRunSettled, "run_child_1");
    });
    assert.equal((res as { isError?: boolean }).isError, true);
    assert.match(text(res), /Timed out waiting for child agent 'slowpoke'/);
    assert.ok(h.calls.includes("abortRuns"));
    assert.ok(!h.calls.some(call => call.startsWith("cancelRun:")));
    assert.deepEqual(h.unparks, [7]);
    assert.equal(h.releasedSlots.length, 1);
  });

  it("releases the delegate slot if fetchChildRun throws on wake (no 6h slot leak)", async () => {
    const h = harness({ failGetRun: true });
    const rt = new FakeToolRuntime(9);
    await assert.rejects(
      runParked(h.tool("delegate"), { prompt: "go", key: "broken-child" }, rt, (_park, runtime) => {
        runtime.deliver(ChildRunSettled, "run_child_1", { runId: "run_child_1", childAgentId: "x", status: "completed", at: 1 });
      }),
      /child DO unavailable/,
    );
    assert.equal(h.acquiredSlots.length, 1);
    assert.deepEqual(h.releasedSlots, h.acquiredSlots);
    assert.deepEqual(h.unparks, [9]);
  });
});

describe("wait_agent parks instead of polling", () => {
  async function spawned(h: ReturnType<typeof harness>) {
    const spawn = h.tool("spawn_agent");
    const out = JSON.parse(text(await runOnce(spawn, { prompt: "bg" }, new FakeToolRuntime(1))));
    h.calls.length = 0;
    return out as { id: string; runId: string };
  }

  it("send_message waits through getRun when an older child lacks waitForChildRun", async () => {
    const h = harness({ legacy: true });
    const child = await spawned(h);
    const answer = runOnce(h.tool("send_message"), { childId: child.id, prompt: "again", wait: true }, new FakeToolRuntime(2));
    await new Promise(resolve => setTimeout(resolve, 0));
    h.setRun({ id: child.runId, status: "completed", text: "follow-up" });
    assert.equal(JSON.parse(text(await answer)).text, "follow-up");
    assert.deepEqual(h.calls, ["startRun", "getRun:" + child.runId]);
  });

  it("send_message stops polling when an older child disappears", async () => {
    const h = harness({ legacy: true, failGetRun: true });
    const child = await spawned(h);
    await assert.rejects(
      runOnce(h.tool("send_message"), { childId: child.id, prompt: "again", wait: true }, new FakeToolRuntime(2)),
      /child DO unavailable/,
    );
    assert.deepEqual(h.calls, ["startRun", "getRun:" + child.runId]);
  });

  it("registers once, parks on the run's signal, and reads the record once on the signal", async () => {
    const h = harness();
    const child = await spawned(h);
    const rt = new FakeToolRuntime(21);
    const res = await runParked(h.tool("wait_agent"), { childId: child.id }, rt, (park, runtime) => {
      assert.deepEqual(park.signals, [ChildRunSettled.key("run_child_1")]);
      assert.equal(park.until, 1_000_000 + 30_000);
      h.setRun({ id: "run_child_1", status: "completed", text: "bg done", usage: { costUsd: 0 } });
      runtime.deliver(ChildRunSettled, "run_child_1", { runId: "run_child_1", childAgentId: "x", status: "completed", at: 1 });
    });
    assert.equal(JSON.parse(text(res)).text, "bg done");
    // Two reads in all (the first check, the record on the signal): never a 50 ms loop.
    assert.equal(h.calls.filter((c) => c.startsWith("getRun")).length, 2);
    assert.equal(h.calls.filter((c) => c.startsWith("watchChildRun")).length, 1);
    assert.deepEqual(h.unparks, [21]);
  });

  it("returns at once for a run that already settled, with no registration and no park", async () => {
    const h = harness();
    const child = await spawned(h);
    h.setRun({ id: "run_child_1", status: "completed", text: "ready", usage: { costUsd: 0 } });
    const rt = new FakeToolRuntime();
    const res = await runOnce(h.tool("wait_agent"), { childId: child.id }, rt);
    assert.equal(JSON.parse(text(res)).text, "ready");
    assert.equal(h.calls.filter((c) => c.startsWith("watchChildRun")).length, 0);
  });

  it("returns progress without collecting or aborting when no signal comes", async () => {
    const h = harness();
    const child = await spawned(h);
    h.setRun({ id: child.runId, status: "running", startedAt: 1_000_000 });
    const res = await runParked(h.tool("wait_agent"), { childId: child.id }, new FakeToolRuntime(), (park, runtime) => {
      runtime.clock = park.until!;
      runtime.expire(ChildRunSettled, child.runId);
    });
    assert.ok(!res.isError);
    assert.deepEqual(JSON.parse(text(res)), {
      childId: child.id, runId: child.runId, branch: "refs/heads/main", status: "running", timedOut: true, elapsedMs: 30_000,
    });
    assert.ok(!h.calls.some(call => call.startsWith("cancelRun:")));
    assert.ok(!h.calls.includes("abortRuns"));
    assert.deepEqual(h.unparks, [7]);
  });

  it("keeps a queued wait retryable across a deferred child update", async () => {
    const h = harness({ legacy: true });
    const child = await spawned(h);
    const entry = h.children.get(child.id)!;
    // Simulate an older handle with no stored branch.
    h.children.set(child.id, { id: child.id, childAgentId: entry.childAgentId, childAgentKey: entry.childAgentKey,
      status: entry.status, result: entry.result });
    h.setRun({ id: child.runId, status: "queued", queuedAt: 900_000 });
    const rt = new FakeToolRuntime();
    const args = { childId: child.id, runId: child.runId };
    const res = await runParked(h.tool("wait_agent"), args, rt, (park, runtime) => { runtime.clock = park.until!; });
    assert.ok(!res.isError);
    assert.deepEqual(JSON.parse(text(res)), {
      ...args, branch: "refs/heads/main", status: "queued", timedOut: true, elapsedMs: 130_000,
    });
    h.setRun({ id: child.runId, status: "completed", text: "done" });
    const done = JSON.parse(text(await runOnce(h.tool("wait_agent"), args, new FakeToolRuntime(8))));
    assert.equal(done.branch, "refs/heads/main");
    assert.equal(done.status, "completed");
    assert.equal(done.headCommit, undefined);
  });

  it("still rejects a child with no run to wait on", async () => {
    const h = harness();
    const child = await spawned(h);
    h.children.get(child.id)!.result = null;
    h.setRun({});
    const rt = new FakeToolRuntime();
    await assert.rejects(
      runParked(h.tool("wait_agent"), { childId: child.id }, rt, (_p, runtime) => runtime.expire(ChildRunSettled, "run_child_1")),
      new RegExp(`Timed out waiting for child agent '${child.id}'`),
    );
    assert.deepEqual(h.unparks, [7]);
  });
});

describe("delegate_slots durability & workflow slot delivery", () => {
  it("promoteWaitingDelegateSlots delivers taskId=0 slots via host.deliverWorkflowDelegateSlot and cleans closed slots", async () => {
    const rows = [
      { slot_id: "sub_wf_closed", task_id: 0, state: "waiting", created_at: 1, expires_at: Date.now() + 60_000 },
      { slot_id: "sub_wf_live", task_id: 0, state: "waiting", created_at: 2, expires_at: Date.now() + 60_000 },
    ];
    const fakeSql = {
      exec(query: string, ...args: unknown[]) {
        if (query.startsWith("DELETE FROM delegate_slots WHERE expires_at")) {
          return { toArray: () => [], one: () => ({}) };
        }
        if (query.startsWith("DELETE FROM delegate_slots WHERE slot_id = ?1")) {
          const idx = rows.findIndex((r) => r.slot_id === args[0]);
          if (idx >= 0) rows.splice(idx, 1);
          return { toArray: () => [], one: () => ({}) };
        }
        if (query.includes("COUNT(*) AS n FROM delegate_slots")) {
          const n = rows.filter((r) => r.state === "running" || r.state === "promoting").length;
          return { toArray: () => [{ n }], one: () => ({ n }) };
        }
        if (query.includes("SELECT slot_id, task_id FROM delegate_slots WHERE state = 'waiting'")) {
          const waiting = rows.filter((r) => r.state === "waiting");
          return { toArray: () => waiting, one: () => waiting[0] };
        }
        if (query.startsWith("UPDATE delegate_slots SET state = 'promoting'")) {
          const r = rows.find((x) => x.slot_id === args[0]);
          if (r) r.state = "promoting";
          return { toArray: () => [], one: () => ({}) };
        }
        if (query.startsWith("UPDATE delegate_slots SET state = 'running'")) {
          const r = rows.find((x) => x.slot_id === args[0] && x.state === "promoting");
          if (r) r.state = "running";
          return { toArray: () => [], one: () => ({}) };
        }
        return { toArray: () => [], one: () => ({}) };
      },
    };
    const delivered: string[] = [];
    const fakeEngine = {
      host: {
        ctx: { storage: { sql: fakeSql, transactionSync: <T>(fn: () => T) => fn() } },
        readConfigOrNull: () => ({ delegate: { maxParallel: 1 } }),
        scheduleNextAlarm: async () => {},
        deliverWorkflowDelegateSlot: async (slotId: string) => {
          delivered.push(slotId);
          return slotId === "sub_wf_closed" ? ("closed" as const) : ("delivered" as const);
        },
      },
    } as unknown as Parameters<typeof promoteWaitingDelegateSlots>[0];

    await promoteWaitingDelegateSlots(fakeEngine);
    assert.deepEqual(delivered, ["sub_wf_closed", "sub_wf_live"]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.slot_id, "sub_wf_live");
    assert.equal(rows[0]!.state, "running");
  });

  it("promoteWaitingDelegateSlots reverts to waiting and arms alarm if deliverSignal throws (Finding 3)", async () => {
    const rows = [
      { slot_id: "sub_wait_1", task_id: 42, state: "waiting", created_at: 1, expires_at: Date.now() + 60_000 },
    ];
    let alarmScheduled = 0;
    const fakeSql = {
      exec(query: string, ...args: unknown[]) {
        if (query.startsWith("DELETE FROM delegate_slots WHERE expires_at")) {
          return { toArray: () => [], one: () => ({}) };
        }
        if (query.includes("COUNT(*) AS n FROM delegate_slots")) {
          const n = rows.filter((r) => r.state === "running" || r.state === "promoting").length;
          return { toArray: () => [{ n }], one: () => ({ n }) };
        }
        if (query.includes("SELECT slot_id, task_id FROM delegate_slots WHERE state = 'waiting'")) {
          const waiting = rows.filter((r) => r.state === "waiting");
          return { toArray: () => waiting, one: () => waiting[0] };
        }
        if (query.startsWith("UPDATE delegate_slots SET state = 'promoting'")) {
          const r = rows.find((x) => x.slot_id === args[0]);
          if (r) r.state = "promoting";
          return { toArray: () => [], one: () => ({}) };
        }
        if (query.startsWith("UPDATE delegate_slots SET state = 'waiting'")) {
          const r = rows.find((x) => x.slot_id === args[0] && x.state === "promoting");
          if (r) r.state = "waiting";
          return { toArray: () => [], one: () => ({}) };
        }
        if (query.startsWith("UPDATE delegate_slots SET state = 'running'")) {
          const r = rows.find((x) => x.slot_id === args[0] && x.state === "promoting");
          if (r) r.state = "running";
          return { toArray: () => [], one: () => ({}) };
        }
        return { toArray: () => [], one: () => ({}) };
      },
    };
    let shouldFail = true;
    const fakeEngine = {
      host: {
        ctx: { storage: { sql: fakeSql, transactionSync: <T>(fn: () => T) => fn() } },
        readConfigOrNull: () => ({ delegate: { maxParallel: 2 } }),
        scheduleNextAlarm: async () => {
          alarmScheduled++;
        },
      },
      deliverSignal: async () => {
        if (shouldFail) throw new Error("transient harness open failure");
        return "delivered" as const;
      },
    } as unknown as Parameters<typeof promoteWaitingDelegateSlots>[0];

    await promoteWaitingDelegateSlots(fakeEngine);
    assert.equal(rows[0]!.state, "waiting", "failed delivery must revert promoting -> waiting instead of wedging running");
    assert.equal(alarmScheduled, 1, "failed delivery must schedule an alarm retry");

    shouldFail = false;
    await promoteWaitingDelegateSlots(fakeEngine);
    assert.equal(rows[0]!.state, "running", "subsequent alarm retry promotes slot cleanly to running");
  });
});
