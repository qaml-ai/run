import assert from "node:assert/strict";
import { test } from "node:test";
import { bridgeEvents } from "../worker/src/sse-bridge.ts";
import type { AgentDO } from "../worker/src/agent-do.ts";
import type { AgentEventRecord, RpcStub } from "../worker/src/types.ts";

class FakeSocket extends EventTarget {
  accepted = false;
  closed = false;

  accept(): void {
    this.accepted = true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.dispatchEvent(new Event("close"));
  }

  emitEvent(event: AgentEventRecord): void {
    const { seq, runId, ...rest } = event;
    const frame = JSON.stringify({ type: "event", runId, seq, event: rest });
    this.dispatchEvent(new MessageEvent("message", { data: frame }));
  }
}

function makeEvent(seq: number, type = "text_delta", runId = "run_1"): AgentEventRecord {
  return {
    seq,
    runId,
    type,
    data: { text: `chunk-${seq}` },
    createdAt: 1_700_000_000_000 + seq,
  };
}

function parseSseIds(text: string): Array<{ seq: number; type: string }> {
  const out: Array<{ seq: number; type: string }> = [];
  for (const block of text.split("\n\n")) {
    const idLine = block.split("\n").find((line) => line.startsWith("id: "));
    const eventLine = block.split("\n").find((line) => line.startsWith("event: "));
    if (idLine && eventLine) {
      out.push({ seq: Number(idLine.slice(4)), type: eventLine.slice(7) });
    }
  }
  return out;
}

test("bridgeEvents continues live streaming when replay head is evicted (empty replay batch)", async () => {
  const socket = new FakeSocket();
  const stub = {
    async fetch() {
      return { ok: true, status: 101, webSocket: socket } as unknown as Response;
    },
    async getRun() {
      return { id: "run_1", status: "running" };
    },
    async getState() {
      return { activeRunId: "run_1" };
    },
    async getEvents(opts?: { after?: number | "latest"; runId?: string | null }) {
      if (opts?.after === "latest") {
        // Queue live events that arrive during replay (seq > head).
        queueMicrotask(() => {
          socket.emitEvent(makeEvent(6, "text_delta"));
          socket.emitEvent(makeEvent(7, "run_completed"));
        });
        return { events: [], nextAfter: 5 };
      }
      if (opts?.after === 0) {
        return { events: [makeEvent(1), makeEvent(2)], nextAfter: 2 };
      }
      // Events 3..5 were evicted from ephemeralEvents.
      return { events: [], nextAfter: Number(opts?.after ?? 0) };
    },
  } as unknown as RpcStub<AgentDO>;

  const controller = new AbortController();
  const res = await bridgeEvents(stub, { after: 0, runId: "run_1", follow: true }, controller.signal);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.deepEqual(parseSseIds(body), [
    { seq: 1, type: "text_delta" },
    { seq: 2, type: "text_delta" },
    { seq: 6, type: "text_delta" },
    { seq: 7, type: "run_completed" },
  ]);
});

test("bridgeEvents continues live streaming when replay only returns events past evicted head", async () => {
  const socket = new FakeSocket();
  const stub = {
    async fetch() {
      return { ok: true, status: 101, webSocket: socket } as unknown as Response;
    },
    async getRun() {
      return { id: "run_1", status: "running" };
    },
    async getState() {
      return { activeRunId: "run_1" };
    },
    async getEvents(opts?: { after?: number | "latest"; runId?: string | null }) {
      if (opts?.after === "latest") {
        queueMicrotask(() => {
          socket.emitEvent(makeEvent(6, "text_delta"));
          socket.emitEvent(makeEvent(7, "run_completed"));
        });
        return { events: [], nextAfter: 5 };
      }
      // Ephemeral buffer rolled over past seq 5, so first visible event has seq > head.
      return { events: [makeEvent(6), makeEvent(7, "run_completed")], nextAfter: 7 };
    },
  } as unknown as RpcStub<AgentDO>;

  const controller = new AbortController();
  const res = await bridgeEvents(stub, { after: 0, runId: "run_1", follow: true }, controller.signal);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.deepEqual(parseSseIds(body), [
    { seq: 6, type: "text_delta" },
    { seq: 7, type: "run_completed" },
  ]);
});

