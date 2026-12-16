/**
 * The OpenAI Agents facade's session event stream (`worker/src/compat/openai/stream.ts`) against a scripted agent:
 * the final answer and the session's idle status go out in the rebuild that first sees them, never behind the
 * facade's own bookkeeping (recording an ended turn's cost in the session document, a TenantDO write).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ItemBuilder, renderSubagent, type ChildAgentRow, type HistoryMessage } from "../worker/src/compat/openai/mapping.ts";
import { sessionEventStream, type StreamDeps, type StreamState } from "../worker/src/compat/openai/stream.ts";
import type { RunRecord } from "../worker/src/types.ts";

const RUN = "run_827bedb14f37d7a5";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Reads SSE frames from `body` until `until` matches one; returns every frame's `type` so far. */
async function readFrames(reader: ReadableStreamDefaultReader<Uint8Array>, seen: string[], until: (type: string) => boolean): Promise<void> {
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += decoder.decode(value, { stream: true });
    let at: number;
    while ((at = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, at);
      buf = buf.slice(at + 2);
      const data = chunk.split("\n").find((l) => l.startsWith("data: "))?.slice(6);
      if (!data) continue;
      const type = data === "[DONE]" ? "[DONE]" : String((JSON.parse(data) as { type?: string }).type);
      seen.push(type);
      if (until(type)) return;
    }
  }
}

describe("OpenAI Agents stream: the final answer and idle go out before bookkeeping", () => {
  it("sends the answer, turn.completed and agent.session.idle while the session's cost record is still being written", async () => {
    let state: StreamState = { runs: [], pending: [], activeRunId: null };
    let history: HistoryMessage[] = [];
    const settles: Array<{ state: StreamState; done: ReturnType<typeof deferred> }> = [];
    const deps: StreamDeps = {
      sessionId: "sess_1",
      facadeAgentId: "agent_1",
      newBuilder: (turnOf) => new ItemBuilder(new Set(), new Set(), { turnOf }),
      connect: async () => null,
      readState: async () => structuredClone(state),
      readHistory: async ({ after, before }) => ({
        messages: history.filter((m) => (after === undefined || m.seq > after) && (before === undefined || m.seq < before)),
      }),
      renderSession: (s) => ({ id: "sess_1", object: "agent.session", status: s.runs.some((r) => r.status === "running") ? "in_progress" : "idle" }),
      // The first settle (the baseline) returns at once; the one after the turn ends is held until the test lets go.
      settle: (s) => {
        const done = deferred();
        if (settles.length === 0) done.resolve();
        settles.push({ state: s, done });
        return done.promise;
      },
    };
    const controller = new AbortController();
    const res = await sessionEventStream(deps, {
      signal: controller.signal,
      endWhenIdle: true,
      maxMs: 10_000,
      // The turn runs and finishes before the stream's first rebuild: one rebuild sees all of it.
      start: async () => {
        history = [
          { seq: 1, runId: RUN, role: "user", content: { text: "Analyse the catalog." }, createdAt: 1_000 },
          { seq: 2, runId: RUN, role: "assistant", content: { text: "```json\n{}\n```" }, createdAt: 2_000 },
        ];
        state = {
          runs: [{ id: RUN, startedAt: 1_000, endedAt: 2_000, status: "completed", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01, vmMs: 0 }, toolCalls: [], error: null } as unknown as RunRecord],
          pending: [],
          activeRunId: null,
        };
      },
    });
    const reader = res.body!.getReader();
    const types: string[] = [];
    await readFrames(reader, types, (t) => t === "agent.session.idle");
    assert.equal(settles.length, 2, "the ended turn's bookkeeping started");
    assert.deepEqual(
      types.filter((t) => t !== "agent.session.turn.content_part.done" && t !== "agent.session.turn.output_text.done"),
      [
        "agent.session.turn.created",
        // First seen already completed: it went through in_progress.
        "agent.session.turn.in_progress",
        // The user's message: an input item, added only (turn.item.done carries output items).
        "agent.session.turn.item.added",
        // The answer, first seen in the history: it still streams its text.
        "agent.session.turn.item.added",
        "agent.session.turn.content_part.added",
        "agent.session.turn.output_text.delta",
        "agent.session.turn.item.done",
        "agent.session.turn.completed",
        "agent.session.idle",
      ],
      "the answer, the turn's end and the idle status went out before the cost record was written",
    );
    // The stream ends only once the bookkeeping is done.
    settles[1]!.done.resolve();
    await readFrames(reader, types, (t) => t === "[DONE]");
    assert.equal(types.at(-1), "[DONE]");
    controller.abort();
  });
});

