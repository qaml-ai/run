// The runner end to end against the local stub server (127.0.0.1 only): request shapes, 429 backoff, safety stops,
// cleanup, the ledger cross-check and the report.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { writeReport } from "../lib/report.mjs";
import { fakeTruth, startStubServer } from "../lib/stub-server.mjs";
import { DEFAULT_MODEL, parseArgs, parsePackages, readKeyFile, resolveOptions, runSwarm } from "../swarm.mjs";

const KEY = "sk-test-do-not-print-0123456789";
const servers = [];
after(async () => {
  for (const s of servers) await s.close();
});

async function stub(opts = {}) {
  const s = await startStubServer({ durationMs: () => 40, ...opts });
  servers.push(s);
  return s;
}

function pkgs(n) {
  return Array.from({ length: n }, (_, i) => (i % 5 === 0 ? { name: `@scope/pkg${i}`, version: `1.0.${i}` } : { name: `pkg${i}`, version: `2.${i}.0` }));
}

function opts(s, extra = {}) {
  return {
    base: s.url,
    apiKey: KEY,
    registryBase: `${s.url}/registry`,
    packages: pkgs(extra.n ?? 8),
    n: 8,
    concurrency: 4,
    rampPerSec: 1000,
    model: DEFAULT_MODEL,
    instanceType: "standard-1",
    spendLimitUsd: 0.05,
    maxTotalUsd: 5,
    maxSteps: 30,
    pollMs: 10,
    runTimeoutSec: 30,
    startMode: "two-step",
    projectN: 1000,
    tag: "test",
    ...extra,
  };
}