test("bridgeEvents stops replay cleanly when a batch straddles an evicted head", async () => {
  const socket = new FakeSocket();
  let replayReads = 0;
  const stub = {
    async fetch() {
      return { ok: true, status: 101, webSocket: socket } as unknown as Response;
    },
    async getRun() {
      return { id: "run_1", status: "running" };
    },
    async getState() {
      return { activeRunId: "run_1" };
    },
    async getEvents(opts?: { after?: number | "latest"; runId?: string | null }) {
      if (opts?.after === "latest") {
        queueMicrotask(() => {
          socket.emitEvent(makeEvent(6, "run_completed"));
        });
        return { events: [], nextAfter: 5 };
      }
      replayReads++;
      return { events: [makeEvent(1), makeEvent(2), makeEvent(6, "run_completed")], nextAfter: 6 };
    },
  } as unknown as RpcStub<AgentDO>;

  const controller = new AbortController();
  const res = await bridgeEvents(stub, { after: 0, runId: "run_1", follow: true }, controller.signal);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.equal(replayReads, 1, "should break out immediately after passing head without another RPC");
  assert.deepEqual(parseSseIds(body), [
    { seq: 1, type: "text_delta" },
    { seq: 2, type: "text_delta" },
    { seq: 6, type: "run_completed" },
  ]);
});

test("bridgeEvents preserves buffered duringReplay events with seq <= head when replay buffer evicts head", async () => {
  const socket = new FakeSocket();
  const stub = {
    async fetch() {
      return { ok: true, status: 101, webSocket: socket } as unknown as Response;
    },
    async getRun() {
      return { id: "run_1", status: "running" };
    },
    async getState() {
      return { activeRunId: "run_1" };
    },
    async getEvents(opts?: { after?: number | "latest"; runId?: string | null }) {
      if (opts?.after === "latest") {
        // Events 2..6 arrive on the live socket while replay is starting; 3..5 get evicted from DO replay buffer.
        queueMicrotask(() => {
          socket.emitEvent(makeEvent(2, "text_delta")); // duplicate of replayed seq 2 -> must dedup
          socket.emitEvent(makeEvent(3, "text_delta")); // seq <= head, evicted from replay -> must emit!
          socket.emitEvent(makeEvent(4, "text_delta")); // seq <= head, evicted from replay -> must emit!
          socket.emitEvent(makeEvent(5, "text_delta")); // seq == head, evicted from replay -> must emit!
          socket.emitEvent(makeEvent(6, "run_completed"));
        });
        return { events: [], nextAfter: 5 };
      }
      if (opts?.after === 0) {
        // Replay batch straddles evicted head (returns 1, 2, then jumps to 6).
        return { events: [makeEvent(1), makeEvent(2), makeEvent(6, "run_completed")], nextAfter: 6 };
      }
      return { events: [], nextAfter: Number(opts?.after ?? 0) };
    },
  } as unknown as RpcStub<AgentDO>;

  const controller = new AbortController();
  const res = await bridgeEvents(stub, { after: 0, runId: "run_1", follow: true }, controller.signal);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.deepEqual(parseSseIds(body), [
    { seq: 1, type: "text_delta" },
    { seq: 2, type: "text_delta" },
    { seq: 3, type: "text_delta" },
    { seq: 4, type: "text_delta" },
    { seq: 5, type: "text_delta" },
    { seq: 6, type: "run_completed" },
  ]);
});

