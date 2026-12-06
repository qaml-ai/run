import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  judgeBundles,
  judgeStartup,
  median,
  parseBundleBaseline,
  parseStartupBaseline,
  parseTotalUpload,
  PerfBudgetError,
  profileStartupMs,
  renderBundleSummary,
  renderStartupSummary,
  updatedBundleBaseline,
  type StartupBaseline,
} from "../scripts/perf-budget-lib.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/perf/${name}`, import.meta.url), "utf8");
const startupBaseline: StartupBaseline = {
  config: "worker/wrangler.production.jsonc",
  runs: 5,
  medianMs: 300,
  tolerance: 0.25,
  baseTolerance: 0.05,
  baseSlackMs: 8,
  ceilingMs: 700,
  measuredOn: "test",
  measuredAt: "2026-12-04",
  commit: "abc",
};

test("the checked-in baselines parse", () => {
  const s = parseStartupBaseline(JSON.parse(readFileSync(new URL("../perf/startup-baseline.json", import.meta.url), "utf8")));
  assert.equal(s.runs, 5);
  assert.ok(s.medianMs < s.ceilingMs);
  const b = parseBundleBaseline(JSON.parse(readFileSync(new URL("../perf/bundle-baseline.json", import.meta.url), "utf8")));
  assert.deepEqual(Object.keys(b.workers).sort(), ["codemode-sandbox", "ingress", "ops-mcp", "svg-renderer", "worker"]);
  for (const w of Object.values(b.workers)) assert.ok(w.gzipKiB < w.ceilingGzipKiB);
});

test("a baseline with a missing field is an error, not a default", () => {
  const { tolerance: _t, ...noTolerance } = startupBaseline;
  assert.throws(() => parseStartupBaseline(noTolerance), PerfBudgetError);
  assert.throws(() => parseStartupBaseline({ ...startupBaseline, runs: 4 }), /odd/);
  assert.throws(() => parseStartupBaseline({ ...startupBaseline, tolerance: 10 }), /between 0 and 1/);
  assert.throws(() => parseStartupBaseline({ ...startupBaseline, baseTolerance: 2 }), /"baseTolerance" must be between 0 and 1/);
  const { baseSlackMs: _s, ...noSlack } = startupBaseline;
  assert.throws(() => parseStartupBaseline(noSlack), /baseSlackMs/);
  assert.throws(() => parseBundleBaseline({ tolerance: 0.1, measuredAt: "x", commit: "x", workers: {} }), /no workers/);
  assert.throws(() => parseBundleBaseline({ tolerance: 0.1, measuredAt: "x", commit: "x", workers: { w: { config: "c", rawKiB: 1, gzipKiB: 1 } } }), /ceilingGzipKiB/);
});

test("parseTotalUpload reads Wrangler's line and refuses output without exactly one", () => {
  assert.deepEqual(parseTotalUpload(fixture("wrangler-deploy-dry-run.log")), { rawKiB: 5474.87, gzipKiB: 1463.31 });
  assert.deepEqual(parseTotalUpload("\x1b[2mTotal Upload: 1.5 KiB / gzip: 0.75 KiB\x1b[0m"), { rawKiB: 1.5, gzipKiB: 0.75 });
  assert.throws(() => parseTotalUpload("--dry-run: exiting now."), /found 0/);
  assert.throws(() => parseTotalUpload("Total Upload: 1 KiB / gzip: 1 KiB\nTotal Upload: 2 KiB / gzip: 2 KiB"), /found 2/);
});

test("profileStartupMs is the profile's span in ms", () => {
  assert.equal(profileStartupMs(JSON.parse(fixture("startup.cpuprofile"))), 318);
  assert.throws(() => profileStartupMs({ startTime: 5, endTime: 5, samples: [1] }), PerfBudgetError);
  assert.throws(() => profileStartupMs({ startTime: 0, endTime: 5, samples: [] }), /no samples/);
});

test("median", () => {
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.throws(() => median([]), PerfBudgetError);
});

test("startup: within the baseline passes", () => {
  const j = judgeStartup(startupBaseline, [305, 330, 310, 290, 300], [300, 301, 299, 310, 305]);
  assert.equal(j.verdict, "pass");
  assert.equal(j.headMs, 305);
  assert.equal(j.baseMs, 301);
  assert.equal(j.limitMs, 375);
});

