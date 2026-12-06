// Unit tests: pool and ramp, HTTP backoff (429 + Retry-After), grading, safety stops, comparison math.
// No network: fetch is faked, and the clock is faked where timing is asserted.

import assert from "node:assert/strict";
import { test } from "node:test";

import { computeComparison, sandboxUsdPerSecond, tokenCostUsd, wallFloorMs } from "../comparison.mjs";
import { bucketFor, compareWithTruth, createRegistry, parseReply, taskPrompt, truthFromManifest } from "../lib/grade.mjs";
import { backoffMs, createClient, HttpError, parseRetryAfterMs } from "../lib/http.mjs";
import { counters, formatStatus } from "../lib/live.mjs";
import { crossCheckUsage, percentile, rampCurve, summarize } from "../lib/metrics.mjs";
import { runPool } from "../lib/pool.mjs";
import { SafetyMonitor, startWatcher } from "../lib/safety.mjs";

function fakeClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
      await Promise.resolve();
    },
    advance: (ms) => (t += ms),
  };
}

// ---- pool / ramp ----

test("pool never runs more than `concurrency` tasks at once", async () => {
  let active = 0;
  let peak = 0;
  const { launched } = await runPool({
    items: Array.from({ length: 40 }, (_, i) => i),
    concurrency: 5,
    task: async () => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 2));
      active--;
    },
  });
  assert.equal(launched, 40);
  assert.equal(peak, 5);
});

test("pool paces starts at rampPerSec", async () => {
  const clock = fakeClock();
  const starts = [];
  await runPool({ items: [0, 1, 2, 3, 4], concurrency: 100, rampPerSec: 4, now: clock.now, sleep: clock.sleep, task: async () => starts.push(clock.now()) });
  assert.deepEqual(starts, [0, 250, 500, 750, 1000]);
});

test("pool stops launching when shouldLaunch gives a reason, and waits for running tasks", async () => {
  let done = 0;
  let calls = 0;
  const res = await runPool({
    items: Array.from({ length: 10 }, (_, i) => i),
    concurrency: 3,
    shouldLaunch: () => (++calls > 4 ? "stop now" : null),
    task: async () => {
      await new Promise((r) => setTimeout(r, 5));
      done++;
    },
  });
  assert.equal(res.launched, 4);
  assert.equal(res.stopReason, "stop now");
  assert.equal(done, 4, "in-flight tasks finished before runPool returned");
});

test("pool collects task errors instead of crashing", async () => {
  const res = await runPool({ items: [1, 2], concurrency: 2, task: async (x) => { if (x === 2) throw new Error("boom"); } });
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].index, 1);
});

// ---- HTTP backoff ----

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (r instanceof Error) throw r;
    return new Response(r.body === undefined ? "" : JSON.stringify(r.body), { status: r.status, headers: r.headers ?? {} });
  };
  fn.calls = calls;
  return fn;
}

test("429 with Retry-After waits exactly that long, then succeeds", async () => {
  const waits = [];
  const retries = [];
  const fetchImpl = fakeFetch([
    { status: 429, body: { error: { code: "concurrency_limit_exceeded", message: "busy" } }, headers: { "retry-after": "3" } },
    { status: 429, body: { error: { code: "concurrency_limit_exceeded" } }, headers: { "retry-after": "1" } },
    { status: 201, body: { id: "agt_1" } },
  ]);
  const c = createClient({ base: "http://x", apiKey: "sk-secret", fetchImpl, sleep: async (ms) => waits.push(ms), onRetry: (r) => retries.push(r.status) });
  const res = await c.put("/v2/agents/a", { model: "m" });
  assert.equal(res.status, 201);
  assert.equal(res.attempts, 3);
  assert.deepEqual(waits, [3000, 1000]);
  assert.deepEqual(retries, [429, 429]);
  assert.equal(fetchImpl.calls[0].init.headers.authorization, "Bearer sk-secret");
});