test("bridgeEvents preserves buffered duringReplay events with seq <= head when replay returns empty", async () => {
  const socket = new FakeSocket();
  const stub = {
    async fetch() {
      return { ok: true, status: 101, webSocket: socket } as unknown as Response;
    },
    async getRun() {
      return { id: "run_1", status: "running" };
    },
    async getState() {
      return { activeRunId: "run_1" };
    },
    async getEvents(opts?: { after?: number | "latest"; runId?: string | null }) {
      if (opts?.after === "latest") {
        queueMicrotask(() => {
          socket.emitEvent(makeEvent(3, "text_delta"));
          socket.emitEvent(makeEvent(5, "text_delta"));
          socket.emitEvent(makeEvent(6, "run_completed"));
        });
        return { events: [], nextAfter: 5 };
      }
      if (opts?.after === 0) {
        return { events: [makeEvent(1), makeEvent(2)], nextAfter: 2 };
      }
      // Events 3..5 evicted from replay buffer.
      return { events: [], nextAfter: Number(opts?.after ?? 0) };
    },
  } as unknown as RpcStub<AgentDO>;

  const controller = new AbortController();
  const res = await bridgeEvents(stub, { after: 0, runId: "run_1", follow: true }, controller.signal);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.deepEqual(parseSseIds(body), [
    { seq: 1, type: "text_delta" },
    { seq: 2, type: "text_delta" },
    { seq: 3, type: "text_delta" },
    { seq: 5, type: "text_delta" },
    { seq: 6, type: "run_completed" },
  ]);
});

test("bridgeEvents drains buffered duringReplay events across interior replay gaps without dropping or duplicating", async () => {
  const socket = new FakeSocket();
  const stub = {
    async fetch() {
      return { ok: true, status: 101, webSocket: socket } as unknown as Response;
    },
    async getRun() {
      return { id: "run_1", status: "running" };
    },
    async getState() {
      return { activeRunId: "run_1" };
    },
    async getEvents(opts?: { after?: number | "latest"; runId?: string | null }) {
      if (opts?.after === "latest") {
        // Live socket delivers events 2..11 while replay is running; AgentDO retains 1,2 and 8,9,10 (evicting 3..7).
        queueMicrotask(() => {
          socket.emitEvent(makeEvent(2, "text_delta")); // duplicate of replay seq 2
          socket.emitEvent(makeEvent(3, "text_delta")); // interior gap -> must emit before seq 8!
          socket.emitEvent(makeEvent(4, "text_delta")); // interior gap -> must emit before seq 8!
          socket.emitEvent(makeEvent(5, "text_delta")); // interior gap -> must emit before seq 8!
          socket.emitEvent(makeEvent(8, "text_delta")); // duplicate of replay seq 8
          socket.emitEvent(makeEvent(9, "text_delta")); // duplicate of replay seq 9
          socket.emitEvent(makeEvent(10, "text_delta")); // duplicate of replay seq 10
          socket.emitEvent(makeEvent(11, "run_completed")); // live tail after head
        });
        return { events: [], nextAfter: 10 };
      }
      if (opts?.after === 0) {
        // Interior gap: events 3..7 were evicted while 8..10 <= head remain in replay.
        return {
          events: [makeEvent(1), makeEvent(2), makeEvent(8), makeEvent(9), makeEvent(10)],
          nextAfter: 10,
        };
      }
      return { events: [], nextAfter: Number(opts?.after ?? 0) };
    },
  } as unknown as RpcStub<AgentDO>;

  const controller = new AbortController();
  const res = await bridgeEvents(stub, { after: 0, runId: "run_1", follow: true }, controller.signal);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.deepEqual(parseSseIds(body), [
    { seq: 1, type: "text_delta" },
    { seq: 2, type: "text_delta" },
    { seq: 3, type: "text_delta" },
    { seq: 4, type: "text_delta" },
    { seq: 5, type: "text_delta" },
    { seq: 8, type: "text_delta" },
    { seq: 9, type: "text_delta" },
    { seq: 10, type: "text_delta" },
    { seq: 11, type: "run_completed" },
  ]);
});