test("two-step: PUT config (bash, standard-1, no prompt) then POST run with spend limit, wait:false, queue", async () => {
  const s = await stub({ outcomeFor: () => "success" });
  const res = await runSwarm(opts(s), {});
  assert.equal(res.summary.finished, 8);
  assert.equal(res.summary.success, 8);
  const puts = s.state.requests.filter((r) => r.method === "PUT");
  const posts = s.state.requests.filter((r) => r.method === "POST" && r.path.endsWith("/runs"));
  assert.equal(puts.length, 8);
  assert.equal(posts.length, 8);
  for (const p of puts) {
    assert.ok(p.hasAuth);
    assert.match(p.path, /^\/v2\/agents\/swarm-test-\d{4}$/);
    assert.equal(p.body.model, DEFAULT_MODEL);
    assert.deepEqual(p.body.builtins, ["bash"]);
    assert.deepEqual(p.body.sandbox, { instanceType: "standard-1" });
    assert.equal(p.body.prompt, undefined, "two-step sends no prompt on PUT");
  }
  for (const p of posts) {
    assert.match(p.path, /^\/v2\/agents\/agt_[0-9a-z]+\/runs$/, "runs are started by agent id");
    assert.equal(p.body.wait, false);
    assert.equal(p.body.whileRunning, "queue");
    assert.equal(p.body.spendLimitUsd, 0.05);
    assert.equal(p.body.maxSteps, 30);
    assert.match(p.body.idempotencyKey, /^swarm-test-\d{4}-r1$/);
    assert.match(p.body.prompt, /^Audit npm package `/);
  }
  const polls = s.state.requests.filter((r) => r.method === "GET" && /\/runs\/run_/.test(r.path));
  assert.ok(polls.length >= 8, "runs are polled");
  assert.equal(s.state.requests.filter((r) => r.method === "DELETE").length, 0, "no cleanup without --cleanup");
  // Scoped names reach the registry encoded and grade correctly.
  const scoped = res.records.find((r) => r.name.startsWith("@scope/"));
  assert.deepEqual(scoped.truth, fakeTruth(scoped.name, scoped.version));
});

test("inline: one PUT with prompt + wait:false starts the run", async () => {
  const s = await stub({ outcomeFor: () => "success" });
  const res = await runSwarm(opts(s, { startMode: "inline", n: 3 }), {});
  assert.equal(res.summary.success, 3);
  const puts = s.state.requests.filter((r) => r.method === "PUT");
  assert.equal(puts.length, 3);
  for (const p of puts) {
    assert.equal(p.body.wait, false);
    assert.match(p.body.prompt, /^Audit npm package/);
  }
  assert.equal(s.state.requests.filter((r) => r.method === "POST" && r.path.endsWith("/runs")).length, 0);
});

test("429s on PUT are retried with Retry-After and the runs still succeed", async () => {
  const s = await stub({ outcomeFor: () => "success", put429: 3, retryAfterSec: 0 });
  const waits = [];
  const res = await runSwarm(opts(s, { n: 4 }), { sleep: async (ms) => { waits.push(ms); await new Promise((r) => setTimeout(r, Math.min(ms, 10))); } });
  assert.equal(res.summary.success, 4);
  assert.equal(res.summary.httpRetries, 3);
  assert.equal(res.summary.buckets["429"], 0);
});

test("a 429 that does not clear lands in the 429 bucket and stops launching", async () => {
  const s = await stub({ outcomeFor: () => "success", put429: 1000 });
  const logs = [];
  const res = await runSwarm(opts(s, { n: 20, concurrency: 1 }), { sleep: async () => {}, log: (l) => logs.push(l) });
  assert.equal(res.summary.buckets["429"], 2);
  assert.match(res.stopReason, /infra failures/);
  assert.equal(res.summary.launched, 2, "stopped after 2 of the last 20 were infra failures");
  assert.ok(logs.some((l) => l.startsWith("STOPPED LAUNCHING after 2 of 20")));
});

test("container_start_timeout above 5% of the last 20 stops launching; running agents finish", async () => {
  const s = await stub({ outcomeFor: (key) => (Number(key.slice(-4)) < 2 ? "container_start_timeout" : "success"), durationMs: (key) => (Number(key.slice(-4)) < 2 ? 20 : 300) });
  const res = await runSwarm(opts(s, { n: 30, concurrency: 4, rampPerSec: 1000 }), {});
  assert.match(res.stopReason, /2 of the last 20/);
  assert.ok(res.summary.launched < 30);
  assert.equal(res.summary.finished, res.summary.launched, "every launched agent was waited for");
  assert.equal(res.summary.buckets.container_start_timeout, 2);
});

test("global $ kill switch stops launching and aborts running runs", async () => {
  const s = await stub({ outcomeFor: () => "success", durationMs: () => 400 });
  const res = await runSwarm(opts(s, { n: 12, concurrency: 3, maxTotalUsd: 0.000001 }), {});
  assert.match(res.stopReason, /total spend/);
  assert.ok(s.state.requests.some((r) => r.path.endsWith("/abort")), "running runs were aborted");
  assert.ok(res.summary.launched < 12);
});

test("--watch-url going non-2xx stops launching", async () => {
  const s = await stub({ outcomeFor: () => "success", durationMs: () => 60 });
  setTimeout(() => (s.state.health.status = 503), 120);
  const res = await runSwarm(opts(s, { n: 40, concurrency: 2, rampPerSec: 20, watchUrl: `${s.url}/health` }), { watcherOptions: { samples: 2, intervalMs: 20 } });
  assert.match(res.stopReason ?? "", /--watch-url returned 503/);
  assert.ok(res.summary.launched < 40);
});

test("Ctrl-C (control.stopLaunching) stops launching and waits for in-flight", async () => {
  const s = await stub({ outcomeFor: () => "success", durationMs: () => 100 });
  const control = {};
  setTimeout(() => (control.stopLaunching = "Ctrl-C"), 60);
  const res = await runSwarm(opts(s, { n: 40, concurrency: 2, rampPerSec: 50 }), { control });
  assert.equal(res.stopReason, "Ctrl-C");
  assert.ok(res.summary.launched < 40);
  assert.equal(res.summary.finished, res.summary.launched);
});

test("buckets, cleanup, ledger cross-check and a report with no key in it", async () => {
  const outcomes = ["success", "wrong_answer", "bad_json", "model_error", "spend_limit", "success"];
  const s = await stub({ outcomeFor: (key) => outcomes[Number(key.slice(-4)) % outcomes.length] });
  const res = await runSwarm(opts(s, { n: 6, cleanup: true }), {});
  assert.deepEqual(
    Object.fromEntries(Object.entries(res.summary.buckets).filter(([, v]) => v)),
    { success: 2, wrong_answer: 1, bad_json: 1, model_error: 1, spend_limit: 1 },
  );
  assert.equal(s.state.requests.filter((r) => r.method === "DELETE").length, 6);
  const cc = res.summary.usageCrossCheck;
  assert.equal(cc.available, true);
  assert.equal(cc.agentsFound, 6);
  assert.equal(Math.abs(cc.deltaUsd) < 1e-6, true);
  const usageReq = s.state.requests.find((r) => r.path === "/v2/usage");
  assert.match(usageReq.query, /by=agent/);
  const wrong = res.records.find((r) => r.bucket === "wrong_answer");
  assert.equal(wrong.mismatches[0].field, "fileCount");

  const dir = mkdtempSync(join(tmpdir(), "swarm-report-"));
  const paths = writeReport(dir, res);
  const html = readFileSync(paths.html, "utf8");
  const json = readFileSync(paths.json, "utf8");
  assert.ok(!html.includes(KEY) && !json.includes(KEY), "the key is not in the report");
  assert.match(html, /6 sandboxed agents on openrouter\/deepseek\/deepseek-v4-flash/);
  assert.match(html, /Projected to 1,000 agents/);
  assert.match(html, /projected, not measured/);
  assert.match(html, /class="badge measured">MEASURED/);
  assert.match(html, /class="badge computed">COMPUTED/);
  assert.match(html, /<svg class="chart"[^>]*aria-label="Agents running over time"/);
  assert.match(html, /aria-label="Cost per agent histogram"/);
  assert.match(html, /<table id="pkgs">/);
  assert.match(html, /Claude Managed Agents \+ Claude Haiku 5\.5/);
  assert.ok(!/<script[^>]+src=|<link[^>]+href=|@import|url\(http/i.test(html), "no external assets");
  const parsed = JSON.parse(json);
  assert.equal(parsed.summary.label, "MEASURED");
  assert.equal(parsed.records.length, 6);
});

test("headline says only the measured N when it is >= projectN", async () => {
  const s = await stub({ outcomeFor: () => "success" });
  const res = await runSwarm(opts(s, { n: 3, projectN: 2 }), {});
  const dir = mkdtempSync(join(tmpdir(), "swarm-report-"));
  const html = readFileSync(writeReport(dir, res).html, "utf8");
  assert.ok(!/projected/i.test(html.match(/<h1>[\s\S]*?<\/h1>/)[0]));
  assert.ok(!html.includes("Projected to"));
});

// ---- CLI ----

test("CLI never accepts a key on the command line", () => {
  assert.throws(() => parseArgs(["--key", "sk-x"]), /not accepted/);
  assert.throws(() => parseArgs(["--api-key=sk-x"]), /not accepted/);
  assert.throws(() => parseArgs(["--token", "x"]), /not accepted/);
  assert.throws(() => parseArgs(["--bogus"]), /unknown flag/);
});

test("CLI flags and defaults", () => {
  const f = parseArgs(["--dry-run", "--n", "50", "--concurrency=10", "--ramp-per-sec", "2.5", "--live", "--cleanup", "--max-total-usd", "1"]);
  const o = resolveOptions(f);
  assert.equal(o.n, 50);
  assert.equal(o.concurrency, 10);
  assert.equal(o.rampPerSec, 2.5);
  assert.equal(o.model, "openrouter/deepseek/deepseek-v4-flash");
  assert.equal(o.instanceType, "standard-1");
  assert.equal(o.startMode, "two-step");
  assert.equal(o.live && o.cleanup && o.dryRun, true);
  assert.throws(() => resolveOptions(parseArgs(["--n", "5"])), /--base is required/);
  assert.throws(() => resolveOptions(parseArgs(["--base", "https://x", "--n", "5"])), /--key-file is required/);
  assert.throws(() => parseArgs(["--n", "1.5"]), /whole number/);
});

test("key file: JSON {apiKey} or a raw key", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-key-"));
  writeFileSync(join(dir, "a.json"), JSON.stringify({ apiKey: "cr_live_abc" }));
  writeFileSync(join(dir, "raw"), "cr_live_def\n");
  writeFileSync(join(dir, "bad"), "{}");
  assert.equal(readKeyFile(join(dir, "a.json")), "cr_live_abc");
  assert.equal(readKeyFile(join(dir, "raw")), "cr_live_def");
  assert.throws(() => readKeyFile(join(dir, "bad")), /no "apiKey"/);
});

test("packages file parsing keeps scoped names", () => {
  assert.deepEqual(parsePackages("# c\n\nsemver@7.6.3\n@babel/core@7.26.0\n"), [
    { name: "semver", version: "7.6.3" },
    { name: "@babel/core", version: "7.26.0" },
  ]);
  assert.throws(() => parsePackages("nover\n"), /without a version/);
});
