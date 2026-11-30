import assert from "node:assert/strict";
import test from "node:test";
import { executeWebSocketTool, MAX_PARKED_RESULT_BYTES, WS_TOOL_CALL_TIMEOUT_MS, boundedToolAnswer } from "../worker/src/pi/custom-tool-parks.ts";
import { ClientToolResult } from "../worker/src/pi/park-signals.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { FakeToolRuntime } from "./helpers/fake-tool-api.ts";

function setup(opts: { sockets?: boolean } = {}) {
  const sent: Array<{ name: string; args: unknown; callId: string }> = [];
  const marks: Array<Record<string, unknown>> = [];
  const clears: number[] = [];
  const order: string[] = [];
  const rt = new FakeToolRuntime(9);
  const run = () =>
    executeWebSocketTool({
      name: "client_tool",
      args: { n: 1 },
      api: rt.api(),
      context: BACKGROUND_CONTEXT,
      marker: {
        mark: (info) => { order.push("mark"); marks.push(info); },
        clear: (id, answered) => clears.push(answered ? id + 1000 : id),
      },
      hasSocket: () => opts.sockets !== false,
      dispatch: (name, args, callId, onSocket) => {
        onSocket("ws_1");
        order.push("send");
        sent.push({ name, args, callId });
      },
      format: (result) => ({ output: [{ type: "text", text: JSON.stringify(result) }] }),
    });
  return { rt, run, sent, marks, clears, order };
}

test("a WebSocket tool call is sent, recorded, and parked for five minutes on the call's signal", async () => {
  const s = setup();
  const res = (await s.run()) as { kind: string; signals: unknown[]; until: number; checkpoint: unknown };
  assert.equal(res.kind, "sleep");
  assert.deepEqual(res.signals, [ClientToolResult.key("call_9")]);
  assert.equal(res.until, s.rt.clock + WS_TOOL_CALL_TIMEOUT_MS);
  assert.equal(WS_TOOL_CALL_TIMEOUT_MS, 5 * 60_000);
  assert.deepEqual(s.sent, [{ name: "client_tool", args: { n: 1 }, callId: "call_9" }]);
  assert.deepEqual(s.order, ["mark", "send"], "the park is on record before the client can answer");
  assert.equal(s.marks[0]!.callId, "call_9");
  assert.deepEqual(JSON.parse(String(s.marks[0]!.detail)), { socket: "ws_1", tool: "client_tool" });
});

test("the client's answer, delivered as a signal after the call was parked, is the tool result", async () => {
  const s = setup();
  await s.run();
  s.rt.deliver(ClientToolResult, "call_9", { ok: true, result: { answer: 42 }, at: 1 });
  s.rt.wake = { reason: "signal" };
  const res = (await s.run()) as { output: Array<{ text: string }> };
  assert.equal(res.output[0]!.text, JSON.stringify({ answer: 42 }));
  assert.equal(s.sent.length, 1, "the call is not sent twice");
  assert.deepEqual(s.clears, [1009], "answered: the call keeps a tombstone for a repeated result");
});

test("a client error fails the call; an oversized result is refused", async () => {
  const s = setup();
  await s.run();
  s.rt.deliver(ClientToolResult, "call_9", { ok: false, error: "boom", at: 1 });
  s.rt.wake = { reason: "signal" };
  await assert.rejects(s.run(), /boom/);

  const big = boundedToolAnswer({ result: "x".repeat(MAX_PARKED_RESULT_BYTES + 10) }, 5);
  assert.equal(big.ok, false);
  assert.match(big.error!, /too large/);
  assert.deepEqual(boundedToolAnswer({ error: { code: 1 } }, 5), { ok: false, error: '{"code":1}', at: 5 });
  assert.deepEqual(boundedToolAnswer({ result: undefined }, 5), { ok: true, result: null, at: 5 });
});

test("a call nobody answers times out with the message the in-memory timer used", async () => {
  const s = setup();
  await s.run();
  s.rt.expire(ClientToolResult, "call_9");
  s.rt.wake = { reason: "expired" };
  await assert.rejects(s.run(), /Timed out waiting for WebSocket tool 'client_tool' \(call_9\)/);
  assert.deepEqual(s.clears, [9]);
});

test("no connected socket fails at once, without parking", async () => {
  const s = setup({ sockets: false });
  await assert.rejects(s.run(), /No connected WebSocket registered tool 'client_tool'/);
  assert.equal(s.marks.length, 0);
});
