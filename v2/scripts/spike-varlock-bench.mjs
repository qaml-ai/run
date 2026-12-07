// SPIKE (do not merge): cost of Varlock's log redaction and response leak scan, in Node (same V8 code as Workers;
// Workers freeze timers during CPU work, so this is measured here). Usage: node spike-varlock-bench.mjs graph.json
import { readFileSync } from "node:fs";

globalThis.__varlockLoadedEnv = JSON.parse(readFileSync(process.argv[2], "utf8"));
const { initVarlockEnv, redactSensitiveConfig, scanForLeaks } = await import("varlock/env");
initVarlockEnv();

function bench(label, n, fn) {
  for (let i = 0; i < Math.min(n, 1000); i++) fn(i);
  const t0 = performance.now();
  for (let i = 0; i < n; i++) fn(i);
  const us = ((performance.now() - t0) * 1000) / n;
  console.log(`${label}: ${us.toFixed(2)} us/op`);
}

const line = `request ${"x".repeat(180)} done`;
const obj = { path: "/v2/agents", status: 200, nested: { a: "x".repeat(100), b: [1, 2, 3], c: { d: "y".repeat(50) } } };
const body100k = JSON.stringify({ data: "z".repeat(100_000) });
bench("log line, no redaction (identity)", 200_000, () => String(line));
bench("redactSensitiveConfig(200-char string)", 200_000, () => redactSensitiveConfig(line));
bench("redactSensitiveConfig(small object)", 200_000, () => redactSensitiveConfig(obj));
bench("scanForLeaks(100 KB string)", 2_000, () => scanForLeaks(body100k));

async function pump(stream) {
  const reader = stream.getReader();
  for (;;) if ((await reader.read()).done) return;
}
function mbStream() {
  const chunk = new TextEncoder().encode("q".repeat(16 * 1024));
  let left = 64; // 1 MiB
  return new ReadableStream({ pull(c) { if (left-- > 0) c.enqueue(chunk); else c.close(); } });
}
for (const [label, wrap] of [["stream 1 MiB, unscanned", (s) => s], ["stream 1 MiB, scanForLeaks", (s) => scanForLeaks(s)]]) {
  for (let i = 0; i < 5; i++) await pump(wrap(mbStream()));
  const t0 = performance.now();
  for (let i = 0; i < 50; i++) await pump(wrap(mbStream()));
  console.log(`${label}: ${((performance.now() - t0) / 50).toFixed(3)} ms/MiB`);
}