test("bridgeEvents emits retry: 100, closes cleanly at maxMs lease, and resumes from Last-Event-ID without duplicates", async () => {
  const socket1 = new FakeSocket();
  const socket2 = new FakeSocket();
  const observedAfters: Array<number | "latest" | undefined> = [];
  let conn = 0;
  const stub = {
    async fetch() {
      conn += 1;
      const socket = conn === 1 ? socket1 : socket2;
      return { ok: true, status: 101, webSocket: socket } as unknown as Response;
    },
    async getRun() {
      return { id: "run_1", status: "running" };
    },
    async getState() {
      return { activeRunId: "run_1" };
    },
    async getEvents(opts?: { after?: number | "latest"; runId?: string | null }) {
      observedAfters.push(opts?.after);
      if (conn === 1) {
        if (opts?.after === "latest") return { events: [], nextAfter: 2 };
        if (opts?.after === 0) return { events: [makeEvent(1), makeEvent(2)], nextAfter: 2 };
        return { events: [], nextAfter: 2 };
      }
      if (opts?.after === "latest") {
        queueMicrotask(() => {
          socket2.emitEvent(makeEvent(3, "text_delta"));
          socket2.emitEvent(makeEvent(4, "run_completed"));
        });
        return { events: [], nextAfter: 3 };
      }
      if (opts?.after === 2) return { events: [makeEvent(3, "text_delta")], nextAfter: 3 };
      return { events: [], nextAfter: Number(opts?.after ?? 0) };
    },
  } as unknown as RpcStub<AgentDO>;

  const c1 = new AbortController();
  const res1 = await bridgeEvents(stub, { after: 0, runId: "run_1", follow: true, maxMs: 30 }, c1.signal);
  assert.equal(res1.status, 200);
  const body1 = await res1.text();
  assert.ok(body1.startsWith(": connected\n\nretry: 100\n\n"), `expected retry directive at start, got ${body1.slice(0, 40)}`);
  assert.equal(socket1.closed, true, "lease expiration closes upstream WebSocket cleanly");
  const events1 = parseSseIds(body1);
  assert.deepEqual(events1, [
    { seq: 1, type: "text_delta" },
    { seq: 2, type: "text_delta" },
  ]);

  // Simulate browser/SDK reconnect using Last-Event-ID (= last seq received).
  const lastEventId = events1.at(-1)!.seq;
  const c2 = new AbortController();
  const res2 = await bridgeEvents(stub, { after: lastEventId, runId: "run_1", follow: true }, c2.signal);
  assert.equal(res2.status, 200);
  const body2 = await res2.text();
  assert.ok(body2.includes("retry: 100\n\n"));
  const events2 = parseSseIds(body2);
  assert.deepEqual([...events1, ...events2], [
    { seq: 1, type: "text_delta" },
    { seq: 2, type: "text_delta" },
    { seq: 3, type: "text_delta" },
    { seq: 4, type: "run_completed" },
  ]);
  assert.ok(observedAfters.includes(2));
});

test("v3 projects replay and buffered live events while retaining the run cursor", async () => {
  const socket = new FakeSocket();
  const queries: unknown[] = [];
  const stub = {
    async fetch() { return { status: 101, webSocket: socket }; },
    async getRun() { return { status: "running" }; },
    async getEvents(query: { after: number | string }) {
      queries.push(query);
      if (query.after === "latest") return { nextAfter: 8 };
      socket.emitEvent(makeEvent(9, "agent.created", "other"));
      socket.emitEvent({ ...makeEvent(10, "workflow_agent_started"), data: { childAgentId: "agt_1" } });
      socket.emitEvent(makeEvent(11, "run_completed"));
      return { events: [{ ...makeEvent(8, "definition.updated"), data: { definition: "writer" } }] };
    },
  } as unknown as RpcStub<AgentDO>;
  const response = await bridgeEvents(stub, { after: 7, runId: "run_1", follow: true, schema: "v3" }, new AbortController().signal);
  const text = await response.text();
  assert.deepEqual(queries, [{ after: "latest", runId: "run_1" }, { after: 7, runId: "run_1" }]);
  assert.deepEqual(parseSseIds(text), [
    { seq: 8, type: "agent.updated" }, { seq: 10, type: "workflow_session_started" }, { seq: 11, type: "run_completed" },
  ]);
  assert.match(text, /"agent":"writer"/);
  assert.match(text, /"childSessionId":"agt_1"/);
});