/** Reads SSE frames from `body` until `until` matches one; returns each frame's JSON (`[DONE]` as `{ type }`). */
async function readEvents(reader: ReadableStreamDefaultReader<Uint8Array>, seen: Array<Record<string, any>>, until: (ev: Record<string, any>) => boolean): Promise<void> {
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += decoder.decode(value, { stream: true });
    let at: number;
    while ((at = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, at);
      buf = buf.slice(at + 2);
      const data = chunk.split("\n").find((l) => l.startsWith("data: "))?.slice(6);
      if (!data) continue;
      const ev = data === "[DONE]" ? { type: "[DONE]" } : (JSON.parse(data) as Record<string, any>);
      seen.push(ev);
      if (until(ev)) return;
    }
  }
}

const run = (id: string, startedAt: number, endedAt: number | null, status: string, extra: Record<string, unknown> = {}) =>
  ({ id, startedAt, endedAt, status, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0, vmMs: 0 }, toolCalls: [], error: null, ...extra }) as unknown as RunRecord;

/** A session agent that delegates to one child, scripted: what the stream reads from each, changed by the test. */
function delegatingSession() {
  const root = { runs: [] as RunRecord[], history: [] as HistoryMessage[] };
  const child = { runs: [] as RunRecord[], history: [] as HistoryMessage[] };
  const rows: ChildAgentRow[] = [];
  const page = (h: HistoryMessage[], { after, before, limit }: { after?: number; before?: number; limit: number }) => {
    const all = h.filter((m) => (after === undefined || m.seq > after) && (before === undefined || m.seq < before));
    return { messages: before !== undefined ? all.slice(-limit) : all.slice(0, limit) };
  };
  let childReads = 0;
  const deps: StreamDeps = {
    sessionId: "sess_1",
    facadeAgentId: "agent_1",
    newBuilder: (turnOf) => new ItemBuilder(new Set(), new Set(), { rootAgentId: "agent_1", delegation: true, turnOf }),
    connect: async () => null,
    readState: async () => ({ runs: structuredClone(root.runs), pending: [], activeRunId: null }),
    readHistory: async (opts) => page(root.history, opts),
    renderSession: (s) => ({ id: "sess_1", object: "agent.session", status: s.runs.some((r) => r.status === "running" || r.status === "queued") ? "in_progress" : "idle" }),
    settle: async () => {},
    subagents: {
      list: async () => structuredClone(rows),
      open: () => ({
        connect: async () => null,
        readRuns: async () => {
          childReads++;
          return structuredClone(child.runs);
        },
        readHistory: async (opts) => page(child.history, opts),
      }),
      render: (row, first) => renderSubagent(row, "sess_1", "agent_1", first),
    },
  };
  return { root, child, rows, deps, childReads: () => childReads };
}

const ROOT_RUN = "run_root0000000001";
const CHILD_RUN = "run_child000000001";
const STEER_RUN = "run_child000000002";
const SUB = "sub_abc123";

