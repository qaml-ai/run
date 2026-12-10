import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it, mock } from "node:test";
import type { AgentEventRecord, RunRecord } from "../worker/src/types.ts";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class WorkflowEntrypoint {} export class DurableObject {
            constructor(ctx, env) { this.ctx = ctx; this.env = env; }
          }
          export class WorkerEntrypoint {
            constructor(ctx, env) { this.ctx = ctx; this.env = env; }
          }
          export class RpcTarget {}
        `)}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

const {
  MAX_WAIT_SECONDS, compactRunEvents, parseTaskId, readRunEvents, resolveWaitMs, runTaskId, stillRunningFields,
  waitSecondsSchema,
} = await import("../worker/src/run-poll.ts");
const { followAgentRun, followAndSummarizeRun } = await import("../worker/src/hosted-mcp.ts");

const ev = (seq: number, type: string, data: Record<string, unknown> = {}): AgentEventRecord =>
  ({ seq, runId: "run_1", type, data, createdAt: seq });

describe("wait cap", () => {
  it("never waits longer than 45 s and keeps wait:true working", () => {
    assert.equal(MAX_WAIT_SECONDS, 45);
    assert.equal(resolveWaitMs({ wait: true }, 0), 45_000);
    assert.equal(resolveWaitMs({}, 45), 45_000);
    assert.equal(resolveWaitMs({ waitSeconds: 10 }, 45), 10_000);
    assert.equal(resolveWaitMs({ waitSeconds: 0, wait: true }, 45), 0);
    assert.equal(resolveWaitMs({ waitSeconds: 600 }, 45), 45_000, "clamped even if a schema is bypassed");
    assert.equal(resolveWaitMs({ wait: false, waitSeconds: 30 }, 45), 0, "wait:false never waits");
    assert.equal(resolveWaitMs({}, 0), 0);
    assert.equal(waitSecondsSchema.safeParse(45).success, true);
    assert.equal(waitSecondsSchema.safeParse(46).success, false);
    assert.equal(waitSecondsSchema.safeParse(-1).success, false);
  });

  it("followAgentRun stops at the deadline with the run still going (fake timers)", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    try {
      const running = { id: "run_1", status: "running", inputs: [] } as unknown as RunRecord;
      let getRunCalls = 0;
      const stub = {
        async getRun() { getRunCalls++; return running; },
        async fetch() { return new Response(null, { status: 404 }); },
      };
      const controller = new AbortController();
      const notifications: unknown[] = [];
      const extra = {
        requestId: 1, signal: controller.signal, _meta: { progressToken: "p1" },
        async sendNotification(n: Record<string, unknown>) { notifications.push(n); },
      };
      const box: { outcome?: Awaited<ReturnType<typeof followAgentRun>> } = {};
      void followAgentRun(stub as never, running, extra, { deadlineMs: 45_000 }).then((o) => { box.outcome = o; });
      const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
      await flush();
      for (let t = 0; t < 44_750; t += 250) {
        mock.timers.tick(250);
        await flush();
      }
      const current = () => box.outcome;
      assert.equal(current(), undefined, "still waiting before 45 s");
      assert.ok(notifications.length >= 2, "progress heartbeats keep flowing while waiting");
      mock.timers.tick(250);
      await flush();
      const outcome = current();
      assert.ok(outcome, "answered at 45 s");
      assert.equal(outcome.kind, "deadline");
      assert.equal(outcome.run.status, "running");
      assert.ok(getRunCalls > 1);
    } finally {
      mock.timers.reset();
    }
  });

  /** Runs followAgentRun under fake timers and reports when (in fake ms) it answered. */
  async function followWithFakeTimers(stub: Record<string, unknown>, deadlineMs: number, horizonMs: number) {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    try {
      const running = { id: "run_1", status: "running", inputs: [] } as unknown as RunRecord;
      const extra = { requestId: 1, signal: new AbortController().signal, async sendNotification() {} };
      const box: { outcome?: Awaited<ReturnType<typeof followAgentRun>>; at?: number } = {};
      let now = 0;
      void followAgentRun(stub as never, running, extra, { deadlineMs }).then((o) => { box.outcome = o; box.at = now; });
      const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
      await flush();
      while (now < horizonMs && !box.outcome) {
        mock.timers.tick(250);
        now += 250;
        await flush();
      }
      return box;
    } finally {
      mock.timers.reset();
    }
  }

  it("holds the cap when getRun is slower than the poll interval (polls coalesce)", async () => {
    let getRunCalls = 0;
    const stub = {
      getRun() {
        getRunCalls++;
        return new Promise((resolve) => setTimeout(() => resolve({ id: "run_1", status: "running", inputs: [] }), 2_000));
      },
      async fetch() { return new Response(null, { status: 404 }); },
    };
    const box = await followWithFakeTimers(stub, 45_000, 120_000);
    assert.ok(box.outcome, "answered");
    assert.equal(box.outcome.kind, "deadline");
    assert.ok(box.at! <= 47_000, `answered at ${box.at} ms, cap 45 s + 2 s last read`);
    assert.ok(getRunCalls <= 30, `polls coalesce: ${getRunCalls} reads in 45 s at 2 s each`);
  });

  it("holds the cap when getRun never answers", async () => {
    const stub = { getRun: () => new Promise(() => {}), async fetch() { return new Response(null, { status: 404 }); } };
    const box = await followWithFakeTimers(stub, 45_000, 120_000);
    assert.ok(box.outcome, "answered");
    assert.equal(box.outcome.kind, "deadline");
    assert.equal(box.outcome.run.status, "running", "last known run");
    assert.ok(box.at! <= 47_000, `answered at ${box.at} ms`);
  });

  it("holds the cap when the event socket never opens", async () => {
    const stub = {
      async getRun() { return { id: "run_1", status: "running", inputs: [] }; },
      fetch: () => new Promise(() => {}),
    };
    const box = await followWithFakeTimers(stub, 3_000, 60_000);
    assert.ok(box.outcome, "answered");
    assert.equal(box.outcome.kind, "deadline");
    assert.ok(box.at! <= 5_000, `answered at ${box.at} ms`);
  });

  it("a run that settles before the deadline returns settled", async () => {
    const done = { id: "run_1", status: "completed", inputs: [] } as unknown as RunRecord;
    const stub = { async getRun() { return done; }, async fetch() { return new Response(null, { status: 404 }); } };
    const extra = { requestId: 1, signal: new AbortController().signal, async sendNotification() {} };
    const outcome = await followAgentRun(stub as never, { ...done, status: "running" }, extra, { deadlineMs: 45_000 });
    assert.equal(outcome.kind, "settled");
  });

  it("still-running fields tell the caller where to poll", () => {
    const fields = stillRunningFields("my:agent", "run_abc", 45_000);
    assert.equal(fields.taskId, "run:my:agent:run_abc");
    assert.equal(fields.nextPollSeconds, 0);
    assert.match(fields.hint, /task_status/);
    assert.equal(stillRunningFields("a", "run_abc", 0).nextPollSeconds, 5);
  });
});

describe("task handles", () => {
  it("round-trips run handles, including agent keys with colons", () => {
    assert.deepEqual(parseTaskId(runTaskId("fix-42", "run_ab12")), { kind: "run", agentKey: "fix-42", runId: "run_ab12" });
    assert.deepEqual(parseTaskId(" run:team:bot:run_x "), { kind: "run", agentKey: "team:bot", runId: "run_x" });
    assert.deepEqual(parseTaskId("swarm:swm_1"), { kind: "swarm", swarmId: "swm_1" });
  });

  it("parses workflow handles like run handles (the workflow id after the last colon)", () => {
    assert.deepEqual(parseTaskId("workflow:workflow-host:wf_0123456789abcdef"), { kind: "workflow", agentKey: "workflow-host", workflowId: "wf_0123456789abcdef" });
    assert.deepEqual(parseTaskId("workflow:team:coder-a--b:wf_1"), { kind: "workflow", agentKey: "team:coder-a--b", workflowId: "wf_1" });
    for (const bad of ["workflow:", "workflow:a", "workflow::wf_1", "workflow:a:", "workflow:a:wf 1"]) {
      assert.throws(() => parseTaskId(bad), (err: { code?: string }) => err.code === "invalid_task_id", bad);
    }
  });

  for (const bad of [
    "", "run_x", "run:", "run:agent", "run::run_x", "run:agent:", "swarm:", "swarm:a:b", "job:1:2",
    "run:   :run_1", "run:a: run_1", "run: a:run_1", "swarm:a b",
  ]) {
    it(`rejects '${bad}' with 400 invalid_task_id`, () => {
      assert.throws(() => parseTaskId(bad), (err: { status?: number; code?: string; message?: string }) =>
        err.status === 400 && err.code === "invalid_task_id" && /run:<agentKey>:<runId>/.test(String(err.message)));
    });
  }
});

describe("event cursor", () => {
  it("resumes after the cursor and coalesces streamed text", () => {
    const events = [
      ev(1, "run_started"),
      ev(2, "text_delta", { delta: "Hel" }),
      ev(3, "text_delta", { delta: "lo" }),
      ev(4, "tool_call_start", { name: "bash", args: { command: "secret-looking" } }),
      ev(5, "thinking_start", { contentIndex: 0 }),
      ev(6, "tool_call_end", { name: "bash", ok: true, result: "x".repeat(10_000) }),
      ev(7, "run_completed", { text: "done" }),
    ];
    const all = compactRunEvents(events, 0);
    assert.deepEqual(all.newEvents, [
      { seq: 1, type: "run_started" },
      { seq: 3, type: "text", text: "Hello" },
      { seq: 4, type: "tool_call_start", tool: "bash" },
      { seq: 6, type: "tool_call_end", tool: "bash", ok: true },
      { seq: 7, type: "run_completed", text: "done" },
    ]);
    assert.equal(all.cursor, 7);
    assert.equal(all.moreEvents, false);

    const resumed = compactRunEvents(events, 4);
    assert.deepEqual(resumed.newEvents.map((e) => e.seq), [6, 7], "only events newer than the cursor");
    assert.equal(compactRunEvents(events, 7).newEvents.length, 0);
    assert.equal(compactRunEvents(events, 7).cursor, 7);
  });

  it("caps count and size, and the cursor stops at the last event returned", () => {
    const many = Array.from({ length: 120 }, (_, i) => ev(i + 1, "tool_call_start", { name: `tool_${i}` }));
    const page = compactRunEvents(many, 0);
    assert.equal(page.newEvents.length, 50);
    assert.equal(page.cursor, 50);
    assert.equal(page.moreEvents, true);
    const next = compactRunEvents(many, page.cursor);
    assert.equal(next.newEvents[0]!.seq, 51);

    const big = Array.from({ length: 50 }, (_, i) => ev(i + 1, "run_failed", { error: { message: "e".repeat(5_000) } }));
    // Text is cut to 300 chars, so at the defaults 50 events fit in 20 KB; a smaller byte cap shows the size limit.
    assert.ok(JSON.stringify(compactRunEvents(big, 0).newEvents).length <= 20_000);
    const sized = compactRunEvents(big, 0, { maxBytes: 2_000 });
    assert.ok(JSON.stringify(sized.newEvents).length <= 2_000);
    assert.ok(sized.newEvents.length > 0 && sized.newEvents.length < 50);
    assert.ok(sized.newEvents.every((e) => (e.text?.length ?? 0) <= 300));
    assert.equal(sized.moreEvents, true);
    assert.equal(sized.cursor, sized.newEvents.at(-1)!.seq);
  });

  it("measures UTF-8 bytes, not UTF-16 units", () => {
    const cjk = Array.from({ length: 50 }, (_, i) => ev(i + 1, "run_failed", { error: { message: "漢".repeat(400) } }));
    const page = compactRunEvents(cjk, 0);
    const bytes = new TextEncoder().encode(JSON.stringify(page.newEvents)).byteLength;
    assert.ok(bytes <= 20_000, `${bytes} UTF-8 bytes`);
    assert.ok(page.newEvents.length < 50, "multibyte text hits the byte cap before the count cap");
    assert.equal(page.moreEvents, true);
    assert.equal(page.cursor, page.newEvents.at(-1)!.seq);
  });

  it("always moves the cursor, even past one event bigger than the byte cap", () => {
    const events = [ev(5, "run_failed", { error: { message: "x".repeat(300) } }), ev(6, "run_started")];
    const page = compactRunEvents(events, 0, { maxBytes: 50 });
    assert.deepEqual(page.newEvents, [{ seq: 5, type: "run_failed" }]);
    assert.equal(page.cursor, 5);
    assert.equal(page.moreEvents, true);
    assert.deepEqual(compactRunEvents(events, page.cursor, { maxBytes: 50 }).newEvents, [{ seq: 6, type: "run_started" }]);
  });

  it("bounds tool names, keeps text whole across skipped events, and never splits a surrogate pair", () => {
    const [tool] = compactRunEvents([ev(1, "tool_call_start", { name: "t".repeat(5_000) })], 0).newEvents;
    assert.ok(tool!.tool!.length <= 100);
    const merged = compactRunEvents([
      ev(1, "text_delta", { delta: "Hel" }), ev(2, "thinking_start"), ev(3, "text_delta", { delta: "lo" }), ev(4, "thinking_start"),
    ], 0);
    assert.deepEqual(merged.newEvents, [{ seq: 4, type: "text", text: "Hello" }]);
    assert.equal(merged.cursor, 4);
    const emoji = compactRunEvents([ev(1, "text_delta", { delta: "a" + "😀".repeat(400) })], 0).newEvents[0]!.text!;
    assert.ok(emoji.startsWith("…"));
    assert.doesNotThrow(() => encodeURIComponent(emoji), "no lone surrogate");
    const head = compactRunEvents([ev(1, "run_failed", { error: { message: "😀".repeat(400) } })], 0).newEvents[0]!.text!;
    assert.doesNotThrow(() => encodeURIComponent(head), "no lone surrogate");
  });

  it("readRunEvents returns only the head cursor without one, and a page with one", async () => {
    const calls: unknown[] = [];
    const source = {
      async getEvents(opts?: { after?: number | "latest"; runId?: string | null }) {
        calls.push(opts);
        if (opts?.after === "latest") return { events: [], nextAfter: 9 };
        return { events: [ev(8, "tool_call_start", { name: "read" }), ev(9, "run_completed")].filter((e) => e.seq > Number(opts?.after)), nextAfter: 9 };
      },
    };
    assert.deepEqual(await readRunEvents(source, "run_1", undefined), { cursor: 9 });
    const page = await readRunEvents(source, "run_1", 8);
    assert.deepEqual(page.newEvents, [{ seq: 9, type: "run_completed" }]);
    assert.equal(page.cursor, 9);
    assert.deepEqual(calls, [{ after: "latest", runId: "run_1" }, { after: 8, runId: "run_1" }]);
  });
});

describe("batched follower runs (steered into another run)", () => {
  // A follower's own events never carry the turn: get_run/task_status must report the primary's run, events and cursor.
  const agent = { id: "agt_1", key: "steer-agent" };
  const follower = { id: "run_follower", status: "completed", inputs: [], batchedInto: "run_primary" } as unknown as RunRecord;
  const evFor = (runId: string, seq: number, type: string, data: Record<string, unknown> = {}): AgentEventRecord =>
    ({ seq, runId, type, data, createdAt: seq });
  function fakeStub(primaryStatus: string) {
    const primary = { id: "run_primary", status: primaryStatus, text: "primary reply", inputs: [], batchedInto: null };
    const eventsByRun: Record<string, AgentEventRecord[]> = {
      run_primary: [evFor("run_primary", 11, "tool_call_start", { name: "read" }), evFor("run_primary", 12, "tool_call_end", { name: "read", ok: true })],
      run_follower: [evFor("run_follower", 3, "tool_call_start", { name: "wrong" })],
    };
    const getRunIds: string[] = [];
    const getEventsRunIds: Array<string | null | undefined> = [];
    const stub = {
      async getRun(id: string) {
        getRunIds.push(id);
        if (id === "run_primary") return primary;
        if (id === "run_follower") return follower;
        throw new Error(`unexpected getRun ${id}`);
      },
      async getEvents(opts?: { after?: number | "latest"; runId?: string | null }) {
        getEventsRunIds.push(opts?.runId);
        const events = eventsByRun[opts?.runId ?? ""] ?? [];
        const nextAfter = events.at(-1)?.seq ?? 0;
        if (opts?.after === "latest") return { events: [], nextAfter };
        return { events: events.filter((e) => e.seq > Number(opts?.after)), nextAfter };
      },
      async fetch() { return new Response(null, { status: 404 }); },
    };
    return { stub, getRunIds, getEventsRunIds };
  }
  const extra = () => ({ requestId: 1, signal: new AbortController().signal, async sendNotification() {} });

  for (const waitMs of [0, 5_000]) {
    it(`waitMs ${waitMs}: returns the primary run's events, cursor and taskId`, async () => {
      const { stub, getRunIds, getEventsRunIds } = fakeStub("completed");
      const res = await followAndSummarizeRun(stub as never, agent, follower, waitMs, extra() as never, 10) as Record<string, any>;
      assert.equal(res.runId, "run_primary");
      assert.equal(res.status, "completed");
      assert.equal(res.text, "primary reply");
      assert.equal(res.taskId, runTaskId("steer-agent", "run_primary"));
      assert.deepEqual(res.newEvents, [{ seq: 11, type: "tool_call_start", tool: "read" }, { seq: 12, type: "tool_call_end", tool: "read", ok: true }]);
      assert.equal(res.cursor, 12);
      assert.ok(getRunIds.includes("run_primary"));
      assert.deepEqual(getEventsRunIds, ["run_primary"], "events are read from the primary only");

      const head = await followAndSummarizeRun(stub as never, agent, follower, waitMs, extra() as never) as Record<string, any>;
      assert.equal(head.cursor, 12, "without a cursor: the primary's head cursor");
      assert.equal(head.newEvents, undefined);
    });
  }

  it("waitMs 0 on a still-running primary points the next poll at the primary", async () => {
    const { stub, getEventsRunIds } = fakeStub("running");
    const res = await followAndSummarizeRun(stub as never, agent, follower, 0, extra() as never, 10) as Record<string, any>;
    assert.equal(res.runId, "run_primary");
    assert.equal(res.status, "running");
    assert.equal(res.taskId, runTaskId("steer-agent", "run_primary"));
    assert.equal(res.cursor, 12);
    assert.equal(res.nextPollSeconds, 5);
    assert.deepEqual(getEventsRunIds, ["run_primary"]);
  });
});
