import assert from "node:assert/strict";
import test from "node:test";
import { createRunTrace, parseTraceparent, requestTraceParent, withTraceparent } from "../worker/src/lib/traceparent.ts";

const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
const parentSpanId = "00f067aa0ba902b7";
const header = `00-${traceId}-${parentSpanId}-01`;

test("W3C v00 traceparent keeps lowercase nonzero IDs and all eight flag bits", () => {
  for (const traceFlags of ["00", "01", "02", "ff"]) {
    const parsed = parseTraceparent(header.slice(0, -2) + traceFlags);
    assert.deepEqual(parsed, { traceId, parentSpanId, traceFlags });
    const a = createRunTrace(parsed);
    const b = createRunTrace(parsed);
    assert.deepEqual(a, { ...parsed, rootSpanId: a.rootSpanId });
    assert.match(a.rootSpanId, /^(?!0+$)[a-f0-9]{16}$/);
    assert.notEqual(a.rootSpanId, parentSpanId);
    assert.notEqual(a.rootSpanId, b.rootSpanId);
  }
});

test("missing, malformed or unsupported parents always start independent traces", () => {
  for (const raw of [
    undefined, null, "", " ", header.toUpperCase(), "ff" + header.slice(2), "01" + header.slice(2),
    header.replace(traceId, "0".repeat(32)), header.replace(parentSpanId, "0".repeat(16)),
    header.replace(traceId, traceId.slice(1)), header.replace(parentSpanId, parentSpanId + "0"),
    header.replace("-", ":"), header.replace("4", "g"), header.slice(0, -1), header.slice(0, -1) + "z",
    header + "-more", header + "\n", header + " ", " " + header, header + ", " + header,
  ]) {
    const parsed = parseTraceparent(raw);
    assert.equal(parsed, undefined);
    const trace = createRunTrace(parsed);
    assert.equal(trace.parentSpanId, undefined);
    assert.match(trace.traceId, /^(?!0+$)[a-f0-9]{32}$/);
    assert.match(trace.rootSpanId, /^(?!0+$)[a-f0-9]{16}$/);
    assert.notEqual(trace.traceId, traceId);
    assert.notEqual(trace.traceId, createRunTrace().traceId);
  }
});

test("concurrent requests and individual MCP calls have isolated parents", async () => {
  const parents = [header, header.replace(traceId, "b".repeat(32)), null];
  await Promise.all(parents.map(value => withTraceparent(value, async () => {
    await Promise.resolve();
    assert.deepEqual(requestTraceParent(), parseTraceparent(value));
    withTraceparent("bad", () => assert.equal(requestTraceParent(), undefined));
    assert.deepEqual(requestTraceParent(), parseTraceparent(value));
  })));
  assert.equal(requestTraceParent(), undefined);
});