describe("OpenAI Agents stream: subagents", () => {
  it("announces the subagent and streams its own turn, in time order with the session agent's items", async () => {
    const s = delegatingSession();
    const controller = new AbortController();
    const res = await sessionEventStream(s.deps, {
      signal: controller.signal,
      endWhenIdle: true,
      maxMs: 10_000,
      // The whole delegation happens before the stream's first re-read: one re-read places it all in time order.
      start: async () => {
        s.root.history = [
          { seq: 1, runId: ROOT_RUN, role: "user", content: { text: "Delegate." }, createdAt: 1_000 },
          { seq: 2, runId: ROOT_RUN, role: "assistant", content: { text: "", toolCalls: [{ id: "c1", name: "delegate", args: { prompt: "uppercase red" } }] }, createdAt: 2_000 },
          { seq: 3, runId: ROOT_RUN, role: "tool", content: { toolCallId: "c1", toolName: "delegate", text: JSON.stringify({ id: SUB, childAgentId: "agt_child", runId: CHILD_RUN, status: "completed", text: "RED" }) }, createdAt: 3_000 },
          { seq: 4, runId: ROOT_RUN, role: "assistant", content: { text: "red -> RED" }, createdAt: 3_100 },
        ];
        s.root.runs = [run(ROOT_RUN, 1_000, 3_200, "completed")];
        s.rows.push({ id: SUB, childAgentId: "agt_child", childAgentKey: "k__sub", parentRunId: ROOT_RUN, status: "completed", result: null });
        s.child.history = [
          { seq: 1, runId: CHILD_RUN, role: "user", content: { text: "uppercase red" }, createdAt: 2_100 },
          // A message steered into the child's running turn: its own run, folded into that turn.
          { seq: 2, runId: STEER_RUN, role: "user", content: { text: "only the word" }, createdAt: 2_150 },
          { seq: 3, runId: CHILD_RUN, role: "assistant", content: { text: "RED" }, createdAt: 2_200 },
        ];
        s.child.runs = [run(CHILD_RUN, 2_050, 2_300, "completed"), run(STEER_RUN, 2_150, 2_300, "completed", { batchedInto: CHILD_RUN })];
      },
    });
    const reader = res.body!.getReader();
    const events: Array<Record<string, any>> = [];
    await readEvents(reader, events, (ev) => ev.type === "[DONE]");
    controller.abort();
    const brief = events.map((ev) => {
      const turn = ev.turn_id ?? ev.item?.turn_id ?? null;
      return [ev.type, ev.item?.type ?? ev.subagent?.object ?? null, turn];
    });
    assert.deepEqual(brief, [
      ["agent.session.turn.created", null, ROOT_RUN],
      ["agent.session.turn.in_progress", null, ROOT_RUN],
      // Input items (the user's message, another agent's message) are added only; turn.item.done is for output items.
      ["agent.session.turn.item.added", "message", ROOT_RUN],
      ["agent.session.turn.item.added", "create_subagent_call", ROOT_RUN],
      ["agent.session.subagent.created", "agent.session.subagent", null],
      ["agent.session.turn.created", null, CHILD_RUN],
      ["agent.session.turn.in_progress", null, CHILD_RUN],
      ["agent.session.turn.item.added", "message", CHILD_RUN],
      // The steered message is an item of the turn it joined; its run has no turn events.
      ["agent.session.turn.item.added", "message", CHILD_RUN],
      ["agent.session.turn.item.added", "message", CHILD_RUN],
      // Its answer, first seen in the history, streams its text.
      ["agent.session.turn.content_part.added", null, CHILD_RUN],
      ["agent.session.turn.output_text.delta", null, CHILD_RUN],
      ["agent.session.turn.output_text.done", null, CHILD_RUN],
      ["agent.session.turn.content_part.done", null, CHILD_RUN],
      ["agent.session.turn.item.done", "message", CHILD_RUN],
      ["agent.session.turn.completed", null, CHILD_RUN],
      // The answer comes back to the session agent after the subagent's turn ended.
      ["agent.session.turn.item.added", "agent_message", ROOT_RUN],
      ["agent.session.turn.item.added", "agent_message", ROOT_RUN],
      ["agent.session.turn.item.done", "create_subagent_call", ROOT_RUN],
      ["agent.session.turn.item.added", "message", ROOT_RUN],
      ["agent.session.turn.content_part.added", null, ROOT_RUN],
      ["agent.session.turn.output_text.delta", null, ROOT_RUN],
      ["agent.session.turn.output_text.done", null, ROOT_RUN],
      ["agent.session.turn.content_part.done", null, ROOT_RUN],
      ["agent.session.turn.item.done", "message", ROOT_RUN],
      ["agent.session.turn.completed", null, ROOT_RUN],
      ["agent.session.idle", null, null],
      ["[DONE]", null, null],
    ]);
    const created = events.find((ev) => ev.type === "agent.session.subagent.created")!;
    assert.deepEqual(Object.keys(created).sort(), ["event_id", "subagent", "type"]);
    assert.deepEqual(created.subagent, {
      id: SUB,
      object: "agent.session.subagent",
      closed_at: null,
      instructions: [{ type: "output_text", text: "uppercase red" }],
      name: "k__sub",
      opened_at: 2,
      parent_agent_id: "agent_1",
      session_id: "sess_1",
      status: "active",
    });
    // The subagent's turns name it; the session agent's do not (the SDK's `sessions.stream` follows only those).
    for (const ev of events.filter((e) => /^agent\.session\.turn\.(created|in_progress|completed)$/.test(e.type))) {
      assert.equal(ev.turn.subagent_id, ev.turn_id === CHILD_RUN ? SUB : null, JSON.stringify(ev));
      assert.equal(ev.turn.agent_id, ev.turn_id === CHILD_RUN ? SUB : "agent_1");
      assert.equal(ev.session_id, "sess_1");
    }
    // The child's items in order: its two input messages (added) and its answer (done).
    const childDone = events
      .filter((ev) => ev.turn_id === CHILD_RUN && (ev.type === "agent.session.turn.item.done" || (ev.type === "agent.session.turn.item.added" && ev.item?.role === "user")))
      .map((ev) => ev.item);
    assert.deepEqual(
      childDone.map((i) => [i.role, i.content[0].text, i.turn_id, i.id]),
      [
        ["user", "uppercase red", CHILD_RUN, "item_child000000001_0"],
        ["user", "only the word", CHILD_RUN, "item_child000000001_1"],
        ["assistant", "RED", CHILD_RUN, "item_child000000001_2"],
      ],
    );
  });

  it("does not replay a subagent that existed before the stream opened, and streams its new turn", async () => {
    const s = delegatingSession();
    s.rows.push({ id: SUB, childAgentId: "agt_child", childAgentKey: "k__sub", parentRunId: "run_old", status: "completed", result: null });
    s.root.runs = [run("run_old", 100, 400, "completed")];
    s.root.history = [{ seq: 1, runId: "run_old", role: "user", content: { text: "Before." }, createdAt: 100 }];
    s.child.runs = [run("run_child_old", 150, 300, "completed")];
    s.child.history = [
      { seq: 1, runId: "run_child_old", role: "user", content: { text: "old task" }, createdAt: 150 },
      { seq: 2, runId: "run_child_old", role: "assistant", content: { text: "OLD" }, createdAt: 200 },
    ];
    const controller = new AbortController();
    const res = await sessionEventStream(s.deps, {
      signal: controller.signal,
      endWhenIdle: true,
      maxMs: 10_000,
      start: async () => {
        s.root.runs.push(run("run_new", 1_000, 1_500, "completed"));
        s.root.history.push(
          { seq: 2, runId: "run_new", role: "user", content: { text: "Again." }, createdAt: 1_000 },
          { seq: 3, runId: "run_new", role: "assistant", content: { text: "", toolCalls: [{ id: "c9", name: "send_message", args: { childId: SUB, message: "new task" } }] }, createdAt: 1_100 },
          { seq: 4, runId: "run_new", role: "tool", content: { toolCallId: "c9", toolName: "send_message", text: JSON.stringify({ id: "run_child_new", status: "completed", text: "NEW" }) }, createdAt: 1_300 },
          { seq: 5, runId: "run_new", role: "assistant", content: { text: "done" }, createdAt: 1_400 },
        );
        s.rows[0]!.status = "running";
        s.child.runs.push(run("run_child_new", 1_150, 1_250, "completed"));
        s.child.history.push(
          { seq: 3, runId: "run_child_new", role: "user", content: { text: "new task" }, createdAt: 1_150 },
          { seq: 4, runId: "run_child_new", role: "assistant", content: { text: "NEW" }, createdAt: 1_200 },
        );
      },
    });
    const reader = res.body!.getReader();
    const events: Array<Record<string, any>> = [];
    await readEvents(reader, events, (ev) => ev.type === "[DONE]");
    controller.abort();
    assert.ok(!events.some((ev) => ev.type === "agent.session.subagent.created"), "an existing subagent is not announced again");
    assert.ok(!events.some((ev) => ev.turn_id === "run_child_old" || ev.turn_id === "run_old"), "no replay");
    const child = events.filter((ev) => ev.turn_id === "run_child_new");
    assert.deepEqual(child.map((ev) => ev.type), [
      "agent.session.turn.created",
      "agent.session.turn.in_progress",
      "agent.session.turn.item.added",
      "agent.session.turn.item.added",
      "agent.session.turn.content_part.added",
      "agent.session.turn.output_text.delta",
      "agent.session.turn.output_text.done",
      "agent.session.turn.content_part.done",
      "agent.session.turn.item.done",
      "agent.session.turn.completed",
    ]);
    // Item positions continue the subagent's history (its builder saw the old turn).
    assert.equal(child[2]!.item.id, "item_childnew_0");
    assert.equal(child[0]!.turn.subagent_id, SUB);
  });

  it("reads an idle, unchanged subagent no more", async () => {
    const s = delegatingSession();
    s.rows.push({ id: SUB, childAgentId: "agt_child", childAgentKey: "k__sub", parentRunId: "run_old", status: "completed", result: null });
    s.child.runs = [run("run_child_old", 150, 300, "completed")];
    const controller = new AbortController();
    const res = await sessionEventStream(s.deps, {
      signal: controller.signal,
      endWhenIdle: true,
      maxMs: 10_000,
      start: async () => {
        s.root.runs = [run("run_new", 1_000, 1_500, "completed")];
        s.root.history = [{ seq: 1, runId: "run_new", role: "user", content: { text: "No delegation." }, createdAt: 1_000 }];
      },
    });
    const reader = res.body!.getReader();
    const events: Array<Record<string, any>> = [];
    await readEvents(reader, events, (ev) => ev.type === "[DONE]");
    controller.abort();
    assert.equal(s.childReads(), 1, "read once, for the baseline");
  });
});

