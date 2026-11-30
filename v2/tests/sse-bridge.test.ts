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