test("5xx without Retry-After uses capped full-jitter backoff", async () => {
  const waits = [];
  const fetchImpl = fakeFetch([{ status: 503 }, { status: 502 }, { status: 200, body: { ok: true } }]);
  const c = createClient({ base: "http://x", fetchImpl, sleep: async (ms) => waits.push(ms), random: () => 1, baseMs: 100, maxMs: 150 });
  await c.get("/v2/health");
  assert.deepEqual(waits, [100, 150]);
  assert.equal(backoffMs(10, { baseMs: 500, maxMs: 30_000, random: () => 0.5 }), 15_000);
});

test("non-retryable 4xx throws at once with the code; the key never appears in the error", async () => {
  const fetchImpl = fakeFetch([{ status: 400, body: { error: { code: "invalid_instance_type", message: "bad size" } } }]);
  const c = createClient({ base: "http://x", apiKey: "sk-very-secret", fetchImpl, sleep: async () => {} });
  await assert.rejects(c.put("/v2/agents/a", {}), (err) => {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 400);
    assert.equal(err.code, "invalid_instance_type");
    assert.ok(!JSON.stringify({ m: err.message, s: err.stack }).includes("sk-very-secret"));
    return true;
  });
});

test("429 that never clears gives up after `retries` and reports the attempts", async () => {
  const fetchImpl = fakeFetch(Array.from({ length: 5 }, () => ({ status: 429, body: { error: { code: "concurrency_limit_exceeded" } } })));
  const c = createClient({ base: "http://x", fetchImpl, sleep: async () => {}, retries: 3 });
  await assert.rejects(c.post("/v2/agents/a/runs", {}), (err) => err.status === 429 && err.attempts === 4);
});

test("network errors are retried, then surface as status 0", async () => {
  const fetchImpl = fakeFetch([new TypeError("fetch failed"), new TypeError("fetch failed")]);
  const c = createClient({ base: "http://x", fetchImpl, sleep: async () => {}, retries: 1 });
  await assert.rejects(c.get("/v2/x"), (err) => err.status === 0 && err.code === "network_error");
});

test("Retry-After parses seconds and HTTP dates", () => {
  assert.equal(parseRetryAfterMs("2"), 2000);
  assert.equal(parseRetryAfterMs("0.5"), 500);
  assert.equal(parseRetryAfterMs(new Date(10_000).toUTCString(), 4000), 6000);
  assert.equal(parseRetryAfterMs(null), undefined);
  assert.equal(parseRetryAfterMs("soon"), undefined);
});

// ---- grading ----

test("task prompt names the exact package and asks for one JSON object", () => {
  const p = taskPrompt("@babel/core", "7.26.0");
  assert.match(p, /`@babel\/core@7\.26\.0`/);
  assert.match(p, /ONE JSON object/);
  assert.match(p, /riskScore 0-10/);
});

test("parseReply accepts bare JSON, a fenced block, and an object inside prose", () => {
  assert.deepEqual(parseReply('{"a":1}'), { a: 1 });
  assert.deepEqual(parseReply('Here:\n```json\n{"a":2}\n```\n'), { a: 2 });
  assert.deepEqual(parseReply('Result: {"a":{"b":"}"}} done'), { a: { b: "}" } });
  assert.deepEqual(parseReply({ a: 3 }), { a: 3 });
  assert.equal(parseReply("no json here"), null);
  assert.equal(parseReply("[1,2]"), null);
  assert.equal(parseReply(""), null);
});

test("registry truth: dist sizes and install lifecycle scripts", () => {
  assert.deepEqual(truthFromManifest({ dist: { fileCount: 7, unpackedSize: 1234 }, scripts: { test: "x", postinstall: "node a.js" } }), { fileCount: 7, unpackedSize: 1234, hasInstallScripts: true });
  assert.deepEqual(truthFromManifest({ dist: { fileCount: 7, unpackedSize: 1234 }, scripts: { prepare: "x" } }), { fileCount: 7, unpackedSize: 1234, hasInstallScripts: false });
  assert.equal(truthFromManifest({ dist: {} }).fileCount, null);
});