describe("OpenAI Agents stream: preview resets", () => {
  async function streaming() {
    const s = drivenSession();
    const { reader, controller } = await s.open();
    const events: Array<Record<string, any>> = [];
    s.state = { runs: [run(RUN, 1_000, null, "running")], pending: [], activeRunId: RUN };
    s.history = [{ seq: 1, runId: RUN, role: "user", content: { text: "Hi" }, createdAt: 1_000 }];
    s.send({ type: "run_started" });
    await readEvents(reader, events, (ev) => ev.type === "agent.session.turn.item.added" && ev.item.role === "user");
    s.send({ type: "text_delta", data: { delta: "Hello" } });
    await readEvents(reader, events, (ev) => ev.type === "agent.session.turn.output_text.delta");
    const finish = async (answer?: string) => {
      if (answer) s.history.push({ seq: 2, runId: RUN, role: "assistant", content: { text: answer }, createdAt: 2_000 });
      const status = answer === "" ? "cancelled" : "completed";
      s.state = { runs: [run(RUN, 1_000, 3_000, status)], pending: [], activeRunId: null };
      s.send({ type: `run_${status}` });
      await readEvents(reader, events, (ev) => ev.type === "[DONE]");
      controller.abort();
    };
    return { s, events, reader, finish };
  }

  it("replays from a shorter checkpoint and resumes at the first unseen character", async () => {
    const { s, events, finish } = await streaming();
    s.send({ type: "text_reset", data: { text: "Hel" } });
    s.send({ type: "text_delta", data: { delta: "l" } });
    s.send({ type: "text_delta", data: { delta: "o there" } });
    await finish("Hello there");
    assertStreamedOnce(events, "Hello there");
  });

  it("on cancellation closes with only the current generation's corrected preview", async () => {
    const { s, events, finish } = await streaming();
    s.send({ type: "text_reset", data: { text: "prior stepHi", generationTextStart: 10 } });
    s.send({ type: "text_delta", data: { delta: "!" } });
    await finish("");
    const done = events.find((e) => e.type === "agent.session.turn.item.done");
    assert.equal(done?.item.status, "incomplete");
    assert.equal(done?.item.content[0].text, "Hi!");
  });

  for (const answer of ["Goodbye", ""]) {
    it(`replaces an already published preview with ${answer || "empty text on cancellation"}`, async () => {
      const { s, events, finish } = await streaming();
      s.send({ type: "text_reset", data: { text: "" } });
      if (answer) s.send({ type: "text_delta", data: { delta: answer } });
      await finish(answer);
      const deltas = events.filter((e) => e.type === "agent.session.turn.output_text.delta");
      assert.deepEqual(deltas.map((e) => e.delta), ["Hello"], "never append a different answer to the old preview");
      const id = deltas[0]!.item_id;
      assert.deepEqual(events.filter((e) => e.type.endsWith("output_text.done")).map((e) => [e.item_id, e.text]), [[id, answer]]);
      assert.deepEqual(events.filter((e) => e.type.endsWith("item.done")).map((e) => [e.item.id, e.item.content[0].text]), [[id, answer]]);
    });
  }

  it("does not reopen a committed message when the reset reaches the socket late", async () => {
    const { s, reader, events, finish } = await streaming();
    s.history.push({ seq: 2, runId: RUN, role: "assistant", content: { text: "Hello there" }, createdAt: 2_000 });
    s.send({ type: "input_resolved" });
    await readEvents(reader, events, (ev) => ev.type === "agent.session.turn.item.done");
    s.send({ type: "text_reset", data: { text: "Hel" } });
    s.send({ type: "text_delta", data: { delta: "lo there" } });
    await finish();
    assertStreamedOnce(events, "Hello there");
  });
});

