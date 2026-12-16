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
  MAX_RUN_REPLY_BYTES, MAX_WAIT_SECONDS, RUN_REPLY_REST, boundRunReply, compactRunEvents, parseTaskId, readRunEvents,
  resolveWaitMs, runTaskId, stillRunningFields, waitSecondsSchema,
} = await import("../worker/src/run-poll.ts");
const {
  MAX_FILES_CHANGED_LISTED, boundFilesChanged, isNoisePath,
} = await import("../worker/src/lib/files-changed.ts");
const { publicRunRecord } = await import("../worker/src/lib/redact.ts");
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
  it("replaces MCP progress immediately, including a reset inside the one-second throttle", async () => {
    const run = { id: "run_1", status: "running", inputs: [] } as unknown as RunRecord;
    const frames = [
      ev(1, "text_delta", { delta: "old" }), ev(2, "text_reset", { text: "" }),
      ev(3, "text_delta", { delta: "draft" }), ev(4, "text_reset", { text: "kept " }),
      ev(5, "text_delta", { delta: "reply" }), ev(6, "run_completed"),
    ];
    const socket = {
      accept() {}, close() {},
      addEventListener(name: string, callback: (frame: { data: string }) => void) {
        if (name !== "message") return;
        for (const event of frames) callback({ data: JSON.stringify({ type: "event", runId: run.id, event }) });
      },
    };
    let reads = 0;
    const stub = {
      async getRun() { return ++reads === 1 ? run : { ...run, status: "completed" }; },
      async fetch() { return { status: 101, webSocket: socket }; },
    };
    const messages: string[] = [];
    const result = await followAgentRun(stub as never, run, {
      requestId: 1, signal: new AbortController().signal, _meta: { progressToken: "p1" },
      async sendNotification(n) { messages.push((n.params as { message: string }).message); },
    });
    assert.equal(result.kind, "settled");
    assert.deepEqual(messages, ["old", "Working…", "draft", "kept ", "kept reply"]);
  });

  it("polls replace stale previews across tools and cursors, retaining even an empty reset", () => {
    const events = [
      ev(1, "text_delta", { delta: "old" }), ev(2, "tool_call_start", { name: "bash" }),
      ev(3, "text_delta", { delta: "draft" }), ev(4, "text_reset", { text: "kept " }),
      ev(5, "text_delta", { delta: "reply" }),
    ];
    const replacement = { seq: 5, type: "text_reset", text: "kept reply" };
    assert.deepEqual(compactRunEvents(events, 0).newEvents, [
      { seq: 2, type: "tool_call_start", tool: "bash" }, replacement,
    ]);
    assert.deepEqual(compactRunEvents(events, 3).newEvents, [replacement]);
    assert.deepEqual(compactRunEvents(events, 4).newEvents, [{ seq: 5, type: "text", text: "reply" }]);
    assert.deepEqual(compactRunEvents([ev(6, "text_reset", { text: "" })], 5).newEvents,
      [{ seq: 6, type: "text_reset", text: "" }]);
  });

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