test("compareWithTruth: all three fields must match; numeric strings are accepted", () => {
  const truth = { fileCount: 7, unpackedSize: 1234, hasInstallScripts: false };
  assert.equal(compareWithTruth({ fileCount: "7", unpackedSize: 1234, hasInstallScripts: "false" }, truth).ok, true);
  const bad = compareWithTruth({ fileCount: 8, unpackedSize: 1234, hasInstallScripts: true }, truth);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.mismatches.map((m) => m.field), ["fileCount", "hasInstallScripts"]);
  assert.equal(compareWithTruth({ fileCount: 7, unpackedSize: "1.2 kB", hasInstallScripts: false }, truth).ok, false);
});

test("bucketFor: launch errors, run errors, bad JSON, wrong answer, success", () => {
  assert.equal(bucketFor({ launchError: new HttpError("PUT", "/", 429, { error: { code: "concurrency_limit_exceeded" } }, 7) }), "429");
  assert.equal(bucketFor({ launchError: new HttpError("PUT", "/", 503, null, 7) }), "5xx");
  assert.equal(bucketFor({ launchError: new HttpError("PUT", "/", 0, null, 7) }), "5xx");
  assert.equal(bucketFor({ launchError: new HttpError("POST", "/", 402, { error: { code: "insufficient_credits" } }, 1) }), "spend_limit");
  assert.equal(bucketFor({ launchError: new HttpError("PUT", "/", 400, { error: { code: "invalid_request" } }, 1) }), "other");
  assert.equal(bucketFor({ run: { status: "failed", error: { code: "container_start_timeout" } } }), "container_start_timeout");
  assert.equal(bucketFor({ run: { status: "failed", error: { code: "run_spend_limit_exceeded" } } }), "spend_limit");
  assert.equal(bucketFor({ run: { status: "failed", error: { code: "spend_limit_exceeded" } } }), "spend_limit");
  assert.equal(bucketFor({ run: { status: "failed", error: { code: "model_error", providerError: "rate_limited" } } }), "model_error");
  assert.equal(bucketFor({ run: { status: "cancelled", error: { code: "aborted" } } }), "other");
  assert.equal(bucketFor({ run: { status: "completed" }, reply: null }), "bad_json");
  assert.equal(bucketFor({ run: { status: "completed" }, reply: {}, comparison: { ok: false } }), "wrong_answer");
  assert.equal(bucketFor({ run: { status: "completed" }, reply: {}, comparison: { ok: true } }), "success");
});

test("registry reader encodes scoped names and caches per version", async () => {
  const urls = [];
  const reg = createRegistry({ base: "https://registry.example/", fetchJson: async (u) => (urls.push(u), { dist: { fileCount: 1, unpackedSize: 2 } }) });
  await reg.truth("@babel/core", "7.26.0");
  await reg.truth("@babel/core", "7.26.0");
  assert.deepEqual(urls, ["https://registry.example/@babel%2fcore/7.26.0"]);
});

// ---- metrics ----