describe("OpenAI Agents stream: a delta behind the history", () => {
  it("streams the committed text once and does not open a second message for the late deltas", async () => {
    let state: StreamState = { runs: [], pending: [], activeRunId: null };
    let history: HistoryMessage[] = [];
    const sockets: Array<{ send: (data: string) => void }> = [];
    const deps: StreamDeps = {
      sessionId: "sess_1",
      facadeAgentId: "agent_1",
      newBuilder: (turnOf) => new ItemBuilder(new Set(), new Set(), { turnOf }),
      // A socket the test drives: its frames reach the stream after the history read saw the message.
      connect: async () => {
        const listeners: Array<(ev: { data: string }) => void> = [];
        sockets.push({ send: (data) => listeners.forEach((l) => l({ data })) });
        return { addEventListener: (type: string, l: (ev: { data: string }) => void) => type === "message" && listeners.push(l), accept: () => {}, close: () => {} } as unknown as WebSocket;
      },
      readState: async () => structuredClone(state),
      readHistory: async ({ after, before }) => ({
        messages: history.filter((m) => (after === undefined || m.seq > after) && (before === undefined || m.seq < before)),
      }),
      renderSession: (s) => ({ id: "sess_1", object: "agent.session", status: s.runs.some((r) => r.status === "running") ? "in_progress" : "idle" }),
      settle: async () => {},
    };
    const controller = new AbortController();
    const res = await sessionEventStream(deps, { signal: controller.signal, endWhenIdle: true, maxMs: 10_000 });
    const reader = res.body!.getReader();
    const events: Array<Record<string, any>> = [];
    // The turn runs: its answer is committed, then its delta (the unstreamed tail, sent at commit) arrives late.
    state = { runs: [run(RUN, 1_000, null, "running")], pending: [], activeRunId: RUN };
    history = [
      { seq: 1, runId: RUN, role: "user", content: { text: "Hi" }, createdAt: 1_000 },
      { seq: 2, runId: RUN, role: "assistant", content: { text: "Hello there" }, createdAt: 2_000 },
    ];
    const frame = (event: Record<string, unknown>) => JSON.stringify({ type: "event", runId: RUN, event });
    sockets[0]!.send(frame({ type: "run_started", data: {} }));
    await readEvents(reader, events, (ev) => ev.type === "agent.session.turn.item.done" && ev.item.role === "assistant");
    sockets[0]!.send(frame({ type: "text_delta", data: { delta: "Hello " } }));
    sockets[0]!.send(frame({ type: "text_delta", data: { delta: "there" } }));
    state = { runs: [run(RUN, 1_000, 3_000, "completed")], pending: [], activeRunId: null };
    sockets[0]!.send(frame({ type: "run_completed", data: {} }));
    await readEvents(reader, events, (ev) => ev.type === "[DONE]");
    controller.abort();
    const assistant = events.filter((ev) => ev.type === "agent.session.turn.item.done" && ev.item.role === "assistant");
    assert.equal(assistant.length, 1, JSON.stringify(events.map((e) => e.type)));
    assertStreamedOnce(events, "Hello there");
  });

  it("streams the committed answer's text when its only delta arrives after the history read (idle re-wake, prod 2026-12-07)", async () => {
    // A one-word answer: its only text_delta is sent when it commits, and the history read can see it first.
    const s = drivenSession();
    const { reader, controller } = await s.open();
    const events: Array<Record<string, any>> = [];
    s.state = { runs: [run(RUN, 1_000, null, "running")], pending: [], activeRunId: RUN };
    s.history = [
      { seq: 1, runId: RUN, role: "user", content: { text: "Reply with the word ok" }, createdAt: 1_000 },
      { seq: 2, runId: RUN, role: "assistant", content: { text: "ok" }, createdAt: 2_000 },
    ];
    s.send({ type: "run_started", data: {} });
    await readEvents(reader, events, (ev) => ev.type === "agent.session.turn.item.done" && ev.item.role === "assistant");
    s.send({ type: "text_delta", data: { delta: "ok" } });
    s.state = { runs: [run(RUN, 1_000, 3_000, "completed")], pending: [], activeRunId: null };
    s.send({ type: "run_completed", data: {} });
    await readEvents(reader, events, (ev) => ev.type === "[DONE]");
    controller.abort();
    assertStreamedOnce(events, "ok");
  });

  it("streams the tail the deltas had not brought when the history commits mid-stream", async () => {
    const s = drivenSession();
    const { reader, controller } = await s.open();
    const events: Array<Record<string, any>> = [];
    // The prompt is in the history when the run starts; the answer's first delta arrives before it commits.
    s.state = { runs: [run(RUN, 1_000, null, "running")], pending: [], activeRunId: RUN };
    s.history = [{ seq: 1, runId: RUN, role: "user", content: { text: "Hi" }, createdAt: 1_000 }];
    s.send({ type: "run_started", data: {} });
    await readEvents(reader, events, (ev) => ev.type === "agent.session.turn.item.added" && ev.item.role === "user");
    s.send({ type: "text_delta", data: { delta: "Hello " } });
    await readEvents(reader, events, (ev) => ev.type === "agent.session.turn.output_text.delta");
    s.history = [...s.history, { seq: 2, runId: RUN, role: "assistant", content: { text: "Hello there" }, createdAt: 2_000 }];
    s.send({ type: "input_resolved", data: {} });
    await readEvents(reader, events, (ev) => ev.type === "agent.session.turn.item.done" && ev.item.role === "assistant");
    s.send({ type: "text_delta", data: { delta: "there" } });
    s.state = { runs: [run(RUN, 1_000, 3_000, "completed")], pending: [], activeRunId: null };
    s.send({ type: "run_completed", data: {} });
    await readEvents(reader, events, (ev) => ev.type === "[DONE]");
    controller.abort();
    assertStreamedOnce(events, "Hello there");
  });
});