describe("bounded run replies (task_status, get_run, REST run reads)", () => {
  // The dogfood case: a worker ran pnpm install in a fresh clone; filesChanged held every store file.
  const pnpmRunFiles = (): string[] => {
    const files: string[] = [];
    for (let i = 0; i < 60; i++) files.push(`nanoid-work/src/file-${i}.js`);
    for (let i = 0; i < 300; i++) files.push(`nanoid-work/.git/objects/${String(i).padStart(2, "0")}/abcdef${i}`);
    for (let i = 0; i < 400; i++) files.push(`nanoid-work/node_modules/pkg-${i}/index.js`);
    while (files.length < 5_000) {
      files.push(`.local/share/pnpm/store/v10/files/${(files.length % 256).toString(16)}/${"f".repeat(120)}${files.length}-index.json`);
    }
    return files;
  };
  const agent = { id: "agt_1", key: "pnpm-worker" };
  const settled = (over: Partial<RunRecord> = {}) => ({
    id: "run_1", agentId: "agt_1", status: "completed", text: "done", output: null, inputs: [], toolCalls: [],
    filesChanged: [], usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 }, error: null, batchedInto: null,
    ...over,
  }) as unknown as RunRecord;
  const stubFor = (run: RunRecord, events: AgentEventRecord[] = []) => ({
    async getRun() { return run; },
    async getEvents(opts?: { after?: number | "latest" }) {
      const nextAfter = events.at(-1)?.seq ?? 0;
      if (opts?.after === "latest") return { events: [], nextAfter };
      return { events: events.filter((e) => e.seq > Number(opts?.after)), nextAfter };
    },
    async fetch() { return new Response(null, { status: 404 }); },
  });
  const extra = () => ({ requestId: 1, signal: new AbortController().signal, async sendNotification() {} });
  // What Hosted MCP sends (hosted-mcp.ts cappedResultText).
  const sent = (reply: unknown) => JSON.stringify(reply, null, 2);
  const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

  it("noise directories are left out of the list but counted", () => {
    for (const p of [
      "app/node_modules/x/index.js", "repo/.git/HEAD", ".cache/pip/x", ".npm/_cacache/x", ".pnpm-store/v3/x",
      ".pnpm/pkg@1.0/x", ".local/share/pnpm/store/v10/files/00/x", ".local/state/pnpm/x", ".local/share/uv/python/x",
      "pkg/__pycache__/a.pyc", ".venv/lib/python3.12/site-packages/x.py", "/home/user/.yarn/cache/x.zip",
      ".yarn/berry/x", ".yarn/unplugged/pkg/index.js", ".cargo/registry/x", "go/pkg/mod/x", ".bun/install/cache/x", ".bun/cache/x",
      ".nuget/packages/x", ".pub-cache/hosted/x", "./app/node_modules/y",
    ]) assert.equal(isNoisePath(p), true, p);
    for (const p of [
      "src/index.ts", "pnpm/notes.md", "src/cache/lru.ts", "docs/.gitignore", "share/pnpm/x", "mod/go.mod",
      ".yarnrc.yml", ".yarn/releases/yarn-4.cjs", ".yarn/patches/x.patch", ".npmrc", ".bunfig.toml",
    ]) {
      assert.equal(isNoisePath(p), false, p);
    }
    const bounded = boundFilesChanged(pnpmRunFiles());
    assert.equal(bounded.filesChangedCount, 5_000);
    assert.equal(bounded.filesChangedHidden, 5_000 - 60);
    assert.equal(bounded.filesChanged.length, MAX_FILES_CHANGED_LISTED);
    assert.deepEqual(bounded.filesChanged, pnpmRunFiles().slice(0, 50), "the run's own files, in write order");
    assert.equal(bounded.filesChangedTruncated, true);
  });

  for (const waitMs of [0, 5_000]) {
    it(`a run with 5,000 changed files, a long reply and many tool calls stays under the cap (waitMs ${waitMs})`, async () => {
      const run = settled({
        text: "x".repeat(150_000),
        output: { rows: Array.from({ length: 2_000 }, (_, i) => ({ i, note: "y".repeat(20) })) },
        toolCalls: Array.from({ length: 1_000 }, (_, i) => ({ id: `call_${i}`, name: "bash", ok: true })),
        filesChanged: pnpmRunFiles(),
      });
      const events = Array.from({ length: 40 }, (_, i) => ev(i + 1, "tool_call_end", { name: "bash", ok: true }));
      const reply = await followAndSummarizeRun(stubFor(run, events) as never, agent, run, waitMs, extra() as never, 0) as Record<string, any>;
      const text = sent(reply);
      assert.ok(bytes(text) <= MAX_RUN_REPLY_BYTES, `reply is ${bytes(text)} bytes`);
      assert.deepEqual(Object.keys(reply).slice(0, 3), ["taskId", "status", "cursor"], "task id, status and cursor first");
      assert.ok(text.indexOf('"cursor"') < text.indexOf('"text"') && text.indexOf('"cursor"') < text.indexOf('"filesChanged"'));
      assert.equal(reply.taskId, runTaskId("pnpm-worker", "run_1"));
      assert.equal(reply.status, "completed");
      assert.equal(reply.cursor, 40);
      assert.equal(reply.newEvents.length, 40, "events fit and are kept");
      assert.equal(reply.filesChangedCount, 5_000);
      assert.equal(reply.filesChangedHidden, 4_940);
      assert.equal(reply.filesChangedTruncated, true);
      assert.ok(reply.filesChanged.every((p: string) => !isNoisePath(p)));
      assert.deepEqual(reply.usage, run.usage);
      assert.match(reply.truncated.text, /^kept the first \d+ of 150000 characters; get_history/);
      assert.ok(reply.text.length < 150_000 && reply.text.endsWith("…"));
      assert.ok(Object.keys(reply.truncated).length > 0);
      // Even a client that cuts the reply at 1 KB still has the cursor and status.
      assert.match(text.slice(0, 1_000), /"cursor": 40/);
    });
  }

  it("the pnpm run alone (no long text): 50 of its 60 own files listed, the reply itself not shortened", async () => {
    const run = settled({ filesChanged: pnpmRunFiles() });
    const reply = await followAndSummarizeRun(stubFor(run) as never, agent, run, 0, extra() as never) as Record<string, any>;
    assert.ok(bytes(sent(reply)) < 10_000);
    assert.equal(reply.truncated, undefined);
    assert.equal(reply.filesChanged.length, 50);
    assert.equal(reply.filesChangedTruncated, true, "60 files outside caches, 50 listed");
  });

  it("a cache-heavy run with few files of its own lists them all, not truncated", async () => {
    const own = Array.from({ length: 12 }, (_, i) => `repo/src/f${i}.ts`);
    const store = Array.from({ length: 4_900 }, (_, i) => `.local/share/pnpm/store/v10/files/${i % 256}/${i}-index.json`);
    const run = settled({ filesChanged: [...store.slice(0, 2_000), ...own, ...store.slice(2_000)] });
    const reply = await followAndSummarizeRun(stubFor(run) as never, agent, run, 0, extra() as never) as Record<string, any>;
    assert.deepEqual(reply.filesChanged, own);
    assert.equal(reply.filesChangedCount, 4_912);
    assert.equal(reply.filesChangedSource, "sandbox_writes");
    assert.equal(reply.filesChangedHidden, 4_900);
    assert.equal(reply.filesChangedTruncated, false);
    assert.equal(reply.truncated, undefined);
    assert.deepEqual(boundFilesChanged(reply.filesChanged), { filesChangedSource: "sandbox_writes", filesChanged: own, filesChangedCount: 12, filesChangedHidden: 0, filesChangedTruncated: false });
    const once = publicRunRecord(run);
    assert.deepEqual(publicRunRecord(once), once, "bounding twice changes nothing");
  });

  it("a tool's own fields (delegate_task) are added from the full run and stay inside the cap", async () => {
    const run = settled({
      text: "r".repeat(120_000),
      output: { prUrl: "https://github.com/acme/app/pull/7", summary: "s".repeat(1_500), testsPassed: true, log: "l".repeat(80_000) },
      filesChanged: pnpmRunFiles(),
    });
    const reply = await followAndSummarizeRun(stubFor(run) as never, agent, run, 0, extra() as never, undefined, {
      extend: (r) => ({ prUrl: (r.output as { prUrl: string }).prUrl, testsPassed: true, done: true, repo: "acme/app", budgetUsd: 5 }),
    }) as Record<string, any>;
    assert.ok(bytes(sent(reply)) <= MAX_RUN_REPLY_BYTES, `reply is ${bytes(sent(reply))} bytes`);
    assert.equal(reply.prUrl, "https://github.com/acme/app/pull/7", "read from the output before it was left out");
    assert.equal(reply.testsPassed, true);
    assert.match(reply.truncated.output, /left out/);
    assert.deepEqual(Object.keys(reply).slice(0, 3), ["taskId", "status", "cursor"]);
  });

  it("start_agent's { agent, run } is measured whole: the nested reply fits the cap with the agent and indentation", async () => {
    const run = settled({ text: "t".repeat(150_000), filesChanged: pnpmRunFiles() });
    const agentView = { id: "agt_1", key: "pnpm-worker", model: "openai/gpt-x", instructions: "i".repeat(3_000) };
    const wrap = (r: Record<string, unknown>) => ({ agent: agentView, run: r });
    const nested = await followAndSummarizeRun(stubFor(run) as never, agent, run, 0, extra() as never, undefined, { wrap });
    assert.ok(bytes(sent(wrap(nested))) <= MAX_RUN_REPLY_BYTES, `reply is ${bytes(sent(wrap(nested)))} bytes`);
    assert.equal(nested.taskId, runTaskId("pnpm-worker", "run_1"));
    assert.match((nested.truncated as Record<string, string>).text, /kept the first/);
  });

  it("a string error and an error with large extra properties are clipped; counts come before the error", () => {
    const fromString = boundRunReply({ taskId: "run:a:r", status: "failed", cursor: 1, error: "e".repeat(60_000), filesChangedCount: 3 });
    assert.ok((fromString.error as string).length <= 2_000);
    assert.ok(Object.keys(fromString).indexOf("filesChangedCount") < Object.keys(fromString).indexOf("error"));
    const fromObject = boundRunReply({
      taskId: "run:a:r", status: "failed", cursor: 1,
      error: { code: "boom", message: "m".repeat(9_000), providerError: "rate_limited", stack: "s".repeat(60_000) },
    });
    assert.deepEqual(Object.keys(fromObject.error as object), ["code", "message", "providerError"]);
    assert.ok(bytes(sent(fromObject)) < 3_000);
    const small = { code: "x", message: "short" };
    assert.equal(boundRunReply({ status: "failed", error: small }).error, small, "a small error is kept as it was");
  });

  it("a shortened response page resumes at the first omitted response and keeps whole-run totals", () => {
    const responses = Array.from({ length: 50 }, (_, i) => ({ index: 50 + i, model: "m".repeat(190) }));
    const totals = { inputTokens: 100, reconciles: true };
    const reply = boundRunReply({ responses, totals, nextResponseOffset: 100, cursor: 10 }, 2_000);
    const kept = reply.responses as typeof responses;
    assert.ok(kept.length > 0 && kept.length < responses.length);
    assert.deepEqual(kept, responses.slice(0, kept.length));
    assert.equal(reply.nextResponseOffset, responses[kept.length].index);
    assert.equal(reply.cursor, 10);
    assert.deepEqual(reply.totals, totals);
    assert.ok(bytes(sent(reply)) <= 2_000);
  });

  it("a single oversized event is cut to its seq and type", () => {
    const reply = boundRunReply({ taskId: "run:a:r", status: "running", cursor: 9, newEvents: [{ seq: 9, type: "text", text: "x".repeat(5_000) }] }, 1_000);
    assert.deepEqual(reply.newEvents, [{ seq: 9, type: "text" }]);
    assert.equal(reply.cursor, 9);
    assert.ok(bytes(sent(reply)) <= 1_000);
  });

  it("labels sandbox writes including Git metadata on coding task polls", async () => {
    const run = settled({ filesChanged: ["repo/.git/index", "repo/.git/HEAD", "repo/README.md"] });
    const reply = await followAndSummarizeRun(stubFor(run) as never, agent, run, 0, extra() as never) as Record<string, unknown>;
    assert.equal(reply.filesChangedSource, "sandbox_writes");
    assert.equal(reply.filesChangedCount, 3);
    assert.equal(reply.filesChangedHidden, 2);
    assert.deepEqual(reply.filesChanged, ["repo/README.md"]);
  });

  it("a normal small run is unchanged", async () => {
    const run = settled({
      text: "Fixed the bug.", output: { ok: true }, toolCalls: [{ id: "c1", name: "bash", ok: true }],
      filesChanged: ["src/a.ts", "src/b.ts"],
    });
    const reply = await followAndSummarizeRun(stubFor(run, [ev(1, "tool_call_end", { name: "bash", ok: true })]) as never,
      agent, run, 0, extra() as never, 0) as Record<string, any>;
    assert.equal(reply.text, "Fixed the bug.");
    assert.deepEqual(reply.output, { ok: true });
    assert.deepEqual(reply.toolCalls, [{ id: "c1", name: "bash", ok: true }]);
    assert.deepEqual(reply.filesChanged, ["src/a.ts", "src/b.ts"]);
    assert.equal(reply.filesChangedCount, 2);
    assert.equal(reply.filesChangedHidden, 0);
    assert.equal(reply.filesChangedTruncated, false);
    assert.equal(reply.truncated, undefined);
    assert.equal(reply.cursor, 1);

    const rest = publicRunRecord(run) as RunRecord & Record<string, unknown>;
    assert.deepEqual(rest.filesChanged, ["src/a.ts", "src/b.ts"]);
    assert.equal(rest.text, "Fixed the bug.");
    assert.equal(rest.filesChangedCount, 2);
    assert.equal(rest.filesChangedSource, "sandbox_writes");
  });

  it("REST run reads keep filesChanged an array of strings, bounded, with the count fields", () => {
    const rest = publicRunRecord(settled({ filesChanged: pnpmRunFiles() })) as RunRecord & Record<string, unknown>;
    assert.ok(Array.isArray(rest.filesChanged) && rest.filesChanged.every((p) => typeof p === "string"));
    assert.equal(rest.filesChanged.length, 50);
    assert.equal(rest.filesChangedCount, 5_000);
    assert.equal(rest.filesChangedHidden, 4_940);
    assert.equal(rest.filesChangedTruncated, true);
  });

  it("shortening newEvents moves the cursor back to the last event kept, so the next poll skips nothing", () => {
    const newEvents = Array.from({ length: 50 }, (_, i) => ({ seq: 100 + i * 2, type: "text", text: "z".repeat(290) }));
    const reply = boundRunReply({ status: "running", taskId: "run:a:run_1", cursor: 199, newEvents, text: "t" }, 4_000);
    assert.ok(bytes(sent(reply)) <= 4_000);
    const kept = reply.newEvents as Array<{ seq: number }>;
    assert.ok(kept.length >= 1 && kept.length < 50);
    assert.equal(reply.cursor, kept.at(-1)!.seq);
    assert.equal(reply.moreEvents, true);
    assert.match((reply.truncated as Record<string, string>).newEvents, /poll again with the returned cursor/);
  });

  it("a long error message and pending inputs are bounded too", () => {
    const reply = boundRunReply({
      taskId: "run:a:run_1", status: "input_required", cursor: 3,
      error: { code: "x", message: "e".repeat(50_000) },
      inputs: Array.from({ length: 20 }, (_, i) => ({ id: `inp_${i}`, prompt: { args: "a".repeat(10_000) } })),
    });
    assert.ok(bytes(sent(reply)) <= MAX_RUN_REPLY_BYTES);
    assert.ok((reply.error as { message: string }).message.length <= 2_000);
    assert.match((reply.truncated as Record<string, string>).inputs, /list_inputs/);
  });

  it("boundRunReply bounds a task_item reply under 40 KB with taskId/index/status first and pnpm noise hidden", () => {
    const itemRest = "GET /v2/swarms/swm_1/items/3 returns the full item";
    const reply = boundRunReply(
      {
        taskId: "swarm:swm_1",
        index: 3, status: "completed", metadata: null, agentId: "agt_3", agentKey: "w-3", runId: "run_3",
        text: "x".repeat(80_000), output: { huge: "y".repeat(60_000) }, summary: "ok",
        usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01, vmMs: 0, agentMs: 5 },
        costUsd: 0.01, branch: null, ...boundFilesChanged(pnpmRunFiles()), error: null, startedAt: 1, endedAt: 2,
      },
      MAX_RUN_REPLY_BYTES,
      undefined,
      { ...RUN_REPLY_REST, text: itemRest, output: itemRest },
    );
    assert.ok(bytes(sent(reply)) <= MAX_RUN_REPLY_BYTES);
    assert.deepEqual(Object.keys(reply).slice(0, 3), ["taskId", "index", "status"]);
    assert.equal(reply.filesChangedCount, 5_000);
    assert.equal(reply.filesChangedHidden, 4_940);
    assert.equal(reply.filesChangedTruncated, true);
    assert.ok((reply.filesChanged as string[]).every((p) => !isNoisePath(p)));
    assert.match((reply.truncated as Record<string, string>).text, /GET \/v2\/swarms\/swm_1\/items\/3/);
  });
});