test("percentile is nearest-rank and ignores missing values", () => {
  assert.equal(percentile([5, 1, 3, undefined, NaN, 2, 4], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
  assert.equal(percentile([], 50), null);
});

test("summarize sums costUsd only (vmUsd is already in it) to 8 decimals", () => {
  const recs = [
    { submitAt: 0, doneAt: 4000, bucket: "success", usage: { costUsd: 0.00123456, vmUsd: 0.0001, inputTokens: 1000, cacheReadTokens: 600, cacheWriteTokens: 0, outputTokens: 100, agentMs: 3000, firstToolMs: 1500, vmBootMs: 900, vmBootSource: "image" } },
    { submitAt: 1000, doneAt: 3000, bucket: "wrong_answer", usage: { costUsd: 0.00000001, vmUsd: 0.00000001, inputTokens: 10, outputTokens: 1, agentMs: 1000, firstToolMs: 2500, vmBootSource: "warm" } },
    { submitAt: 1500, doneAt: 1600, bucket: "429", usage: null },
  ];
  const s = summarize(recs, { requestedN: 5, model: "m", instanceType: "standard-1" });
  assert.equal(s.label, "MEASURED");
  assert.equal(s.cost.totalUsd, 0.00123457);
  assert.equal(s.cost.vmUsdIncluded, 0.00010001);
  assert.equal(s.tokens.uncachedInput, 410);
  assert.equal(s.success, 1);
  assert.equal(s.finished, 3);
  assert.equal(s.buckets["429"], 1);
  assert.equal(s.wallMs, 4000);
  assert.deepEqual(s.vmBootSource, { image: 1, warm: 1 });
  assert.equal(s.firstToolMs.p50, 1500);
  assert.equal(s.firstToolMs.max, 2500);
  assert.equal(s.agentMs.sum, 4000);
});

test("ramp curve counts running, launched and done per step", () => {
  const ramp = rampCurve([{ submitAt: 0, doneAt: 2500 }, { submitAt: 1000, doneAt: 1500 }], 1000);
  assert.deepEqual(ramp.map((p) => [p.tSec, p.running, p.launched, p.done]), [[0, 1, 1, 0], [1, 2, 2, 0], [2, 1, 2, 1], [3, 0, 2, 2]]);
});

test("ledger cross-check sums only our agents and reports the delta", () => {
  const x = crossCheckUsage({ agents: [{ agentId: "a", cost: 0.1 }, { agentId: "b", cost: 0.2 }, { agentId: "z", cost: 5 }] }, ["a", "b", "c"], 0.29);
  assert.equal(x.ledgerUsd, 0.3);
  assert.equal(x.deltaUsd, 0.01);
  assert.equal(x.agentsFound, 2);
  assert.ok(x.note);
  assert.equal(crossCheckUsage({}, ["a"], 0).available, false);
});

// ---- safety ----

test("safety: 2 infra failures in the last 20 results (> 5%) stop launching; 1 does not", () => {
  const m = new SafetyMonitor();
  for (let i = 0; i < 10; i++) m.recordResult("success");
  m.recordResult("429");
  assert.equal(m.check(), null);
  m.recordResult("container_start_timeout");
  assert.match(m.check(), /2 of the last 20/);
});

test("safety: old infra failures slide out of the 20-result window", () => {
  const m = new SafetyMonitor();
  m.recordResult("5xx");
  for (let i = 0; i < 20; i++) m.recordResult("success");
  m.recordResult("5xx");
  assert.equal(m.check(), null);
});

test("safety: wrong answers and model errors do not trip the infra stop", () => {
  const m = new SafetyMonitor();
  for (let i = 0; i < 20; i++) m.recordResult(i % 2 ? "wrong_answer" : "model_error");
  assert.equal(m.check(), null);
});

test("safety: total spend above the kill switch trips and is a spend trip", () => {
  const m = new SafetyMonitor({ maxTotalUsd: 0.01 });
  m.recordSpend("a", 0.006);
  m.recordSpend("b", 0.004);
  assert.equal(m.check(), null);
  m.recordSpend("b", 0.0041); // latest value per agent replaces the earlier one
  assert.match(m.check(), /total spend \$0\.01010000/);
  assert.ok(m.isSpendTrip());
});

test("watcher: baseline from probes, then trips on latency over 3x and on non-2xx", async () => {
  const seq = [{ ok: true, status: 200, ms: 100 }, { ok: true, status: 200, ms: 120 }, { ok: true, status: 200, ms: 80 }, { ok: true, status: 200, ms: 250 }, { ok: true, status: 200, ms: 400 }];
  let tickFn;
  const m = new SafetyMonitor();
  const w = await startWatcher("http://health", m, { samples: 3, probeImpl: async () => seq.shift(), setIntervalImpl: (fn) => ((tickFn = fn), 1), clearIntervalImpl: () => {} });
  assert.equal(w.baselineMs, 100);
  assert.equal(w.limitMs, 300);
  await tickFn();
  assert.equal(m.check(), null, "250 ms is under 3x 100 ms");
  await tickFn();
  assert.match(m.check(), /latency 400 ms > 3x baseline \(100 ms\)/);

  const m2 = new SafetyMonitor();
  const seq2 = [{ ok: true, status: 200, ms: 10 }, { ok: false, status: 503, ms: 10 }];
  const w2 = await startWatcher("http://health", m2, { samples: 1, probeImpl: async () => seq2.shift(), setIntervalImpl: (fn) => ((tickFn = fn), 1), clearIntervalImpl: () => {} });
  assert.equal(w2.baselineMs, 50, "baseline floor");
  await tickFn();
  assert.match(m2.check(), /returned 503/);
});

test("watcher refuses to start when the baseline probe fails", async () => {
  await assert.rejects(startWatcher("http://health", new SafetyMonitor(), { samples: 2, probeImpl: async () => ({ ok: false, status: 500, ms: 1 }) }), /baseline probe failed/);
});

// ---- comparison math ----

const PRICING = {
  entries: {
    cma: { label: "CMA + Sonnet", kind: "managed-agents", tokens: { input: 2, cacheWrite5m: 2.5, cacheRead: 0.1, output: 10 }, runtimeUsdPerSessionHour: 0.08, source: "s", checkedAt: "2026-12-06", verify: false },
    e2b: { label: "E2B + Sonnet", kind: "sandbox-plus-tokens", tokens: { input: 2, cacheWrite5m: 2.5, cacheRead: 0.1, output: 10 }, sandbox: { vcpu: 2, memoryGiB: 0.5, usdPerVcpuSecond: 0.000014, usdPerGiBSecond: 0.0000045 }, plan: { usdPerMonth: 150, maxConcurrentSandboxes: 100 }, limits: { sandboxCreatesPerSecond: 5, sandboxCreatesPerSecondVerify: true }, source: "e", checkedAt: "2026-12-06", verify: true },
  },
};

test("token cost: uncached input, cache reads, cache writes and output at their own rates", () => {
  // 100k uncached * $2 + 1M cache read * $0.10 + 10k write * $2.5 + 20k out * $10, per 1M
  assert.equal(tokenCostUsd({ uncachedInput: 100_000, cacheRead: 1_000_000, cacheWrite: 10_000, output: 20_000 }, PRICING.entries.cma.tokens), 0.525);
});

test("E2B sandbox rate and wall-time floor", () => {
  assert.equal(Number(sandboxUsdPerSecond(PRICING.entries.e2b.sandbox).toFixed(10)), 0.00003025);
  // 1,000 creates at 5/s = 200 s; 10 waves of 30 s = 300 s -> floor 300 s
  assert.equal(wallFloorMs({ n: 1000, maxConcurrent: 100, createsPerSecond: 5, medianRunMs: 30_000 }), 300_000);
  // short runs: the create rate dominates
  assert.equal(wallFloorMs({ n: 1000, maxConcurrent: 100, createsPerSecond: 5, medianRunMs: 1000 }), 200_000);
});

function fakeSummary() {
  return {
    model: "openrouter/deepseek/deepseek-v4-flash",
    instanceType: "standard-1",
    wallMs: 90_000,
    cost: { totalUsd: 0.05, perAgentUsd: 0.005, vmUsdIncluded: 0.001, agentsWithUsage: 10 },
    tokens: { perAgent: { uncachedInput: 10_000, cacheRead: 40_000, cacheWrite: 0, output: 2_000 } },
    agentMs: { sum: 10 * 60_000 },
    runMs: { p50: 60_000 },
  };
}

test("comparison: MEASURED camelRun row, COMPUTED rows priced from measured tokens and running time", () => {
  const cmp = computeComparison(fakeSummary(), PRICING, { projectN: 1000 });
  const byId = Object.fromEntries(cmp.rows.map((r) => [r.id, r]));
  assert.equal(byId["camelrun-measured"].basis, "MEASURED");
  assert.equal(byId["camelrun-measured"].totalUsd, 0.05);
  assert.equal(byId["camelrun-projected"].basis, "COMPUTED");
  assert.equal(byId["camelrun-projected"].projected, true);
  assert.equal(byId["camelrun-projected"].totalUsd, 5);
  // CMA per agent: tokens 10k*2 + 40k*0.1 + 2k*10 = 0.02 + 0.004 + 0.02 = 0.044; runtime 60 s = 1/60 h * 0.08
  const cma = byId.cma;
  assert.equal(cma.basis, "COMPUTED");
  assert.equal(cma.components.tokensUsdPerAgent, 0.044);
  assert.equal(cma.components.runtimeUsdPerAgent, 0.00133333);
  assert.equal(cma.perAgentUsd, 0.04533333);
  assert.equal(cma.totalUsd, 0.4533333);
  assert.equal(cma.wallMs, null, "no wall time is invented for CMA");
  // E2B: tokens 0.044 + 60 s * 0.00003025
  const e2b = byId.e2b;
  assert.equal(e2b.components.sandboxUsdPerAgent, 0.001815);
  assert.equal(e2b.perAgentUsd, 0.045815);
  assert.equal(e2b.wallFloorMs, 60_000, "10 agents: 1 wave of the 60 s median beats 2 s of creates");
  assert.equal(e2b.verify, true);
  assert.equal(byId["e2b-at-1000"].projected, true);
  assert.equal(byId["e2b-at-1000"].wallFloorMs, 600_000);
  for (const r of cmp.rows) if (r.basis === "COMPUTED" && r.id !== "camelrun-projected") assert.equal(r.wallMs, null);
});

test("comparison: no projected rows when the measured N already reaches projectN", () => {
  const cmp = computeComparison(fakeSummary(), PRICING, { projectN: 10 });
  assert.ok(cmp.rows.every((r) => !r.projected));
});

test("the shipped pricing.json has source, checkedAt and verify on every entry, and Haiku stays visible", async () => {
  const { loadPricing } = await import("../comparison.mjs");
  const p = loadPricing();
  for (const [id, e] of Object.entries(p.entries)) {
    assert.ok(e.source, `${id} source`);
    assert.equal(e.checkedAt, "2026-12-06", `${id} checkedAt`);
    assert.equal(typeof e.verify, "boolean", `${id} verify`);
  }
  assert.deepEqual(p.entries["cma-sonnet-5-5"].tokens, { input: 2, cacheWrite5m: 2.5, cacheRead: 0.1, output: 10 });
  assert.deepEqual(p.entries["cma-haiku-5-5"].tokens, { input: 0.1, cacheWrite5m: 0.125, cacheRead: 0.01, output: 0.5 });
  assert.equal(p.entries["cma-haiku-5-5"].runtimeUsdPerSessionHour, 0.08);
  assert.equal(p.entries["e2b-sonnet-5-5"].sandbox.usdPerVcpuSecond, 0.000014);
});

// ---- live view ----

test("live counters and status line", () => {
  const recs = [{ state: "running", usage: { firstToolMs: 2000 } }, { state: "done", usage: { firstToolMs: 4000 } }, { state: "queued" }, { state: "failed" }];
  const m = new SafetyMonitor();
  m.recordSpend("a", 0.0012);
  const c = counters(recs, m, 0, 65_000);
  assert.equal(c.inFlight, 1);
  assert.equal(c.p50FirstToolMs, 2000);
  assert.match(formatStatus(c, { maxTotalUsd: 5 }), /\$0\.001200 \/ \$5 \| in flight 1 \(running 1\) \| done 1 failed 1 queued 1 \| p50 first command 2\.0s \| elapsed 65\.0s/);
});