/** One assistant message: opened once, its deltas add up to `text` and all come before its output_text.done and item.done. */
function assertStreamedOnce(events: Array<Record<string, any>>, text: string) {
  const types = JSON.stringify(events.map((e) => e.type));
  const opened = events.filter((ev) => ev.type === "agent.session.turn.item.added" && ev.item.role === "assistant");
  assert.equal(opened.length, 1, `one assistant message: ${types}`);
  const id = opened[0]!.item.id;
  const deltas = events.filter((ev) => ev.type === "agent.session.turn.output_text.delta");
  assert.ok(deltas.length > 0, `the answer streamed as output_text.delta: ${types}`);
  assert.ok(deltas.every((d) => d.item_id === id), "every delta belongs to that message");
  assert.equal(deltas.map((d) => d.delta).join(""), text, "the deltas add up to the message, nothing twice");
  const lastDelta = events.lastIndexOf(deltas.at(-1)!);
  const textDone = events.findIndex((ev) => ev.type === "agent.session.turn.output_text.done");
  const done = events.findIndex((ev) => ev.type === "agent.session.turn.item.done" && ev.item.role === "assistant");
  assert.ok(events.indexOf(opened[0]!) < events.indexOf(deltas[0]!), "added before its deltas");
  assert.ok(lastDelta < textDone && textDone < done, `deltas, output_text.done, item.done in order: ${types}`);
  assert.equal(events[textDone]!.text, text);
  assert.equal(events[done]!.item.content[0].text, text);
}