test("startup: the same-run base is the main gate: over it by more than 5% (8 ms at least) fails", () => {
  // +6% over the base fails even within the baseline.
  const over = judgeStartup(startupBaseline, [340, 340, 340], [320, 320, 320]);
  assert.equal(over.verdict, "fail");
  assert.match(over.failures.join("\n"), /over the base measured in this run, 320 ms \(limit 336 ms/);
  // +5% passes; on a fast tree the 8 ms slack applies (100 + 8 ms, not 105).
  assert.equal(judgeStartup(startupBaseline, [336, 336, 336], [320, 320, 320]).verdict, "pass");
  assert.equal(judgeStartup({ ...startupBaseline, medianMs: 100 }, [107.9, 107.9, 107.9], [100, 100, 100]).verdict, "pass");
  assert.equal(judgeStartup({ ...startupBaseline, medianMs: 100 }, [108.1, 108.1, 108.1], [100, 100, 100]).verdict, "fail");
});

test("startup: a slower runner does not fail a change that matches its base (2026-12-05: 161.7 vs 161.1 ms, baseline 146.6)", () => {
  const b = { ...startupBaseline, medianMs: 146.6 };
  const j = judgeStartup(b, [161.7, 160.9, 162.3, 161.5, 162], [161.1, 160.4, 161.9, 161.3, 160.8]);
  assert.equal(j.verdict, "pass", j.failures.join("\n"));
});

test("startup: drift over the baseline by more than 25% fails unless the base drifted too", () => {
  const drift = judgeStartup(startupBaseline, [380, 380, 380], [370, 370, 370]);
  assert.equal(drift.verdict, "fail", "the base is within 25%: the head drifted");
  assert.match(drift.failures.join("\n"), /over the baseline 300 ms \(limit 375 ms\)/);
  const slow = judgeStartup(startupBaseline, [470, 470, 470], [460, 460, 460]);
  assert.equal(slow.verdict, "pass");
  assert.match(slow.notes.join("\n"), /runner is slower or main has drifted/);
});

test("startup: the ceiling fails whatever the base says", () => {
  const j = judgeStartup(startupBaseline, [710, 710, 710], [700, 700, 700]);
  assert.equal(j.verdict, "fail");
  assert.match(j.failures.join("\n"), /above the ceiling of 700 ms/);
});

test("startup: without a base, the baseline decides and the summary says so", () => {
  const j = judgeStartup(startupBaseline, [376, 376, 376], null);
  assert.equal(j.verdict, "fail");
  const md = renderStartupSummary(startupBaseline, j, [376, 376, 376], null);
  assert.match(md, /### Worker cold start: \*\*FAIL\*\*/);
  assert.match(md, /no base was measured/);
  assert.doesNotMatch(md, /\| base \|/);
});

test("bundles: within tolerance passes, over it or over the ceiling fails", () => {
  const baseline = parseBundleBaseline({
    tolerance: 0.1,
    measuredAt: "2026-12-04",
    commit: "abc",
    workers: {
      worker: { config: "w.jsonc", rawKiB: 1000, gzipKiB: 300, ceilingGzipKiB: 1000 },
      svg: { config: "s.jsonc", rawKiB: 1000, gzipKiB: 900, ceilingGzipKiB: 950 },
    },
  });
  const ok = judgeBundles(baseline, { worker: { rawKiB: 1099, gzipKiB: 329 }, svg: { rawKiB: 1000, gzipKiB: 900 } });
  assert.equal(ok.verdict, "pass");
  const bad = judgeBundles(baseline, { worker: { rawKiB: 1101, gzipKiB: 331 }, svg: { rawKiB: 1000, gzipKiB: 960 } });
  assert.equal(bad.verdict, "fail");
  assert.deepEqual(bad.rows.map((r) => r.failures.length), [2, 1]);
  const md = renderBundleSummary(baseline, bad);
  assert.match(md, /\| worker \| 1101 \| 331 \| \+10\.3% \| 330 \| 1000 \| \*\*FAIL\*\* \|/);
  assert.match(md, /svg: gzip 960 KiB is above the ceiling of 950 KiB/);
  assert.throws(() => judgeBundles(baseline, { worker: { rawKiB: 1, gzipKiB: 1 } }), /no measurement for Worker "svg"/);
  assert.throws(() => judgeBundles(baseline, { worker: { rawKiB: 1, gzipKiB: 1 }, svg: { rawKiB: 1, gzipKiB: 1 }, new: { rawKiB: 1, gzipKiB: 1 } }), /no budget: new/);
  const updated = updatedBundleBaseline(baseline, { worker: { rawKiB: 1101, gzipKiB: 331 }, svg: { rawKiB: 1000, gzipKiB: 960 } }, "2026-12-05", "def");
  assert.equal(updated.workers.worker!.gzipKiB, 331);
  assert.equal(updated.workers.svg!.ceilingGzipKiB, 950, "a baseline update keeps the ceilings");
  assert.equal(updated.tolerance, 0.1);
});