/** A session agent whose event WebSocket the test drives, and whose state and history it sets. */
function drivenSession() {
  const listeners: Array<(ev: { data: string }) => void> = [];
  const s = {
    state: { runs: [], pending: [], activeRunId: null } as StreamState,
    history: [] as HistoryMessage[],
    send: (event: Record<string, unknown>) => {
      const data = JSON.stringify({ type: "event", runId: RUN, event });
      listeners.forEach((l) => l({ data }));
    },
    open: async () => {
      const deps: StreamDeps = {
        sessionId: "sess_1",
        facadeAgentId: "agent_1",
        newBuilder: (turnOf) => new ItemBuilder(new Set(), new Set(), { turnOf }),
        connect: async () =>
          ({ addEventListener: (type: string, l: (ev: { data: string }) => void) => type === "message" && listeners.push(l), accept: () => {}, close: () => {} }) as unknown as WebSocket,
        readState: async () => structuredClone(s.state),
        readHistory: async ({ after, before }) => ({
          messages: s.history.filter((m) => (after === undefined || m.seq > after) && (before === undefined || m.seq < before)),
        }),
        renderSession: (st) => ({ id: "sess_1", object: "agent.session", status: st.runs.some((r) => r.status === "running") ? "in_progress" : "idle" }),
        settle: async () => {},
      };
      const controller = new AbortController();
      const res = await sessionEventStream(deps, { signal: controller.signal, endWhenIdle: true, maxMs: 10_000 });
      return { reader: res.body!.getReader(), controller };
    },
  };
  return s;
}

describe("OpenAI Agents stream: a failed read keeps its batch (#1446)", () => {
  it("sends the session agent's answer before turn.completed when the child-list read fails once after the history read", async () => {
    const s = delegatingSession();
    let lists = 0;
    const list = s.deps.subagents!.list;
    // The baseline's list succeeds; the first re-read's fails after the root history (with the answer) was read.
    s.deps.subagents!.list = async () => {
      lists++;
      if (lists === 2) throw new Error("AgentDO listChildAgents: network connection lost");
      return list();
    };
    const controller = new AbortController();
    const res = await sessionEventStream(s.deps, {
      signal: controller.signal,
      endWhenIdle: true,
      maxMs: 20_000,
      // No live text deltas (no socket): the answer can only come from the history.
      start: async () => {
        s.root.history = [
          { seq: 1, runId: ROOT_RUN, role: "user", content: { text: "Say hi." }, createdAt: 1_000 },
          { seq: 2, runId: ROOT_RUN, role: "assistant", content: { text: "hi" }, createdAt: 1_100 },
        ];
        s.root.runs = [run(ROOT_RUN, 1_000, 1_200, "completed")];
      },
    });
    const reader = res.body!.getReader();
    const events: Array<Record<string, any>> = [];
    await readEvents(reader, events, (ev) => ev.type === "[DONE]");
    controller.abort();
    assert.ok(lists >= 3, "the failed read was retried");
    const answers = events.filter((ev) => ev.type === "agent.session.turn.item.done" && ev.item?.role === "assistant");
    assert.equal(answers.length, 1, JSON.stringify(events.map((e) => e.type)));
    assert.equal(answers[0]!.item.content[0].text, "hi");
    const completed = events.findIndex((ev) => ev.type === "agent.session.turn.completed");
    assert.ok(completed > events.indexOf(answers[0]!), "the answer goes out before turn.completed");
    assert.equal(events.filter((ev) => ev.type === "agent.session.turn.item.added" && ev.item?.role === "user").length, 1, "nothing is sent twice");
    assert.equal(events.filter((ev) => ev.type === "agent.session.turn.item.done" && ev.item?.role === "user").length, 0, "an input item is added only");
  });
});
